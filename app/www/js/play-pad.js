"use strict";
/* 手柄布局编辑、画面微调与启动提示（与 play.js 按加载顺序共享全局作用域） */
// ---------------------------------------------------------------- 开始提示

// ---------------------------------------------------------------- 手柄布局调整

/*
 * 不再在点「开始游戏」时自动请求全屏。
 * 上一版这里会和 EJS 的开始/全屏逻辑抢同一次手势，而且在部分手机浏览器里
 * 反复 requestFullscreen 会触发「是否退出全屏」的原生提示。
 * 现在全屏只由顶栏「全屏」按钮或 EJS 菜单里的全屏项显式触发。
 */

const PAD_ITEMS = [
  { sel: ".ejs_dpad_main", label: "方向键" },
  { sel: ".b_a", label: "A" },
  { sel: ".b_b", label: "B" },
  { sel: ".b_l", label: "L" },
  { sel: ".b_r", label: "R" },
  { sel: ".b_start", label: "开始" },
  { sel: ".b_select", label: "选择" },
  { sel: ".b_speed_fast", label: "加速" },
  { sel: ".b_speed_slow", label: "减速" },
];

// 布局与画面微调按机型保存（跟系统走、不跟 core 走：同一台机器换个核心，
// 屏幕尺寸不该跳回默认）。数据经 prefs.js 保存在 NAS 上，升级不丢。
function systemPrefKey() {
  return state.system?.key || state.core || "default";
}

function prefsMap(name) {
  if (window.RT_PREFS) {
    const v = RT_PREFS.get(name);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  }
  return {};
}

function prefsMapSet(name, key, value) {
  if (window.RT_PREFS) {
    const all = Object.assign({}, prefsMap(name));
    all[key] = value;
    RT_PREFS.set(name, all);
    return;
  }
  // 没有 prefs.js（旧页面缓存）时退回原来的 localStorage 键
  const legacyKey = name === "padLayout" ? "retrotoys.pad." + key : "retrotoys.canvas." + key;
  try { localStorage.setItem(legacyKey, JSON.stringify(value)); } catch {}
}

function prefsMapDelete(name, key) {
  if (window.RT_PREFS) {
    const all = Object.assign({}, prefsMap(name));
    delete all[key];
    RT_PREFS.set(name, all);
    return;
  }
  const legacyKey = name === "padLayout" ? "retrotoys.pad." + key : "retrotoys.canvas." + key;
  try { localStorage.removeItem(legacyKey); } catch {}
}

const CANVAS_SCALE_MIN = 0.5;
const CANVAS_SCALE_MAX = 1;

/** 读取画面微调；字段缺失/损坏时回退自动值，scale 限制在滑杆范围内。 */
function loadCanvasAdjust() {
  let v = prefsMap("canvasAdjust")[systemPrefKey()] || null;
  if (!v && !window.RT_PREFS) {
    try {
      v = JSON.parse(localStorage.getItem("retrotoys.canvas." + systemPrefKey()) || "null");
    } catch {}
  }
  const scale = Number(v?.scale);
  const dx = Number(v?.dx);
  const dy = Number(v?.dy);
  return {
    scale: Number.isFinite(scale)
      ? Math.min(Math.max(scale, CANVAS_SCALE_MIN), CANVAS_SCALE_MAX)
      : 1,
    dx: Number.isFinite(dx) ? dx : 0,
    dy: Number.isFinite(dy) ? dy : 0,
  };
}
function saveCanvasAdjust(v) {
  prefsMapSet("canvasAdjust", systemPrefKey(), {
    scale: v.scale,
    dx: v.dx,
    dy: v.dy,
  });
}
function loadPadLayout() {
  const v = prefsMap("padLayout")[systemPrefKey()];
  return v && typeof v === "object" && !Array.isArray(v) ? Object.assign({}, v) : {};
}
function savePadLayout(v) {
  prefsMapSet("padLayout", systemPrefKey(), v);
}
function padEl(sel) {
  return document.querySelector("#game " + sel);
}

