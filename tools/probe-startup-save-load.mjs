#!/usr/bin/env node
/**
 * 验证「有存档时启动游戏，选择加载存档能真正生效」。
 *
 * 流程：开始游戏 → 等核心跑起来 → 模拟按 Start 进入游戏菜单 → 顶栏存档
 * → 刷新页面 → 选择「加载并继续」→ 开始游戏 → 比较当前核心状态与 NAS 上
 * 保存的状态字节是否一致。
 *
 * 用法：node work/probe-startup-load.mjs <gameId> [baseUrl]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const gameId = process.argv[2];
const base = process.argv[3] || "http://127.0.0.1:3001";
if (!gameId) {
  console.error("usage: node work/probe-startup-load.mjs <gameId> [baseUrl]");
  process.exit(2);
}

const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const VIEW_W = 390;
const VIEW_H = 844;
const url = `${base}/play.html?id=${gameId}`;
const port = 9800 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probe-startup-load-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
  "--disable-dev-shm-usage", "--mute-audio", "--autoplay-policy=no-user-gesture-required",
  "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--remote-debugging-port=" + port,
  "--user-data-dir=" + userDataDir,
  "--window-size=" + VIEW_W + "," + VIEW_H,
  "about:blank",
], { stdio: "ignore" });

let id = 0;
const pending = new Map();
async function getWsUrl() {
  for (let i = 0; i < 100; i++) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(150);
  }
  throw new Error("chrome 未就绪");
}
const ws = new WebSocket(await getWsUrl());
await new Promise((r) => ws.addEventListener("open", r));
const logs = [];
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    return;
  }
  if (m.method === "Runtime.consoleAPICalled") {
    logs.push((m.params.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
  } else if (m.method === "Runtime.exceptionThrown") {
    logs.push("EXCEPTION " + (m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || ""));
  }
});
const send = (method, params = {}, sessionId) => {
  const msgId = ++id;
  ws.send(JSON.stringify({ id: msgId, method, params, sessionId }));
  return new Promise((resolve, reject) => {
    pending.set(msgId, { resolve, reject });
    setTimeout(() => { if (pending.delete(msgId)) reject(new Error("timeout " + method)); }, 40000);
  });
};
const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId: S } = await send("Target.attachToTarget", { targetId, flatten: true });
await send("Runtime.enable", {}, S);
await send("Page.enable", {}, S);
await send("Emulation.setDeviceMetricsOverride", {
  width: VIEW_W, height: VIEW_H, deviceScaleFactor: 2, mobile: true,
  screenOrientation: { type: "portraitPrimary", angle: 0 },
}, S);
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, S);

const evaluate = async (expr) => {
  const r = await send("Runtime.evaluate", {
    expression: expr, returnByValue: true, awaitPromise: true, userGesture: true,
  }, S);
  if (r.exceptionDetails) {
    return { __error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  }
  return r.result.value;
};
const waitFor = async (expr, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await evaluate(expr);
    if (v) return v;
    await sleep(200);
  }
  return false;
};
const tap = async (sel) => {
  const r = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x + b.width/2, y: b.y + b.height/2 }; })()`);
  if (!r || r.__error) return false;
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: r.x, y: r.y }] }, S);
  await sleep(80);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, S);
  return true;
};
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

async function bootAndStart(firstRun) {
  await send("Page.navigate", { url }, S);
  await sleep(1200);
  if (firstRun) {
    // 清掉残留的存档询问（如有）
    const hasPrompt = await waitFor(`!!document.querySelector("#save-prompt")`, 3000);
    if (hasPrompt) await evaluate(`document.querySelector("#save-prompt .btn:not(.primary)")?.click()`);
  } else {
    const prompt = await waitFor(`!!document.querySelector("#save-prompt")`, 15000);
    check("刷新后出现存档询问", !!prompt);
    if (prompt) await evaluate(`document.querySelector("#save-prompt .btn.primary")?.click()`);
  }
  await waitFor(`!!document.querySelector(".ejs_start_button")`, 30000);
  await tap(".ejs_start_button");
  const started = await waitFor(`!!(window.EJS_emulator && window.EJS_emulator.started)`, 30000);
  check(`第${firstRun ? "一" : "二"}次开始游戏`, !!started);
}

try {
  // 清掉旧存档，保证第一次没有询问
  await fetch(`${base}/api/games/${gameId}/save/1`, { method: "DELETE" });
  await fetch(`${base}/api/games/${gameId}/save/quick`, { method: "DELETE" });

  await bootAndStart(true);
  const framesReady = await waitFor(`(() => { try { return window.EJS_emulator.gameManager.getFrameNum() > 120; } catch(e) { return false; } })()`, 30000);
  const frames1 = await evaluate(`(() => { try { return window.EJS_emulator.gameManager.getFrameNum(); } catch(e) { return -1; } })()`);
  check("核心开始出帧", !!framesReady, `frames=${frames1}`);

  // 模拟按 Start（libretro START = 3），离开标题画面
  await evaluate(`(() => { const gm = window.EJS_emulator.gameManager; gm.simulateInput(0, 3, 1); setTimeout(() => gm.simulateInput(0, 3, 0), 120); return true; })()`);
  await sleep(2500);

  // 顶栏「存档」→ 存档位 1
  await evaluate(`document.querySelector("#save-state").click()`);
  let saved = false;
  for (let i = 0; i < 40; i++) {
    const j = await (await fetch(`${base}/api/games/${gameId}/saves`)).json();
    if (j.states && j.states.some((s) => s.slot === "1")) { saved = true; break; }
    await sleep(250);
  }
  check("顶栏存档写入 NAS", saved);

  const savedBuf = Buffer.from(await (await fetch(`${base}/api/games/${gameId}/state/1`)).arrayBuffer());
  const stateAtSave = await evaluate(`(() => { const gm = window.EJS_emulator.gameManager; const s = gm.getState(); return { len: s.length, sample: Array.from(s.slice(0, 64)) }; })()`);
  check("存档前后状态可序列化", stateAtSave && stateAtSave.len > 0, `len=${stateAtSave && stateAtSave.len} file=${savedBuf.length}`);

  // 刷新，走「加载并继续」
  await bootAndStart(false);
  const toastOk = await waitFor(`document.querySelector("#toast") && document.querySelector("#toast").textContent.includes("已加载存档")`, 20000);
  check("提示已加载存档", !!toastOk);
  await sleep(400);

  const cmp = await evaluate(`(async () => {
    try {
      const gm = window.EJS_emulator.gameManager;
      const cur = gm.getState();
      const b = document.querySelector("base[href]");
      let apiBase = "";
      if (b) { try { apiBase = new URL(b.getAttribute("href"), location.href).pathname.replace(/\\/+$/, ""); } catch (e) {} }
      const res = await fetch(apiBase + ${JSON.stringify(`/api/games/${gameId}/state/1`)});
      const saved = new Uint8Array(await res.arrayBuffer());
      const n = Math.min(cur.length, saved.length);
      let diff = 0;
      for (let i = 0; i < n; i++) if (cur[i] !== saved[i]) diff++;
      return { cur: cur.length, saved: saved.length, diff, ratio: n ? +(diff / n).toFixed(4) : 1, frames: gm.getFrameNum() };
    } catch (e) { return { error: String(e) }; }
  })()`);
  const loaded = cmp && !cmp.error && cmp.cur === cmp.saved && cmp.ratio < 0.02;
  check("加载后核心状态与存档一致", loaded, JSON.stringify(cmp));

  // SRAM：启动前预写入路径是否可用（getSaveFilePath 是否指向 /data/saves）
  const sramPath = await evaluate(`(() => { try { return window.EJS_emulator.gameManager.getSaveFilePath(); } catch(e) { return "err:" + e.message; } })()`);
  check("SRAM 文件路径可用", typeof sramPath === "string" && sramPath.startsWith("/data/saves"), sramPath);
} catch (e) {
  check("探测流程", false, String(e));
  if (logs.length) console.error(logs.slice(-20).join("\n"));
} finally {
  try { ws.close(); } catch {}
  try { chrome.kill(); } catch {}
  await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}
