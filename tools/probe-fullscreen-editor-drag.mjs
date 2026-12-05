#!/usr/bin/env node
/**
 * 验证「全屏下调布局不会退出全屏」。
 *
 * 回归路径：全屏 → 打开布局编辑器 → 拖动「大小」滑杆。
 * 断言：
 *   - 滑杆是不聚焦的原生控件替代品（SPAN[role=slider]，不是 INPUT[type=range]）；
 *   - 拖动后值确实变化；
 *   - document.fullscreenElement 始终非空；
 *   - 没有出现 EJS「您确定要退出吗？」弹窗；
 *   - 点「完成」后编辑器关闭，仍保持全屏。
 *
 * 用法：node tools/probe-fullscreen-editor-drag.mjs <playUrl> [waitSec]
 * 退出码：0 = 通过，1 = 失败。
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const url = process.argv[2];
const waitSec = Number(process.argv[3] || 8);
if (!url) {
  console.error("usage: node tools/probe-fullscreen-editor-drag.mjs <playUrl> [waitSec]");
  process.exit(2);
}

const VIEW_W = 390;
const VIEW_H = 844;
const INSETS = { top: 34, right: 0, bottom: 20, left: 0 };
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";
const CHROME = process.env.CHROME_BIN || "/usr/bin/chromium";
const port = 9700 + Math.floor(Math.random() * 90);
const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "probefseditor-"));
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
const consoleLogs = [];
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    return;
  }
  if (m.method === "Runtime.consoleAPICalled") {
    const text = (m.params.args || []).map((a) => a.value ?? a.description ?? "").filter(Boolean).join(" ");
    if (text) consoleLogs.push({ type: m.params.type, text });
  } else if (m.method === "Runtime.exceptionThrown") {
    consoleLogs.push({
      type: "exception",
      text: m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || "",
    });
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
  })();`,
}, S);

const evaluate = async (expr, userGesture = false) => {
  const r = await send("Runtime.evaluate", {
    expression: expr, returnByValue: true, awaitPromise: true, userGesture,
  }, S);
  if (r.exceptionDetails) {
    return { __error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  }
  return r.result.value;
};
const tap = async (x, y) => {
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, S);
  await sleep(70);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, S);
};
const drag = async (x1, y, x2) => {
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x1, y }] }, S);
  await sleep(60);
  const steps = 6;
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(x1 + ((x2 - x1) * i) / steps);
    await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y }] }, S);
    await sleep(35);
  }
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, S);
};
const rectOf = (sel) => evaluate(`(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
})()`);
const waitFor = async (expr, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await evaluate(expr)) return true;
    await sleep(250);
  }
  return false;
};

await send("Page.navigate", { url }, S);
await sleep(1200);

// 等「开始游戏」出现并真实点按（解锁音频，进入真正的 game start）。
await waitFor(`!!document.querySelector(".ejs_start_button")`, 45000);
const startRect = await rectOf(".ejs_start_button");
if (startRect) await tap(Math.round(startRect.cx), Math.round(startRect.cy));
const started = await waitFor(`!!(window.EJS_emulator && window.EJS_emulator.started)`, 45000);
await sleep(waitSec * 1000);

// 1) 用顶栏「全屏」按钮进入全屏（和用户操作一致）。
const fsBtn = await rectOf("#fullscreen");
let fsMethod = "button-tap";
if (fsBtn) await tap(Math.round(fsBtn.cx), Math.round(fsBtn.cy));
else fsMethod = "missing-button";
let entered = await waitFor(`!!(document.fullscreenElement || document.webkitFullscreenElement)`, 4000);
if (!entered) {
  // 无头环境偶发触摸手势未满足激活条件，退化为显式用户手势调用（仍走 #game）。
  fsMethod = "evaluate-userGesture";
  entered = await evaluate(`(async () => {
    const t = document.querySelector("#game");
    if (!t) return false;
    try { await t.requestFullscreen({ navigationUI: "hide" }); } catch (e) { return "err:" + e.message; }
    await new Promise((r) => setTimeout(r, 800));
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  })()`, true) === true;
  await sleep(600);
}
const fsElement = await evaluate(`(() => {
  const e = document.fullscreenElement || document.webkitFullscreenElement;
  return e ? { tag: e.tagName, id: e.id, cls: e.className } : null;
})()`);

// 2) 汉堡菜单 → 布局
const hamburger = await rectOf(".ejs_virtualGamepad_open");
let menuOpened = false;
if (hamburger) {
  await tap(Math.round(hamburger.cx), Math.round(hamburger.cy));
  menuOpened = await waitFor(`(() => {
    const m = document.querySelector(".ejs_menu_bar");
    return !!m && !m.classList.contains("ejs_menu_bar_hidden") && m.getBoundingClientRect().width > 0;
  })()`, 2500);
  // 菜单从底部滑入，等动画结束再量按钮位置，否则会按到屏幕外的旧坐标。
  await sleep(1000);
}
const layoutBtn = await rectOf("#rt-menu-pad-layout");
const layoutButtonInsideFullscreen = await evaluate(`(() => {
  const b = document.querySelector("#rt-menu-pad-layout");
  const e = document.fullscreenElement || document.webkitFullscreenElement;
  return !!(b && e && e.contains(b));
})()`);
const menuGeometry = await evaluate(`(() => {
  const pick = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  };
  const m = document.querySelector(".ejs_menu_bar");
  const b = document.querySelector("#rt-menu-pad-layout");
  const mr = m ? m.getBoundingClientRect() : null;
  const br = b ? b.getBoundingClientRect() : null;
  const hit = (r) => {
    if (!r) return null;
    const el = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2));
    if (!el) return "none";
    return el.closest("#rt-menu-pad-layout") ? "layout" : (el.id || el.className || el.tagName);
  };
  return {
    vw: innerWidth, vh: innerHeight,
    menu: pick(m),
    button: pick(b),
    menuScrollLeft: m ? m.scrollLeft : null,
    menuScrollWidth: m ? m.scrollWidth : null,
    menuClientWidth: m ? m.clientWidth : null,
    hit: hit(br),
    children: m ? Array.from(m.children).map((c) => ({ cls: c.className, text: (c.innerText || "").slice(0, 8), rect: pick(c) })) : [],
  };
})()`);
const layoutButtonHit = menuGeometry.hit;
let editorOpened = false;
let jsClickFallback = false;
if (layoutBtn) {
  await tap(Math.round(layoutBtn.cx), Math.round(layoutBtn.cy));
  editorOpened = await waitFor(`!!document.querySelector("#pad-editor")`, 2500);
  if (!editorOpened) {
    // 触摸命中失败时用脚本点击区分「命中问题」和「逻辑问题」。
    await evaluate(`(() => { document.querySelector("#rt-menu-pad-layout")?.click(); return true; })()`, true);
    editorOpened = await waitFor(`!!document.querySelector("#pad-editor")`, 2500);
    jsClickFallback = editorOpened;
  }
}
await sleep(500);

const before = await evaluate(`(() => {
  const s = document.querySelector("#pad-size");
  const e = document.fullscreenElement || document.webkitFullscreenElement;
  const popup = /您确定要退出吗|Are you sure you want to exit/.test(document.body.innerText);
  return {
    sliderTag: s ? s.tagName : null,
    sliderRole: s ? s.getAttribute("role") : null,
    sliderValue: s ? s.value : null,
    fullscreen: !!e,
    fullscreenId: e ? e.id : null,
    exitPopupText: popup,
  };
})()`);

// 3) 真实拖动「大小」滑杆
const sliderRect = await rectOf("#pad-size");
let dragResult = null;
if (sliderRect) {
  await drag(
    Math.round(sliderRect.x + sliderRect.w * 0.3),
    Math.round(sliderRect.cy),
    Math.round(sliderRect.x + sliderRect.w * 0.8)
  );
  await sleep(500);
  dragResult = await evaluate(`(() => {
    const s = document.querySelector("#pad-size");
    const e = document.fullscreenElement || document.webkitFullscreenElement;
    const box = document.querySelector("#pad-editor");
    const r = box ? box.getBoundingClientRect() : null;
    const popupEl = Array.from(document.querySelectorAll(".ejs_cheat_parent, .ejs_popup, .ejs_popup_body"))
      .find((el) => /您确定要退出吗|Are you sure you want to exit/.test(el.innerText || ""));
    return {
      sliderValue: s ? s.value : null,
      sliderAriaNow: s ? s.getAttribute("aria-valuenow") : null,
      fullscreen: !!e,
      fullscreenId: e ? e.id : null,
      editorVisible: !!box && getComputedStyle(box).display !== "none" && !!r && r.width > 0,
      editorRect: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null,
      exitPopupEl: !!popupEl,
      exitPopupText: /您确定要退出吗|Are you sure you want to exit/.test(document.body.innerText),
      started: !!(window.EJS_emulator && window.EJS_emulator.started),
    };
  })()`);
}

// 编辑器仍在全屏内、滑杆已变——留截图作为证据。
const shot = await send("Page.captureScreenshot", { format: "png" }, S);
const shotPath = path.resolve("work/probe/fullscreen-editor-drag.png");
await fs.mkdir(path.dirname(shotPath), { recursive: true });
await fs.writeFile(shotPath, Buffer.from(shot.data, "base64"));
console.error(`screenshot: ${shotPath}`);

// 4) 关闭编辑器，仍应保持全屏
const doneRect = await rectOf("#pad-done");
if (doneRect) {
  await tap(Math.round(doneRect.cx), Math.round(doneRect.cy));
  await sleep(400);
}
const after = await evaluate(`(() => {
  const e = document.fullscreenElement || document.webkitFullscreenElement;
  return {
    editorClosed: !document.querySelector("#pad-editor"),
    fullscreen: !!e,
    fullscreenId: e ? e.id : null,
    exitPopupText: /您确定要退出吗|Are you sure you want to exit/.test(document.body.innerText),
    started: !!(window.EJS_emulator && window.EJS_emulator.started),
  };
})()`);

const sliderMoved = !!(before.sliderValue !== null && dragResult && dragResult.sliderValue !== before.sliderValue);
const checks = {
  gameStarted: started,
  fullscreenEntered: entered && !!fsElement,
  fullscreenIsGame: fsElement && (fsElement.id === "game" || fsElement.cls.includes("play-stage")),
  menuOpened,
  layoutButtonPresent: !!layoutBtn,
  layoutButtonInsideFullscreen,
  layoutButtonHitTestOk: menuGeometry.hit === "layout",
  editorOpenedByRealTap: editorOpened && !jsClickFallback,
  editorOpened,
  sliderIsNotNativeInput: before.sliderTag === "SPAN" && before.sliderRole === "slider",
  sliderMoved,
  fullscreenKeptWhileDragging: !!(dragResult && dragResult.fullscreen),
  noExitPopupWhileDragging: !!(dragResult && !dragResult.exitPopupEl && !dragResult.exitPopupText),
  editorVisibleAfterDrag: !!(dragResult && dragResult.editorVisible),
  editorClosed: after.editorClosed,
  fullscreenKeptAfterClose: after.fullscreen,
  noExitPopupAfterClose: !after.exitPopupText,
  gameStillRunning: after.started,
};

const report = {
  url,
  pass: Object.values(checks).every(Boolean),
  checks,
  detail: {
    fsMethod,
    fsElement,
    menuOpened,
    menuGeometry,
    layoutButtonHit,
    jsClickFallback,
    consoleLogs,
    before,
    dragResult,
    after,
    safe: INSETS,
    viewport: { w: VIEW_W, h: VIEW_H },
  },
};
console.log(JSON.stringify(report, null, 1));

chrome.kill("SIGKILL");
process.exit(report.pass ? 0 : 1);
