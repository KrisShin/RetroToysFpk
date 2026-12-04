#!/usr/bin/env node
/**
 * 用注入 CSS 的方式验证「canvas 被撑高」的猜想。
 * 用法：node tools/probe-css.mjs <url> "<css 覆盖>" [等待秒数]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const css = process.argv[3] || "";
const waitSec = Number(process.argv[4] || 16);
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9900 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probecss-"));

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
// 等文档树就绪后再注入，避免 addScriptToEvaluateOnNewDocument 在 documentElement 尚不存在时抛错
await sleep(1200);
const inject = `(() => {
  const s = document.createElement('style');
  s.id = '__probe_css';
  s.textContent = ${JSON.stringify(css)};
  (document.head || document.documentElement).appendChild(s);
  return !!document.getElementById('__probe_css');
})();`;
const injRes = await send(ws, "Runtime.evaluate", { expression: inject, returnByValue: true }, sessionId);
if (!injRes.result || injRes.result.value !== true) {
  console.error("CSS 注入失败:", JSON.stringify(injRes.result));
}
await sleep(Math.max(0, waitSec * 1000 - 1200));

const expr = `(() => {
  const cv = document.querySelector('#game canvas');
  const host = document.getElementById('game');
  if (!cv) return JSON.stringify({ canvas: null, hostCls: host && host.className });
  const r = cv.getBoundingClientRect();
  let nonZero = 0, maxV = 0;
  try {
    const tmp = document.createElement('canvas');
    tmp.width = 320; tmp.height = 240;
    const ctx = tmp.getContext('2d');
    ctx.drawImage(cv, 0, 0, 320, 240);
    const d = ctx.getImageData(0, 0, 320, 240).data;
    for (let i = 0; i < d.length; i += 4) { const v = d[i]+d[i+1]+d[i+2]; if (v>0) nonZero++; if (v>maxV) maxV=v; }
  } catch(e) {}
  return JSON.stringify({
    attr: [cv.width, cv.height],
    rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
    hostCls: host.className,
    hostRect: (() => { const h = host.getBoundingClientRect(); return [Math.round(h.width), Math.round(h.height)]; })(),
    pixels: { nonZero, maxV },
    started: window.EJS_emulator && window.EJS_emulator.started
  });
})()`;

const r = await send(ws, "Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId);
const shot = await send(ws, "Page.captureScreenshot", { format: "png" }, sessionId);
const outPng = process.env.SHOT_OUT;
if (outPng) await fs.writeFile(outPng, Buffer.from(shot.data, "base64"));

console.log(JSON.stringify({ css: css.slice(0, 120), result: JSON.parse(r.result.value) }, null, 2));

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
