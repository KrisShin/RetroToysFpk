"use strict";
/* 触摸事件兜底与浏览器默认手势拦截（与 play.js 按加载顺序共享全局作用域） */
/*
 * 全屏内的原生输入控件（尤其是 range）一旦拿到焦点，部分手机浏览器 /
 * WebView 就会弹「检测到你在输入，是否退出全屏？」。布局编辑器已经改用
 * 不聚焦的 div 滑杆，但 EmulatorJS 菜单栏里的音量条仍是原生 range，
 * 而且它就挨在「布局」按钮旁边，点开始 / 调布局时手指很容易误触。
 *
 * 只靠 focusin 再 blur 不够：有些 WebView 在 focus 的同一刻就弹提示。
 * 这里在焦点发生之前就拦住（pointerdown / touchstart / mousedown 的默认
 * 行为就是聚焦），并保留 focusin blur 作为兜底。只处理 range，不影响
 * EJS 设置面板里真正需要输入的文本框。
 */
function rtBlockRangeFocus(e) {
  if (!fullscreenElement()) return;
  const t = e.target;
  if (!t || t.tagName !== "INPUT" || t.type !== "range") return;
  // EJS 音量条：改用我们自己的坐标拖动，避免原生聚焦和原生拖动
  try {
    rtHardenVolumeSlider();
  } catch {}
  e.preventDefault();
}
for (const name of ["pointerdown", "touchstart", "mousedown"]) {
  document.addEventListener(name, rtBlockRangeFocus, { capture: true, passive: false });
}

document.addEventListener("focusin", (e) => {
  if (!fullscreenElement()) return;
  const t = e.target;
  if (t && t.tagName === "INPUT" && t.type === "range") {
    try { t.blur(); } catch {}
    return;
  }
  // 兜底：触屏全屏下连宿主 #game 也不保留焦点。EJS 的三处自动聚焦
  // （核心启动 / mousedown·touchstart / fullscreenchange）已由 EJS_noAutoFocus
  // 和下面的 rtGuardHostFocus 关掉，这里只防其他路径再次把焦点塞进来。
  if (t && t.id === "game" && rtTouchCapable()) {
    try { t.blur(); } catch {}
  }
}, true);

// ---------------------------------------------------------------- 触摸兼容事件兜底

/*
 * 手机浏览器 / WebView 在触摸之后会补发一套「兼容鼠标事件」
 * （mousemove / mousedown / mouseup / click）。EmulatorJS 的底部菜单栏
 * 恰好把 mousemove 当桌面鼠标手势用：只要指针位于屏幕底部
 * （y ≥ 视口高 - 菜单高 - 30）或正在向下移动，就显示菜单。
 *
 * 于是竖屏游玩时拖动画面、点画面下方的黑色留白，菜单会自己弹出来压在
 * 游戏画面和虚拟手柄上。下一次按虚拟手柄就可能点到菜单里的音量条
 * （全屏内 input 聚焦会触发系统「检测到你在输入，是否退出全屏」提示），
 * 或者直接点到「退出全屏」按钮 —— 用户看到的分别是「输入提示」、
 * 「菜单自己弹出来」和「移动画面偶尔退出全屏」。
 *
 * 处理分三层，都不改 emulatorjs/**：
 *  1. 摘掉 EJS 挂在 #game 上的 mousemove 自动弹菜单监听（触屏设备）；
 *  2. 在 #game 捕获阶段吞掉触摸派生的 mousemove/click，
 *     但放行菜单、设置面板、弹窗、编辑器等真正可点的控件；
 *  3. EJS 音量条在触屏上禁止原生聚焦，改为自己按坐标拖动。
 *
 * 只有「游戏已启动」后才安装：EJS 的开始按钮也是一个 div，
 * 靠兼容 click 启动，不能提前把它的 click 吞掉。
 */
const RT_GHOST_UI_ALLOW = [
  ".ejs_menu_bar",
  ".ejs_settings_parent",
  ".ejs_context_menu",
  ".ejs_cheat_parent",
  ".ejs_popup_container",
  ".ejs_popup_box",
  ".pad-editor",
  "button",
  "input",
  "select",
  "textarea",
  "a",
  "[role=button]",
  "[role=slider]",
  "[contenteditable]",
].join(",");

let rtLastTouchAt = 0;

