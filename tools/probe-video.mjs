#!/usr/bin/env node
/**
 * 深度探测：视频尺寸、core 是否在出帧、canvas 各区域像素分布。
 * 用法：node tools/probe-video.mjs <url> [waitSec] [css]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const waitSec = Number(process.argv[3] || 16);
const css = process.argv[4] || "";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9300 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probevid-"));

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

const patch = `(() => {
  const orig = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type && String(type).startsWith('webgl')) attrs = Object.assign({}, attrs || {}, { preserveDrawingBuffer: true });
    return orig.call(this, type, attrs);
  };
  window.__frames = 0;
  window.__sizes = new Set();
})();`;
await send(ws, "Page.addScriptToEvaluateOnNewDocument", { source: patch }, sessionId);

await send(ws, "Page.navigate", { url }, sessionId);
await sleep(1200);
if (css) {
  await send(ws, "Runtime.evaluate", {
    expression: `(() => { const s = document.createElement('style'); s.id='__probe_css'; s.textContent = ${JSON.stringify(css)}; (document.head||document.documentElement).appendChild(s); return !!document.getElementById('__probe_css'); })()`,
    returnByValue: true,
  }, sessionId);
}
await sleep(Math.max(0, waitSec * 1000 - 1200));

const res = await send(ws, "Runtime.evaluate", {
  expression: `(() => {
    const e = window.EJS_emulator, gm = e && e.gameManager;
    const out = {};
    if (gm) {
      try { out.w = gm.getVideoDimensions('width'); } catch(x){ out.wErr=String(x); }
      try { out.h = gm.getVideoDimensions('height'); } catch(x){ out.hErr=String(x); }
      try { out.aspect = gm.getVideoDimensions('aspect'); } catch(x){ out.aErr=String(x); }
      out.gmMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(gm)).filter(n=>/video|frame|dim|screen|refresh|canvas/i.test(n));
    }
    const cv = document.querySelector('#game canvas');
    if (cv) {
      out.cvAttr = [cv.width, cv.height];
      const t = document.createElement('canvas'); t.width=cv.width; t.height=cv.height;
      const x = t.getContext('2d'); x.drawImage(cv,0,0);
      const d = x.getImageData(0,0,t.width,t.height).data;
      // 分三段采样：顶部 / 中部 / 底部
      const seg = (y0,y1) => { let n=0,mx=0; const st=Math.max(1,Math.floor(t.width*t.height/20000));
        for(let i=(y0*t.width)*4;i<(y1*t.width)*4;i+=4*st){const v=d[i]+d[i+1]+d[i+2]; if(v>24)n++; if(v>mx)mx=v;}
        return {n,mx}; };
      out.top = seg(0, 0.2); out.mid = seg(0.4,0.6); out.bot = seg(0.8,1.0);
      // 颜色直方图 top5
      const cnt = new Map();
      for(let i=0;i<d.length;i+=4*97){const k=(d[i]>>4)+'-'+(d[i+1]>>4)+'-'+(d[i+2]>>4); cnt.set(k,(cnt.get(k)||0)+1);}
      out.topColors = [...cnt.entries()].sort((a,b)=>b[1]-a[1]).slice(0,5);
    }
    out.paused = e && e.paused;
    out.volume = e && e.volume;
    return JSON.stringify(out);
  })()`, returnByValue: true,
}, sessionId);

console.log(res.result.value);

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