/** 把单个按键的偏移/缩放写进元素；方向键用宽高缩放，保证触控坐标仍然正确。 */
function applyPadItem(sel, cfg) {
  const el = padEl(sel);
  if (!el) return;
  const dx = cfg?.dx || 0;
  const dy = cfg?.dy || 0;
  const scale = cfg?.scale || 1;
  if (sel === ".ejs_dpad_main") {
    el.style.width = `${scale * 100}%`;
    el.style.height = `${scale * 100}%`;
    el.style.left = `${(1 - scale) * 50}%`;
    el.style.top = `${(1 - scale) * 50}%`;
    el.style.setProperty("--dpad-scale", String(scale));
    el.style.transform = `translate(${dx}px, ${dy}px)`;
  } else if (dx || dy || scale !== 1) {
    el.style.transformOrigin = "center center";
    el.style.transform = `translate(${dx}px, ${dy}px) scale(${scale})`;
  } else {
    el.style.transform = "";
  }
}

function applyPadLayout() {
  const layout = loadPadLayout();
  for (const item of PAD_ITEMS) applyPadItem(item.sel, layout[item.sel]);
}

let padEdit = null;
let padDrag = null;
let canvasDrag = null;
// 拖动画面时先写这里，避免每一帧 pointermove 都同步落 localStorage
let canvasAdjustDraft = null;

function findPadItem(target) {
  if (!target || !target.closest) return null;
  for (const item of PAD_ITEMS) {
    const el = target.closest(item.sel);
    if (el) return { item, el };
  }
  return null;
}

function syncPadSelection() {
  document.querySelectorAll(".pad-selected").forEach((el) => el.classList.remove("pad-selected"));
  if (!padEdit?.selected) return;
  padEl(padEdit.selected)?.classList.add("pad-selected");
}

function stopPadTouch(e) {
  if (!padEdit) return;
  if (!(e.target && e.target.closest && e.target.closest("#game"))) return;
  // 编辑器现在挂在 #game（当前全屏元素）里面，按钮/滑杆也在 #game 内；
  // 若一并 preventDefault，浏览器不会给「完成/重置」合成 click，按钮就失灵。
  if (e.target.closest(".pad-editor")) return;
  // 编辑态以 Pointer Events 为主事件流，这里只负责挡住 EJS 的 touch 监听，
  // 所以只 stopPropagation。只有 touchmove 需要 preventDefault（阻止页面
  // 滚动/回弹），touchstart/touchend 的默认动作要留给浏览器合成 click 和
  // 指针事件，否则会和 pointermove 抢事件、加剧拖拽迟滞。
  if (e.type === "touchmove" && e.cancelable) e.preventDefault();
  e.stopPropagation();
}

// 拖拽期间的指针合并：pointermove 只记坐标，每帧最多 applyPadItem/fitCanvas
// 一次。原来每个 pointermove 都同步写样式（拖画面还同步跑 fitCanvas 的
// getBoundingClientRect 读写），WebView 高采样率下主线程会积压，体感就是
// 「不跟手」。
let padMoveRaf = 0;

function cancelPadMoveFrame() {
  if (!padMoveRaf) return;
  cancelAnimationFrame(padMoveRaf);
  padMoveRaf = 0;
}

/** 把最新的指针坐标落到元素/画面上。只由 rAF 回调或松手前的 flush 调用。 */
function applyPadMoveFrame() {
  if (canvasDrag) {
    canvasDrag.dx = canvasDrag.baseDx + (canvasDrag.lastX - canvasDrag.sx);
    canvasDrag.dy = canvasDrag.baseDy + (canvasDrag.lastY - canvasDrag.sy);
    canvasAdjustDraft = {
      scale: canvasDrag.scale,
      dx: canvasDrag.dx,
      dy: canvasDrag.dy,
    };
    fitCanvas();
    return;
  }
  if (!padDrag) return;
  padDrag.dx = padDrag.baseDx + (padDrag.lastX - padDrag.sx);
  padDrag.dy = padDrag.baseDy + (padDrag.lastY - padDrag.sy);
  applyPadItem(padDrag.sel, { dx: padDrag.dx, dy: padDrag.dy, scale: padDrag.scale });
}

function schedulePadMoveFrame() {
  if (padMoveRaf) return;
  padMoveRaf = requestAnimationFrame(() => {
    padMoveRaf = 0;
    applyPadMoveFrame();
  });
}

