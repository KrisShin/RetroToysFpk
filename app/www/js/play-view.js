"use strict";
/* 自动启动、画面尺寸适配与全屏切换（与 play.js 按加载顺序共享全局作用域） */
// ---------------------------------------------------------------- 自动启动

/*
 * 不再让用户点 EJS 的「开始游戏」。
 *
 * 实现方式是「隐藏按钮 + 程序化点击」而不是 EJS_startOnLoaded = true：
 *  - 有存档询问时，用户点「加载并继续」本身就是一次手势，点击发生在这个
 *    回答之后，WebAudio 的粘性用户激活仍有效；
 *  - 同时保留启动前预写 SRAM 的窗口（自动启动不能早于用户回答）；
 *  - 没有存档时直接自动启动，音频若被挂起，由 ensureAudio 提示点画面开启。
 * 自动点击失败（按钮迟迟不出现）时 12 秒后把按钮显示出来兜底。
 */
function rtStartButton() {
  return document.querySelector("#game .ejs_start_button");
}

function canAutoStart() {
  return state.loadAnswered || !state.pendingLoad;
}

function revealStartButton() {
  const host = $("#game");
  if (host) host.classList.remove("rt-autostart");
}

function clickStartButton() {
  if (state.autoStartClicked) return true;
  const btn = rtStartButton();
  if (!btn) return false;
  state.autoStartClicked = true;
  clearTimeout(state.autoStartTimer);
  state.autoStartTimer = 0;
  try {
    disablePersistedCheats();
    btn.click();
    console.info("[start] 已自动开始游戏");
  } catch (err) {
    console.warn("[start] 自动点击开始失败", err);
    state.autoStartClicked = false;
    revealStartButton();
    return false;
  }
  return true;
}

function scheduleAutoStartFallback() {
  if (state.autoStartTimer) return;
  state.autoStartTimer = setTimeout(() => {
    state.autoStartTimer = 0;
    if (state.emulatorReady || state.autoStartClicked || !canAutoStart()) return;
    revealStartButton();
    if (rtStartButton()) toast("自动启动未完成，请点「开始游戏」");
    else toast("模拟器启动较慢，请稍候…");
  }, 12000);
}

function maybeAutoStart() {
  if (!canAutoStart()) return;
  if (!clickStartButton()) scheduleAutoStartFallback();
}

/** 轮询等待 EJS 创建开始按钮；用户回答存档询问后才允许点击。 */
function armAutoStart() {
  const timer = setInterval(() => {
    if (state.autoStartClicked || state.emulatorReady) {
      clearInterval(timer);
      return;
    }
    if (!canAutoStart()) return;
    if (clickStartButton()) clearInterval(timer);
  }, 100);
  setTimeout(() => clearInterval(timer), 180000);
}

// ---------------------------------------------------------------- 画面尺寸

/** 读取 :root 上由 env(safe-area-inset-*) 填充的安全区尺寸（px）。 */
function safeInset(name) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function isCoarsePointer() {
  return !!(window.matchMedia && matchMedia("(pointer: coarse)").matches);
}

function isPortraitViewport() {
  if (window.matchMedia) {
    const mq = matchMedia("(orientation: portrait)");
    if (typeof mq.matches === "boolean") return mq.matches;
  }
  return window.innerHeight >= window.innerWidth;
}

/**
 * 虚拟手柄是浮在画面上的（EmulatorJS 用绝对定位），舞台本身不知道它的存在。
 * 量出按键区域实际占用的底部高度，让 fitCanvas 把画面放进「手柄上方」的可用区：
 *  - 竖屏：方向键 / A、B / 肩键 / 底部功能键整体都算进去，画面不再和手柄打架；
 *  - 横屏：左右手柄落在画面两侧的黑边里，只需避开底部居中的功能键排。
 * 桌面（鼠标）不预留，保持原来的满屏居中。
 */
function padReserveBottom(host) {
  if (!isCoarsePointer()) return 0;
  const sr = host.getBoundingClientRect();
  const portrait = isPortraitViewport();
  const selectors = portrait
    ? [
        ".ejs_virtualGamepad_left",
        ".ejs_virtualGamepad_right",
        ".ejs_virtualGamepad_top",
        ".ejs_virtualGamepad_bottom",
        // 布局编辑器允许把单个按键拖出容器，所以按键本身也要量
        ".b_l",
        ".b_r",
        ".b_a",
        ".b_b",
        ".b_x",
        ".b_y",
        ".b_start",
        ".b_select",
        ".ejs_dpad_main",
      ]
    : [".ejs_virtualGamepad_bottom"];
  let top = Infinity;
  for (const sel of selectors) {
    const el = document.querySelector("#game " + sel);
    if (!el) continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    if (r.bottom <= sr.top || r.top >= sr.bottom) continue;
    top = Math.min(top, r.top);
  }
  if (!Number.isFinite(top)) return 0;
  const reserve = Math.max(0, sr.bottom - top + 8);
  // 布局编辑器允许把按键拖得很高，这里设上限，避免画面被压到不可用
  return Math.min(reserve, sr.height * 0.45);
}

