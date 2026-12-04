#!/usr/bin/env node
/**
 * 探测播放页里的 canvas 实际状态（尺寸、样式、WebGL 上下文、像素采样）。
 * 用法：node tools/probe-canvas.mjs <url> [等待秒数]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const waitSec = Number(process.argv[3] || 14);
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9700 + Math.floor(Math.random() * 200);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probe-"));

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
    setTimeout(() => { if (pending.delete(msgId)) reject(new Error(`timeout ${method}`)); }, 25000);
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
await send(ws, "Page.navigate", { url }, sessionId);
await sleep(waitSec * 1000);

const expr = `(() => {
  const out = {};
  const host = document.getElementById('game');
  const cs = host ? getComputedStyle(host) : null;
  out.host = host ? { cls: host.className, w: host.clientWidth, h: host.clientHeight, display: cs.display, placeItems: cs.placeItems } : null;
  const cv = document.querySelector('#game canvas');
  if (!cv) { out.canvas = null; return JSON.stringify(out); }
  const s = getComputedStyle(cv);
  out.canvas = {
    attrW: cv.width, attrH: cv.height,
    clientW: cv.clientWidth, clientH: cv.clientHeight,
    cssW: s.width, cssH: s.height, display: s.display, visibility: s.visibility, opacity: s.opacity,
    cls: cv.className,
    parentCls: cv.parentElement ? cv.parentElement.className : null,
    parentW: cv.parentElement ? cv.parentElement.clientWidth : null,
    parentH: cv.parentElement ? cv.parentElement.clientHeight : null,
    rect: cv.getBoundingClientRect().toJSON(),
  };
  try {
    const gl = cv.getContext('webgl2') || cv.getContext('webgl');
    out.gl = gl ? { ok: true, drawingBuffer: [gl.drawingBufferWidth, gl.drawingBufferHeight], err: gl.getError() } : { ok: false };
  } catch (e) { out.gl = { err: String(e) }; }
  try {
    const tmp = document.createElement('canvas');
    tmp.width = cv.width; tmp.height = cv.height;
    const ctx = tmp.getContext('2d');
    ctx.drawImage(cv, 0, 0);
    const d = ctx.getImageData(0, 0, Math.min(200, tmp.width), Math.min(200, tmp.height)).data;
    let nonZero = 0, maxV = 0;
    for (let i = 0; i < d.length; i += 4) { const v = d[i] + d[i+1] + d[i+2]; if (v > 0) nonZero++; if (v > maxV) maxV = v; }
    out.pixels = { sampled: d.length / 4, nonZero, maxV };
  } catch (e) { out.pixels = { err: String(e) }; }
  out.ejs = window.EJS_emulator ? { started: window.EJS_emulator.started, paused: window.EJS_emulator.paused, videoRotation: window.EJS_emulator.videoRotation } : null;
  return JSON.stringify(out);
})()`;

const r = await send(ws, "Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId);
console.log(JSON.stringify(JSON.parse(r.result.value), null, 2));

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