function rtTouchCapable() {
  try {
    return navigator.maxTouchPoints > 0 || matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}

/**
 * 是否允许我们主动调用 element.focus()。
 *
 * 飞牛内置浏览器是 WebView 类环境，全屏里任何程序化聚焦都可能被系统当成
 * 「用户正在输入」，弹反钓鱼提示。因此触屏设备、以及任何全屏状态下都不主动
 * 聚焦；只有桌面 + 窗口化时保留原本的键盘可达性。
 */
function rtProgrammaticFocusAllowed() {
  return !rtTouchCapable() && !fullscreenElement();
}

/**
 * 包住 EJS 宿主元素（#game）的 focus()。
 *
 * EJS 运行时在三个地方直接调用 `this.elements.parent.focus()`（核心启动、
 * 画布 mousedown/touchstart、fullscreenchange），虽然都已受 config.noAutoFocus
 * 控制，但 noAutoFocus 只在页面加载时取一次值，没法感知「此刻是否全屏」。
 * 这里在元素方法层面动态拦截：触屏 + 全屏时直接忽略，从源头保证不会因为
 * 运行时聚焦触发系统提示；其他场景（桌面窗口化）照常聚焦，键盘输入不受影响。
 */
function rtGuardHostFocus(emu) {
  emu = emu || window.EJS_emulator;
  const host = emu && emu.elements && emu.elements.parent;
  if (!host || host.__rtFocusGuarded) return;
  host.__rtFocusGuarded = true;
  const nativeFocus = host.focus;
  if (typeof nativeFocus !== "function") return;
  host.focus = function (...args) {
    if (rtTouchCapable() && fullscreenElement()) return;
    return nativeFocus.apply(this, args);
  };
}

/** 兼容鼠标事件是否由触摸派生。WebView 不一定带 sourceCapabilities，用触摸时间兜底。 */
function rtIsGhostMouse(e) {
  const sc = e.sourceCapabilities;
  if (sc && sc.firesTouchEvents === true) return true;
  return performance.now() - rtLastTouchAt < 1200;
}

function rtInstallTouchGuards() {
  // 开始按钮也是 #game 里的 div、靠兼容 click 启动，启动前绝不能拦 click
  if (!window.EJS_emulator?.started) return;
  if (document.documentElement.dataset.rtTouchGuards === "1") return;
  document.documentElement.dataset.rtTouchGuards = "1";
  const markTouch = () => {
    rtLastTouchAt = performance.now();
  };
  for (const name of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
    document.addEventListener(name, markTouch, { capture: true, passive: true });
  }
  const swallowGhost = (e) => {
    if (!rtIsGhostMouse(e)) return;
    const t = e.target;
    if (t && t.closest && t.closest(RT_GHOST_UI_ALLOW)) return;
    // 挂在 document 捕获阶段：一定先于 EJS 挂在 #game 上的监听执行，
    // 即使事件目标就是 #game 本身（同一元素上捕获/冒泡按注册顺序触发）。
    e.stopImmediatePropagation();
    e.preventDefault();
  };
  // mousedown/mouseup 也要吞：EJS 在 mousedown 里会聚焦宿主、收起菜单，
  // 幽灵事件会让菜单状态在两次触摸之间乱跳。
  for (const name of ["mousemove", "mousedown", "mouseup", "click", "dblclick"]) {
    document.addEventListener(name, swallowGhost, true);
  }
}

/** 摘掉 EJS 的「鼠标贴近底部/向下移动就弹菜单」监听。 */
function rtDisarmMenuAutoShow() {
  const emu = window.EJS_emulator;
  const data = emu && emu.menu && emu.menu.mousemoveListener;
  if (!data) return;
  try {
    emu.removeEventListener(data);
  } catch {}
  try {
    emu.menu.mousemoveListener = null;
  } catch {}
}

/** 触屏上禁用 EJS 音量条的原生聚焦/拖动，自己按坐标驱动。 */
function rtHardenVolumeSlider() {
  const slider = document.querySelector('.ejs_volume_parent input[type="range"]');
  if (!slider || slider.dataset.rtTouchNoFocus === "1") return;
  slider.dataset.rtTouchNoFocus = "1";
  slider.tabIndex = -1;
  slider.style.touchAction = "none";
  let dragging = false;
  let pointerId = null;
  const setFromX = (clientX) => {
    const r = slider.getBoundingClientRect();
    if (!r.width) return;
    const min = Number(slider.min || 0);
    const max = Number(slider.max || 1);
    const ratio = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
    slider.value = String(min + (max - min) * ratio);
    // EJS 监听 mousemove/change，5ms 后自己读取 value 并应用音量
    slider.dispatchEvent(new Event("mousemove", { bubbles: true }));
  };
  const finish = () => {
    if (!dragging) return;
    dragging = false;
    try {
      if (pointerId != null) slider.releasePointerCapture(pointerId);
    } catch {}
    pointerId = null;
    slider.dispatchEvent(new Event("change", { bubbles: true }));
  };
  slider.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse") return;
    e.preventDefault();
    e.stopPropagation();
    dragging = true;
    pointerId = e.pointerId;
    try {
      slider.setPointerCapture(pointerId);
    } catch {}
    setFromX(e.clientX);
  }, true);
  slider.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    e.preventDefault();
    setFromX(e.clientX);
  }, true);
  slider.addEventListener("pointerup", finish, true);
  slider.addEventListener("pointercancel", finish, true);
  slider.addEventListener("lostpointercapture", finish, true);
  // 不支持 Pointer Events 的旧 WebView 走 touch
  slider.addEventListener("touchstart", (e) => {
    const t = e.touches[0];
    if (!t) return;
    e.preventDefault();
    dragging = true;
    setFromX(t.clientX);
  }, { capture: true, passive: false });
  slider.addEventListener("touchmove", (e) => {
    if (!dragging) return;
    const t = e.touches[0];
    if (!t) return;
    e.preventDefault();
    setFromX(t.clientX);
  }, { capture: true, passive: false });
  slider.addEventListener("touchend", (e) => {
    e.preventDefault();
    finish();
  }, { capture: true, passive: false });
  slider.addEventListener("touchcancel", finish, { capture: true, passive: false });
  // 只剩兼容鼠标事件的老 WebView：至少别让它拿到焦点
  slider.addEventListener("mousedown", (e) => {
    if (!rtIsGhostMouse(e)) return;
    e.preventDefault();
    if (Number.isFinite(e.clientX)) setFromX(e.clientX);
  }, true);
}

