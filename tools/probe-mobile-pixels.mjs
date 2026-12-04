#!/usr/bin/env node
/**
 * 手机环境 + 点击「开始游戏」后，采样 canvas 真实像素，确认画面不是黑屏/灰屏。
 * 用法：node tools/probe-mobile-pixels.mjs <url> <out.png> [waitSec] [orientation]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const outPng = process.argv[3] || ".tmpcheck/mob-pixels.png";
const waitSec = Number(process.argv[4] || 16);
const orientation = process.argv[5] || "portrait";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9200 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probemobpx-"));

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

// 强制 preserveDrawingBuffer，否则 drawImage 读不到内容
const patch = `(() => {
  const orig = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type && String(type).startsWith('webgl')) attrs = Object.assign({}, attrs || {}, { preserveDrawingBuffer: true });
    return orig.call(this, type, attrs);
  };
})();`;
await send(ws, "Page.addScriptToEvaluateOnNewDocument", { source: patch }, S);

await send(ws, "Page.navigate", { url }, S);
await sleep(waitSec * 1000);

// 点开始按钮
const btn = await evaluate(S, `(() => { const b = document.querySelector('.ejs_start_button'); return b ? b.getBoundingClientRect().toJSON() : null; })()`);
if (btn) {
  const cx = Math.round(btn.x + btn.width / 2);
  const cy = Math.round(btn.y + btn.height / 2);
  await send(ws, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: cx, y: cy }] }, S);
  await sleep(60);
  await send(ws, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, S);
}
await sleep(6000);

const res = await evaluate(S, `(() => {
  const e = window.EJS_emulator;
  const cv = document.querySelector('#game canvas');
  if (!cv) return { err: 'no canvas', started: e?.started };
  const sw = Math.min(cv.width, 800), sh = Math.min(cv.height, 800);
  const t = document.createElement('canvas'); t.width = sw; t.height = sh;
  const x = t.getContext('2d');
  x.drawImage(cv, 0, 0, sw, sh);
  const d = x.getImageData(0, 0, sw, sh).data;
  let nonBlack = 0, maxV = 0; const buckets = new Set();
  for (let i = 0; i < d.length; i += 4) {
    const v = d[i] + d[i+1] + d[i+2];
    if (v > 24) nonBlack++;
    if (v > maxV) maxV = v;
    buckets.add(((d[i]>>5)<<6)|((d[i+1]>>5)<<3)|(d[i+2]>>5));
  }
  let frame = null; try { frame = e?.gameManager?.getFrameNum?.(); } catch {}
  let ctxState = null; try { ctxState = e?.Module?.AL?.currentCtx?.audioCtx?.state || null; } catch {}
  return { attr: [cv.width, cv.height], frame, ctxState, started: e?.started,
           nonBlack, pct: +(nonBlack/(sw*sh)*100).toFixed(1), maxV, buckets: buckets.size,
           dataUrl: t.toDataURL('image/png') };
})()`, true);

if (res && res.dataUrl) {
  await fs.mkdir(path.dirname(outPng), { recursive: true });
  await fs.writeFile(outPng, Buffer.from(res.dataUrl.split(",")[1], "base64"));
  delete res.dataUrl;
  console.log(`saved ${outPng}`);
}
console.log(JSON.stringify({ orientation, clicked: !!btn, result: res }, null, 2));

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
