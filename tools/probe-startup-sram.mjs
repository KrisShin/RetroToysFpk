#!/usr/bin/env node
/**
 * 验证「启动时 SRAM 存档在核心 callMain 之前写入」的路径。
 *
 * 流程：取出当前 SRAM 文件内容 → 改写少量字节后上传到 NAS → 刷新页面选
 * 「加载并继续」→ 开始游戏 → 核心一启动就读取 FS 里的 .srm，检查是否
 * 与我们上传的内容一致（说明预写入生效）。
 *
 * 用法：node work/probe-startup-sram.mjs <gameId> [baseUrl]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const gameId = process.argv[2];
const base = process.argv[3] || "http://127.0.0.1:3001";
if (!gameId) {
  console.error("usage: node work/probe-startup-sram.mjs <gameId> [baseUrl]");
  process.exit(2);
}

const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const url = `${base}/play.html?id=${gameId}`;
const port = 9900 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probe-startup-sram-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
  "--disable-dev-shm-usage", "--mute-audio", "--autoplay-policy=no-user-gesture-required",
  "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--remote-debugging-port=" + port,
  "--user-data-dir=" + userDataDir,
  "--window-size=390,844",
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
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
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
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, S);
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, S);

const evaluate = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true }, S);
  if (r.exceptionDetails) return { __error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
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
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

async function startGame(chooseLoad) {
  await send("Page.navigate", { url }, S);
  await sleep(1200);
  if (chooseLoad) {
    const prompt = await waitFor(`!!document.querySelector("#save-prompt")`, 15000);
    check("刷新后出现存档询问", !!prompt);
    if (prompt) await evaluate(`document.querySelector("#save-prompt .btn.primary")?.click()`);
  } else {
    await waitFor(`!!document.querySelector("#save-prompt")`, 2500);
    await evaluate(`document.querySelector("#save-prompt .btn:not(.primary)")?.click()`);
  }
  await waitFor(`!!document.querySelector(".ejs_start_button")`, 30000);
  await tap(".ejs_start_button");
  return waitFor(`!!(window.EJS_emulator && window.EJS_emulator.started)`, 30000);
}

try {
  // 1. 先正常启动一次，拿到真实 SRAM 大小
  await fetch(`${base}/api/games/${gameId}/save/auto`, { method: "DELETE" });
  check("第一次启动", !!(await startGame(false)));
  await waitFor(`(() => { try { return window.EJS_emulator.gameManager.getFrameNum() > 60; } catch(e) { return false; } })()`, 20000);
  const sramInfo = await evaluate(`(() => {
    try {
      const gm = window.EJS_emulator.gameManager;
      const data = gm.getSaveFile();
      return { len: data ? data.length : 0, path: gm.getSaveFilePath() };
    } catch(e) { return { error: String(e) }; }
  })()`);
  check("能读取 SRAM 文件", sramInfo && sramInfo.len > 0, JSON.stringify(sramInfo));

  // 2. 构造带明显标记的 SRAM 并上传到 NAS
  const marked = Buffer.alloc(sramInfo.len, 0xa5);
  Buffer.from("RT-SRAM-PROBE").copy(marked, 0);
  const post = await fetch(`${base}/api/games/${gameId}/save/auto`, { method: "POST", body: marked });
  check("上传测试 SRAM 到 NAS", post.ok, `size=${marked.length}`);

  // 3. 刷新并选择加载
  check("第二次启动并选择加载", !!(await startGame(true)));
  const toastOk = await waitFor(`document.querySelector("#toast") && document.querySelector("#toast").textContent.includes("已加载存档")`, 20000);
  check("提示已加载存档", !!toastOk);

  // 4. 核心启动后 FS 里的 .srm 应该是我们上传的标记内容
  const fsCheck = await evaluate(`(() => {
    try {
      const gm = window.EJS_emulator.gameManager;
      const p = gm.getSaveFilePath();
      const data = gm.FS.readFile(p);
      let diff = 0;
      const marker = Array.from("RT-SRAM-PROBE").map((c) => c.charCodeAt(0));
      for (let i = 0; i < 13; i++) if (data[i] !== marker[i]) diff++;
      let a5 = 0, total = 0;
      for (let i = 64; i < Math.min(data.length, 4096); i++) { total++; if (data[i] === 0xa5) a5++; }
      return { len: data.length, markerDiff: diff, sample: Array.from(data.slice(0, 13)), a5Ratio: total ? +(a5 / total).toFixed(3) : 0, frames: gm.getFrameNum() };
    } catch(e) { return { error: String(e) }; }
  })()`);
  check("核心启动前已写入 NAS SRAM", fsCheck && !fsCheck.error && fsCheck.markerDiff === 0 && fsCheck.a5Ratio > 0.9, JSON.stringify(fsCheck));

  // 清理测试 SRAM，避免污染后续游玩
  await fetch(`${base}/api/games/${gameId}/save/auto`, { method: "DELETE" });
} catch (e) {
  check("探测流程", false, String(e));
} finally {
  try { ws.close(); } catch {}
  try { chrome.kill(); } catch {}
  await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}
