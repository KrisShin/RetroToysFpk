#!/usr/bin/env node
/**
 * 判断 canvas 是否在动（连续两帧比对），并输出非灰像素的包围盒 + 保存两帧 PNG。
 * 用法：node tools/probe-motion.mjs <url> <outPrefix> [waitSec] [css]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const url = process.argv[2];
const outPrefix = process.argv[3] || ".tmpcheck/motion";
const waitSec = Number(process.argv[4] || 16);
const css = process.argv[5] || "";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9400 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probemot-"));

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
    setTimeout(() => { if (pending.delete(msgId)) reject(new Error(`timeout ${method}`)); }, 40000);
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
await send(ws, "Page.addScriptToEvaluateOnNewDocument", {
  source: `(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (t, a) {
      if (t && String(t).startsWith('webgl')) a = Object.assign({}, a || {}, { preserveDrawingBuffer: true });
      return orig.call(this, t, a);
    };
  })();`,
}, sessionId);
await send(ws, "Page.navigate", { url }, sessionId);
await sleep(1200);
if (css) {
  await send(ws, "Runtime.evaluate", {
    expression: `(() => { const s = document.createElement('style'); s.id='__probe_css'; s.textContent = ${JSON.stringify(css)}; (document.head||document.documentElement).appendChild(s); return !!document.getElementById('__probe_css'); })()`,
    returnByValue: true,
  }, sessionId);
}
await sleep(Math.max(0, waitSec * 1000 - 1200));

const grab = `(() => {
  const cv = document.querySelector('#game canvas');
  if (!cv) return JSON.stringify({ err: 'no canvas' });
  const t = document.createElement('canvas'); t.width = cv.width; t.height = cv.height;
  const x = t.getContext('2d'); x.drawImage(cv, 0, 0);
  const d = x.getImageData(0, 0, t.width, t.height).data;
  // 非灰像素包围盒（灰 = 三个通道差 <= 4 且值在 100..140）
  let minX = 1e9, minY = 1e9, maxX = -1, maxY = -1, cnt = 0;
  for (let y = 0; y < t.height; y++) {
    for (let x2 = 0; x2 < t.width; x2++) {
      const i = (y * t.width + x2) * 4;
      const r = d[i], g = d[i+1], b = d[i+2];
      const isGrey = Math.abs(r-g) <= 4 && Math.abs(g-b) <= 4 && r > 100 && r < 145;
      if (!isGrey) { cnt++; if (x2<minX) minX=x2; if (x2>maxX) maxX=x2; if (y<minY) minY=y; if (y>maxY) maxY=y; }
    }
  }
  return JSON.stringify({ size: [t.width, t.height], nonGrey: cnt, bbox: cnt ? [minX, minY, maxX, maxY] : null, dataUrl: t.toDataURL('image/png') });
})()`;

const a = JSON.parse((await send(ws, "Runtime.evaluate", { expression: grab, returnByValue: true }, sessionId)).result.value);
await sleep(2500);
const b = JSON.parse((await send(ws, "Runtime.evaluate", { expression: grab, returnByValue: true }, sessionId)).result.value);

for (const [name, r] of [["a", a], ["b", b]]) {
  if (r.dataUrl) {
    const buf = Buffer.from(r.dataUrl.split(",")[1], "base64");
    await fs.writeFile(`${outPrefix}-${name}.png`, buf);
    delete r.dataUrl;
    console.log(`saved ${outPrefix}-${name}.png`, JSON.stringify(r), "sha1:", crypto.createHash("sha1").update(buf).digest("hex").slice(0, 12));
  } else console.log(name, JSON.stringify(r));
}
if (a.dataUrl && b.dataUrl) {
  const ha = crypto.createHash("sha1").update(Buffer.from(a.dataUrl.split(",")[1], "base64")).digest("hex");
  const hb = crypto.createHash("sha1").update(Buffer.from(b.dataUrl.split(",")[1], "base64")).digest("hex");
  console.log("moving:", ha !== hb);
}

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
