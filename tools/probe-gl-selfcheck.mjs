#!/usr/bin/env node
/**
 * 自检：用纯 WebGL 画一个红三角，读回像素，判断当前 chromium 的 GL 后端是否真的能出画面。
 * 用法：node tools/probe-gl-selfcheck.mjs [extraChromeArgs...]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const extra = process.argv.slice(2);
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9500 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "glcheck-"));

const args = [
  "--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
  `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`,
  "--window-size=800,600", ...extra, "about:blank",
];
const chrome = spawn(CHROME, args, { stdio: "ignore" });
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
    setTimeout(() => { if (pending.delete(msgId)) reject(new Error(`timeout ${method}`)); }, 20000);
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

const html = `<!doctype html><html><body style="margin:0"><canvas id="c" width="200" height="200"></canvas>
<script>
const cv = document.getElementById('c');
const gl = cv.getContext('webgl2', { preserveDrawingBuffer: true }) || cv.getContext('webgl', { preserveDrawingBuffer: true });
window.__r = {};
if (!gl) { window.__r.err = 'no gl'; } else {
  window.__r.vendor = gl.getParameter(gl.VENDOR);
  window.__r.renderer = gl.getParameter(gl.RENDERER);
  window.__r.version = gl.getParameter(gl.VERSION);
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, 'attribute vec2 p; void main(){ gl_Position = vec4(p,0.0,1.0); }');
  gl.compileShader(vs);
  const fs2 = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs2, 'precision mediump float; void main(){ gl_FragColor = vec4(1.0,0.0,0.0,1.0); }');
  gl.compileShader(fs2);
  const pr = gl.createProgram();
  gl.attachShader(pr, vs); gl.attachShader(pr, fs2); gl.linkProgram(pr);
  window.__r.link = gl.getProgramParameter(pr, gl.LINK_STATUS);
  window.__r.log = gl.getProgramInfoLog(pr);
  gl.useProgram(pr);
  const b = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, b);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, 0,1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(pr, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  gl.viewport(0,0,200,200);
  gl.clearColor(0,0,1,1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const px = new Uint8Array(4);
  gl.readPixels(100, 40, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  window.__r.center = Array.from(px);
  gl.readPixels(2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  window.__r.corner = Array.from(px);
  const t = document.createElement('canvas'); t.width=200; t.height=200;
  const x = t.getContext('2d'); x.drawImage(cv,0,0);
  const d = x.getImageData(0,0,200,200).data;
  let n=0; for(let i=0;i<d.length;i+=4) if(d[i]>200 && d[i+1]<60) n++;
  window.__r.redPixels = n;
  window.__r.done = true;
}
</script></body></html>`;

await send(ws, "Page.enable", {}, sessionId);
await send(ws, "Page.navigate", { url: "data:text/html;charset=utf-8," + encodeURIComponent(html) }, sessionId);
await sleep(2500);
const res = await send(ws, "Runtime.evaluate", { expression: "JSON.stringify(window.__r || {pending:true})", returnByValue: true }, sessionId);
console.log("args:", extra.join(" ") || "(none)");
console.log(res.result.value);

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