function rtHardenTouchInput() {
  if (!rtTouchCapable()) return; // 桌面鼠标保留 EJS 原生手势
  rtInstallTouchGuards();
  rtDisarmMenuAutoShow();
  rtHardenVolumeSlider();
}

// ---------------------------------------------------------------- 浏览器默认手势拦截
//
// 飞牛内置浏览器 / Android WebView 在页面里保留了一套系统手势：下滑退出
// 全屏、下拉刷新、边缘回弹、双指缩放、长按选择并弹出菜单、拖拽图片等。
// 虚拟手柄和 EmulatorJS 只消费 touch/pointer 事件本身，不依赖这些默认动作，
// 所以可以在「游玩区域」里统一 preventDefault。
//
// 三个约束：
//  1. 只拦默认动作，不 stopPropagation —— 虚拟手柄、EJS 菜单仍能收到事件；
//  2. 只在播放页的舞台内或全屏时生效，游戏库、文件列表不受影响；
//  3. 菜单 / 设置 / 输入框 / 布局编辑器走白名单，滚动、点按、输入保持可用。
// 注意绝不能拦 touchstart 的默认行为：EJS 的开始按钮、菜单和虚拟手柄都靠
// touchstart 之后的兼容 click / pointer 事件工作。

const RT_GESTURE_UI_ALLOW = [
  ".ejs_menu_bar",
  ".ejs_settings_parent",
  ".ejs_context_menu",
  ".ejs_cheat_parent",
  ".ejs_popup_container",
  ".ejs_popup_box",
  ".ejs_control_settings",
  ".pad-editor",
  ".save-prompt",
  ".play-head",
  ".play-side",
  ".saves",
  ".rt-fs-exit",
  "button",
  "input",
  "select",
  "textarea",
  "label",
  "a",
  "[role=button]",
  "[role=slider]",
  "[contenteditable]",
].join(",");

function rtInPlayContext(target) {
  if (fullscreenElement()) return true;
  return !!(target && target.closest && target.closest(".play-stage"));
}

function rtGestureUIAllowed(target) {
  return !!(target && target.closest && target.closest(RT_GESTURE_UI_ALLOW));
}

function rtBlockGesture(e) {
  if (!e.cancelable) return;
  if (!rtInPlayContext(e.target)) return;
  if (rtGestureUIAllowed(e.target)) return;
  e.preventDefault();
}

// touchmove 必须是非 passive，才能在 WebView 里真正取消滚动/下拉刷新/下滑退全屏。
for (const name of ["touchmove", "gesturestart", "gesturechange", "gestureend"]) {
  document.addEventListener(name, rtBlockGesture, { capture: true, passive: false });
}
// 长按弹菜单 / 选中文本 / 拖动元素 / 双击缩放 / Ctrl+滚轮缩放
for (const name of ["contextmenu", "selectstart", "dragstart", "dblclick", "wheel"]) {
  document.addEventListener(name, rtBlockGesture, { capture: true, passive: false });
}

function fmtTime(ms) {
  if (!ms) return "-";
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
