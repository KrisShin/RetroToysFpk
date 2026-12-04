#!/usr/bin/env node
/**
 * 极简截图：无头 chromium 打开 URL，等 N 秒后截图，并报告 CSS/JS 是否加载成功。
 * 用法：node tools/shot.mjs <url> <输出png> [等待秒数]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const out = process.argv[3] || "shot.png";
const waitSec = Number(process.argv[4] || 4);
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9300 + Math.floor(Math.random() * 400);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "shot-"));

const chrome = spawn(CHROME, [
  "--headless=new",
  "--no-sandbox",
  "--disable-gpu",
  "--disable-dev-shm-usage",
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDataDir}`,
  "--window-size=1440,900",
  "about:blank",
], { stdio: "ignore" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      const j = await res.json();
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
    setTimeout(() => {
      if (pending.has(msgId)) {
        pending.delete(msgId);
        reject(new Error(`timeout ${method}`));
      }
    }, 20000);
  });
}

const wsUrl = await getWsUrl();
const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener("open", r));

ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  } else if (msg.method) {
    events.push(msg);
  }
});

const { targetId } = await send(ws, "Target.createTarget", { url: "about:blank" });
const { sessionId } = await send(ws, "Target.attachToTarget", { targetId, flatten: true });

await send(ws, "Network.enable", {}, sessionId);
await send(ws, "Page.enable", {}, sessionId);
await send(ws, "Runtime.enable", {}, sessionId);
await send(ws, "Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);

await send(ws, "Page.navigate", { url }, sessionId);
await sleep(waitSec * 1000);

const resources = events
  .filter((e) => e.method === "Network.responseReceived")
  .map((e) => ({ url: e.params.response.url, status: e.params.response.status, type: e.params.type }))
  .filter((r) => !r.url.startsWith("data:"));

const failed = resources.filter((r) => r.status >= 400);

const evalRes = await send(ws, "Runtime.evaluate", {
  expression: `JSON.stringify({
    title: document.title,
    bodyBg: getComputedStyle(document.body).backgroundColor,
    gridCount: document.querySelectorAll('#grid .card').length,
    sysCount: document.querySelectorAll('#systems a, #systems button').length,
    hasStyle: [...document.styleSheets].some(s => (s.href||'').includes('style.css')),
    styleRules: [...document.styleSheets].map(s => { try { return s.cssRules.length } catch { return -1 } }),
    subtitle: (document.getElementById('subtitle')||{}).textContent,
    text: document.body.innerText.slice(0, 300)
  })`,
  returnByValue: true,
}, sessionId);

const shot = await send(ws, "Page.captureScreenshot", { format: "png" }, sessionId);
await fs.writeFile(out, Buffer.from(shot.data, "base64"));

console.log(JSON.stringify({
  url,
  failed,
  resourceCount: resources.length,
  page: JSON.parse(evalRes.result.value),
}, null, 2));

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
