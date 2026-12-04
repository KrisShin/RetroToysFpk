#!/usr/bin/env node
/**
 * 打印 #game 内部的 DOM 树（标签/类名/尺寸/computed 关键样式），用于定位布局撑高。
 * 用法：node tools/probe-dom.mjs <url> [waitSec]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const waitSec = Number(process.argv[3] || 15);
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9500 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probedom-"));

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
    setTimeout(() => { if (pending.delete(msgId)) reject(new Error(`timeout ${method}`)); }, 25000);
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
await sleep(waitSec * 1000);

const expr = `(() => {
  const lines = [];
  function walk(el, depth) {
    if (depth > 4 || !el) return;
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const bits = [
      ' '.repeat(depth * 2) + el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).join('.') : ''),
      '  box=' + Math.round(r.width) + 'x' + Math.round(r.height),
      'attr=' + (el.width !== undefined && el.tagName === 'CANVAS' ? el.width + 'x' + el.height : '-'),
      'disp=' + s.display,
      'pos=' + s.position,
      'h=' + s.height,
      'w=' + s.width,
      'ar=' + s.aspectRatio,
      'of=' + s.overflow,
      'grid=' + s.gridTemplateRows,
    ];
    lines.push(bits.join(' '));
    for (const c of el.children) walk(c, depth + 1);
  }
  const host = document.getElementById('game');
  if (host) walk(host, 0);
  const stage = document.querySelector('.play-stage');
  if (stage) { const r = stage.getBoundingClientRect(); lines.push('STAGE box=' + Math.round(r.width) + 'x' + Math.round(r.height) + ' h=' + getComputedStyle(stage).height + ' grid=' + getComputedStyle(stage).gridTemplateRows); }
  return lines.join('\\n');
})()`;

const r = await send(ws, "Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId);
console.log(r.result.value);

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
