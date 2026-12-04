#!/usr/bin/env node
/**
 * 追踪是谁在给 canvas.width / canvas.height 赋值（打印调用栈）。
 * 用法：node tools/probe-stack.mjs <url> [waitSec]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const waitSec = Number(process.argv[3] || 15);
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9600 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probestk-"));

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

const inject = `(() => {
  window.__traces = [];
  for (const prop of ['width', 'height']) {
    const d = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, prop);
    Object.defineProperty(HTMLCanvasElement.prototype, prop, {
      get() { return d.get.call(this); },
      set(v) {
        try {
          const el = this;
          if (el.classList && el.classList.contains('ejs_canvas')) {
            const st = (new Error()).stack.split('\\n').slice(1, 9).join('\\n');
            window.__traces.push({ prop, value: v, stack: st });
          }
        } catch (e) {}
        return d.set.call(this, v);
      },
      configurable: true,
    });
  }
})();`;
await send(ws, "Page.addScriptToEvaluateOnNewDocument", { source: inject }, sessionId);

await send(ws, "Page.navigate", { url }, sessionId);
await sleep(waitSec * 1000);

const r = await send(ws, "Runtime.evaluate", {
  expression: `JSON.stringify({ traces: window.__traces || [], canvas: (() => { const c = document.querySelector('#game canvas'); return c ? { attr: [c.width, c.height], rect: c.getBoundingClientRect().toJSON() } : null; })() })`,
  returnByValue: true,
}, sessionId);

const data = JSON.parse(r.result.value);
console.log("canvas:", JSON.stringify(data.canvas));
console.log("traces:", data.traces.length);
for (const t of data.traces) {
  console.log(`\n--- canvas.${t.prop} = ${t.value}`);
  console.log(t.stack);
}

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
