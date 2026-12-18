"use strict";
/* 播放页核心：路径/构建号、状态、基础工具、全屏与方向锁辅助（与后续 play-*.js / play.js 共享全局作用域） */
/**
 * 播放页：把 EmulatorJS 接到本地后端。
 *
 * 关键点：
 *  - EJS_pathtodata 指向本应用内的 emulatorjs/ 目录，完全离线，不依赖 CDN。
 *  - EJS_core 用「核心名」（如 fceumm），EmulatorJS 会直接使用它。
 *  - 存档走服务端：saveState/loadState/saveSave/loadSave 事件全部接管。
 */

const API = (() => {
  // 优先使用服务端注入的 <base>（真实网关前缀），不依赖地址栏尾斜杠
  const el = document.querySelector("base[href]");
  if (el) {
    try {
      const p = new URL(el.getAttribute("href"), location.href).pathname.replace(/\/+$/, "");
      if (p) return p;
    } catch {}
  }
  // 没有 <base> 时回退到从当前路径推导
  const m = /^\/app\/[^/]+/.exec(location.pathname);
  return m ? m[0] : "";
})();

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const gameId = params.get("id") || "";
// HTML 会给 play.js 的 src 注入 ?v=<BUILD_ID>；这里读回自己的构建号，
// 写进诊断事件，下次排查缓存/版本问题时不用再猜实际加载了哪一版前端。
const RT_BUILD = (() => {
  try {
    const src = document.currentScript && document.currentScript.src;
    return src ? new URL(src).searchParams.get("v") || "" : "";
  } catch {
    return "";
  }
})();

/*
 * iOS WebView 切后台回来时，原生 requestAnimationFrame 可能被持续节流到
 * 1–5Hz，而 document.visibilityState 仍是 visible；核心主循环靠 rAF 驱动，
 * 表现就是 1–5 FPS、音频正常、页面不报错。看门狗判定恢复过慢后打开
 * __rtRafFallbackEnabled，下一次 rAF 间隔仍超过 250ms 时用 16ms 定时器代跑，
 * 原生 rAF 连续 30 次恢复到 100ms 以内再退出降级。正常路径不受影响。
 */
(function installRafFallback() {
  if (typeof window.requestAnimationFrame !== "function") return;
  const nativeRaf = window.requestAnimationFrame.bind(window);
  const now = () => ((window.performance && performance.now) ? performance.now() : Date.now());
  let fallback = false;
  let fastCount = 0;
  window.requestAnimationFrame = function (cb) {
    const visible = document.visibilityState !== "hidden";
    let done = false;
    let timer = 0;
    // 上一次原生回调迟到了 250ms 以上：本次起用 16ms 定时器代跑。
    if (fallback && visible) {
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        cb(now());
      }, 16);
    }
    const scheduledAt = now();
    return nativeRaf((ts) => {
      const delay = now() - scheduledAt;
      if (window.__rtRafFallbackEnabled && visible) {
        if (delay > 250) {
          fallback = true;
          fastCount = 0;
        } else if (delay < 100 && fallback) {
          if (++fastCount > 30) {
            fallback = false;
            fastCount = 0;
          }
        } else if (delay >= 100) {
          fastCount = 0;
        }
      }
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      cb(ts);
    });
  };
})();

/*
 * 播放页顶栏空间有限，系统名统一用通用缩写（GBA / SFC / MD …），
 * 长名称留给游戏库列表。未知机型回退到服务端 label。
 */
const SYSTEM_SHORT_LABELS = {
  nes: "FC",
  snes: "SFC",
  gb: "GB",
  gbc: "GBC",
  gba: "GBA",
  segaMD: "MD",
  sega32x: "32X",
  segaMS: "SMS",
  segaGG: "GG",
  segaCD: "MCD",
  arcade: "街机",
  atari2600: "2600",
  atari7800: "7800",
  atari5200: "5200",
  pce: "PCE",
  ngp: "NGP",
  ws: "WS",
  lynx: "Lynx",
  vb: "VB",
  coleco: "Coleco",
  amiga: "Amiga",
  c64: "C64",
  cpc: "CPC",
  zx: "ZX",
};

