#!/usr/bin/env node
/**
 * 取模拟器真实帧缓冲（走 gameManager.screenshot()，即 retroarch readPixels），
 * 判断游戏到底有没有在出画面，绕开 WebGL 合成层。
 * 用法：node tools/probe-fb.mjs <url> <out.png> [waitSec] [cssOverride]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const outPng = process.argv[3] || ".tmpcheck/fb.png";
const waitSec = Number(process.argv[4] || 16);
const css = process.argv[5] || "";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9400 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probefb-"));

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
  await send(ws, "Runtime.evaluate", {
    expression: `(() => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; (document.head||document.documentElement).appendChild(s); })()`,
    returnByValue: true,
  }, sessionId);
}
await sleep(Math.max(0, waitSec * 1000 - 1200));

// 1) 元信息
const meta = await send(ws, "Runtime.evaluate", {
  expression: `(() => {
    const e = window.EJS_emulator;
    if (!e) return JSON.stringify({ noEmulator: true });
    const gm = e.gameManager;
    const dims = {};
    try { dims.width = gm.getVideoDimensions('width'); } catch(err) {}
    try { dims.height = gm.getVideoDimensions('height'); } catch(err) {}
    try { dims.aspect = gm.getVideoDimensions('aspect'); } catch(err) {}
    const cv = document.querySelector('#game canvas');
    return JSON.stringify({
      dims,
      canvasAttr: cv ? [cv.width, cv.height] : null,
      canvasRect: cv ? cv.getBoundingClientRect().toJSON() : null,
      started: e.started, paused: e.paused,
      core: e.config && e.config.system,
      shader: e.shaders && e.shaders.length,
    });
  })()`, returnByValue: true,
}, sessionId);
console.log("meta:", meta.result.value);

// 2) 真实帧缓冲
const shot = await send(ws, "Runtime.evaluate", {
  expression: `new Promise((resolve) => {
    const e = window.EJS_emulator;
    if (!e || !e.gameManager) return resolve(JSON.stringify({ err: 'no gameManager' }));
    e.screenshot((blob, fmt) => {
      const fr = new FileReader();
      fr.onload = () => resolve(JSON.stringify({ fmt, dataUrl: fr.result }));
      fr.onerror = () => resolve(JSON.stringify({ err: 'filereader' }));
      fr.readAsDataURL(blob);
    }, 'retroarch', 'png');
    setTimeout(() => resolve(JSON.stringify({ err: 'timeout' })), 12000);
  })`, awaitPromise: true, returnByValue: true,
}, sessionId);

const raw = JSON.parse(shot.result.value);
if (raw.dataUrl) {
  const b64 = raw.dataUrl.split(",")[1];
  await fs.writeFile(outPng, Buffer.from(b64, "base64"));
  console.log(`framebuffer saved: ${outPng} (${raw.fmt})`);
} else {
  console.log("framebuffer failed:", JSON.stringify(raw));
}

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
