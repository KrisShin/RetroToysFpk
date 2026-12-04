#!/usr/bin/env node
/**
 * 强制 WebGL 上下文 preserveDrawingBuffer:true，然后直接 drawImage 读 canvas 像素，
 * 判断模拟器到底有没有把画面画进 canvas（绕开合成层）。
 * 用法：node tools/probe-gl.mjs <url> <out.png> [waitSec] [cssOverride]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const outPng = process.argv[3] || ".tmpcheck/gl.png";
const waitSec = Number(process.argv[4] || 16);
const css = process.argv[5] || "";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9100 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probebgl-"));

const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
  "--disable-dev-shm-usage", "--autoplay-policy=no-user-gesture-required",
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDataDir}`, "--window-size=1440,900", "about:blank",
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

const { targetId } = await send(ws, "Target.createTarget", { url: "about:blank" });
const { sessionId } = await send(ws, "Target.attachToTarget", { targetId, flatten: true });
await send(ws, "Runtime.enable", {}, sessionId);
await send(ws, "Page.enable", {}, sessionId);
await send(ws, "Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);

const patch = `(() => {
  const orig = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type && String(type).startsWith('webgl')) {
      attrs = Object.assign({}, attrs || {}, { preserveDrawingBuffer: true });
    }
    return orig.call(this, type, attrs);
  };
})();`;
await send(ws, "Page.addScriptToEvaluateOnNewDocument", { source: patch }, sessionId);

await send(ws, "Page.navigate", { url }, sessionId);
await sleep(1200);
if (css) {
  await send(ws, "Runtime.evaluate", {
    expression: `(() => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; (document.head||document.documentElement).appendChild(s); })()`,
    returnByValue: true,
  }, sessionId);
}
await sleep(Math.max(0, waitSec * 1000 - 1200));

const res = await send(ws, "Runtime.evaluate", {
  expression: `(() => {
    const cv = document.querySelector('#game canvas');
    if (!cv) return JSON.stringify({ err: 'no canvas' });
    const w = Math.min(cv.width, 1180), h = Math.min(cv.height, 900);
    const t = document.createElement('canvas');
    t.width = w; t.height = h;
    const x = t.getContext('2d');
    x.drawImage(cv, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data;
    let nonBlack = 0, maxV = 0; const buckets = new Set();
    for (let i = 0; i < d.length; i += 4) {
      const v = d[i] + d[i+1] + d[i+2];
      if (v > 24) nonBlack++;
      if (v > maxV) maxV = v;
      buckets.add(((d[i]>>5)<<6)|((d[i+1]>>5)<<3)|(d[i+2]>>5));
    }
    return JSON.stringify({ attr: [cv.width, cv.height], w, h, nonBlack, pct: +(nonBlack/(w*h)*100).toFixed(1), maxV, buckets: buckets.size, dataUrl: t.toDataURL('image/png') });
  })()`, returnByValue: true,
}, sessionId);

const r = JSON.parse(res.result.value);
if (r.dataUrl) {
  await fs.writeFile(outPng, Buffer.from(r.dataUrl.split(",")[1], "base64"));
  delete r.dataUrl;
  console.log(`saved ${outPng}`);
}
console.log(JSON.stringify(r));

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
