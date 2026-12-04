#!/usr/bin/env node
/**
 * 收集页面 console / 异常 / WebGL 错误，并检查核心是否真的在出帧。
 * 用法：node tools/probe-log.mjs <url> [waitSec] [css]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const waitSec = Number(process.argv[3] || 16);
const css = process.argv[4] || "";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9200 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probelog-"));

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
const events = [];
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
    return;
  }
  if (m.method === "Runtime.consoleAPICalled") {
    const txt = (m.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ");
    events.push({ t: "console." + m.params.type, txt: String(txt).slice(0, 300) });
  } else if (m.method === "Runtime.exceptionThrown") {
    const d = m.params.exceptionDetails;
    events.push({ t: "exception", txt: (d.exception?.description || d.text || "").slice(0, 400) });
  } else if (m.method === "Log.entryAdded") {
    events.push({ t: "log." + m.params.entry.level, txt: String(m.params.entry.text).slice(0, 300) });
  }
});

const { targetId } = await send(ws, "Target.createTarget", { url: "about:blank" });
const { sessionId } = await send(ws, "Target.attachToTarget", { targetId, flatten: true });
await send(ws, "Runtime.enable", {}, sessionId);
await send(ws, "Log.enable", {}, sessionId);
await send(ws, "Page.enable", {}, sessionId);
await send(ws, "Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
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
    const e = window.EJS_emulator;
    const out = { hasEjs: !!e };
    if (e) {
      out.paused = e.paused; out.started = e.started;
      out.videoRotation = e.videoRotation;
      out.hasGM = !!e.gameManager;
      try { out.videoDimensions = e.gameManager?.getVideoDimensions?.(); } catch (x) { out.vdErr = String(x); }
      try { out.modules = Object.keys(e.gameManager || {}).filter(k => /shader|video|gl|canvas/i.test(k)); } catch {}
    }
    const cv = document.querySelector('#game canvas');
    if (cv) {
      out.cv = [cv.width, cv.height, cv.getBoundingClientRect().height];
      const gl = cv.getContext('webgl2') || cv.getContext('webgl');
      out.glErr = gl ? gl.getError() : 'noctx';
      out.glVendor = gl ? gl.getParameter(gl.VENDOR) : null;
    }
    out.bodyBg = getComputedStyle(document.body).backgroundColor;
    return JSON.stringify(out);
  })()`, returnByValue: true,
}, sessionId);

console.log("STATE:", res.result.value);
console.log("EVENTS:");
for (const e of events) console.log("  [" + e.t + "]", e.txt);

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
