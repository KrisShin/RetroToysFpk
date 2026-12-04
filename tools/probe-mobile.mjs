#!/usr/bin/env node
/**
 * 模拟手机环境（移动 UA + 触摸 + 竖屏尺寸 + 禁止自动播放），
 * 观察模拟器帧计数是否推进、AudioContext 是否 suspended，
 * 然后模拟一次触摸，看是否能解除卡住。
 *
 * 用法：node tools/probe-mobile.mjs <url> <out.png> [waitSec] [orientation]
 *   orientation: portrait(默认) | landscape
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const outPng = process.argv[3] || ".tmpcheck/mobile.png";
const waitSec = Number(process.argv[4] || 16);
const orientation = process.argv[5] || "portrait";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9500 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probemob-"));

const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

// 关键：不要加 --autoplay-policy=no-user-gesture-required，模拟真实手机的自动播放限制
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

const evaluate = async (S, expr) => {
  const r = await send(ws, "Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, S);
  if (r.exceptionDetails) return { __error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  return r.result.value;
};

const { targetId } = await send(ws, "Target.createTarget", { url: "about:blank" });
const { sessionId: S } = await send(ws, "Target.attachToTarget", { targetId, flatten: true });
await send(ws, "Runtime.enable", {}, S);
await send(ws, "Page.enable", {}, S);

const w = orientation === "landscape" ? 844 : 390;
const h = orientation === "landscape" ? 390 : 844;
await send(ws, "Emulation.setDeviceMetricsOverride", {
  width: w, height: h, deviceScaleFactor: 2, mobile: true,
  screenOrientation: { type: orientation === "landscape" ? "landscapePrimary" : "portraitPrimary", angle: orientation === "landscape" ? 90 : 0 },
}, S);
await send(ws, "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, S);

await send(ws, "Page.navigate", { url }, S);
await sleep(waitSec * 1000);

const SNAP = `(() => {
  const e = window.EJS_emulator;
  const cv = document.querySelector('#game canvas');
  let frame = null, audio = null, audioErr = null;
  try { frame = e?.gameManager?.getFrameNum?.(); } catch (err) { audioErr = String(err); }
  try {
    const al = e?.Module?.AL;
    if (al?.currentCtx) {
      const c = al.currentCtx;
      const states = [];
      (c.sources || []).forEach(s => { try { states.push(s.gain.context.state); } catch {} });
      audio = { ctxState: c.audioCtx?.state || null, sourceStates: states };
    }
  } catch (err) { audioErr = String(err); }
  return {
    hasEJS: !!e, started: e?.started, paused: e?.paused,
    frame, audio, audioErr,
    canvas: cv ? { attr: [cv.width, cv.height], rect: cv.getBoundingClientRect().toJSON() } : null,
    isMobileFlag: e?.isMobile, ua: navigator.userAgent.slice(0, 60),
    docState: document.visibilityState,
  };
})()`;

const before = await evaluate(S, SNAP);
await sleep(3000);
const after = await evaluate(S, SNAP);

// 模拟用户触摸一次
await send(ws, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: Math.round(w / 2), y: Math.round(h / 2) }] }, S);
await sleep(80);
await send(ws, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, S);
await sleep(2500);
const touched = await evaluate(S, SNAP);

const shot = await send(ws, "Page.captureScreenshot", { format: "png" }, S);
await fs.mkdir(path.dirname(outPng), { recursive: true });
await fs.writeFile(outPng, Buffer.from(shot.data, "base64"));

const frameDelta = (a, b) => (a?.frame != null && b?.frame != null ? b.frame - a.frame : null);
console.log(JSON.stringify({
  url, orientation, out: outPng,
  before, after, touched,
  frameDeltaIdle: frameDelta(before, after),
  frameDeltaAfterTouch: frameDelta(after, touched),
}, null, 2));

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
