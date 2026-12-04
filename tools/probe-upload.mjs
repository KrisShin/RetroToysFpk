#!/usr/bin/env node
/**
 * 统计 core 是否在向 WebGL 上传帧（texSubImage2D/texImage2D 调用次数），
 * 并追踪 getFrameNum 是否递增、EJS 用的是哪个 canvas。
 * 用法：node tools/probe-upload.mjs <url> [waitSec] [css]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const waitSec = Number(process.argv[3] || 16);
const css = process.argv[4] || "";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9600 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probeup-"));

const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
  "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
  "--disable-backgrounding-occluded-windows", "--disable-features=CalculateNativeWinOcclusion",
  "--autoplay-policy=no-user-gesture-required",
  "--disable-dev-shm-usage", `--remote-debugging-port=${port}`,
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
  const hooked = new WeakSet();
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    if (type && String(type).startsWith('webgl')) attrs = Object.assign({}, attrs || {}, { preserveDrawingBuffer: true });
    const ctx = orig.call(this, type, attrs);
    if (ctx && !hooked.has(ctx) && String(type).startsWith('webgl')) {
      hooked.add(ctx);
      window.__stats = { texSub: 0, texImg: 0, draw: 0, clear: 0, viewport: [], lastUploadSize: null, sizes: new Set() };
      const S = window.__stats;
      const ts = ctx.texSubImage2D.bind(ctx);
      ctx.texSubImage2D = function (...a) { S.texSub++; try { S.lastUploadSize = [a[3], a[4]]; S.sizes.add(a[3]+'x'+a[4]); } catch(e){} return ts(...a); };
      const ti = ctx.texImage2D.bind(ctx);
      ctx.texImage2D = function (...a) { S.texImg++; return ti(...a); };
      const da = ctx.drawArrays.bind(ctx);
      ctx.drawArrays = function (...a) { S.draw++; return da(...a); };
      const cl = ctx.clear.bind(ctx);
      ctx.clear = function (...a) { S.clear++; return cl(...a); };
      const vp = ctx.viewport.bind(ctx);
      ctx.viewport = function (x,y,w,h) { const k=w+'x'+h; if(!S.viewport.includes(k)) S.viewport.push(k); return vp(x,y,w,h); };
      window.__glctx = ctx;
      window.__glcanvas = this;
    }
    return ctx;
  };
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

const snap = async () => JSON.parse((await send(ws, "Runtime.evaluate", {
  expression: `(() => {
    const e = window.EJS_emulator, gm = e && e.gameManager;
    const S = window.__stats || {};
    return JSON.stringify({
      frame: gm && gm.getFrameNum ? gm.getFrameNum() : null,
      texSub: S.texSub, texImg: S.texImg, draw: S.draw, clear: S.clear,
      sizes: S.sizes ? [...S.sizes] : [], viewport: S.viewport || [],
      ejsCanvasIsGl: !!(e && e.canvas === window.__glcanvas),
      ejsCanvasAttr: e && e.canvas ? [e.canvas.width, e.canvas.height] : null,
      glCanvasInDom: window.__glcanvas ? document.contains(window.__glcanvas) : null,
      glCanvasId: window.__glcanvas ? window.__glcanvas.id : null,
      domCanvasCount: document.querySelectorAll('canvas').length,
    });
  })()`, returnByValue: true,
}, sessionId)).result.value);

const s1 = await snap();
await sleep(3000);
const s2 = await snap();
console.log("t1:", JSON.stringify(s1));
console.log("t2:", JSON.stringify(s2));
console.log("frames advanced:", s1.frame, "->", s2.frame);

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