function onPadPointerDown(e) {
  if (!padEdit) return;
  if (padDrag || canvasDrag) return;
  if (e.target.closest && e.target.closest(".pad-editor")) return;
  const hit = findPadItem(e.target);
  if (hit) {
    e.preventDefault();
    e.stopPropagation();
    padEdit.selected = hit.item.sel;
    syncPadSelection();
    const layout = loadPadLayout();
    const cfg = Object.assign({ dx: 0, dy: 0, scale: 1 }, layout[hit.item.sel] || {});
    padEdit.range.value = String(cfg.scale);
    padDrag = {
      sel: hit.item.sel,
      el: hit.el,
      pointerId: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      baseDx: cfg.dx,
      baseDy: cfg.dy,
      dx: cfg.dx,
      dy: cfg.dy,
      scale: cfg.scale,
    };
    // 捕获指针：手指快速移动或短暂离开按键范围时事件不再丢失/落到别的元素，
    // 拖拽不会「跟到一半断掉」。
    try { hit.el.setPointerCapture(e.pointerId); } catch {}
    return;
  }
  // 没命中任何手柄按键，才把按下位置当成「拖画面」；手柄优先级更高。
  const cv = e.target.closest && e.target.closest("#game canvas");
  if (!cv) return;
  e.preventDefault();
  e.stopPropagation();
  const adj = loadCanvasAdjust();
  // 以当前实际显示位置为基准，避免上次被夹紧后拖动要「空走」一段
  if (lastCanvasFit) {
    adj.dx = lastCanvasFit.cx - lastCanvasFit.autoCx;
    adj.dy = lastCanvasFit.cy - lastCanvasFit.autoCy;
  }
  canvasDrag = {
    el: cv,
    pointerId: e.pointerId,
    sx: e.clientX,
    sy: e.clientY,
    lastX: e.clientX,
    lastY: e.clientY,
    baseDx: adj.dx,
    baseDy: adj.dy,
    dx: adj.dx,
    dy: adj.dy,
    scale: adj.scale,
  };
  canvasAdjustDraft = { scale: adj.scale, dx: adj.dx, dy: adj.dy };
  cv.classList.add("canvas-dragging");
  try { cv.setPointerCapture(e.pointerId); } catch {}
  padEdit.selected = null;
  syncPadSelection();
}

function onPadPointerMove(e) {
  const drag = canvasDrag || padDrag;
  if (!drag) return;
  // 只认开启本次拖拽的那根手指，避免多指触摸时坐标互相打架。
  if (drag.pointerId != null && e.pointerId !== drag.pointerId) return;
  e.preventDefault();
  drag.lastX = e.clientX;
  drag.lastY = e.clientY;
  schedulePadMoveFrame();
}

/** pointercancel / lostpointercapture：把这一帧没来得及应用的最后坐标补上并收尾。 */
function onPadPointerLost(e) {
  if (canvasDrag && e.pointerId === canvasDrag.pointerId) {
    onPadPointerUp(e);
  } else if (padDrag && e.pointerId === padDrag.pointerId) {
    onPadPointerUp(e);
  }
}