// 最近一次 fitCanvas 的结果，拖动画面结束时用它换算出「夹紧后」的有效位移
let lastCanvasFit = null;

/**
 * 按核心真实的显示宽高比（含 PAR 修正）把 canvas 缩放到舞台内最大尺寸。
 * canvas 的像素缓冲跟随 CSS 尺寸，所以这里写内联 px 即可让画面铺满可用区域，
 * 同时保持核心的宽高比，不产生额外黑边。
 *
 * 可用区 = 舞台 − 刘海安全区 − 虚拟手柄占用区。竖屏时可用区上移，
 * 画面随之上移；横屏时扣掉底部功能键高度；桌面没有任何预留，行为不变。
 */
function fitCanvas() {
  const stage = $(".play-stage");
  const host = $("#game");
  const cv = $("#game canvas");
  if (!stage || !host || !cv) return;
  let aspect = 4 / 3;
  try {
    const gm = window.EJS_emulator?.gameManager;
    const a = gm?.getVideoDimensions?.("aspect");
    if (typeof a === "number" && a > 0.1 && a < 10) aspect = a;
  } catch {}
  // canvas 的定位父级是 #game，所以尺寸和坐标都以宿主为准：
  // 窗口化时宿主正好铺满舞台，全屏时无论是舞台还是 #game 自身全屏，
  // 宿主都会变成视口大小，量它都能拿到正确的可用区。
  const hostW = host.clientWidth;
  const hostH = host.clientHeight;
  if (hostW <= 0 || hostH <= 0) return;

  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  const inFullscreen = !!fsEl && (fsEl === stage || fsEl === host);
  const coarse = isCoarsePointer();
  const insetLeft = safeInset("--safe-left");
  const insetRight = safeInset("--safe-right");
  // 窗口化时舞台顶栏已经让出状态栏，只有全屏才需要在宿主内部再躲一次刘海
  const insetTop = inFullscreen ? safeInset("--safe-top") : 0;
  // 页面内横屏时手柄会叠在舞台里，按旋转后的 getBoundingClientRect 预留
  // 底部空间会严重压缩画布；横屏直接铺满舞台，手柄叠加在黑色区域上。
  const landMode = document.body.classList.contains("rt-land");
  const insetBottom = landMode
    ? 0
    : Math.max(padReserveBottom(host), coarse ? safeInset("--safe-bottom") : 0);

  const availW = hostW - insetLeft - insetRight;
  const availH = hostH - insetTop - insetBottom;
  if (availW <= 0 || availH <= 0) return;
  // 自动最佳尺寸：先按宽高比铺满可用区，再取整到偶数（某些 core 对奇数敏感）
  let autoW = availW, autoH = autoW / aspect;
  if (autoH > availH) { autoH = availH; autoW = autoH * aspect; }
  autoW = Math.max(2, Math.round(autoW / 2) * 2);
  autoH = Math.max(2, Math.round(autoH / 2) * 2);
  const autoCx = Math.round(insetLeft + availW / 2);
  const autoCy = Math.round(insetTop + availH / 2);

  // 用户微调层：在自动值上再乘缩放、加位移。尺寸仍要夹回可用区，
  // 否则缩小后留出的边距会被放大填满，甚至把画面顶到屏幕外。
  const adj = canvasAdjustDraft || loadCanvasAdjust();
  let w = Math.max(2, Math.round((autoW * adj.scale) / 2) * 2);
  let h = Math.max(2, Math.round((autoH * adj.scale) / 2) * 2);
  if (w > availW) w = Math.max(2, Math.floor(availW / 2) * 2);
  if (h > availH) h = Math.max(2, Math.floor(availH / 2) * 2);

  // canvas 的 left/top 表示中心点（CSS translate(-50%,-50%)），
  // 拖动后的中心再夹一次，保证四条边都不越出宿主可用区。
  const clampCenter = (v, lo, hi) => {
    const a = Math.ceil(lo), b = Math.floor(hi);
    if (b < a) return Math.round((lo + hi) / 2);
    return Math.min(Math.max(Math.round(v), a), b);
  };
  const cx = clampCenter(autoCx + adj.dx, insetLeft + w / 2, hostW - insetRight - w / 2);
  const cy = clampCenter(autoCy + adj.dy, insetTop + h / 2, hostH - insetBottom - h / 2);
  lastCanvasFit = { autoCx, autoCy, cx, cy, w, h };
  const leftCss = cx + "px";
  const topCss = cy + "px";
  const wCss = w + "px";
  const hCss = h + "px";

  // 尺寸/位置没变就不写内联样式：手机地址栏收起/展开会连续触发 resize，
  // 反复改 canvas 尺寸会让核心重建缓冲，表现为掉帧和音频爆音。
  if (
    cv.style.width === wCss &&
    cv.style.height === hCss &&
    cv.style.left === leftCss &&
    cv.style.top === topCss
  ) {
    positionFpsBadge();
    return;
  }
  cv.style.width = wCss;
  cv.style.height = hCss;
  cv.style.left = leftCss;
  cv.style.top = topCss;
  positionFpsBadge();
}

