#!/usr/bin/env node
/**
 * 验证修复方案：不自动启动（显示 EmulatorJS 的「开始」按钮），
 * 由用户点击产生 user gesture 后再启动，AudioContext 才能进入 running。
 *
 * 用法：node tools/probe-mobile-gate.mjs <url> [waitSec] [orientation] [--no-patch] [--desktop]
 *
 *   --no-patch  不拦截 EJS_startOnLoaded，直接验证页面自身（play.js）配置
 *   --desktop   桌面视口 + 鼠标点击（默认为 Pixel 7 手机 + 触摸）
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const rawArgs = process.argv.slice(2);
const flags = new Set(rawArgs.filter((a) => a.startsWith("--")));
const args = rawArgs.filter((a) => !a.startsWith("--"));
const url = args[0];
const waitSec = Number(args[1] || 14);
const orientation = args[2] || "portrait";
const noPatch = flags.has("--no-patch");
const desktop = flags.has("--desktop");
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9900 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probemobgate-"));

const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
  "--disable-dev-shm-usage",
  "--autoplay-policy=document-user-activation-required",
  ...(desktop ? [] : [`--user-agent=${MOBILE_UA}`]),
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDataDir}`,
  `--window-size=${desktop ? "1440,900" : "390,844"}`,
  "about:blank",
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getWsUrl() {
  for (let i = 0; i < 80; i++) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(150);
  }
  throw new Error("chromium 未就绪");
}

let id = 0;
const pending = new Map();
function send(ws, method, params = {}, sessionId) {
  const msgId = ++id;
  ws.send(JSON.stringify({ id: msgId, method, params, sessionId }));
  return new Promise((resolve, reject) => {
    pending.set(msgId, { resolve, reject });
    setTimeout(() => { if (pending.delete(msgId)) reject(new Error(`timeout ${method}`)); }, 30000);
  });
}

const ws = new WebSocket(await getWsUrl());
await new Promise((r) => ws.addEventListener("open", r));
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(m.error.message)) : resolve(m.result);
  }
});

const evaluate = async (S, expr, userGesture = false) => {
  const r = await send(ws, "Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true, userGesture }, S);
  if (r.exceptionDetails) return { __error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  return r.result.value;
};

const SNAP = `(() => {
  const e = window.EJS_emulator;
  let frame = null, ctxState = null;
  try { frame = e?.gameManager?.getFrameNum?.(); } catch {}
  try { ctxState = e?.Module?.AL?.currentCtx?.audioCtx?.state || null; } catch {}
  const btn = document.querySelector('.ejs_start_button');
  return {
    frame, ctxState, started: e?.started, paused: e?.paused,
    startBtn: btn ? { text: btn.innerText.trim(), rect: btn.getBoundingClientRect().toJSON() } : null,
  };
})()`;

const { targetId } = await send(ws, "Target.createTarget", { url: "about:blank" });
const { sessionId: S } = await send(ws, "Target.attachToTarget", { targetId, flatten: true });
await send(ws, "Runtime.enable", {}, S);
await send(ws, "Page.enable", {}, S);

if (desktop) {
  await send(ws, "Emulation.setDeviceMetricsOverride", {
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
  }, S);
} else {
  const w = orientation === "landscape" ? 844 : 390;
  const h = orientation === "landscape" ? 390 : 844;
  await send(ws, "Emulation.setDeviceMetricsOverride", {
    width: w, height: h, deviceScaleFactor: 2, mobile: true,
    screenOrientation: { type: orientation === "landscape" ? "landscapePrimary" : "portraitPrimary", angle: orientation === "landscape" ? 90 : 0 },
  }, S);
  await send(ws, "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, S);
}

// 默认拦截 EJS_startOnLoaded，强制不自动启动（用来验证「点击启动」路径）；
// --no-patch 时跳过，直接走页面自己的配置。
if (!noPatch) {
  const patch = `(() => {
    let v = false;
    Object.defineProperty(window, "EJS_startOnLoaded", {
      configurable: true,
      get() { return v; },
      set(_x) { v = false; },
    });
  })();`;
  await send(ws, "Page.addScriptToEvaluateOnNewDocument", { source: patch }, S);
}

await send(ws, "Page.navigate", { url }, S);
await sleep(waitSec * 1000);

const before = await evaluate(S, SNAP);

// 真实点击「开始」按钮（手机用触摸，桌面用鼠标）
let clicked = null;
if (before.startBtn) {
  const { x, y } = before.startBtn.rect;
  const cx = Math.round(x + before.startBtn.rect.width / 2);
  const cy = Math.round(y + before.startBtn.rect.height / 2);
  if (desktop) {
    await send(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 }, S);
    await sleep(60);
    await send(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 }, S);
  } else {
    await send(ws, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: cx, y: cy }] }, S);
    await sleep(60);
    await send(ws, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, S);
  }
  clicked = { x: cx, y: cy };
}

await sleep(6000);
const after = await evaluate(S, SNAP);

console.log(JSON.stringify({
  mode: desktop ? "desktop" : orientation,
  patched: !noPatch,
  before, clicked, after,
  frameDelta: (before.frame != null && after.frame != null) ? after.frame - before.frame : null,
}, null, 2));

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