function onPadPointerUp(e) {
  if (canvasDrag) {
    if (e && e.pointerId != null && canvasDrag.pointerId != null &&
        e.pointerId !== canvasDrag.pointerId) return;
    const drag = canvasDrag;
    cancelPadMoveFrame();
    // 先补齐最后一次 pointermove 的坐标，松手位置才不会落后一帧。
    drag.lastX = Number.isFinite(drag.lastX) ? drag.lastX : drag.sx;
    drag.lastY = Number.isFinite(drag.lastY) ? drag.lastY : drag.sy;
    applyPadMoveFrame();
    canvasDrag = null;
    drag.el?.classList.remove("canvas-dragging");
    try { drag.el?.releasePointerCapture?.(drag.pointerId); } catch {}
    // fitCanvas 已经按 draft 夹紧并写入了样式，lastCanvasFit 就是夹紧后的
    // 真实中心；直接持久化有效位移即可。原来这里松手要连跑两次 fitCanvas，
    // 现在合并成一次。
    const adj = loadCanvasAdjust();
    if (lastCanvasFit) {
      adj.dx = lastCanvasFit.cx - lastCanvasFit.autoCx;
      adj.dy = lastCanvasFit.cy - lastCanvasFit.autoCy;
    } else {
      adj.dx = drag.dx;
      adj.dy = drag.dy;
    }
    saveCanvasAdjust(adj);
    canvasAdjustDraft = null;
    return;
  }
  if (!padDrag) return;
  if (e && e.pointerId != null && padDrag.pointerId != null &&
      e.pointerId !== padDrag.pointerId) return;
  const drag = padDrag;
  cancelPadMoveFrame();
  drag.lastX = Number.isFinite(drag.lastX) ? drag.lastX : drag.sx;
  drag.lastY = Number.isFinite(drag.lastY) ? drag.lastY : drag.sy;
  applyPadMoveFrame();
  padDrag = null;
  try { drag.el?.releasePointerCapture?.(drag.pointerId); } catch {}
  const layout = loadPadLayout();
  layout[drag.sel] = { dx: drag.dx, dy: drag.dy, scale: drag.scale };
  savePadLayout(layout);
  // 拖动结束后按新的按键位置重新给画面让位
  scheduleFitCanvas(60);
}

/**
 * 不聚焦原生控件的滑杆。
 *
 * 全屏内出现 <input type="range"> 时，部分手机浏览器/WebView 会弹
 * 「检测到你在输入，是否退出全屏？」；布局编辑器里的两个滑杆正是全屏内
 * 唯一的输入控件，是这一回归的主要来源。这里用 div + Pointer Events 实现，
 * 保留 `value` 属性（字符串）与 `input` 事件，调用方和探针无需特殊处理。
 */
function makeSlider(id, label, min, max, step) {
  const el = document.createElement("span");
  el.id = id;
  el.className = "rt-slider";
  el.setAttribute("role", "slider");
  el.setAttribute("aria-label", label);
  el.setAttribute("aria-valuemin", String(min));
  el.setAttribute("aria-valuemax", String(max));
  el.innerHTML =
    '<span class="rt-slider-track"></span>' +
    '<span class="rt-slider-fill"></span>' +
    '<span class="rt-slider-thumb"></span>';

  const fill = el.querySelector(".rt-slider-fill");
  const thumb = el.querySelector(".rt-slider-thumb");
  let value = min;

  const snap = (n) => {
    const steps = Math.round((n - min) / step);
    const v = min + steps * step;
    return Math.min(max, Math.max(min, Number(v.toFixed(4))));
  };
  const fmt = (v) => String(Number(v.toFixed(4)));
  const paint = () => {
    const ratio = (value - min) / (max - min);
    const pct = `${(Math.min(1, Math.max(0, ratio)) * 100).toFixed(2)}%`;
    fill.style.width = pct;
    thumb.style.left = pct;
    el.setAttribute("aria-valuenow", fmt(value));
  };

  Object.defineProperty(el, "value", {
    configurable: false,
    get: () => fmt(value),
    set: (v) => {
      const n = Number(v);
      value = Number.isFinite(n) ? snap(n) : min;
      paint();
    },
  });

  const setFromClientX = (clientX) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0) return;
    const ratio = (clientX - r.left) / r.width;
    const next = snap(min + ratio * (max - min));
    if (next === value) return;
    value = next;
    paint();
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };

  el.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    el.classList.add("dragging");
    try { el.setPointerCapture(e.pointerId); } catch {}
    setFromClientX(e.clientX);
  });
  el.addEventListener("pointermove", (e) => {
    if (!el.classList.contains("dragging")) return;
    e.preventDefault();
    e.stopPropagation();
    setFromClientX(e.clientX);
  });
  const endDrag = (e) => {
    if (!el.classList.contains("dragging")) return;
    el.classList.remove("dragging");
    try { el.releasePointerCapture(e.pointerId); } catch {}
  };
  el.addEventListener("pointerup", endDrag);
  el.addEventListener("pointercancel", endDrag);

  el.value = min;
  return el;
}

/** 编辑器挂在当前全屏元素里：EJS 菜单进的全屏是 #game，挂在 .play-stage 会不可见。 */
function padEditorHost() {
  return fullscreenElement() || document.querySelector(".play-stage");
}