let fitTimer = 0;
function scheduleFitCanvas(delay = 150) {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(fitCanvas, delay);
}

window.addEventListener("resize", () => scheduleFitCanvas(150));
window.addEventListener("orientationchange", () => setTimeout(fitCanvas, 300));

/**
 * 全屏时必须保留一个自己的「退出全屏」入口：手势被拦截后，不能再指望
 * 飞牛浏览器自带的下滑手势退出；EJS 菜单也可能被收起。按钮挂进全屏
 * 元素内部（top layer 只渲染全屏元素的后代），退出全屏时移除。
 */
function rtSyncFullscreenExitButton() {
  const host = document.getElementById("game");
  if (!host) return;
  let btn = host.querySelector(".rt-fs-exit");
  if (!fullscreenElement()) {
    if (btn) btn.remove();
    return;
  }
  if (btn) return;
  btn = document.createElement("button");
  btn.type = "button";
  btn.className = "rt-fs-exit";
  btn.setAttribute("aria-label", "退出全屏");
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">' +
    '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" fill="none" ' +
    'stroke="currentColor" stroke-width="1.8" stroke-linecap="round" ' +
    'stroke-linejoin="round"/></svg><span>退出全屏</span>';
  // 不要让按下事件冒泡到 EJS 的宿主监听（会聚焦 #game / 收起菜单）
  for (const name of ["pointerdown", "mousedown", "touchstart"]) {
    btn.addEventListener(name, (e) => e.stopPropagation(), { passive: true });
  }
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) {
      try { exit.call(document); } catch {}
    }
    rtUnlockOrientation();
  });
  host.appendChild(btn);
}
// 进入/退出全屏后可用区（刘海、手柄位置）会变，重新量一次。
// 全屏元素切换时把已经打开的布局编辑器搬进新的顶层元素：
// 全屏只渲染 top layer 里的内容，留在外面会让编辑条「消失」，点击落到
// EJS 菜单/退出按钮上，用户看到的就是「调布局却弹退出全屏」。
function onFullscreenChange() {
  scheduleFitCanvas(120);
  // 方向：进入全屏统一锁横屏（顶栏按钮、EJS 菜单、脚本调用三条路径都覆盖），
  // 退出全屏立即解锁，避免系统手势退出后把方向锁留给下一次会话。
  if (fullscreenElement()) {
    rtLockLandscape();
    // 有的 WebView 要等全屏动画结束才接受锁定，补一次。
    setTimeout(rtLockLandscape, 250);
  } else {
    rtUnlockOrientation();
  }
  rtSyncFullscreenExitButton();
  // 全屏切换时如果焦点还停在输入控件上，部分手机会立刻弹「是否退出全屏」，
  // 进入全屏前先释放焦点（#game 这类 tabindex=-1 的宿主不处理，键盘仍可用）。
  const active = document.activeElement;
  if (active && active !== document.body && active.tagName &&
      (active.tagName === "INPUT" || active.tagName === "TEXTAREA" ||
       active.tagName === "SELECT" || active.isContentEditable)) {
    try { active.blur(); } catch {}
  }
  if (rtTouchCapable()) {
    // EJS 在某些设置变更后会重建菜单监听和音量条，全屏切换时补一次加固
    try { rtDisarmMenuAutoShow(); } catch {}
    try { rtHardenVolumeSlider(); } catch {}
  }
  if (!padEdit) return;
  const host = padEditorHost();
  if (host && padEdit.box.parentElement !== host) host.appendChild(padEdit.box);
}
document.addEventListener("fullscreenchange", onFullscreenChange);
document.addEventListener("webkitfullscreenchange", onFullscreenChange);
