#!/usr/bin/env node
/**
 * 验证「全屏下的菜单与布局入口」。
 *
 * 背景：手机上出问题的一直是全屏状态——全屏后 .play-stage 变成 fixed 铺满，
 * 顶部状态栏/刘海压住按钮，而且「布局」按钮如果常驻，会和系统给出的退出全屏
 * 按钮（左上角 ✕）撞在一起。所以布局入口改成了汉堡菜单里的一项，本脚本按
 * 真实用户路径验证：
 *   进入全屏 → 点右上角汉堡（.ejs_virtualGamepad_open）→ 菜单展开
 *   → 菜单项「布局」存在且 elementFromPoint 命中 → 点它打开编辑器
 *   → 编辑条与画面都不超出安全区 → 点「完成」关闭。
 *
 * 用法：node tools/probe-fullscreen-menu.mjs <url> [portrait|landscape] [waitSec]
 * 退出码：0 = 全部通过，1 = 有失败项。
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const mode = process.argv[3] === "landscape" ? "landscape" : "portrait";
const waitSec = Number(process.argv[4] || 16);
if (!url) {
  console.error("usage: node tools/probe-fullscreen-menu.mjs <url> [portrait|landscape] [waitSec]");
  process.exit(2);
}

const isLand = mode === "landscape";
const VIEW_W = isLand ? 844 : 390;
const VIEW_H = isLand ? 390 : 844;
// 与 probe-safe-area.mjs 保持一致：无头 Chromium 没有刘海，必须模拟。
const INSETS = isLand ? { top: 34, right: 32, bottom: 16, left: 32 } : { top: 34, right: 0, bottom: 20, left: 0 };
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9800 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probefsmenu-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
  "--disable-dev-shm-usage",
  `--user-agent=${MOBILE_UA}`,
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDataDir}`,
  `--window-size=${VIEW_W},${VIEW_H}`,
  "about:blank",
], { stdio: "ignore" });

let id = 0;
const pending = new Map();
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
    setTimeout(() => { if (pending.delete(msgId)) reject(new Error("timeout " + method)); }, 30000);
  });
};
const evaluate = async (S, expr, userGesture = false) => {
  const r = await send("Runtime.evaluate", {
    expression: expr, returnByValue: true, awaitPromise: true, userGesture,
  }, S);
  if (r.exceptionDetails) {
    return { __error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  }
  return r.result.value;
};
const tap = async (S, x, y) => {
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, S);
  await sleep(70);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, S);
};

const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId: S } = await send("Target.attachToTarget", { targetId, flatten: true });
await send("Runtime.enable", {}, S);
await send("Page.enable", {}, S);
await send("Emulation.setDeviceMetricsOverride", {
  width: VIEW_W, height: VIEW_H, deviceScaleFactor: 2, mobile: true,
  screenOrientation: { type: isLand ? "landscapePrimary" : "portraitPrimary", angle: isLand ? 90 : 0 },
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
  })();`,
}, S);
await send("Page.navigate", { url }, S);
await sleep(waitSec * 1000);

// 点开始（真实触摸，解锁音频）
const startRect = await evaluate(S, `(() => {
  const b = document.querySelector(".ejs_start_button");
  return b ? b.getBoundingClientRect().toJSON() : null;
})()`);
if (startRect) {
  await tap(S, Math.round(startRect.x + startRect.width / 2), Math.round(startRect.y + startRect.height / 2));
}
await sleep(7000);

// 进入全屏（必须带用户手势）
const fsOk = await evaluate(S, `(async () => {
  const st = document.querySelector(".play-stage");
  try { await st.requestFullscreen({ navigationUI: "hide" }); } catch (e) { return "err:" + e.message; }
  await new Promise((r) => setTimeout(r, 1200));
  return !!document.fullscreenElement;
})()`, true);
await sleep(1500);

const hamburger = await evaluate(S, `(() => {
  const h = document.querySelector(".ejs_virtualGamepad_open");
  if (!h) return null;
  const r = h.getBoundingClientRect();
  return {
    x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
    rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    display: getComputedStyle(h).display,
  };
})()`);
const hamburgerAboveSafeTop = !!hamburger && hamburger.rect.y >= INSETS.top;

let menu = null;
if (hamburger && hamburger.display !== "none") {
  await tap(S, hamburger.x, hamburger.y);
  await sleep(900);
  menu = await evaluate(S, `(() => {
    const m = document.querySelector(".ejs_menu_bar");
    if (!m) return { __error: "no menu" };
    const r = m.getBoundingClientRect();
    const safe = (n) => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(n)) || 0;
    const insideViewport = r.left >= -0.5 && r.top >= -0.5 &&
      r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
    const btn = document.querySelector("#rt-menu-pad-layout");
    const hitAt = (x, y) => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const btnEl = el.closest("#rt-menu-pad-layout");
      return btnEl ? "layout" : (el.id || el.className || el.tagName);
    };
    const br = btn ? btn.getBoundingClientRect() : null;
    return {
      visible: r.width > 0 && r.height > 0,
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      insideViewport,
      belowSafeTop: r.top >= Math.max(0, safe("--safe-top")) - 0.5,
      buttonPresent: !!btn,
      buttonRect: br ? { x: Math.round(br.x), y: Math.round(br.y), w: Math.round(br.width), h: Math.round(br.height) } : null,
      buttonHit: br ? hitAt(Math.round(br.x + br.width / 2), Math.round(br.y + br.height / 2)) : null,
    };
  })()`);

  // 真实点「布局」
  const br = menu?.buttonRect;
  if (br) {
    await tap(S, Math.round(br.x + br.w / 2), Math.round(br.y + br.h / 2));
    await sleep(1000);
  }
}
const editor = await evaluate(S, `(() => {
  const box = document.querySelector("#pad-editor");
  const cv = document.querySelector("#game canvas");
  const cr = document.querySelector("#canvas-size");
  const safe = (n) => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(n)) || 0;
  const r = box ? box.getBoundingClientRect() : null;
  const c = cv ? cv.getBoundingClientRect() : null;
  return {
    opened: !!box,
    rect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
    insideSafeX: r ? r.left >= safe("--safe-left") - 0.5 && r.right <= innerWidth - safe("--safe-right") + 0.5 : false,
    belowSafeTop: r ? r.top >= safe("--safe-top") - 0.5 : false,
    canvasSizeControl: !!cr,
    canvas: c ? { x: Math.round(c.x), y: Math.round(c.y), w: Math.round(c.width), h: Math.round(c.height) } : null,
  };
})()`);

// 关掉编辑器，确认恢复
if (editor.opened) {
  await evaluate(S, `(() => { document.querySelector("#pad-done")?.click(); return true; })()`, true);
  await sleep(500);
}
const closed = await evaluate(S, `(() => !document.querySelector("#pad-editor"))()`);
const frame = await evaluate(S, `(() => {
  try { return window.EJS_emulator?.gameManager?.getFrameNum?.() ?? null; } catch { return null; }
})()`);

const checks = {
  enteredFullscreen: fsOk === true,
  hamburgerVisible: !!hamburger && hamburger.display !== "none",
  hamburgerBelowSafeTop: hamburgerAboveSafeTop,
  menuVisible: !!menu?.visible,
  menuInsideViewport: !!menu?.insideViewport,
  layoutButtonPresent: !!menu?.buttonPresent,
  layoutButtonTappable: menu?.buttonHit === "layout",
  editorOpened: !!editor.opened,
  editorBelowSafeTop: !!editor.belowSafeTop,
  editorInsideSafeX: !!editor.insideSafeX,
  canvasSizeControlExists: !!editor.canvasSizeControl,
  editorClosed: !!closed,
  gameRunning: typeof frame === "number" && frame > 0,
};

const report = {
  mode,
  url,
  checks,
  detail: { safe: INSETS, viewport: { w: VIEW_W, h: VIEW_H }, hamburger, menu, editor, frame },
  pass: Object.values(checks).every(Boolean),
};
console.log(JSON.stringify(report, null, 1));

const shot = await send("Page.captureScreenshot", { format: "png" }, S);
const shotPath = path.resolve(`work/probe/fullscreen-menu-${mode}.png`);
await fs.mkdir(path.dirname(shotPath), { recursive: true });
await fs.writeFile(shotPath, Buffer.from(shot.data, "base64"));
console.error(`screenshot: ${shotPath}`);

chrome.kill("SIGKILL");
process.exit(report.pass ? 0 : 1);
