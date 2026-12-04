#!/usr/bin/env node
/**
 * 截图裁到 canvas 区域，再在页面内解码统计像素，判断「画面是否真的有内容」。
 * 同时检测 canvas 是否还在持续增长（ResizeObserver 反馈环）。
 * 用法：node tools/probe-shot.mjs <url> <out.png> [waitSec] [cssOverride]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const outPng = process.argv[3] || ".tmpcheck/shot.png";
const waitSec = Number(process.argv[4] || 16);
const css = process.argv[5] || "";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9300 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probeshot-"));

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
await send(ws, "Page.navigate", { url }, sessionId);
await sleep(1200);
if (css) {
  const r = await send(ws, "Runtime.evaluate", {
    expression: `(() => { const s = document.createElement('style'); s.id='__p'; s.textContent = ${JSON.stringify(css)}; (document.head||document.documentElement).appendChild(s); return !!document.getElementById('__p'); })()`,
    returnByValue: true,
  }, sessionId);
  if (r.result.value !== true) console.error("注入失败");
}
await sleep(Math.max(0, waitSec * 1000 - 1200));

// canvas 几何 + 增长检测
const geo1 = await send(ws, "Runtime.evaluate", {
  expression: `(() => { const c = document.querySelector('#game canvas'); if (!c) return 'null'; const r = c.getBoundingClientRect(); return JSON.stringify({ attr: [c.width, c.height], rect: [r.x, r.y, r.width, r.height] }); })()`,
  returnByValue: true,
}, sessionId);
await sleep(1500);
const geo2 = await send(ws, "Runtime.evaluate", {
  expression: `(() => { const c = document.querySelector('#game canvas'); if (!c) return 'null'; const r = c.getBoundingClientRect(); return JSON.stringify({ attr: [c.width, c.height], rect: [r.x, r.y, r.width, r.height] }); })()`,
  returnByValue: true,
}, sessionId);

const g1 = JSON.parse(geo1.result.value);
const g2 = JSON.parse(geo2.result.value);
console.log("geo@t1:", JSON.stringify(g1));
console.log("geo@t2:", JSON.stringify(g2));
if (g1 && g2) {
  console.log("growing:", g2.attr[1] !== g1.attr[1] || g2.attr[0] !== g1.attr[0]);
}

// 裁剪截图：只截 canvas 可见部分
const clipW = Math.max(1, Math.min(1440, Math.round(g2.rect[2])));
const clipH = Math.max(1, Math.min(900 - Math.round(g2.rect[1]), Math.round(g2.rect[3])));
const shot = await send(ws, "Page.captureScreenshot", {
  format: "png",
  clip: { x: g2.rect[0], y: g2.rect[1], width: clipW, height: clipH, scale: 1 },
}, sessionId);
await fs.writeFile(outPng, Buffer.from(shot.data, "base64"));
console.log(`saved ${outPng} (${clipW}x${clipH})`);

// 在页面里解码这张截图并统计
const analysis = await send(ws, "Runtime.evaluate", {
  expression: `new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const x = c.getContext('2d');
      x.drawImage(img, 0, 0);
      const d = x.getImageData(0, 0, c.width, c.height).data;
      let nonBlack = 0, total = 0, maxV = 0;
      const colors = new Map();
      for (let i = 0; i < d.length; i += 4) {
        const v = d[i] + d[i+1] + d[i+2];
        total++;
        if (v > 24) nonBlack++;
        if (v > maxV) maxV = v;
        const key = ((d[i] >> 5) << 6) | ((d[i+1] >> 5) << 3) | (d[i+2] >> 5);
        colors.set(key, (colors.get(key) || 0) + 1);
      }
      resolve(JSON.stringify({ w: c.width, h: c.height, total, nonBlack, pct: +(nonBlack/total*100).toFixed(1), maxV, distinctColorBuckets: colors.size }));
    };
    img.onerror = () => resolve(JSON.stringify({ err: 'img load' }));
    img.src = 'data:image/png;base64,' + ${JSON.stringify(shot.data)};
  })`, awaitPromise: true, returnByValue: true,
}, sessionId);
console.log("analysis:", analysis.result.value);

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
