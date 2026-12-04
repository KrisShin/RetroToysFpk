#!/usr/bin/env node
/**
 * 端到端冒烟测试：用本机 chromium 无头模式打开播放页，检查 EmulatorJS 是否真的启动。
 *
 * 用法：node tools/e2e-test.mjs <url> [截图输出路径] [等待秒数]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2] || "http://127.0.0.1:3123/play.html?id=test";
const shotPath = process.argv[3] || path.join(process.cwd(), "devdata", "screenshot.png");
const waitSec = Number(process.argv[4] || 12);

const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9222 + Math.floor(Math.random() * 200);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "rs-chrome-"));

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--mute-audio",
    "--autoplay-policy=no-user-gesture-required",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--window-size=1280,800",
    "about:blank",
  ],
  { stdio: ["ignore", "pipe", "pipe"] }
);

chrome.stderr.on("data", (d) => {
  const s = d.toString();
  if (process.env.DEBUG_CHROME) process.stderr.write(s);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      const j = await res.json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error("chromium devtools not reachable");
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        const fn = this.handlers.get(msg.method);
        if (fn) fn(msg.params);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`timeout: ${method}`));
        }
      }, 60000);
    });
  }
  on(method, fn) {
    this.handlers.set(method, fn);
  }
}

const wsUrl = await getWsUrl();
const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => {
  ws.addEventListener("open", res);
  ws.addEventListener("error", rej);
});
const cdp = new CDP(ws);

const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });

const logs = [];
cdp.on("Runtime.consoleAPICalled", (p) => {
  const text = (p.args || []).map((a) => a.value ?? a.description ?? a.type).join(" ");
  logs.push(`[${p.type}] ${text}`);
});
cdp.on("Runtime.exceptionThrown", (p) => {
  logs.push(`[exception] ${p.exceptionDetails?.exception?.description || p.exceptionDetails?.text}`);
});
cdp.on("Log.entryAdded", (p) => {
  logs.push(`[log:${p.entry.level}] ${p.entry.text}`);
});
cdp.on("Network.responseReceived", (p) => {
  if (p.response.status >= 400) logs.push(`[http ${p.response.status}] ${p.response.url}`);
});

await cdp.send("Runtime.enable", {}, sessionId);
await cdp.send("Log.enable", {}, sessionId);
await cdp.send("Network.enable", {}, sessionId);
await cdp.send("Page.enable", {}, sessionId);
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);

await cdp.send("Page.navigate", { url }, sessionId);
await sleep(waitSec * 1000);

async function evaluate(expr) {
  const r = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
  if (r.exceptionDetails) return { error: r.exceptionDetails.text };
  return r.result.value;
}

const report = await evaluate(`(() => {
  const e = window.EJS_emulator;
  const out = {
    hasEmulator: !!e,
    canvasCount: document.querySelectorAll('canvas').length,
    videoSize: (() => { const c = document.querySelector('#game canvas'); return c ? [c.width, c.height] : null; })(),
    started: !!(e && e.started),
    core: e && e.getCore ? e.getCore() : null,
    system: e && e.config ? e.config.system : null,
    dataPath: e && e.config ? e.config.dataPath : null,
    gameUrl: e && e.config ? e.config.gameUrl : null,
    menuOpen: !!(e && e.menu && e.menu.menuOpen),
    textElem: e && e.textElem ? e.textElem.innerText : null,
    stageMsg: (document.getElementById('stage-msg')||{}).textContent || null,
    title: document.title,
    gameName: (document.getElementById('game-name')||{}).textContent,
    frame: (() => {
      const c = document.querySelector('#game canvas');
      if (!c) return null;
      try {
        const g = c.getContext('webgl2') || c.getContext('webgl');
        if (g) { const px = new Uint8Array(4); g.readPixels(0,0,1,1,g.RGBA,g.UNSIGNED_BYTE,px); return Array.from(px); }
      } catch (err) { return 'err:' + err.message; }
      return 'no-gl-context';
    })(),
  };
  return out;
})()`);

const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
await fs.mkdir(path.dirname(shotPath), { recursive: true });
await fs.writeFile(shotPath, Buffer.from(shot.data, "base64"));

console.log(JSON.stringify({ report, logs }, null, 2));

await cdp.send("Target.closeTarget", { targetId });
ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
