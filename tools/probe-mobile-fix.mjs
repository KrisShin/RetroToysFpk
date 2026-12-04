#!/usr/bin/env node
/**
 * 验证「移动端 AudioContext 被挂起 → 主循环卡死」的修复方案。
 *
 * 用法：node tools/probe-mobile-fix.mjs <url> [waitSec] [mode]
 *   mode:
 *     none    —— 只观察（基线）
 *     resume  —— 用带 userGesture 的 evaluate 调 audioCtx.resume()
 *     touch   —— 先派发触摸，再在触摸回调里 resume（模拟真实用户手势）
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const waitSec = Number(process.argv[3] || 16);
const mode = process.argv[4] || "none";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9600 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probemobfix-"));

const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
  "--disable-dev-shm-usage",
  "--autoplay-policy=document-user-activation-required",
  `--user-agent=${MOBILE_UA}`,
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDataDir}`, "--window-size=390,844", "about:blank",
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
  return { frame, ctxState, paused: e?.paused, started: e?.started };
})()`;

const { targetId } = await send(ws, "Target.createTarget", { url: "about:blank" });
const { sessionId: S } = await send(ws, "Target.attachToTarget", { targetId, flatten: true });
await send(ws, "Runtime.enable", {}, S);
await send(ws, "Page.enable", {}, S);
await send(ws, "Emulation.setDeviceMetricsOverride", {
  width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
  screenOrientation: { type: "portraitPrimary", angle: 0 },
}, S);
await send(ws, "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, S);

await send(ws, "Page.navigate", { url }, S);
await sleep(waitSec * 1000);

const before = await evaluate(S, SNAP);

let action = null;
if (mode === "resume") {
  action = await evaluate(S, `(() => {
    const e = window.EJS_emulator;
    const c = e?.Module?.AL?.currentCtx?.audioCtx;
    if (!c) return { ok: false, why: "no audioCtx" };
    const p = c.resume();
    return { ok: true, before: c.state, promise: !!p };
  })()`, true);
} else if (mode === "touch") {
  // 在页面里注册一次性 touch 监听，在真实手势回调里 resume
  await evaluate(S, `(() => {
    window.__fixDone = false;
    const resume = () => {
      const c = window.EJS_emulator?.Module?.AL?.currentCtx?.audioCtx;
      if (!c) return;
      c.resume().then(() => { window.__fixDone = true; }).catch(() => {});
    };
    document.addEventListener("touchstart", resume, { once: true, capture: true });
    document.addEventListener("pointerdown", resume, { once: true, capture: true });
  })()`);
  await send(ws, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 195, y: 400 }] }, S);
  await sleep(80);
  await send(ws, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, S);
  await sleep(300);
  action = await evaluate(S, `({ fixDone: !!window.__fixDone, ctxState: window.EJS_emulator?.Module?.AL?.currentCtx?.audioCtx?.state })`);
}

await sleep(3000);
const after = await evaluate(S, SNAP);

console.log(JSON.stringify({
  mode, before, action, after,
  frameDelta: (before.frame != null && after.frame != null) ? after.frame - before.frame : null,
}, null, 2));

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
