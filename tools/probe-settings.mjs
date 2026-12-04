#!/usr/bin/env node
/**
 * 打开 EmulatorJS 设置菜单，抓取所有可见文案并截图，用来验证汉化。
 * 用法：node tools/probe-settings.mjs <url> <out.png> [waitSec]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const outPng = process.argv[3] || ".tmpcheck/settings.png";
const waitSec = Number(process.argv[4] || 16);
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9100 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probeset-"));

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

const evaluate = async (S, expr) => {
  const r = await send(ws, "Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, S);
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
};

try {
  const { targetId } = await send(ws, "Target.createTarget", { url: "about:blank" });
  const { sessionId: S } = await send(ws, "Target.attachToTarget", { targetId, flatten: true });
  await send(ws, "Runtime.enable", {}, S);
  await send(ws, "Page.enable", {}, S);
  await send(ws, "Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, S);
  await send(ws, "Page.navigate", { url }, S);
  await sleep(waitSec * 1000);

  // 打开设置菜单根层
  const opened = await evaluate(S, `(() => {
    const e = window.EJS_emulator;
    if (!e) return { ok: false, why: "no EJS_emulator" };
    if (!e.settingsMenu) return { ok: false, why: "no settingsMenu" };
    e.settingsMenuOpen = true;
    e.settingsMenu.style.display = "";
    // 底部菜单栏默认会自动隐藏，设置面板挂在它里面，必须先把菜单栏露出来
    e.elements.menu.classList.remove("ejs_menu_bar_hidden");
    e.menu.open(true);
    return { ok: true, started: e.started, missing: (e.missingLang || []).slice(0, 30) };
  })()`);
  await sleep(700);

  // 根层所有条目（分区标题 + 展开后子项）
  const groups = await evaluate(S, `(() => {
    const menu = window.EJS_emulator.settingsMenu;
    const out = [];
    menu.querySelectorAll(".ejs_settings_main_bar").forEach(el => {
      const t = (el.innerText || "").trim().replace(/\\n/g, " | ");
      if (t) out.push(t);
    });
    return out;
  })()`);

  const shot = await send(ws, "Page.captureScreenshot", { format: "png" }, S);
  await fs.mkdir(path.dirname(outPng), { recursive: true });
  await fs.writeFile(outPng, Buffer.from(shot.data, "base64"));

  console.log(JSON.stringify({ url, out: outPng, opened, groups }, null, 2));
} finally {
  chrome.kill("SIGKILL");
  await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}