function openPadEditor() {
  if (padEdit) return;
  if (!state.emulatorReady) {
    toast("开始游戏后再调整手柄布局");
    return;
  }
  const host = padEditorHost();
  if (!host) return;
  document.body.classList.add("pad-editing");
  const box = document.createElement("div");
  box.id = "pad-editor";
  box.className = "pad-editor";
  box.innerHTML =
    '<span class="tip">拖动按键 / 画面调整位置</span>' +
    '<span class="pad-ctl">大小</span>' +
    '<span class="pad-ctl">画面</span>' +
    '<button type="button" id="pad-reset" class="btn ghost">重置</button>' +
    '<button type="button" id="pad-done" class="btn">完成</button>';
  const padSize = makeSlider("pad-size", "按键大小", 0.6, 1.8, 0.05);
  const canvasSize = makeSlider("canvas-size", "画面大小", 0.5, 1, 0.02);
  // 插到对应的说明文字后面，保持「大小 [滑杆] 画面 [滑杆]」的可读顺序
  const ctl = box.querySelectorAll(".pad-ctl");
  ctl[0].after(padSize);
  ctl[1].after(canvasSize);
  host.appendChild(box);
  padEdit = {
    selected: null,
    box,
    range: box.querySelector("#pad-size"),
    canvasRange: box.querySelector("#canvas-size"),
  };
  // 滑杆初值跟已保存的画面缩放保持一致，避免一打开就显示 1（实际不是 1）
  padEdit.canvasRange.value = String(loadCanvasAdjust().scale);

  box.querySelector("#pad-done").addEventListener("click", closePadEditor);
  box.querySelector("#pad-reset").addEventListener("click", () => {
    prefsMapDelete("padLayout", systemPrefKey());
    prefsMapDelete("canvasAdjust", systemPrefKey());
    canvasAdjustDraft = null;
    for (const item of PAD_ITEMS) applyPadItem(item.sel, null);
    padEdit.selected = null;
    padEdit.range.value = "1";
    padEdit.canvasRange.value = "1";
    syncPadSelection();
    fitCanvas();
    toast("已恢复默认布局");
  });
  padEdit.range.addEventListener("input", () => {
    if (!padEdit?.selected) return;
    const sel = padEdit.selected;
    const layout = loadPadLayout();
    const cfg = Object.assign({ dx: 0, dy: 0, scale: 1 }, layout[sel] || {});
    cfg.scale = Number(padEdit.range.value);
    layout[sel] = cfg;
    savePadLayout(layout);
    applyPadItem(sel, cfg);
    // 按键变高/变小后，画面可用区跟着变
    scheduleFitCanvas(60);
  });
  padEdit.canvasRange.addEventListener("input", () => {
    const adj = loadCanvasAdjust();
    adj.scale = Number(padEdit.canvasRange.value) || 1;
    saveCanvasAdjust(adj);
    fitCanvas();
    // 同步下一帧再算一次：拖动滑杆过程中可用区可能刚因画面变化而更新
    scheduleFitCanvas(0);
  });

  // 编辑时拦住游戏输入（EmulatorJS 监听的是 touch 事件）。
  // 指针事件是唯一拖拽事件流；touch 监听只用于挡住 EJS，不再参与拖拽计算。
  document.addEventListener("pointerdown", onPadPointerDown, true);
  document.addEventListener("pointermove", onPadPointerMove, { capture: true, passive: false });
  document.addEventListener("pointerup", onPadPointerUp, true);
  document.addEventListener("pointercancel", onPadPointerUp, true);
  document.addEventListener("lostpointercapture", onPadPointerLost, true);
  document.addEventListener("touchstart", stopPadTouch, { capture: true, passive: false });
  document.addEventListener("touchmove", stopPadTouch, { capture: true, passive: false });
  document.addEventListener("touchend", stopPadTouch, { capture: true, passive: false });
  document.addEventListener("touchcancel", stopPadTouch, { capture: true, passive: false });
  try {
    window.EJS_emulator?.pause?.();
  } catch {}
}

