#!/usr/bin/env node
/**
 * 验证「刘海/状态栏安全区」与「竖屏画面避让虚拟手柄」。
 *
 * 无头 Chromium 本身没有刘海，env(safe-area-inset-*) 全是 0，所以这里在页面
 * 加载前给 :root 注入一组模拟值（--safe-top 等），play.css / play.js 共用
 * 同一组自定义属性，因此能真实检验浮层位置与画面避让逻辑。
 *
 * 用法：node tools/probe-safe-area.mjs <url> [waitSec] [portrait|landscape|desktop]
 *
 * portrait / landscape 用移动 UA + 触摸模拟；desktop 用鼠标、无安全区。
 * 输出：菜单里「布局」按钮/编辑器/顶栏按钮位置、canvas 与虚拟手柄的间距、
 *       elementFromPoint 命中结果、画面滑杆与拖动结果、frameDelta、AudioContext 状态。
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const url = args[0];
const waitSec = Number(args[1] || 16);
const mode = ["portrait", "landscape", "desktop"].includes(args[2]) ? args[2] : "portrait";
const isDesktop = mode === "desktop";
const orientation = mode === "landscape" ? "landscape" : "portrait";
if (!url) {
  console.error("usage: node tools/probe-safe-area.mjs <url> [waitSec] [portrait|landscape|desktop]");
  process.exit(2);
}

const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9800 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probesafearea-"));
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";
const DESKTOP_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const INSETS =
  isDesktop
    ? { top: 0, right: 0, bottom: 0, left: 0 }
    : orientation === "landscape"
      ? { top: 0, right: 32, bottom: 16, left: 32 }
      : { top: 32, right: 0, bottom: 20, left: 0 };

const VIEW_W = isDesktop ? 1440 : orientation === "landscape" ? 844 : 390;
const VIEW_H = isDesktop ? 900 : orientation === "landscape" ? 390 : 844;

const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--use-gl=swiftshader", "--enable-unsafe-swiftshader",
  "--disable-dev-shm-usage",
  "--autoplay-policy=document-user-activation-required",
  `--user-agent=${isDesktop ? DESKTOP_UA : MOBILE_UA}`,
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDataDir}`,
  `--window-size=${VIEW_W},${VIEW_H}`,
  "about:blank",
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
    setTimeout(() => {
      if (pending.delete(msgId)) reject(new Error(`timeout ${method}`));
    }, 30000);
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

const evaluate = async (S, expr, userGesture = false) => {
  const r = await send(ws, "Runtime.evaluate", {
    expression: expr, returnByValue: true, awaitPromise: true, userGesture,
  }, S);
  if (r.exceptionDetails) {
    return { __error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  }
  return r.result.value;
};

const { targetId } = await send(ws, "Target.createTarget", { url: "about:blank" });
const { sessionId: S } = await send(ws, "Target.attachToTarget", { targetId, flatten: true });
await send(ws, "Runtime.enable", {}, S);
await send(ws, "Page.enable", {}, S);

const w = VIEW_W;
const h = VIEW_H;
await send(ws, "Emulation.setDeviceMetricsOverride", isDesktop
  ? { width: w, height: h, deviceScaleFactor: 1, mobile: false }
  : {
      width: w, height: h, deviceScaleFactor: 2, mobile: true,
      screenOrientation: {
        type: orientation === "landscape" ? "landscapePrimary" : "portraitPrimary",
        angle: orientation === "landscape" ? 90 : 0,
      },
    }, S);
if (!isDesktop) {
  await send(ws, "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, S);
}

// 在页面脚本执行前写入模拟安全区
await send(ws, "Page.addScriptToEvaluateOnNewDocument", {
  source: `(() => {
    const apply = () => {
      const s = document.documentElement.style;
      s.setProperty("--safe-top", "${INSETS.top}px");
      s.setProperty("--safe-right", "${INSETS.right}px");
      s.setProperty("--safe-bottom", "${INSETS.bottom}px");
      s.setProperty("--safe-left", "${INSETS.left}px");
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", apply, { once: true });
    } else apply();
  })();`,
}, S);

await send(ws, "Page.navigate", { url }, S);
await sleep(waitSec * 1000);

// 找「开始游戏」按钮并真实触摸点击（解锁 AudioContext）
const before = await evaluate(S, `(() => {
  const e = window.EJS_emulator;
  let frame = null;
  try { frame = e?.gameManager?.getFrameNum?.(); } catch {}
  const btn = document.querySelector(".ejs_start_button");
  return { frame, started: !!e?.started, startRect: btn ? btn.getBoundingClientRect().toJSON() : null };
})()`);

let clicked = null;
if (before.startRect) {
  const cx = Math.round(before.startRect.x + before.startRect.width / 2);
  const cy = Math.round(before.startRect.y + before.startRect.height / 2);
  if (isDesktop) {
    // 桌面（pointer: fine）没有触摸事件，用鼠标点击产生用户手势
    await send(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 }, S);
    await sleep(60);
    await send(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 }, S);
  } else {
    await send(ws, "Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: cx, y: cy }] }, S);
    await sleep(60);
    await send(ws, "Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, S);
  }
  clicked = { x: cx, y: cy };
}
await sleep(6000);

const measure = await evaluate(S, `(async () => {
  const cs = getComputedStyle(document.documentElement);
  const num = (n) => { const v = parseFloat(cs.getPropertyValue(n)); return Number.isFinite(v) ? v : 0; };
  const safe = { top: num("--safe-top"), right: num("--safe-right"), bottom: num("--safe-bottom"), left: num("--safe-left") };
  const rect = (el) => el ? el.getBoundingClientRect().toJSON() : null;
  const hit = (r) => {
    if (!r) return null;
    const el = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + 8));
    return el ? (el.id || el.className || el.tagName) : null;
  };

  // 布局入口已收进 EmulatorJS 菜单栏：菜单默认隐藏，先展开再量自定义「布局」按钮
  const menu = document.querySelector(".ejs_menu_bar");
  if (menu) {
    menu.classList.remove("ejs_menu_bar_hidden");
    // 菜单有 .4s 的位移/透明度过渡，等它停稳再量，否则会量到隐藏位置
    await new Promise((r) => setTimeout(r, 450));
  }
  const menuBtn = menu
    ? [...menu.querySelectorAll(".ejs_menu_button")].find((b) => (b.textContent || "").trim() === "布局")
    : null;
  const menuBtnRect = rect(menuBtn);
  let menuBtnHit = null;
  if (menuBtnRect) {
    const at = document.elementFromPoint(
      Math.round(menuBtnRect.x + menuBtnRect.width / 2),
      Math.round(menuBtnRect.y + menuBtnRect.height / 2)
    );
    menuBtnHit = at
      ? (at.closest && at.closest(".ejs_menu_button") === menuBtn ? "layout" : (at.id || at.className || at.tagName))
      : null;
  }

  // 布局编辑条：点菜单里的「布局」按钮打开（顺便验证入口真的能用）
  let editorRect = null, editorHit = null, editorErr = null;
  let canvasRangeRect = null, canvasRangeHit = null;
  let dragTest = null;
  try {
    if (typeof openPadEditor === "function") {
      if (menuBtn) menuBtn.click();
      else openPadEditor();
      const ed = document.querySelector("#pad-editor");
      editorRect = rect(ed);
      if (ed) {
        const at = document.elementFromPoint(
          Math.round(editorRect.x + Math.min(editorRect.width / 2, 60)),
          Math.round(editorRect.y + editorRect.height / 2)
        );
        editorHit = at ? (ed.contains(at) ? "inside" : (at.id || at.className || at.tagName)) : null;
      }

      // 编辑条里的「画面」滑杆
      const cr = document.querySelector("#canvas-size");
      canvasRangeRect = rect(cr);
      if (cr && ed) {
        const at = document.elementFromPoint(
          Math.round(canvasRangeRect.x + canvasRangeRect.width / 2),
          Math.round(canvasRangeRect.y + canvasRangeRect.height / 2)
        );
        canvasRangeHit = at ? (ed.contains(at) ? "inside" : (at.id || at.className || at.tagName)) : null;
      }

      // 画面拖动：先缩小制造空白，再真实派发 pointerdown/move/up。
      // 第二段拖到极远处，用来验证位移会被夹在宿主可用区内。
      const cv = document.querySelector("#game canvas");
      const host = document.querySelector("#game");
      if (cv && host && cr && ed) {
        const hostRect = host.getBoundingClientRect();
        const fire = (type, x, y, target) => target.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch",
          isPrimary: true, clientX: x, clientY: y,
        }));
        cr.value = "0.6";
        cr.dispatchEvent(new Event("input", { bubbles: true }));
        const before = cv.getBoundingClientRect();
        const x = Math.round(before.x + before.width / 2);
        const y = Math.round(before.y + before.height / 2);
        fire("pointerdown", x, y, cv);
        fire("pointermove", x + 40, y + 30, cv);
        const moved = cv.getBoundingClientRect();
        fire("pointermove", x + 5000, y + 5000, cv);
        fire("pointerup", x + 5000, y + 5000, cv);
        const clamped = cv.getBoundingClientRect();
        // 松手时会把夹紧后的有效位移写进 localStorage
        const canvasKey = Object.keys(localStorage).find((k) => k.startsWith("retrotoys.canvas."));
        dragTest = {
          before: before.toJSON(),
          moved: moved.toJSON(),
          clamped: clamped.toJSON(),
          changed: Math.abs(moved.x - before.x) > 2 || Math.abs(moved.y - before.y) > 2,
          inside: clamped.left >= hostRect.left - 1 && clamped.top >= hostRect.top - 1 &&
            clamped.right <= hostRect.right + 1 && clamped.bottom <= hostRect.bottom + 1,
          storedKey: canvasKey || null,
          stored: canvasKey ? localStorage.getItem(canvasKey) : null,
        };
      }

      // 重置会同时清掉手柄与画面的微调，两个滑杆归位
      document.querySelector("#pad-reset")?.click();
      if (ed) {
        dragTest = dragTest || {};
        dragTest.afterReset = rect(document.querySelector("#game canvas"));
        dragTest.padRangeAfterReset = document.querySelector("#pad-size")?.value ?? null;
        dragTest.canvasRangeAfterReset = document.querySelector("#canvas-size")?.value ?? null;
        dragTest.canvasKeyAfterReset = Object.keys(localStorage).find((k) => k.startsWith("retrotoys.canvas.")) || null;
      }
      if (typeof closePadEditor === "function") closePadEditor();
    }
  } catch (err) { editorErr = String(err && err.message || err); }

  const topBtn = rect(document.querySelector("#fullscreen"));

  // canvas 与虚拟手柄（只算可见、有尺寸的）。
  // 与 play.js 的预留策略一致：竖屏避开所有按键；横屏只避开底部功能键排，
  // 左右手柄本来就落在画面两侧，不作为「重叠」判定。
  const cv = document.querySelector("#game canvas");
  const cvRect = rect(cv);
  const portrait = matchMedia("(orientation: portrait)").matches;
  const sels = portrait
    ? [
        ".ejs_virtualGamepad_left", ".ejs_virtualGamepad_right",
        ".ejs_virtualGamepad_top", ".ejs_virtualGamepad_bottom",
        ".b_l", ".b_r", ".b_a", ".b_b", ".b_start", ".b_select", ".ejs_dpad_main",
      ]
    : [".ejs_virtualGamepad_bottom"];
  const pads = [];
  for (const sel of sels) {
    const el = document.querySelector("#game " + sel);
    if (!el) continue;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden") continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    pads.push({ sel, top: r.top, bottom: r.bottom });
  }
  const padTop = pads.length ? Math.min(...pads.map((p) => p.top)) : null;

  let frame = null, ctxState = null;
  try { frame = window.EJS_emulator?.gameManager?.getFrameNum?.(); } catch {}
  try { ctxState = window.EJS_emulator?.Module?.AL?.currentCtx?.audioCtx?.state || null; } catch {}

  return {
    safe,
    viewport: { w: innerWidth, h: innerHeight },
    menuBtnRect, menuBtnHit,
    floatGone: !document.querySelector("#pad-layout-float"),
    editorRect, editorHit, editorErr,
    canvasRangeRect, canvasRangeHit,
    dragTest,
    topBtn,
    canvas: cvRect,
    padTop,
    padGap: (cvRect && padTop != null) ? Math.round((padTop - cvRect.bottom) * 10) / 10 : null,
    pads,
    frame, ctxState,
  };
})()`);

const after = await evaluate(S, `(() => {
  let frame = null, ctxState = null;
  try { frame = window.EJS_emulator?.gameManager?.getFrameNum?.(); } catch {}
  try { ctxState = window.EJS_emulator?.Module?.AL?.currentCtx?.audioCtx?.state || null; } catch {}
  return { frame, ctxState };
})()`);

const checks = {
  // 菜单栏里的「布局」按钮：旧浮动按钮必须彻底移除
  floatRemoved: measure.floatGone === true,
  menuBtnBelowSafeTop: !!(measure.menuBtnRect && measure.menuBtnRect.top >= INSETS.top),
  // 按钮真实可点（elementFromPoint 命中该按钮或其子元素）
  menuBtnTappable: measure.menuBtnHit === "layout",
  editorBelowSafeTop: !!(measure.editorRect && measure.editorRect.top >= INSETS.top),
  // 窗口化顶栏按钮也必须在安全区下方
  topBtnBelowSafeTop: !!(measure.topBtn && measure.topBtn.top >= INSETS.top),
  // 横屏左右安全区：编辑器不能压到刘海
  editorInsideSafeX: !!(
    measure.editorRect &&
    measure.editorRect.left >= INSETS.left - 1 &&
    measure.editorRect.right <= w - INSETS.right + 1
  ),
  // 画面与虚拟手柄不重叠（允许 0.5px 误差）。
  // 桌面没有虚拟手柄，视为通过；触屏上量不到手柄则说明选择器或渲染出问题了，按失败算。
  canvasClearOfPad: isDesktop ? true : (measure.padGap == null ? false : measure.padGap >= -0.5),
  editorTappable: measure.editorHit === "inside",
  // 编辑条里有「画面」滑杆且点得到
  canvasSizeControlExists: !!measure.canvasRangeRect,
  canvasSizeControlTappable: measure.canvasRangeHit === "inside",
  // 画面拖动：位置确实变化，且拖到极远处也被夹在宿主内
  canvasDragMoves: !!measure.dragTest && measure.dragTest.changed === true,
  canvasDragStaysInBounds: !!measure.dragTest && measure.dragTest.inside === true,
  canvasAdjustPersisted: !!(measure.dragTest && measure.dragTest.storedKey && measure.dragTest.stored),
  // 重置要清掉画面微调并把两个滑杆归位
  resetClearsCanvasAdjust: !!(
    measure.dragTest &&
    measure.dragTest.canvasKeyAfterReset == null &&
    measure.dragTest.padRangeAfterReset === "1" &&
    measure.dragTest.canvasRangeAfterReset === "1"
  ),
  // 启动前 getFrameNum 可能为 null；此时用「启动后两帧都为正 + 音频 running」判定
  framesAdvancing: (before.frame != null && after.frame != null)
    ? after.frame > before.frame
    : ((measure.frame > 0 && after.frame > 0) || null),
  audioRunning: after.ctxState === "running",
};

console.log(JSON.stringify({
  mode,
  orientation,
  injectedSafeInsets: INSETS,
  clicked,
  before,
  measure,
  after,
  frameDelta: (before.frame != null && after.frame != null) ? after.frame - before.frame : null,
  checks,
}, null, 2));

ws.close();
chrome.kill("SIGKILL");
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
