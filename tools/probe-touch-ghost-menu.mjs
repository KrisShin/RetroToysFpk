#!/usr/bin/env node
/**
 * 回归探针：复现「触摸后浏览器/WebView 补发的兼容鼠标事件误开 EJS 菜单」。
 *
 * 之前的探针只发 Input.dispatchTouchEvent，Chromium 在 canvas 上不会补发
 * 兼容鼠标事件（touchstart 被核心 preventDefault 了），所以怎么跑都是绿的。
 * 真机上 WebView 会在拖动过程中补发 mousemove，EJS 把它当成桌面鼠标手势：
 * 指针在底部或向下移动就显示菜单 —— 菜单压在虚拟手柄上，之后就会点到
 * 音量条（全屏内 input 聚焦 → 系统「是否退出全屏」提示）或「退出全屏」。
 *
 * 本探针显式把「触摸 + 兼容鼠标」交错派发，模拟这类 WebView：
 *  A. 黑色留白处向下拖动（触摸 + mousemove，无 mousedown）
 *  B. 画面中央向下滑（触摸 + 向下 mousemove，命中 90° 手势分支）
 *  C. 黑色留白虚点（触摸 + mousemove/mousedown/mouseup/click）
 *  D. 菜单打开时用触摸点音量条（检查是否有 input 聚焦）
 *  E. 触摸点汉堡按钮仍能正常开/关菜单（确认没把正常操作一起拦掉）
 *
 * 用法：node tools/probe-touch-ghost-menu.mjs [gameId] [baseUrl]
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const gameId = process.argv[2] || "f1e5504a5a5c";
const base = process.argv[3] || "http://127.0.0.1:3123/app/com-kris-retrotoys";
const url = `${base}/play.html?id=${gameId}`;
const VIEW_W = 390;
const VIEW_H = 844;
const INSETS = { top: 34, right: 0, bottom: 20, left: 0 };
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9450 + Math.floor(Math.random() * 60);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probeghost-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
  "--disable-dev-shm-usage", "--mute-audio", "--autoplay-policy=no-user-gesture-required",
  `--user-agent=${MOBILE_UA}`,
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDataDir}`,
  `--window-size=${VIEW_W},${VIEW_H}`,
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
  throw new Error("chromium 未就绪");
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
  if (m.method === "Runtime.exceptionThrown") {
    logs.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || "");
  }
});
const send = (method, params = {}, sessionId) => {
  const msgId = ++id;
  ws.send(JSON.stringify({ id: msgId, method, params, sessionId }));
  return new Promise((resolve, reject) => {
    pending.set(msgId, { resolve, reject });
    setTimeout(() => {
      if (pending.delete(msgId)) reject(new Error("timeout " + method));
    }, 30000);
  });
};
const evaluate = async (expr, userGesture = false) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true, userGesture }, S);
  if (r.exceptionDetails) return { __error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  return r.result.value;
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
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `(() => {
    const apply = () => {
      const s = document.documentElement.style;
      s.setProperty("--safe-top", "${INSETS.top}px");
      s.setProperty("--safe-right", "${INSETS.right}px");
      s.setProperty("--safe-bottom", "${INSETS.bottom}px");
      s.setProperty("--safe-left", "${INSETS.left}px");
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", apply, { once: true });
    else apply();

    // 菜单 class 变化（是否被误开），以及任何 input/textarea 获得焦点
    window.__menuMut = [];
    window.__focusLog = [];
    const startObserver = () => {
      const menu = document.querySelector(".ejs_menu_bar");
      if (!menu) return false;
      const mo = new MutationObserver(() => {
        window.__menuMut.push({
          t: Math.round(performance.now()),
          hidden: menu.classList.contains("ejs_menu_bar_hidden"),
        });
      });
      mo.observe(menu, { attributes: true, attributeFilter: ["class"] });
      window.__menuObserver = mo;
      return true;
    };
    const iv = setInterval(() => { if (startObserver()) clearInterval(iv); }, 100);
    setTimeout(() => clearInterval(iv), 60000);
    document.addEventListener("focusin", (e) => {
      const t = e.target;
      if (!t) return;
      if (t.tagName === "INPUT" || t.tagName === "TEXTAREA") {
        window.__focusLog.push({
          t: Math.round(performance.now()),
          tag: t.tagName,
          type: t.type || "",
          cls: typeof t.className === "string" ? t.className : "",
        });
      }
    }, true);
  })();`,
}, S);
await send("Page.navigate", { url }, S);

const waitFor = async (expr, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await evaluate(expr)) return true;
    await sleep(250);
  }
  return false;
};
const rectOf = (sel) => evaluate(`(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x:r.x, y:r.y, w:r.width, h:r.height, cx:r.x+r.width/2, cy:r.y+r.height/2 };
})()`);
const state = () => evaluate(`(() => {
  const m = document.querySelector(".ejs_menu_bar");
  const slider = document.querySelector('.ejs_volume_parent input[type="range"]');
  const a = document.activeElement;
  return {
    menuHidden: m ? m.classList.contains("ejs_menu_bar_hidden") : null,
    fs: !!document.fullscreenElement,
    fsId: document.fullscreenElement ? document.fullscreenElement.id : null,
    active: a ? a.tagName + (a.type ? ":" + a.type : "") + (a.id ? "#" + a.id : "") : null,
    sliderFocused: !!(slider && a === slider),
    sliderValue: slider ? Number(slider.value) : null,
    menuListener: !!(window.EJS_emulator && window.EJS_emulator.menu && window.EJS_emulator.menu.mousemoveListener),
    mut: window.__menuMut.slice(),
    focusLog: window.__focusLog.slice(),
  };
})()`);

const touchStart = (x, y) => send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, S);
const touchMove = (x, y) => send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] }, S);
const touchEnd = () => send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, S);
const mouseMove = (x, y) => send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, S);
const tap = async (x, y) => {
  await touchStart(x, y);
  await sleep(60);
  await touchEnd();
};

// 「真机式」拖动：触摸事件之间补发兼容 mousemove（很多 WebView 会这样）
async function ghostDrag(x, y1, y2, steps = 10) {
  await touchStart(x, y1);
  await sleep(40);
  for (let i = 1; i <= steps; i++) {
    const y = Math.round(y1 + ((y2 - y1) * i) / steps);
    await touchMove(x, y);
    await mouseMove(x, y);
    await sleep(25);
  }
  await touchEnd();
}
// 「真机式」虚点：触摸结束后补发完整兼容鼠标序列
async function ghostTap(x, y) {
  await tap(x, y);
  await sleep(30);
  await mouseMove(x, y);
  await sleep(15);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, S);
  await sleep(30);
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, S);
  await sleep(30);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, S);
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, S);
}

const resetLogs = () => evaluate(`window.__menuMut = []; window.__focusLog = []; true`);
const closeMenu = async () => {
  await evaluate(`window.EJS_emulator?.menu?.close?.(); true`);
  await sleep(350);
  await resetLogs();
};

// ---------------------------------------------------------------- 启动
await waitFor(`!!document.querySelector(".ejs_start_button")`, 45000);
const sb = await rectOf(".ejs_start_button");
if (sb) await tap(Math.round(sb.cx), Math.round(sb.cy));
await waitFor(`!!(window.EJS_emulator && window.EJS_emulator.started)`, 45000);
await sleep(2500);
const fsOk = await evaluate(`(async () => {
  const t = document.querySelector("#game");
  try { await t.requestFullscreen({ navigationUI: "hide" }); }
  catch (e) { return "err:" + e.message; }
  await new Promise(r => setTimeout(r, 800));
  return !!document.fullscreenElement;
})()`, true);
await sleep(800);
await closeMenu();

const canvas = await rectOf("#game canvas");
// 画面下方的黑色留白：低于 EJS 的底部触发线（innerHeight - 菜单高 - 30），
// 又高于竖屏虚拟手柄最下面一排按键，避免把「按键」当成拖动目标。
const menuH = await evaluate(`document.querySelector(".ejs_menu_bar")?.offsetHeight || 0`);
const blackY1 = Math.max(Math.round(canvas.y + canvas.h) + 40, Math.round(VIEW_H - menuH - 30) + 5);
const blackY2 = Math.min(blackY1 + 120, VIEW_H - 170);
const initial = await state();
console.log("baseline", JSON.stringify({ fsOk, canvas, black: { y1: blackY1, y2: blackY2 }, state: initial }, null, 1));

const checks = {};
const detail = {};

// A. 黑色留白处向下拖（兼容 mousemove 落在底部触发区，且没有 mousedown 收尾）
await closeMenu();
await ghostDrag(195, blackY1, blackY2);
await sleep(900);
const a = await state();
detail.A = a;
checks.A_menuStayedHidden = a.menuHidden === true;
checks.A_noShowMutation = a.mut.every((m) => m.hidden === true);
checks.A_fullscreenKept = a.fs === true;
checks.A_noInputFocus = a.focusLog.length === 0;

// B. 画面中央向下滑（mousemove 角度 90°，命中 EJS 的手势分支）
await closeMenu();
await ghostDrag(Math.round(canvas.cx), Math.round(canvas.cy - 60), Math.round(canvas.cy + 60));
await sleep(900);
const b = await state();
detail.B = b;
checks.B_menuStayedHidden = b.menuHidden === true;
checks.B_noShowMutation = b.mut.every((m) => m.hidden === true);
checks.B_fullscreenKept = b.fs === true;

// C. 黑色留白处虚点（完整兼容鼠标序列）
await closeMenu();
await ghostTap(195, blackY1);
await sleep(900);
const c = await state();
detail.C = c;
checks.C_menuStayedHidden = c.menuHidden === true;
checks.C_noShowMutation = c.mut.every((m) => m.hidden === true);
checks.C_fullscreenKept = c.fs === true;

// D. 菜单打开时触摸音量条：不能聚焦原生 input（否则真机弹「是否退出全屏」）
await evaluate(`window.EJS_emulator.menu.open(true); true`);
await sleep(400);
const vol = await rectOf('.ejs_volume_parent input[type="range"]');
await resetLogs();
let d = null;
let volumeChanged = false;
if (vol) {
  const y = Math.round(vol.cy);
  const targetX = Math.round(vol.x + vol.w * 0.2);
  const before = (await state()).sliderValue;
  await touchStart(Math.round(vol.cx), y);
  await sleep(40);
  await touchMove(targetX, y);
  await sleep(40);
  await touchEnd();
  // WebView 触摸后补发的兼容鼠标序列（旧代码会在这里让原生 range 拿到焦点）
  await sleep(30);
  await mouseMove(targetX, y);
  await sleep(15);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: targetX, y, button: "left", clickCount: 1 }, S);
  await sleep(40);
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: targetX, y, button: "left", clickCount: 1 }, S);
  await sleep(500);
  d = await state();
  volumeChanged = Number.isFinite(before) && Number.isFinite(d.sliderValue) && Math.abs(d.sliderValue - before) > 0.05;
  detail.D = { vol, before, after: d.sliderValue, state: d };
} else {
  detail.D = { vol: null };
}
checks.D_noInputFocus = !!d && d.focusLog.length === 0;
checks.D_sliderNotFocused = !!d && d.sliderFocused === false;
checks.D_volumeChanged = volumeChanged;
checks.D_fullscreenKept = !!d && d.fs === true;

// E. 汉堡按钮的触摸开/关仍然正常
await closeMenu();
const burger = await rectOf(".ejs_virtualGamepad_open");
let e1 = null, e2 = null;
if (burger) {
  await tap(Math.round(burger.cx), Math.round(burger.cy));
  await sleep(500);
  e1 = await state();
  await sleep(2100); // 等 EJS 汉堡按钮 2s ready 锁
  await tap(Math.round(burger.cx), Math.round(burger.cy));
  await sleep(500);
  e2 = await state();
}
detail.E = { burger, afterFirstTap: e1?.menuHidden, afterSecondTap: e2?.menuHidden };
checks.E_hamburgerOpens = e1?.menuHidden === false;
checks.E_hamburgerCloses = e2?.menuHidden === true;

// F. EJS 的 mousemove 自动弹菜单监听应当已被摘掉
const f = await state();
detail.F = { menuListener: f.menuListener };
checks.F_listenerRemoved = f.menuListener === false;

const pass = Object.values(checks).every(Boolean);
console.log(JSON.stringify({ url, checks, detail, logs: logs.slice(-5), pass }, null, 1));

const shot = await send("Page.captureScreenshot", { format: "png" }, S);
const shotPath = path.resolve("work/probe/touch-ghost-menu.png");
await fs.mkdir(path.dirname(shotPath), { recursive: true });
await fs.writeFile(shotPath, Buffer.from(shot.data, "base64"));
console.error(`screenshot: ${shotPath}`);

await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
chrome.kill("SIGKILL");
process.exit(pass ? 0 : 1);