function closePadEditor() {
  if (!padEdit) return;
  document.removeEventListener("pointerdown", onPadPointerDown, true);
  document.removeEventListener("pointermove", onPadPointerMove, true);
  document.removeEventListener("pointerup", onPadPointerUp, true);
  document.removeEventListener("pointercancel", onPadPointerUp, true);
  document.removeEventListener("lostpointercapture", onPadPointerLost, true);
  document.removeEventListener("touchstart", stopPadTouch, true);
  document.removeEventListener("touchmove", stopPadTouch, true);
  document.removeEventListener("touchend", stopPadTouch, true);
  document.removeEventListener("touchcancel", stopPadTouch, true);
  padEdit.box.remove();
  padEdit = null;
  cancelPadMoveFrame();
  padDrag = null;
  canvasDrag?.el?.classList.remove("canvas-dragging");
  canvasDrag = null;
  canvasAdjustDraft = null;
  document.querySelectorAll(".pad-selected").forEach((el) => el.classList.remove("pad-selected"));
  document.body.classList.remove("pad-editing");
  applyPadLayout();
  scheduleFitCanvas(60);
  try {
    window.EJS_emulator?.play?.();
  } catch {}
}

/**
 * 在 EmulatorJS 右上角汉堡菜单栏里塞一个「布局」按钮。
 *
 * 为什么不用 window.EJS_Buttons：`buildButtonOptions()` 对默认按钮表里没有的
 * key 会先 `console.warn(... is not a valid button)` 然后 `continue`，
 * 后面那段 `custom: true → mergedButtonOptions[key] = {...}` 的分支永远进不去，
 * 自定义按钮实际加不进去（源码 src/emulator.js:1330 与 min 版同构）。
 * 所以改成菜单栏建好后自己 append，样式直接复用 .ejs_menu_button。
 */
const MENU_PAD_BTN_ID = "rt-menu-pad-layout";
function injectMenuPadButton() {
  const menu = document.querySelector(".ejs_menu_bar");
  if (!menu) return false;
  if (menu.querySelector("#" + MENU_PAD_BTN_ID)) return true;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.id = MENU_PAD_BTN_ID;
  btn.className = "ejs_menu_button";
  // 四向箭头：让「这个按钮是调布局」能一眼看出来，和顶栏的图标一致
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v16M4 12h16M12 4L9.5 6.5M12 4l2.5 2.5M12 20l-2.5-2.5M12 20l2.5-2.5M4 12l2.5-2.5M4 12l2.5 2.5M20 12l-2.5-2.5M20 12l-2.5 2.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
    '<span class="ejs_menu_text">布局</span>';
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    // 点完先把菜单收起来，免得编辑条和菜单栏叠在一起
    try {
      window.EJS_emulator?.menu?.close?.();
    } catch {}
    openPadEditor();
  });
  // 不要追加到最右端：EJS 的「退出」按钮本来就是最后一项，贴着屏幕边缘，
  // 手机边缘手势/误触很容易点到它。把「布局」放在退出左边一格。
  const exitBtn = menu.lastElementChild;
  if (exitBtn && exitBtn.classList && exitBtn.classList.contains("ejs_menu_button")) {
    menu.insertBefore(btn, exitBtn);
  } else {
    menu.appendChild(btn);
  }
  return true;
}

/**
 * 菜单栏是 EmulatorJS 在 core 加载过程中建的，时机不固定：
 * 用 EJS_onGameStart 兜一次，再加 MutationObserver + 轮询兜底。
 */
function armMenuPadButton() {
  if (injectMenuPadButton()) return;
  try {
    const mo = new MutationObserver(() => {
      if (injectMenuPadButton()) mo.disconnect();
    });
    mo.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => mo.disconnect(), 60000);
  } catch {}
  let tries = 0;
  const timer = setInterval(() => {
    if (injectMenuPadButton() || ++tries > 120) clearInterval(timer);
  }, 500);
}

const START_HINT = "正在启动模拟器…";

/**
 * 缓存 ROM 的进度文案。loaded 是 fetch 解压后的字节，只有 total 被确认
 * 是原始大小时才能算百分比；total 缺失或不可信时按已下载 MB 显示，避免把
 * gzip 压缩长度当分母导致提前显示 100%。
 *
 * 文案保持中性、不写「首次」：杀掉飞牛后系统可能清掉 IndexedDB，
 * 同一台设备再进会重新下载，写「首次」与「缓存失效重下」自相矛盾。
 */
