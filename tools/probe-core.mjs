#!/usr/bin/env node
/**
 * 直接读 RetroArch 核心帧缓冲（不经过 WebGL 合成），判断游戏画面本身是否正常。
 * 用法：node tools/probe-core.mjs <url> <out.png> [waitSec] [cssOverride]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const outPng = process.argv[3] || ".tmpcheck/core.png";
const waitSec = Number(process.argv[4] || 16);
const css = process.argv[5] || "";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9000 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probecore-"));

const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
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
    setTimeout(() => { if (pending.delete(msgId)) reject(new Error(`timeout ${method}`)); }, 90000);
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
  await send(ws, "Runtime.evaluate", {
    expression: `(() => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; (document.head||document.documentElement).appendChild(s); })()`,
    returnByValue: true,
  }, sessionId);
}
await sleep(Math.max(0, waitSec * 1000 - 1200));

const res = await send(ws, "Runtime.evaluate", {
  expression: `new Promise((resolve) => {
    const e = window.EJS_emulator;
    if (!e || !e.gameManager) return resolve(JSON.stringify({ err: 'no gameManager' }));
    const gm = e.gameManager;
    let raw;
    try { raw = gm.screenshot(); } catch (err) { return resolve(JSON.stringify({ err: String(err) })); }
    if (!raw || typeof raw.then !== 'function') return resolve(JSON.stringify({ err: 'screenshot not promise', type: typeof raw }));
    raw.then((bytes) => {
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      let bin = '';
      for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
      resolve(JSON.stringify({ len: u8.length, b64: btoa(bin) }));
    }).catch((err) => resolve(JSON.stringify({ err: String(err) })));
    setTimeout(() => resolve(JSON.stringify({ err: 'timeout' })), 60000);
  })`, awaitPromise: true, returnByValue: true,
}, sessionId);

const r = JSON.parse(res.result.value);
if (r.b64) {
  const buf = Buffer.from(r.b64, "base64");
  await fs.writeFile(outPng, buf);
  console.log(`core framebuffer saved: ${outPng} (${buf.length} bytes)`);
  // PNG 头解析宽高
  if (buf.length > 24 && buf.toString("ascii", 1, 4) === "PNG") {
    console.log("png size:", buf.readUInt32BE(16), "x", buf.readUInt32BE(20));
  }
} else {
  console.log("core framebuffer failed:", JSON.stringify(r));
}

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