const state = {
  game: null,
  system: null,
  saves: { sram: null, states: [] },
  // 金手指：服务端按账号+游戏保存，启动时合并进 EJS；changes 由
  // EJS 的 saveSettings() 触发回写。
  cheats: [],
  cheatsInitialized: false,
  // EJS 的 coreSpecific 设置（音量/控制/画面选项）从 NAS 读回，localStorage 仅缓存
  ejsServerSettings: null,
  /*
   * NAS 设置读取状态：pending（还在读/超时后重试中）、loaded、failed。
   * 只有 loaded 才允许把本地快照回写 NAS——超时后用默认值回写会把 NAS
   * 上的设置清空（手机上重新缓存 ROM、中继变慢时必现）。
   */
  ejsSettingsFetch: "pending",
  ejsSettingsLate: false,
  // 横竖屏偏好：随 EJS 设置（账号+游戏）同步到 NAS
  orientation: "portrait",
  // 重新进入前端前存到 sessionStorage 的即时状态，启动后自动恢复
  recoveryState: null,
  core: "",
  autoSaveTimer: null,
  emulatorReady: false,
  // 启动时的存档检测结果与用户选择（见 askLoadSave / applyPendingLoad）
  pendingLoad: null,
  loadOnStart: false,
  // 用户是否已经回答「是否加载」；未回答时自动存档也必须保持关闭。
  loadAnswered: false,
  // SRAM 在核心启动前就写进虚拟文件系统（见 armSramPreload）
  sramData: null,
  sramPromise: null,
  sramApplied: false,
  // 启动后从核心拿到的真实 SRAM 路径（缓存起来供下次预写参考）
  sramPath: "",
  // 最近一次已知的 SRAM 内容哈希：自动存档只在内容变化时上传，
  // 避免每 60 秒把 auto.sram 的 mtime 刷成最新、干扰选档。
  lastSramHash: 0,
  loading: false,
  loadApplied: false,
  loadRetryTimer: 0,
  startupLoadDone: false,
  // 自动启动：不再让用户点 EJS 的「开始游戏」
  autoStartClicked: false,
  autoStartTimer: 0,
};

function api(p) {
  return API + p;
}

async function fetchJSON(p, opts) {
  const res = await fetch(api(p), opts);
  if (!res.ok) {
    let msg = res.statusText;
    try {
      msg = (await res.json()).error || msg;
    } catch {}
    throw new Error(msg);
  }
  return res.json();
}

/**
 * 轻提示。第二个参数可选：{ label, onClick } 会渲染一个可点的操作按钮
 * （误触读档后的「撤销」就走这里）。带操作时停留更久，给用户反应时间。
 */
function toast(msg, action) {
  let el = $("#toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = "";
  const text = document.createElement("span");
  text.textContent = msg;
  el.appendChild(text);
  clearTimeout(toast._t);
  const hasAction = !!(action && action.label && typeof action.onClick === "function");
  if (hasAction) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action";
    btn.textContent = action.label;
    btn.addEventListener("click", () => {
      el.hidden = true;
      clearTimeout(toast._t);
      try { action.onClick(); } catch (err) { console.warn("[toast] 操作失败", err); }
    });
    el.appendChild(btn);
  }
  el.hidden = false;
  toast._t = setTimeout(() => (el.hidden = true), hasAction ? 8000 : 2400);
}

function showStageMsg(msg) {
  const el = $("#stage-msg");
  el.textContent = msg;
  el.hidden = false;
}

/** 当前全屏元素（含旧 WebKit 前缀）。全屏只能由用户点「全屏」按钮或 EJS 菜单触发。 */
function fullscreenElement() {
  return document.fullscreenElement || document.webkitFullscreenElement || null;
}

/*
 * 屏幕方向统一接管。
 *
 * EmulatorJS 只在自己的全屏按钮里调用 screen.orientation.lock()/unlock()；
 * 顶栏的「全屏」按钮、以及飞牛内置浏览器自带的下滑退全屏都不走那条路径。
 * 结果是 WebView 里留下一个「只锁过、没解锁」的方向锁：下一次进游戏明明
 * 已经全屏却转不过去，必须杀掉整个飞牛进程（Activity 重建）才恢复。
 * 两个功能看起来就像跷跷板。
 *
 * 这里不再依赖 EJS：进页面先解锁遗留锁；进入全屏统一锁横屏，退出全屏 /
 * 页面隐藏 / 离开时解锁。锁定失败（非全屏、权限不足）静默忽略。
 */
function rtOrientation() {
  return screen.orientation || screen.msOrientation || screen.mozOrientation || null;
}

function rtLockLandscape() {
  if (!fullscreenElement()) return;
  const so = rtOrientation();
  if (!so || typeof so.lock !== "function") return;
  try {
    const p = so.lock("landscape");
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {}
}

function rtUnlockOrientation() {
  const so = rtOrientation();
  if (!so || typeof so.unlock !== "function") return;
  try { so.unlock(); } catch {}
}

// 上一次会话若是在全屏里被系统手势/返回键打断，方向锁会残留到本次启动。
rtUnlockOrientation();