function formatRomCacheProgress(loaded, total, isDecoded) {
  const safeLoaded = Number.isFinite(loaded) && loaded > 0 ? loaded : 0;
  if (isDecoded && Number.isFinite(total) && total > 0 && safeLoaded <= total) {
    const pct = Math.max(0, Math.min(100, Math.round((safeLoaded / total) * 100)));
    return `正在缓存 ROM… ${pct}%`;
  }
  return `正在下载 ROM… ${(safeLoaded / 1048576).toFixed(1)} MB`;
}

function showStartHint() {
  if ($("#start-hint")) return;
  const stage = $(".play-stage");
  if (!stage) return;
  const el = document.createElement("div");
  el.id = "start-hint";
  el.className = "start-hint";
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "polite");
  const text = document.createElement("span");
  text.className = "start-hint-text";
  text.textContent = START_HINT;
  const bar = document.createElement("span");
  bar.className = "start-hint-bar";
  bar.hidden = true;
  const fill = document.createElement("span");
  fill.className = "start-hint-fill";
  bar.appendChild(fill);
  el.append(text, bar);
  stage.appendChild(el);
}

/**
 * 全 App 唯一进度提示（固定舞台顶部）。
 * text 表达当前阶段；只有 pct 有值时才显示进度条，避免百分比和
 * x.xxMB 两套进度来回切换。重复调用只改文案，不重建节点。
 */
function setStartHint(text, pct) {
  if (!$("#start-hint")) showStartHint();
  const el = $("#start-hint");
  if (!el) return;
  const textEl = el.querySelector(".start-hint-text");
  if (textEl) textEl.textContent = text;
  else el.textContent = text;
  const bar = el.querySelector(".start-hint-bar");
  const fill = el.querySelector(".start-hint-fill");
  const hasPct = Number.isFinite(pct);
  if (bar && fill) {
    bar.hidden = !hasPct;
    if (hasPct) fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
  }
}

function hideStartHint() {
  $("#start-hint")?.remove();
}

/**
 * EJS 自带的 .ejs_loading_text（bottom:20px，核心/ROM 下载、解压）不再直接
 * 展示，但它是「模拟器走到哪一步」的唯一信号：翻译成同一套顶部提示。
 * 进度数字只在 EJS 自己给出百分比时沿用；MB 文本不展示，避免第二套进度。
 */
function ejsStageForText(raw) {
  const t = String(raw || "").trim();
  if (!t) return null;
  const m = /(\d{1,3})\s*%/.exec(t);
  const pct = m ? Math.max(0, Math.min(100, Number(m[1]))) : null;
  if (/下载游戏数据|Download Game Data/i.test(t)) {
    return { text: pct == null ? "正在下载 ROM…" : `正在下载 ROM… ${pct}%`, pct };
  }
  if (/下载游戏核心|Download Game Core/i.test(t)) {
    return { text: pct == null ? "正在加载模拟器核心…" : `正在加载模拟器核心… ${pct}%`, pct };
  }
  if (/解压游戏核心|Decompress Game Core/i.test(t)) {
    return { text: "正在解压模拟器核心…", pct: null };
  }
  if (/解压游戏数据|Decompress Game Data/i.test(t)) {
    return { text: "正在解压 ROM…", pct: null };
  }
  if (/正在加载|Loading|启动|Starting/i.test(t)) {
    return { text: "正在启动模拟器…", pct: null };
  }
  return null;
}

function watchEjsStage() {
  const root = document.getElementById("game");
  if (!root) return;
  const apply = () => {
    const el = root.querySelector(".ejs_loading_text");
    if (!el) return;
    // 真错误优先：撤掉我们的提示，让 EJS 的错误文字单独显示（CSS 已置顶）。
    if (el.classList.contains("ejs_error_text")) {
      hideStartHint();
      return;
    }
    if (state.emulatorReady) return;
    const stage = ejsStageForText(el.textContent || el.innerText);
    if (stage) setStartHint(stage.text, stage.pct);
  };
  try {
    const mo = new MutationObserver(apply);
    mo.observe(root, { childList: true, subtree: true, characterData: true });
  } catch {}
}
