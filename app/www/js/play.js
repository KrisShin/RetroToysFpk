"use strict";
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

/*
 * 切后台 / 回前台：iOS WKWebView 会把页面的 AudioContext 挂起，回前台时
 * 没有用户手势无法重启音频设备；EmulatorJS 的主循环又依赖音频时钟，
 * 于是画面冻结、FPS 仍显示 60（核心目标帧率）。隐藏时先暂停主循环并挂起
 * 音频，回前台后等用户点一下画面再恢复——iOS 的音频解锁必须来自手势。
 */
let rtWasPlayingBeforeHidden = false;
let rtResumeWaiting = false;

function rtAudioContexts() {
  const out = new Set();
  try {
    const al = window.EJS_emulator && window.EJS_emulator.Module && window.EJS_emulator.Module.AL;
    if (al) {
      if (al.contexts) {
        for (const k in al.contexts) {
          const ctx = al.contexts[k] && al.contexts[k].audioCtx;
          if (ctx) out.add(ctx);
        }
      }
      if (al.currentCtx && al.currentCtx.audioCtx) out.add(al.currentCtx.audioCtx);
    }
    for (const master of rtAudioMasters) {
      if (master && master.context) out.add(master.context);
    }
  } catch (e) {}
  return Array.from(out);
}

function rtSuspendAudio() {
  for (const ctx of rtAudioContexts()) {
    try { if (ctx.state === "running") ctx.suspend().catch(() => {}); } catch (e) {}
  }
}

function rtResumeAudio() {
  for (const ctx of rtAudioContexts()) {
    try { if (ctx.state !== "running") ctx.resume().catch(() => {}); } catch (e) {}
  }
}

/** 切后台时松开可能被按住的加速/减速键，避免快进状态残留。 */
function rtReleaseSpeedInputs() {
  const emu = window.EJS_emulator;
  try {
    if (emu && emu.gameManager) {
      emu.gameManager.simulateInput(0, 27, 0);
      emu.gameManager.simulateInput(0, 29, 0);
    }
  } catch (e) {}
  try {
    document.querySelectorAll("#game .b_speed_fast, #game .b_speed_slow").forEach((el) => {
      el.classList.remove("ejs_virtualGamepad_button_down");
    });
  } catch (e) {}
}

function rtPauseForBackground() {
  const emu = window.EJS_emulator;
  rtWasPlayingBeforeHidden = !!(emu && emu.started && !emu.paused);
  rtReleaseSpeedInputs();
  if (rtWasPlayingBeforeHidden) {
    try { emu.pause(); } catch (e) {}
    // 只停核心还不够：Emscripten 主循环仍在跑，切后台期间会累积时间差，
    // 回前台后帧率会掉到个位数。按 EJS netplay 的做法把主循环一并暂停。
    try {
      if (emu.Module && emu.Module.pauseMainLoop) emu.Module.pauseMainLoop();
    } catch (e) {}
  }
  rtSuspendAudio();
  // 切后台是移动端最后一次可靠的落盘时机，页面可能不会再收到 pagehide。
  try { window.__rtFlushEjsSettings && window.__rtFlushEjsSettings(true); } catch (e) {}
  try { window.RT_PREFS && RT_PREFS.flush(); } catch (e) {}
}

/** iOS（含 fnOS App 的 WKWebView）才走「回前台立即状态保全重进」。 */
function rtIsIOS() {
  const ua = navigator.userAgent || "";
  if (/iP(hone|ad|od)/.test(ua)) return true;
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

function rtBytesToBase64(bytes) {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function rtBase64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 重新进入前把当前即时状态存到 sessionStorage（reload 后仍在）。 */
async function rtRecoveryReload() {
  const gm = window.EJS_emulator && window.EJS_emulator.gameManager;
  let data = null;
  // 刚回前台时核心可能还在挂起，第一次取不到状态就稍等再试一次。
  for (let attempt = 0; attempt < 2 && !data; attempt++) {
    try {
      if (gm && typeof gm.getState === "function") data = gm.getState();
    } catch (e) {
      console.warn("[recover] 保存当前进度失败", e);
    }
    if (!data || !data.length) {
      data = null;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 200));
    }
  }
  let saved = false;
  if (data && data.length) {
    try {
      sessionStorage.setItem("rt-recover-state", JSON.stringify({
        gameId,
        at: Date.now(),
        b64: rtBytesToBase64(data),
      }));
      saved = true;
    } catch (e) {
      console.warn("[recover] sessionStorage 写入失败", e);
    }
  }
  window.RT_DIAG.log("boot", {
    phase: "recovery_reload", result: saved ? "saved" : "no_state", gameId,
  });
  location.reload();
}

/** 启动时取回一次性恢复状态；过期或换游戏则丢弃。 */
function takeRecoveryState() {
  try {
    const raw = sessionStorage.getItem("rt-recover-state");
    if (!raw) return null;
    sessionStorage.removeItem("rt-recover-state");
    const obj = JSON.parse(raw);
    if (!obj || obj.gameId !== gameId || typeof obj.b64 !== "string") return null;
    if (!Number.isFinite(obj.at) || Date.now() - obj.at > 3 * 60 * 1000) return null;
    const data = rtBase64ToBytes(obj.b64);
    return data && data.length ? data : null;
  } catch (e) {
    return null;
  }
}

/**
 * 恢复后按「帧率」而不只是「帧号有没有动」判断健康度。
 * 实测切后台回来可能只有 ~5 FPS（帧号仍在缓慢前进），旧逻辑会误判为恢复成功。
 * 低于 24 FPS 时再给一次恢复机会，仍不行就提供一键重新进入。
 */
function rtResumeFrameWatch() {
  const emu = window.EJS_emulator;
  const gm = emu && emu.gameManager;
  if (!gm || typeof gm.getFrameNum !== "function") return;
  const nowMs = () => ((window.performance && performance.now) ? performance.now() : Date.now());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rate = async (ms) => {
    let f1, f2;
    try { f1 = gm.getFrameNum(); } catch (e) { return 0; }
    const t1 = nowMs();
    await sleep(ms);
    try { f2 = gm.getFrameNum(); } catch (e) { return 0; }
    const dt = (nowMs() - t1) / 1000;
    return dt > 0 ? (f2 - f1) / dt : 0;
  };
  const logRate = (result, fps) => window.RT_DIAG.log("boot", {
    phase: "resume_rate", result, fps: Math.round(fps * 10) / 10, gameId,
  });

  (async () => {
    await sleep(1500);
    let fps = await rate(1500);
    logRate("first", fps);
    if (fps >= 24) {
      window.RT_DIAG.log("boot", { phase: "resume_ok", result: "frames", fps: Math.round(fps * 10) / 10, gameId });
      return;
    }

    // 第一次尝试：原生 rAF 被节流时改用定时器驱动主循环
    window.__rtRafFallbackEnabled = true;
    try { if (emu.Module && emu.Module.resumeMainLoop) emu.Module.resumeMainLoop(); } catch (e) {}
    try { if (emu.paused) emu.play(); } catch (e) {}
    rtResumeAudio();
    fps = await rate(1500);
    logRate("fallback", fps);
    if (fps >= 24) {
      window.RT_DIAG.log("boot", { phase: "resume_ok", result: "fallback", fps: Math.round(fps * 10) / 10, gameId });
      toast("画面已恢复");
      return;
    }

    /*
     * 实测 iOS WKWebView 切后台回来后，核心主循环可能彻底停死：定时器正常、
     * 音频 running、帧号完全不涨，rAF 降级和软重启都救不回来，只有重建页面。
     * 这里对「几乎为 0 FPS」直接自动执行状态保全式重进，不再让用户手动点：
     * 先将即时状态写入 sessionStorage，reload 后自动恢复，进度不丢。
     * 6–24 FPS 属于「慢但活着」，保留手动「重新进入」，避免误伤慢场景。
     */
    if (fps < 6) {
      window.RT_DIAG.log("boot", {
        phase: "resume_auto_recover", result: "reload",
        fps: Math.round(fps * 10) / 10, gameId,
      });
      toast("画面已卡死，正在恢复进度…");
      setTimeout(rtRecoveryReload, 500);
      return;
    }

    window.RT_DIAG.log("ejs_fatal", {
      phase: "resume_slow", detail: "fps " + Math.round(fps * 10) / 10,
      fps: Math.round(fps * 10) / 10, gameId,
    });
    toast("画面恢复较慢，点这里重新进入", {
      label: "重新进入",
      onClick: rtRecoveryReload,
    });
  })();
}

/**
 * 性能采样（仅诊断开启时）：记录核心帧号增量、音频上下文状态与跳帧设置。
 * 现象「严重掉帧但 FPS 显示 60」通常意味着核心帧率正常、渲染帧被跳掉，
 * 或音频时钟停住导致主循环卡顿；这三个量放在一起能区分两者。
 */
/**
 * 常驻帧率角标（默认开启）：挂在 #game 右上角，落在画面外的黑边上。
 * 用核心帧号增量计算，覆盖「FPS 显示 60 但画面很卡」时也能看到核心真实帧率。
 */
/** 加速/减速状态：EJS 菜单用 isFastForward/isSlowMotion，虚拟键看按下态。 */
function rtSpeedFlags() {
  const emu = window.EJS_emulator;
  let fast = !!(emu && emu.isFastForward);
  let slow = !!(emu && emu.isSlowMotion);
  try {
    const f = document.querySelector("#game .b_speed_fast");
    const s = document.querySelector("#game .b_speed_slow");
    if (f && f.classList.contains("ejs_virtualGamepad_button_down")) fast = true;
    if (s && s.classList.contains("ejs_virtualGamepad_button_down")) slow = true;
  } catch (e) {}
  return { fast, slow };
}

/**
 * 贴在画面（canvas）右上角外侧：优先放画面上方黑边，其次右侧黑边；
 * 两者都没有（全屏铺满）时才退回画面内右上角。
 */
function positionFpsBadge() {
  const el = document.getElementById("rt-fps");
  const host = document.getElementById("game");
  if (!el || !host) return;
  const cv = host.querySelector("canvas");
  if (!cv) return;
  /*
   * 页面内横屏时 #game 整体被 CSS 旋转，getBoundingClientRect() 拿到的是
   * 物理外接框，不能再用来算绝对定位。改用 fitCanvas() 写进 canvas 的
   * 内联 center/尺寸（横屏坐标系）来贴画面右上角。
   */
  if (document.body.classList.contains("rt-land")) {
    const sw = host.clientWidth;
    const sh = host.clientHeight;
    const cx = parseFloat(cv.style.left);
    const cy = parseFloat(cv.style.top);
    const cw = parseFloat(cv.style.width);
    const ch = parseFloat(cv.style.height);
    if (![cx, cy, cw, ch].every(Number.isFinite)) return;
    el.hidden = false;
    const bw = el.offsetWidth;
    const bh = el.offsetHeight;
    if (!bw || !bh) return;
    const right = cx + cw / 2;
    const topEdge = cy - ch / 2;
    let left, top;
    // 横屏两种布局里，画面右侧黑边都对应物理视角的右上角
    if (sw - right >= bw + 4) {
      left = right + 4;
      top = topEdge;
    } else if (topEdge >= bh + 6) {
      left = right - bw;
      top = topEdge - bh - 4;
    } else {
      left = right - bw - 4;
      top = topEdge + 4;
    }
    left = Math.min(Math.max(2, left), sw - bw - 2);
    top = Math.min(Math.max(2, top), sh - bh - 2);
    el.style.left = Math.round(left) + "px";
    el.style.top = Math.round(top) + "px";
    return;
  }
  const hostRect = host.getBoundingClientRect();
  const cvRect = cv.getBoundingClientRect();
  if (!cvRect.width || !cvRect.height) return;
  el.hidden = false;
  const bw = el.offsetWidth;
  const bh = el.offsetHeight;
  if (!bw || !bh) return;
  const cvLeft = cvRect.left - hostRect.left;
  const cvTop = cvRect.top - hostRect.top;
  const spaceTop = cvTop;
  const spaceRight = hostRect.right - cvRect.right;
  let left, top;
  if (spaceTop >= bh + 6) {
    left = cvLeft + cvRect.width - bw;
    top = cvTop - bh - 4;
  } else if (spaceRight >= bw + 6) {
    left = cvLeft + cvRect.width + 4;
    top = cvTop;
  } else {
    left = cvLeft + cvRect.width - bw - 4;
    top = cvTop + 4;
  }
  left = Math.min(Math.max(2, left), hostRect.width - bw - 2);
  top = Math.min(Math.max(2, top), hostRect.height - bh - 2);
  el.style.left = Math.round(left) + "px";
  el.style.top = Math.round(top) + "px";
}

/**
 * 画面外的 EJS 帧率角标（替代核心画在画面内的 FPS OSD）。
 * 同时显示加速/减速状态：FPS 59.9 · 加速。
 */
function installFpsBadge() {
  if (document.getElementById("rt-fps")) return;
  const host = document.getElementById("game");
  if (!host) return;
  const el = document.createElement("div");
  el.id = "rt-fps";
  el.className = "rt-fps-badge";
  el.hidden = true;
  el.textContent = "FPS --";
  host.appendChild(el);

  let lastFrames = null;
  let lastAt = 0;
  let smooth = null;
  setInterval(() => {
    const emu = window.EJS_emulator;
    if (!emu || !emu.started) {
      el.hidden = true;
      lastFrames = null;
      return;
    }
    const gm = emu.gameManager;
    let frames = null;
    try { frames = gm && gm.getFrameNum ? gm.getFrameNum() : null; } catch (e) {}
    if (frames == null) {
      el.hidden = true;
      return;
    }
    const now = (window.performance && performance.now) ? performance.now() : Date.now();
    if (lastFrames != null && lastAt) {
      const dt = (now - lastAt) / 1000;
      if (dt > 0) {
        const fps = (frames - lastFrames) / dt;
        smooth = smooth == null ? fps : smooth * 0.7 + fps * 0.3;
        const speed = rtSpeedFlags();
        // 虚拟加速键可能不更新 EJS 状态；帧率明显高于 60 也按加速显示
        const fast = speed.fast || smooth > 75;
        const speedLabel = fast ? "加速" : speed.slow ? "慢放" : "";
        const land = document.body.classList.contains("rt-land");
        el.classList.toggle("is-land", land);
        // 横屏时画面右侧黑边只有约 55px，竖排两行才能不压住游戏画面
        el.textContent = land
          ? smooth.toFixed(1) + (speedLabel ? "\n" + speedLabel : "")
          : "FPS " + smooth.toFixed(1) + (speedLabel ? " · " + speedLabel : "");
        el.classList.toggle("is-low", !fast && smooth < 50);
        el.classList.toggle("is-fast", fast);
        positionFpsBadge();
      }
    }
    lastFrames = frames;
    lastAt = now;
  }, 500);
}

function startPerfSampler() {
  if (window.__rtPerfTimer || !window.RT_DIAG || !window.RT_DIAG.isEnabled()) return;
  let lastFrames = null;
  let lastAt = 0;
  window.__rtPerfTimer = setInterval(() => {
    const emu = window.EJS_emulator;
    if (!emu || !emu.started) return;
    const gm = emu.gameManager;
    let frames = null;
    try { frames = gm && gm.getFrameNum ? gm.getFrameNum() : null; } catch (e) {}
    const now = (window.performance && performance.now) ? performance.now() : Date.now();
    const dt = lastAt ? (now - lastAt) / 1000 : 0;
    const fps = frames != null && lastFrames != null && dt > 0
      ? Math.round(((frames - lastFrames) / dt) * 10) / 10
      : null;
    lastFrames = frames;
    lastAt = now;
    let ctxState = null;
    try {
      const ctx = rtAudioContexts()[0];
      ctxState = ctx ? ctx.state : null;
    } catch (e) {}
    let extra = "";
    try {
      if (emu.getSettingValue) extra = String(emu.getSettingValue("mgba_frameskip") || "");
    } catch (e) {}
    try {
      if (emu.isFastForward) extra += " ff";
      if (emu.isSlowMotion) extra += " sm";
    } catch (e) {}
    window.RT_DIAG.log("perf", {
      fps,
      frames,
      dt: Math.round(dt * 10) / 10,
      paused: !!emu.paused,
      hidden: document.visibilityState === "hidden",
      audioState: ctxState,
      contexts: rtAudioContexts().length,
      detail: extra.trim(),
      gameId,
    });
  }, 10000);
}

function rtResumeNow() {
  if (!rtResumeWaiting) return;
  rtResumeWaiting = false;
  rtResumeAudio();
  const emu = window.EJS_emulator;
  // 与 netplay 的 unfreeze 顺序一致：先恢复 Emscripten 主循环，再放开核心。
  try { if (emu && emu.Module && emu.Module.resumeMainLoop) emu.Module.resumeMainLoop(); } catch (e) {}
  try { if (emu && emu.paused) emu.play(); } catch (e) {}
  // 触发一次布局/尺寸检查，帮助部分 WebView 从 rAF 节流状态里恢复。
  try { window.dispatchEvent(new Event("resize")); } catch (e) {}
  try { scheduleFitCanvas(0); } catch (e) {}
  rtResumeFrameWatch();
}

function rtResumeFromGesture() {
  if (!rtResumeWaiting) return;
  window.RT_DIAG.log("boot", { phase: "resume_gesture", result: "enter", gameId });
  rtResumeNow();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    rtUnlockOrientation();
    rtPauseForBackground();
    return;
  }
  if (fullscreenElement()) {
    // 从后台回来时补锁一次：部分 WebView 会在切换应用后丢失方向锁。
    setTimeout(rtLockLandscape, 80);
  }
  if (!rtWasPlayingBeforeHidden) return;
  rtWasPlayingBeforeHidden = false;
  /*
   * iOS WKWebView 回前台后核心主循环会彻底停死，实测 rAF 降级和软重启
   * 都救不回来。既然必须重建页面，就不要让用户多等 3 秒：回到前台立刻
   * 保存即时状态并自动 reload，恢复后接着玩。非 iOS 仍走正常恢复。
   */
  if (rtIsIOS()) {
    rtRecoveryReload();
    return;
  }
  rtResumeAudio();
  if (!rtTouchCapable()) {
    try {
      const emu = window.EJS_emulator;
      if (emu && emu.paused) emu.play();
    } catch (e) {}
    rtResumeFrameWatch();
    return;
  }
  /*
   * 触屏 WebView 的音频重启通常需要用户手势。先等 300ms：如果音频上下文
   * 已经自己恢复成 running，就直接恢复主循环，不必让用户多点一下；
   * 仍是 suspended 才提示点击。
   */
  rtResumeWaiting = true;
  setTimeout(() => {
    if (!rtResumeWaiting) return;
    if (rtAudioContexts().some((ctx) => ctx.state === "running")) {
      rtResumeNow();
      return;
    }
    toast("点一下画面继续游戏");
  }, 300);
});
window.addEventListener("pointerdown", rtResumeFromGesture, true);
window.addEventListener("touchend", rtResumeFromGesture, true);
window.addEventListener("pagehide", rtUnlockOrientation);
window.addEventListener("beforeunload", rtUnlockOrientation);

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

// ---------------------------------------------------------------- 最近游玩记录

const RECENT_KEY = "retrotoys.recentGames"; // 旧版本遗留键，prefs.js 会迁移
const RECENT_REMOVED_KEY = "retrotoys.recentGamesRemoved";
const RECENT_MAX = 50;

/**
 * 真正进入游戏时记一条；同一游戏去重后置顶，最多 50 条。
 * plays 表示累计启动次数，服务端按 id 取 max 合并，冲突时最多丢一次 +1。
 */
function recordRecentGame() {
  if (!state.game?.id) return;
  const id = state.game.id;
  const now = Date.now();
  try {
    let list = [];
    let removedRaw = null;
    if (window.RT_PREFS) {
      list = RT_PREFS.get("recentGames") || [];
      removedRaw = RT_PREFS.get("recentGamesRemoved");
    } else {
      try { list = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch {}
      try { removedRaw = JSON.parse(localStorage.getItem(RECENT_REMOVED_KEY) || "null"); } catch {}
    }
    if (!Array.isArray(list)) list = [];

    // 老数据没有 plays 字段时按 0 次处理，本次启动后变成 1。
    const existing = list.find((x) => x && x.id === id);
    const prevPlays = existing && Number.isFinite(Number(existing.plays))
      ? Math.max(0, Math.floor(Number(existing.plays)))
      : 0;
    const next = [{
      id,
      name: state.game.name,
      systemLabel: state.system?.label || state.game.systemLabel || "",
      at: now,
      plays: prevPlays + 1,
    }, ...list.filter((x) => x && x.id !== id)].slice(0, RECENT_MAX);

    if (window.RT_PREFS) {
      RT_PREFS.set("recentGames", next);
      // 重新游玩意味着这条记录“复活”，必须清掉删除墓碑，否则服务端合并时会被过滤。
      if (Array.isArray(removedRaw)) {
        RT_PREFS.set("recentGamesRemoved", removedRaw.filter((x) => x !== id).slice(0, RECENT_MAX));
      }
    } else {
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
      if (Array.isArray(removedRaw)) {
        localStorage.setItem(
          RECENT_REMOVED_KEY,
          JSON.stringify(removedRaw.filter((x) => x !== id).slice(0, RECENT_MAX))
        );
      }
    }
    if (window.RT_DIAG) RT_DIAG.log("recent_record", { gameId: id, plays: next[0].plays, at: now });
  } catch {}
}

// ---------------------------------------------------------------- ROM 本地缓存
//
// 缓存与预取实现已抽到 js/rom-cache.js（window.RT_ROM_CACHE），首页和游戏页
// 共用同一套 IndexedDB 逻辑，避免两份实现漂移。

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + " 超时")), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

/** 诊断用：只读取缓存元数据，不把 Blob 拉进内存；开关关闭时零开销。 */
async function logRomCacheDbStats() {
  if (!window.RT_DIAG || !RT_DIAG.isEnabled() || !window.RT_ROM_CACHE) return;
  const stats = await RT_ROM_CACHE.stats();
  if (stats) {
    RT_DIAG.log("db_stats", { db: "retrotoys-roms", keys: stats.entries, bytes: stats.bytes });
  }
}

/**
 * 选出启动时要恢复的存档。
 *
 * 实证结论（1.1.2-4 实机复测）：auto.sram 由 60 秒自动存档不断刷新，
 * mtime 永远比手动即时存档新；但 GBA 等核心在 callMain 之后并不保证重读
 * SRAM 文件，于是「按时间挑最新」几乎总是挑到不可靠的 SRAM，表现为
 * 首次进入从头开始。手动存一次即时存档后，state 变成最新，走
 * gm.loadState() 才可靠。
 *
 * 因此策略改为：只要存在任何即时存档（state），就选其中最新的一条；
 * 没有任何 state 时才退回 SRAM。SRAM 的启动恢复也已改为「启动后写到
 * 核心真实路径并 loadSaveFiles()」，不再依赖启动前预写。
 */
function pickLatestSave(saves) {
  if (!saves) return null;
  let best = null;
  for (const st of saves.states || []) {
    if (!st || !Number.isFinite(st.updatedAt)) continue;
    if (!best || st.updatedAt > best.updatedAt) best = st;
  }
  if (best) return { kind: "state", slot: best.slot, updatedAt: best.updatedAt };
  if (saves.sram && Number.isFinite(saves.sram.updatedAt)) {
    return { kind: "sram", slot: "auto", updatedAt: saves.sram.updatedAt };
  }
  return null;
}

function saveLabel(pending) {
  if (pending.kind === "sram") return "游戏内存档";
  return pending.slot === "quick" ? "快速存档" : `存档位 ${pending.slot}`;
}

/**
 * 在加载 EmulatorJS 之前询问是否加载 NAS 上的存档。
 * 用自定义弹窗而不是原生 confirm()：手机 WebView 上原生对话框体验差，
 * 而且部分环境会屏蔽。选择结果只影响开始游戏后的一次性加载。
 */
function askLoadSave(pending) {
  return new Promise((resolve) => {
    const mask = document.createElement("div");
    mask.id = "save-prompt";
    mask.className = "save-prompt";

    const card = document.createElement("div");
    card.className = "save-prompt-card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "save-prompt-title");

    const title = document.createElement("h2");
    title.id = "save-prompt-title";
    title.textContent = "检测到存档";

    const desc = document.createElement("p");
    const name = state.game?.name || "该游戏";
    desc.textContent =
      `《${name}》在 ${fmtTime(pending.updatedAt)} 有${saveLabel(pending)}，` +
      "是否加载并继续游戏？";

    const actions = document.createElement("div");
    actions.className = "save-prompt-actions";

    const noBtn = document.createElement("button");
    noBtn.type = "button";
    noBtn.className = "btn";
    noBtn.textContent = "从头开始";

    const yesBtn = document.createElement("button");
    yesBtn.type = "button";
    yesBtn.className = "btn primary";
    yesBtn.textContent = "加载并继续";

    const decide = (yes) => {
      mask.remove();
      if (yes) toast("将在开始游戏后加载存档");
      resolve(yes);
    };
    noBtn.addEventListener("click", () => decide(false));
    yesBtn.addEventListener("click", () => decide(true));

    actions.append(noBtn, yesBtn);
    card.append(title, desc, actions);
    mask.appendChild(card);
    document.body.appendChild(mask);
    // 桌面窗口化时聚焦主按钮方便键盘操作；触屏 / 全屏下绝不主动聚焦，
    // 避免 WebView 把全屏内的焦点变化当成「正在输入」。
    if (rtProgrammaticFocusAllowed()) {
      try { yesBtn.focus({ preventScroll: true }); } catch {}
    }
  });
}

/** 通用二次确认弹窗（沿用存档询问的样式与可访问性）。 */
function askConfirm(titleText, descText, okText) {
  return new Promise((resolve) => {
    const mask = document.createElement("div");
    mask.className = "save-prompt";

    const card = document.createElement("div");
    card.className = "save-prompt-card";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");

    const title = document.createElement("h2");
    title.textContent = titleText;

    const desc = document.createElement("p");
    desc.textContent = descText;

    const actions = document.createElement("div");
    actions.className = "save-prompt-actions";

    const noBtn = document.createElement("button");
    noBtn.type = "button";
    noBtn.className = "btn";
    noBtn.textContent = "取消";

    const yesBtn = document.createElement("button");
    yesBtn.type = "button";
    yesBtn.className = "btn primary";
    yesBtn.textContent = okText || "确定";

    const decide = (yes) => {
      mask.remove();
      resolve(yes);
    };
    noBtn.addEventListener("click", () => decide(false));
    yesBtn.addEventListener("click", () => decide(true));

    actions.append(noBtn, yesBtn);
    card.append(title, desc, actions);
    mask.appendChild(card);
    document.body.appendChild(mask);
    if (rtProgrammaticFocusAllowed()) {
      try { yesBtn.focus({ preventScroll: true }); } catch {}
    }
  });
}

/**
 * 等核心真正跑起来再灌存档。
 *
 * 手机点「开始游戏」后，EmulatorJS 的 start 事件先于核心首帧触发；紧接着
 * 150ms 就 loadState 的话，核心启动流程（初始化内存/视频模式、载入 SRAM）
 * 仍可能覆盖刚写入的状态，表现就是「提示已加载，实际还是从头开始」，
 * 而等几秒后手动读档正常。这里轮询帧计数，确认核心已在推进再加载。
 */
function emulatorFrameCount(gm) {
  try {
    return Number(gm.getFrameNum()) || 0;
  } catch {
    return 0;
  }
}

async function waitEmulatorRunning(gm, timeoutMs) {
  const startedAt = performance.now();
  while (performance.now() - startedAt < timeoutMs) {
    if (emulatorFrameCount(gm) > 0) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return emulatorFrameCount(gm) > 0;
}

/** 逐字节比较两份存档，用于「写进虚拟 FS 后再读回校验」。 */
function rtBytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** FNV-1a 32 位哈希：判断 SRAM 是否真的变化，够快且无需 crypto。 */
function rtHashBytes(data) {
  let h = 2166136261;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i];
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

/**
 * 全 0x00 / 全 0xFF 的 SRAM 视为「尚未产生存档」。
 * 这类内容上传只会把 auto.sram 的 mtime 刷成最新、污染选档，没有任何价值。
 */
function rtLooksBlankSram(data) {
  if (!data || !data.length) return true;
  const first = data[0];
  if (first !== 0x00 && first !== 0xff) return false;
  for (let i = 1; i < data.length; i++) {
    if (data[i] !== first) return false;
  }
  return true;
}

/**
 * libretro 核心把 SRAM 放在 /data/saves/<library_name>/ 下（例如 mGBA）。
 * library_name 由核心自己决定，EJS 侧拿不到，这里给常见核心一个提示表，
 * 仅用于「预写候选路径」；真正的权威路径永远以启动后的
 * gm.getSaveFilePath() 为准。
 */
const RT_CORE_SAVE_DIRS = {
  mgba: "mGBA",
  gambatte: "Gambatte",
  fceumm: "FCEUmm",
  nestopia: "Nestopia",
  snes9x: "Snes9x",
  genesis_plus_gx: "Genesis Plus GX",
  picodrive: "PicoDrive",
  smsplus: "SMS Plus GX",
  beetle_vb: "Beetle VB",
  mupen64plus_next: "Mupen64Plus-Next",
  melonds: "melonDS",
  desmume2015: "DeSmuME 2015",
};

function rtSramPathKey() {
  return `rt-sram-path:${gameId}:${state.core}`;
}

function rtCachedSramPath() {
  try {
    return localStorage.getItem(rtSramPathKey()) || "";
  } catch {
    return "";
  }
}

function rtCacheSramPath(path) {
  if (!path || !path.startsWith("/")) return;
  state.sramPath = path;
  try { localStorage.setItem(rtSramPathKey(), path); } catch {}
}

/** 从 EJS 的文件名推导 SRAM 主文件名（去掉 ROM 扩展名）。 */
function rtSramStem(emu) {
  let base = "";
  try {
    base = (emu && emu.getBaseFileName(true)) || "";
  } catch {}
  base = String(base || "").replace(/[#<$+%>!`&*'|{}/\\?"=@:^\r\n]/g, "").trim();
  if (!base) base = state.game?.name || "";
  return base.replace(/\.[^./\\]+$/, "");
}

/**
 * 启动前预写 SRAM 的候选路径。getSaveFilePath() 在 callMain 之前经常是
 * 空串；用「上次缓存到的真实路径 + 常见核心目录 + 文件名推导」兜底。
 * 只有启动后 loadSaveFiles() 成功才算真正恢复，预写只是给会在 callMain
 * 时读取文件的核心创造机会。
 */
function rtSramCandidates(gm, emu) {
  const out = [];
  const add = (p) => {
    if (typeof p === "string" && p.startsWith("/") && !out.includes(p)) out.push(p);
  };
  try { add(gm.getSaveFilePath()); } catch {}
  add(rtCachedSramPath());
  const stem = rtSramStem(emu);
  const ext = (emu && emu.saveFileExt) || "srm";
  if (stem) {
    add(`/data/saves/${stem}.${ext}`);
    const dir = RT_CORE_SAVE_DIRS[state.core];
    if (dir) add(`/data/saves/${dir}/${stem}.${ext}`);
  }
  return out;
}

/** 写入核心虚拟文件系统并读回校验；gm.writeFile 会自动创建父目录。 */
function rtWriteSramAt(gm, path, data) {
  try {
    if (typeof gm.writeFile === "function") gm.writeFile(path, data);
    else gm.FS.writeFile(path, data);
    return rtBytesEqual(gm.FS.readFile(path), data);
  } catch (err) {
    console.warn("[save] SRAM 写入失败", path, err);
    return false;
  }
}

/**
 * SRAM 的处理：核心在启动时（callMain → retro_load_game）读取存档文件，
 * 启动之后再写文件并 refresh 并不总是能生效。因此在 gameManager 挂载好
 * 文件系统、但核心还没 startGame 的窗口里，把 NAS 上的 SRAM 直接写进
 * EJS 的虚拟文件系统，核心初始化时会自然读入。
 */
function armSramPreload(emu) {
  emu = emu || window.EJS_emulator;
  if (!emu) return false;
  // 这里拿到的是最早的 EJS 实例（GameManager 构造时），顺带装好宿主聚焦门。
  try { rtGuardHostFocus(emu); } catch {}
  if (emu.__rtSramHooked) return true;
  emu.__rtSramHooked = true;
  const origStartGame = emu.startGame.bind(emu);
  const writeSram = () => {
    if (!state.sramData || state.sramApplied) return false;
    const gm = emu.gameManager;
    if (!gm) return false;
    // 核心还没初始化时 getSaveFilePath() 往往是空串；把候选路径都写一遍，
    // 让会在 callMain 时读文件的核心有机会读到。写错路径只是多一个
    // 无害的小文件，真正的恢复以启动后的 loadSaveFiles() 为准。
    const candidates = rtSramCandidates(gm, emu);
    let applied = false;
    for (const path of candidates) {
      if (rtWriteSramAt(gm, path, state.sramData)) {
        applied = true;
        console.info("[save] SRAM 预写入成功", path);
      }
    }
    if (!applied) {
      console.warn("[save] SRAM 预写入未命中任何候选路径，将在启动后强制加载");
      return false;
    }
    state.sramApplied = true;
    return true;
  };
  emu.startGame = function () {
    const pending = state.pendingLoad;
    const needSram =
      state.loadOnStart && pending && pending.kind === "sram" && !state.sramApplied;
    if (!needSram) return origStartGame();
    /*
     * 存档请求是独立于 ROM/核心下载的。ROM 命中本地缓存时核心会启动得很
     * 快，SRAM 可能还没到；而 callMain 之后再写文件，不少核心不会重新读取，
     * 表现就是「提示加载了，实际还是新游戏」。
     * 开始存档的下载在弹提示时就已经发起，这里通常是立即完成；只有确实
     * 没到才等一小会儿（最多 3 秒），超时就退回启动后兜底，不卡死启动。
     */
    const wait = state.sramData
      ? Promise.resolve(state.sramData)
      : withTimeout(
          state.sramPromise ||
            downloadSram().then((data) => {
              state.sramData = data;
              return data;
            }),
          3000,
          "读取 SRAM"
        ).catch(() => null);
    return wait.then(() => {
      writeSram();
      return origStartGame();
    });
  };
  return true;
}

/** gameManager 在核心下载完成后才创建，早于 startGame，轮询挂上钩子。 */
function watchSramPreload() {
  const timer = setInterval(() => {
    if (armSramPreload() || window.EJS_emulator?.started) clearInterval(timer);
  }, 50);
  setTimeout(() => clearInterval(timer), 120000);
}

/**
 * 在 EJS 暴露 EJS_GameManager 时包一层构造函数。
 *
 * EJS 的启动顺序是：downloadFiles() 里先 `new EJS_GameManager(...)`，紧接着
 * 几个 await，最后才调用 `this.startGame()`。核心/ROM 命中缓存时这段窗口
 * 可能只有几毫秒，50ms 的轮询经常来不及，导致预写入钩子错过第一次启动
 * （表现就是「提示加载了存档，但核心启动时读不到」）。构造函数返回时
 * gameManager 还没赋值，但 EJS 实例已经作为第二个参数传进来了，可以立刻
 * 包住它的 startGame，保证一定赶在 downloadFiles 收尾之前挂好。
 */
function trapGameManagerConstructor() {
  let Native = null;
  let Wrapped = null;
  try {
    Object.defineProperty(window, "EJS_GameManager", {
      configurable: true,
      get() {
        return Wrapped || Native;
      },
      set(fn) {
        Native = fn;
        Wrapped = fn;
        if (typeof fn !== "function") return;
        try {
          Wrapped = class extends fn {
            constructor(...args) {
              super(...args);
              try {
                armSramPreload(args[1] || window.EJS_emulator);
              } catch (err) {
                console.warn("[save] SRAM 钩子安装失败，改用轮询兜底", err);
              }
            }
          };
        } catch (err) {
          console.warn("[save] 无法包装 EJS_GameManager，改用轮询兜底", err);
          Wrapped = fn;
        }
      },
    });
  } catch (err) {
    console.warn("[save] 无法监听 EJS_GameManager，改用轮询兜底", err);
  }
}

/** 轮询等待 EJS 的 gameManager 挂载；超时返回 null。 */
function waitForGameManager(timeoutMs) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const tick = () => {
      const gm = window.EJS_emulator?.gameManager;
      if (gm) return resolve(gm);
      if (performance.now() - startedAt >= timeoutMs) return resolve(null);
      setTimeout(tick, 100);
    };
    tick();
  });
}

function clearPendingLoadRetry() {
  if (!state.loadRetryTimer) return;
  clearTimeout(state.loadRetryTimer);
  state.loadRetryTimer = 0;
}

/** gameManager 还没就绪时保留用户选择，延迟再试；不会消耗 loadOnStart。 */
function schedulePendingLoadRetry(delay) {
  if (state.loadRetryTimer || state.loadApplied || !state.loadOnStart) return;
  state.loadRetryTimer = setTimeout(() => {
    state.loadRetryTimer = 0;
    applyPendingLoad();
  }, delay);
}

// 启动读档失败后的重试间隔（毫秒）。网络抖动 / 慢链路 / 核心刚启动时
// 一次失败很常见，重试 3 次（共 4 次尝试）后再判定失败。
const STARTUP_LOAD_RETRY_DELAYS = [500, 1500, 3000];

/**
 * 用户选择「加载并继续」后执行一次。
 * 只处理启动时的一次性加载；顶栏/菜单里的手动存读档不受影响。
 *
 * 关键约束：
 *  - gameManager 未就绪不裸返回，保留 loadOnStart 并稍后重试；
 *  - loadOnStart 只在「真正加载成功」后才消费，失败期间自动存档保持关闭；
 *  - 每次写入（即时存档 / SRAM）都校验非空，SRAM 还要读回逐字节比对；
 *  - 失败按退避重试，最终失败才提示；SRAM 最终失败会继续关闭自动存档，
 *    避免 60 秒后拿新游戏的空存档覆盖 NAS 上的存档。
 */
async function applyPendingLoad() {
  try {
    window.RT_DIAG.log("boot", { phase: "pending_load", result: "enter" });
  } catch (e) {}

  // 从「重新进入」恢复：优先于 NAS 存档，直接载入切后台前的即时状态。
  if (state.recoveryState) {
    if (state.loadApplied || state.loading) return;
    state.loading = true;
    try {
      const gm = await waitForGameManager(6000);
      if (!gm) {
        state.startupLoadDone = false;
        console.warn("[recover] gameManager 未就绪，稍后重试");
        setTimeout(applyPendingLoad, 800);
        return;
      }
      const running = await waitEmulatorRunning(gm, 2500);
      if (!running) console.warn("[recover] 等待核心首帧超时，仍尝试恢复");
      gm.loadState(state.recoveryState);
      state.recoveryState = null;
      state.loadApplied = true;
      state.loadOnStart = false;
      state.startupLoadDone = true;
      toast("已恢复到切后台前的进度");
      return;
    } catch (err) {
      console.warn("[recover] 恢复失败", err);
      state.recoveryState = null;
      state.startupLoadDone = true;
      toast("进度恢复失败，已从头继续");
      return;
    } finally {
      state.loading = false;
    }
  }

  const pending = state.pendingLoad;
  if (!pending || state.loadApplied || state.loading) return;
  if (!state.loadOnStart) return;

  state.loading = true;
  try {
    const gm = await waitForGameManager(6000);
    if (!gm) {
      // 不消费用户选择，也不放开自动存档；EJS 稍后启动时再试。
      state.startupLoadDone = false;
      console.warn("[save] gameManager 未就绪，稍后重试加载存档");
      schedulePendingLoadRetry(1500);
      return;
    }
    if (state.loadApplied) return;

    /*
     * 注意：这里绝不能因为 state.sramApplied（启动前预写成功）就直接返回。
     * 预写只能证明「某个候选路径写进去了」，不能证明核心 callMain 时
     * 读的是那个路径——1.1.2-4 实机上正是这里提前返回，导致提示加载成功
     * 但游戏从头开始。现在一律等核心跑起来后，用真实 save_file_path
     * 重新写入并 loadSaveFiles()。
     */
    if (pending.kind === "sram" && state.sramApplied) {
      console.info("[save] 启动前已预写 SRAM，仍会在核心启动后按真实路径复核加载");
    }

    let lastErr = null;
    for (let attempt = 0; attempt <= STARTUP_LOAD_RETRY_DELAYS.length; attempt++) {
      try {
        const running = await waitEmulatorRunning(gm, 2500);
        if (!running) console.warn("[save] 等待核心首帧超时，仍尝试加载存档");

        if (pending.kind === "state") {
          const data = await downloadState(pending.slot);
          if (!data || !data.length) throw new Error("存档为空");
          gm.loadState(data);
        } else {
          // 不复用可能已经 resolve 成 null 的 sramPromise：失败后直接重下。
          let data = state.sramData;
          if (!data || !data.length) {
            data = await downloadSram();
            if (data && data.length) state.sramData = data;
          }
          if (!data || !data.length) throw new Error("存档为空或读取失败");
          // 优先真实路径；核心刚启动、save_file_path 还没就绪时退回缓存/推导路径。
          const candidates = rtSramCandidates(gm, window.EJS_emulator);
          let savePath = "";
          for (const p of candidates) {
            if (rtWriteSramAt(gm, p, data)) {
              savePath = p;
              break;
            }
          }
          if (!savePath) throw new Error("写入核心虚拟文件系统校验失败");
          // 写文件之后必须让核心重新读取；否则内存里仍是启动时的空 SRAM。
          gm.loadSaveFiles();
          rtCacheSramPath(savePath);
          state.sramData = data;
          state.lastSramHash = rtHashBytes(data);
        }

        state.loadApplied = true;
        state.loadOnStart = false;
        state.startupLoadDone = true;
        clearPendingLoadRetry();
        toast("已加载存档，继续游戏");
        return;
      } catch (err) {
        lastErr = err;
        console.warn(`[save] 启动读档第 ${attempt + 1} 次失败`, err);
        if (attempt < STARTUP_LOAD_RETRY_DELAYS.length) {
          await new Promise((r) => setTimeout(r, STARTUP_LOAD_RETRY_DELAYS[attempt]));
        }
      }
      if (state.loadApplied) return;
    }

    state.loadOnStart = false;
    if (pending.kind === "state") {
      // 即时存档加载失败不影响 SRAM，自动存档可以放开。
      state.startupLoadDone = true;
      toast("加载存档失败：" + (lastErr?.message || "未知错误"));
    } else {
      // SRAM 没恢复成功，继续关闭自动存档以保护 NAS 上的存档。
      state.startupLoadDone = false;
      toast("加载存档失败，已暂停自动存档以保护云端存档：" + (lastErr?.message || "未知错误"));
    }
  } finally {
    state.loading = false;
  }
}

// ---------------------------------------------------------------- 存档 UI

function renderSaves() {
  const box = $("#saves");
  box.innerHTML = "";
  const rows = [];

  if (state.saves.sram) {
    rows.push({ slot: "auto", label: "游戏内存档", item: state.saves.sram, kind: "sram" });
  }
  // 首次启用金手指前自动保存的备份；只读取/删除，不参与普通存档位。
  if (state.saves.cheat) {
    rows.push({
      slot: "cheat",
      label: state.saves.cheat.kind === "sram" ? "金手指前存档" : "金手指前备份",
      item: state.saves.cheat,
      kind: state.saves.cheat.kind,
    });
  }
  const order = ["1", "2", "3", "4", "5", "quick"];
  const bySlot = new Map(state.saves.states.map((s) => [s.slot, s]));
  for (const slot of order) {
    const item = bySlot.get(slot);
    rows.push({
      slot,
      label: slot === "quick" ? "快速存档" : `存档位 ${slot}`,
      item,
      kind: "state",
    });
  }

  for (const r of rows) {
    const el = document.createElement("div");
    el.className = "save-row";
    const slotEl = document.createElement("span");
    slotEl.className = "slot";
    slotEl.textContent = r.label;
    const timeEl = document.createElement("span");
    timeEl.className = "time";
    timeEl.textContent = r.item ? fmtTime(r.item.updatedAt) : "空";
    el.append(slotEl, timeEl);

    if (r.item && r.slot === "cheat") {
      const restore = document.createElement("button");
      restore.title = "关闭金手指并恢复到此备份";
      restore.textContent = "恢复";
      restore.addEventListener("click", () => restoreCheatBackup());
      el.appendChild(restore);
    }

    if (r.item) {
      const del = document.createElement("button");
      del.title = "删除";
      del.textContent = "✕";
      del.addEventListener("click", async () => {
        try {
          await fetchJSON(`/api/games/${gameId}/save/${r.slot}`, { method: "DELETE" });
          await reloadSaves();
          toast("已删除");
        } catch (e) {
          toast("删除失败：" + e.message);
        }
      });
      el.appendChild(del);
    }
    box.appendChild(el);
  }
  renderRecovery();
}

/** 侧栏「误触恢复」：有隐藏备份时才显示，不占正常存档列表。 */
function renderRecovery() {
  const sec = $("#recovery-section");
  if (!sec) return;
  const info = state.saves && state.saves.backup;
  sec.hidden = !info;
  const timeEl = $("#recovery-time");
  if (timeEl) timeEl.textContent = info ? fmtTime(info.updatedAt) : "";
}

async function reloadSaves() {
  state.saves = await fetchJSON(`/api/games/${gameId}/saves`);
  renderSaves();
}

// ---------------------------------------------------------------- 存档读写

async function uploadState(slot, data, silent) {
  await fetch(api(`/api/games/${gameId}/state/${slot}`), {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: data,
  }).then((r) => {
    if (!r.ok) throw new Error("HTTP " + r.status);
  });
  await reloadSaves();
  if (!silent) toast("已保存到 NAS");
}

async function downloadState(slot) {
  const res = await fetch(api(`/api/games/${gameId}/state/${slot}`));
  if (!res.ok) throw new Error(res.status === 404 ? "该存档位为空" : "读取失败");
  return new Uint8Array(await res.arrayBuffer());
}

async function uploadSram(data) {
  if (!data || !data.length) return false;
  // 空白 SRAM 不传：只会把 auto.sram 的 mtime 刷成最新，干扰选档。
  if (rtLooksBlankSram(data)) return false;
  const hash = rtHashBytes(data);
  // 内容没变不重复上传：同样会无意义地推进 mtime。
  if (hash === state.lastSramHash) return false;
  const res = await fetch(api(`/api/games/${gameId}/save/auto`), {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: data,
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  state.lastSramHash = hash;
  return true;
}

async function downloadSram() {
  const res = await fetch(api(`/api/games/${gameId}/save/auto`));
  if (!res.ok) return null;
  return new Uint8Array(await res.arrayBuffer());
}

// ---------------------------------------------------------------- 误触读档兜底

/**
 * 紧急备份：任何「用云端存档覆盖当前运行进度」的操作之前，先把当前
 * 核心状态写到隐藏的 backup.state。读档前备份失败就取消读档——数据
 * 零丢失优先于操作成功。备份文件不参与正常存档列表。
 */
async function uploadBackup(data) {
  if (!data || !data.length) throw new Error("当前进度为空");
  const res = await fetch(api(`/api/games/${gameId}/backup`), {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: data,
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.json().catch(() => null);
}

async function downloadBackup() {
  const res = await fetch(api(`/api/games/${gameId}/backup`));
  if (!res.ok) throw new Error(res.status === 404 ? "没有可恢复的备份" : "读取备份失败");
  const data = new Uint8Array(await res.arrayBuffer());
  if (!data.length) throw new Error("备份为空");
  return data;
}

/** 取当前核心状态并上传备份；失败直接抛错，由调用方取消读档。 */
async function captureCurrentState() {
  const gm = window.EJS_emulator?.gameManager;
  if (!gm) throw new Error("模拟器还没准备好");
  const data = gm.getState();
  if (!data || !data.length) throw new Error("无法读取当前进度");
  await uploadBackup(data);
  return data;
}

function undoToast(msg, backup) {
  toast(msg, {
    label: "撤销",
    onClick: () => {
      try {
        window.EJS_emulator.gameManager.loadState(backup);
        toast("已恢复误触前的进度");
      } catch (err) {
        toast("恢复失败：" + err.message);
      }
    },
  });
}

/** 手动读即时存档（顶栏「读档」与游戏内菜单共用）。 */
async function loadStateWithUndo(slot, okMsg) {
  const gm = window.EJS_emulator?.gameManager;
  if (!gm) return toast("模拟器还没准备好");
  let backup;
  try {
    backup = await captureCurrentState();
  } catch (err) {
    return toast("无法备份当前进度，已取消读档：" + err.message);
  }
  try {
    const data = await downloadState(slot);
    gm.loadState(data);
    reloadSaves().catch(() => {});
    undoToast(okMsg, backup);
  } catch (err) {
    // 读档失败也不丢备份：侧栏「恢复」仍可找回读档前的进度。
    toast("读档失败：" + err.message);
  }
}

// ---------------------------------------------------------------- 金手指前备份

let cheatBackupBusy = false;

/**
 * 首次「未启用 → 启用」某个金手指时，同步抓一份当前状态并上传到 NAS 的
 * cheat 槽位。抓取发生在点击的捕获阶段，早于 EJS 切换勾选/写入内存，
 * 因此拿到的是启用金手指之前的状态。已有其他金手指启用时不覆盖。
 */
function installCheatGuard() {
  // 挂在 document 上而不是 cheatMenu：菜单可能在 start 事件之后才创建/替换，
  // 用捕获阶段监听可以确保无论菜单何时出现都能拦截勾选动作。
  if (document.__rtCheatGuard) return;
  document.__rtCheatGuard = true;
  document.addEventListener(
    "click",
    (ev) => {
      const emu = window.EJS_emulator;
      if (!emu) return;
      const target = ev.target;
      if (!target || typeof target.closest !== "function") return;
      if (target.closest(".ejs_cheat_row_button")) return; // 删除按钮
      const row = target.closest(".ejs_cheat_row");
      if (!row) return;
      const input = row.querySelector('input[type="checkbox"]');
      // EJS 只给 label 绑定切换逻辑，点复选框本身不会更新 emu.cheats；
      // 复选框的 checked 在 click 事件前就已经翻转过，不能用来判断意图。
      if (!input || target === input) return;
      if (input.checked) return; // label 点击时 checked 仍是旧值：true = 正在关闭
      if (Array.isArray(emu.cheats) && emu.cheats.some((c) => c.checked)) return;
      armCheatBackup();
    },
    true
  );
}

/**
 * 「从数据库导入」的游戏下拉增强：
 *  - 加一个搜索框，中文别名 / 英文原名都能过滤；
 *  - 记住本游戏手动选过的码库条目，下次打开自动选中（中文 ROM 名无法自动匹配）。
 * 通过 MutationObserver 挂载，不改 EmulatorJS 的菜单结构。
 */
// 当前游戏内的码库搜索词；关闭/重开「添加作弊」时保留，切换游戏（重新进
// 播放页）自然清空。
let cheatFilterQuery = "";

function enhanceCheatGamePicker() {
  const sub = document.querySelector(".ejs_cheat_parent");
  if (!sub) return;
  const select = sub.querySelector("select");
  if (!select || select.dataset.rtSearch === "1") return;
  select.dataset.rtSearch = "1";

  // 记录完整列表。移动端浏览器不支持 option.hidden 过滤，必须重建 <option>。
  // 注意 EJS 是异步填充码库的：增强执行时可能只有占位项，后面才 append 510 项，
  // 所以 fullOptions 需要在首次输入/列表增长时重新抓取。
  const capture = () =>
    [...select.options].map((o) => ({ value: o.value, text: o.textContent }));
  let fullOptions = capture();
  let filtered = false;
  const placeholder = fullOptions.find((o) => !o.value) || null;

  const key = "rt-cheat-game:" + gameId;
  try {
    const saved = localStorage.getItem(key);
    if (saved && allOptions.some((o) => o.value === saved)) {
      select.value = saved;
      select.dispatchEvent(new Event("change"));
    }
  } catch (e) {}

  const input = document.createElement("input");
  input.type = "search";
  input.placeholder = "搜索游戏（中文 / English）";
  input.setAttribute("autocomplete", "off");
  input.style.cssText =
    "width:100%;margin:4px 0 8px;padding:6px 8px;border-radius:4px;" +
    "border:1px solid #555;background:#222;color:#eee;font-size:13px;";
  select.parentNode.insertBefore(input, select);

  const apply = () => {
    const q = input.value.trim().toLowerCase();
    cheatFilterQuery = input.value;

    // 列表还没填完时先不要过滤；等 EJS append 完，下一次输入再抓全量。
    if (!filtered || select.options.length > fullOptions.length) {
      const now = capture();
      if (now.length >= fullOptions.length) fullOptions = now;
    }
    if (!q && select.options.length > 1) fullOptions = capture();

    const selected = select.value;
    const matched = fullOptions.filter(
      (o) => o.value && (!q || (o.text + " " + o.value).toLowerCase().includes(q))
    );

    select.innerHTML = "";
    if (placeholder) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = placeholder.text;
      select.appendChild(opt);
    }
    for (const item of matched) {
      const opt = document.createElement("option");
      opt.value = item.value;
      opt.textContent = item.text;
      select.appendChild(opt);
    }

    const keep = [...select.options].some((o) => o.value === selected);
    select.value = keep ? selected : "";
    if (!keep && selected) select.dispatchEvent(new Event("change"));
    filtered = !!q;
  };

  input.value = cheatFilterQuery;
  input.addEventListener("input", apply);
  apply();

  // 码库是异步 append 的；如果增强时列表还没到，等它填好后再套用当前搜索词。
  if (fullOptions.length <= 1) {
    const timer = setInterval(() => {
      if (select.options.length > 1) {
        fullOptions = capture();
        if (input.value.trim()) apply();
        clearInterval(timer);
      }
    }, 100);
    setTimeout(() => clearInterval(timer), 5000);
  }

  select.addEventListener("change", () => {
    try {
      localStorage.setItem(key, select.value);
    } catch (e) {}
  });
}

function watchCheatGamePicker() {
  // 不用全页 MutationObserver：EJS 启动/运行时 DOM 变动很频繁，逐次执行
  // document.querySelector 会拖死主线程（表现为白屏、页面卡死）。
  // 只在点击「添加作弊」后补一次增强，弹窗由该点击处理器同步创建。
  document.addEventListener(
    "click",
    (ev) => {
      const target = ev.target;
      if (!target || typeof target.closest !== "function") return;
      const btn = target.closest(".ejs_button");
      if (!btn || !/添加作弊|Add Cheat/i.test(btn.innerText || "")) return;
      setTimeout(enhanceCheatGamePicker, 0);
    },
    false
  );
}

async function armCheatBackup() {
  if (cheatBackupBusy) return;
  const gm = window.EJS_emulator && window.EJS_emulator.gameManager;
  if (!gm) return;
  let data = null;
  let kind = "state";
  try {
    data = gm.getState();
  } catch (e) {
    // 部分核心没有 EmulatorJSGetState（mGBA 就是），退回游戏内存档。
    data = null;
  }
  if (!data || !data.length) {
    try {
      data = gm.getSaveFile();
      kind = "sram";
    } catch (e) {
      data = null;
    }
  }
  if (!data || !data.length) return;
  cheatBackupBusy = true;
  try {
    if (kind === "state") {
      await uploadState("cheat", data, true);
      toast("已创建金手指前备份");
    } else {
      await uploadCheatSram(data);
      toast("已创建金手指前游戏内存档备份");
    }
  } catch (e) {
    toast("金手指备份失败：" + e.message);
  } finally {
    cheatBackupBusy = false;
  }
}

async function uploadCheatSram(data) {
  if (!data || !data.length) throw new Error("存档为空");
  const res = await fetch(api(`/api/games/${gameId}/save/cheat`), {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: data,
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  await reloadSaves();
}

async function restoreCheatBackup() {
  const emu = window.EJS_emulator;
  const gm = emu && emu.gameManager;
  if (!gm) return toast("模拟器还没准备好");
  const item = state.saves && state.saves.cheat;
  if (!item) return toast("还没有金手指前备份");
  const isSram = item.kind === "sram";
  const yes = await askConfirm(
    "恢复金手指前存档",
    isSram
      ? "将关闭所有金手指，并恢复到首次启用金手指前的游戏内存档；恢复后游戏会重新启动。是否继续？"
      : "将关闭所有金手指，并恢复到首次启用金手指之前的进度。是否继续？",
    "恢复"
  );
  if (!yes) return;
  try {
    if (Array.isArray(emu.cheats)) {
      emu.cheats.forEach((c) => { c.checked = false; });
      if (typeof emu.updateCheatUI === "function") emu.updateCheatUI();
      if (typeof emu.saveSettings === "function") emu.saveSettings();
    }
  } catch (e) {}
  if (!isSram) {
    await loadStateWithUndo("cheat", "已恢复金手指前存档");
    return;
  }
  try {
    const res = await fetch(api(`/api/games/${gameId}/save/cheat`));
    if (!res.ok) throw new Error(res.status === 404 ? "备份为空" : "读取失败");
    const data = new Uint8Array(await res.arrayBuffer());
    if (!data.length) throw new Error("备份为空");
    // 不在运行中的核心上直接写 SRAM / 重启（不同核心的 FS 刷新可能阻塞）。
    // 把备份覆盖到 auto 存档，下次进入游戏时由现有的 SRAM 预载流程写入核心。
    const put = await fetch(api(`/api/games/${gameId}/save/auto`), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: data,
    });
    if (!put.ok) throw new Error("HTTP " + put.status);
    state.sramData = data;
    state.lastSramHash = rtHashBytes(data);
    await reloadSaves();
    toast("已恢复金手指前存档，请退出并重新进入游戏");
  } catch (e) {
    toast("恢复失败：" + e.message);
  }
}

/** 手动读云端 SRAM（游戏内菜单的 load save）。 */
async function loadSramWithUndo() {
  const gm = window.EJS_emulator?.gameManager;
  if (!gm) return toast("模拟器还没准备好");
  let backup;
  try {
    backup = await captureCurrentState();
  } catch (err) {
    return toast("无法备份当前进度，已取消读档：" + err.message);
  }
  try {
    const data = await downloadSram();
    if (!data || !data.length) throw new Error("云端 SRAM 为空");
    let savePath = "";
    for (const p of rtSramCandidates(gm, window.EJS_emulator)) {
      if (rtWriteSramAt(gm, p, data)) { savePath = p; break; }
    }
    if (!savePath) throw new Error("写入核心虚拟文件系统校验失败");
    gm.loadSaveFiles();
    rtCacheSramPath(savePath);
    state.sramData = data;
    state.lastSramHash = rtHashBytes(data);
    reloadSaves().catch(() => {});
    undoToast("已读取云端 SRAM", backup);
  } catch (err) {
    toast("读档失败：" + err.message);
  }
}

/** 侧栏「恢复」：读取隐藏备份（误触读档前的状态）。 */
async function restoreEmergencyBackup() {
  const gm = window.EJS_emulator?.gameManager;
  if (!gm) return toast("模拟器还没准备好");
  const info = state.saves.backup;
  if (!info) return toast("没有可恢复的备份");
  const yes = await askConfirm(
    "恢复误触前的进度",
    `备份来自 ${fmtTime(info.updatedAt)}（执行读档前自动保存）。恢复会替换当前进度，是否继续？`,
    "恢复"
  );
  if (!yes) return;
  let data;
  try {
    data = await downloadBackup();
  } catch (err) {
    return toast("读取备份失败：" + err.message);
  }
  let current = null;
  try { current = gm.getState(); } catch {}
  try {
    gm.loadState(data);
    if (current && current.length) undoToast("已恢复备份进度", current);
    else toast("已恢复备份进度");
  } catch (err) {
    toast("恢复失败：" + err.message);
  }
}

// ---------------------------------------------------------------- EmulatorJS 挂钩

/** 由 loader.js 调用：保存即时存档 */
window.EJS_onSaveState = async function (e) {
  try {
    const slot = "quick";
    await uploadState(slot, e.state, true);
    toast("已保存即时存档");
  } catch (err) {
    toast("存档失败：" + err.message);
  }
};

/** 由 loader.js 调用：读取即时存档（无参数，需要自己取） */
window.EJS_onLoadState = async function () {
  await loadStateWithUndo("quick", "已读取即时存档");
};

/** 游戏内 SRAM 保存 */
window.EJS_onSaveSave = async function (e) {
  try {
    let data = e && e.save;
    if (!data) data = window.EJS_emulator.gameManager.getSaveFile();
    await uploadSram(data);
  } catch (err) {
    console.warn("sram upload failed", err);
  }
};

/** 游戏内 SRAM 读取 */
window.EJS_onLoadSave = async function () {
  await loadSramWithUndo();
};

// ---------------------------------------------------------------- 音频解锁

/**
 * 手机浏览器 / WebView 的自动播放策略：没有用户手势时 AudioContext 会处于
 * suspended，而 EmulatorJS 的主循环依赖音频时钟，表现就是「卡在第一帧、没声音」。
 * 因此播放页不再自动启动（EJS_startOnLoaded = false），由用户点击「开始游戏」
 * 产生手势后再启动；下面再做一个兜底，处理「已点击但音频仍被挂起」的 WebView。
 */
/**
 * 音量/静音最终 master。
 *
 * 4.3 核心的音频不一定走 Module.AL.currentCtx（实际日志里 contexts 可能一直
 * 为 0，但声音仍然存在），所以不能只依赖 OpenAL 对象。这里在 AudioNode
 * 连接 destination 的时候统一插入一个 master GainNode：
 *
 *   任意音频节点 -> master GainNode -> AudioDestinationNode
 *
 * 这样无论核心用什么 AudioContext / 什么时候创建上下文，音量控制都落在
 * 同一个最终节点上。netplay 的 MediaStreamDestination 不经过 destination，
 * 不受影响。
 */
const rtAudioMasters = [];

function rtAudioWanted() {
  const emu = window.EJS_emulator;
  if (!emu) return 0.5;
  return emu.muted ? 0 : emu.volume;
}

function installAudioDestinationHook() {
  if (typeof AudioNode === "undefined" || AudioNode.prototype.__rtHooked) return;
  AudioNode.prototype.__rtHooked = true;
  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (dest) {
    try {
      if (dest && dest.context && dest === dest.context.destination) {
        const ac = dest.context;
        let master = ac.__rtMasterGain;
        if (!master) {
          master = ac.createGain();
          master.gain.value = rtAudioWanted();
          ac.__rtMasterGain = master;
          rtAudioMasters.push(master);
          origConnect.call(master, dest);
        }
        return origConnect.apply(this, [master].concat([].slice.call(arguments, 1)));
      }
    } catch (e) {}
    return origConnect.apply(this, arguments);
  };
}

/**
 * 上下文创建晚于 setVolume 时补同步；每 500ms 校准一次所有 master。
 * 同时把 OpenAL 自己的 context.gain 固定为 1，避免 volume²。
 */
function installAudioVolumeSync() {
  if (installAudioVolumeSync.timer) return;
  installAudioVolumeSync.timer = setInterval(() => {
    const emu = window.EJS_emulator;
    if (!emu || emu.isNetplay) return;
    const want = emu.muted ? 0 : emu.volume;
    if (!Number.isFinite(want)) return;

    for (const master of rtAudioMasters) {
      try {
        if (master && master.gain && Math.abs(master.gain.value - want) > 0.001) {
          master.gain.value = want;
        }
      } catch (e) {}
    }

    const al = emu.Module && emu.Module.AL;
    const ctx = al && al.currentCtx;
    if (ctx && ctx.gain && ctx.gain.gain) {
      try {
        if (Math.abs(ctx.gain.gain.value - 1) > 0.001) ctx.gain.gain.value = 1;
      } catch (e) {}
    }
  }, 500);
}

/** 音量/静音诊断：记录 setVolume 调用后的 AL 上下文状态，便于真机排查。 */
function installAudioVolumeProbe() {
  const emu = window.EJS_emulator;
  if (!emu || emu.__rtVolumeProbe || typeof emu.setVolume !== "function") return;
  emu.__rtVolumeProbe = true;
  const orig = emu.setVolume.bind(emu);
  emu.setVolume = function (volume) {
    const rv = orig(volume);
    try {
      const al = emu.Module && emu.Module.AL;
      const ctx = al && al.currentCtx;
      window.RT_DIAG.log("audio_volume", {
        volume: volume,
        muted: emu.muted,
        contexts: al && al.contexts ? Object.keys(al.contexts).length : 0,
        gain: ctx && ctx.gain && ctx.gain.gain ? ctx.gain.gain.value : null,
        masters: rtAudioMasters.length,
        master: rtAudioMasters.length && rtAudioMasters[rtAudioMasters.length - 1].gain
          ? rtAudioMasters[rtAudioMasters.length - 1].gain.value
          : null,
        audioState: ctx && ctx.audioCtx ? ctx.audioCtx.state : null,
      });
    } catch (e) {}
    return rv;
  };
}

function getAudioCtx() {
  try {
    return window.EJS_emulator?.Module?.AL?.currentCtx?.audioCtx || null;
  } catch {
    return null;
  }
}

/** 尝试恢复音频上下文，返回是否发起了 resume。 */
function resumeAudio() {
  const ctx = getAudioCtx();
  if (!ctx || ctx.state === "running") return false;
  try {
    const p = ctx.resume();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {}
  return true;
}

/** 在游戏画面上挂手势监听，直到音频真正 running 后自行摘除。 */
function armAudioUnlock() {
  const host = $("#game");
  if (!host || host.dataset.audioUnlock === "1") return;
  host.dataset.audioUnlock = "1";
  const cleanup = () => {
    host.removeEventListener("pointerdown", unlock);
    host.removeEventListener("touchstart", unlock);
    delete host.dataset.audioUnlock;
  };
  const unlock = () => {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const wasSuspended = ctx.state !== "running";
    if (wasSuspended) resumeAudio();
    setTimeout(() => {
      if (getAudioCtx()?.state !== "running") return;
      cleanup();
      if (wasSuspended) toast("声音已开启");
    }, 150);
  };
  host.addEventListener("pointerdown", unlock);
  host.addEventListener("touchstart", unlock, { passive: true });
}

/** 启动后检查音频状态；仍被挂起时提示用户点一下画面。 */
function ensureAudio() {
  const ctx = getAudioCtx();
  if (!ctx || ctx.state === "running") return;
  resumeAudio();
  armAudioUnlock();
  setTimeout(() => {
    if (getAudioCtx()?.state !== "running") toast("点击画面以启用声音");
  }, 300);
}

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

// ---------------------------------------------------------------- 运行时诊断
// 故障日志里 cache_read(hit) 之后再无任何事件：prepare() 返回合法 blob 后，
// 执行已经在 EJS 里。这里把 ROM 交付方式、对象 URL、EJS ready/start 以及
// 致命错误补进同一份 RT_DIAG 诊断缓冲，定位「第二次进报网络错误」的真实断点。
function installRuntimeDiagnostics() {
  /*
   * 这里除了诊断，还负责 EJS 设置同步（applyServerEjsSettings / flush /
   * saveSettings 包装）。诊断默认关闭，但设置同步必须始终安装，否则
   * 关闭诊断后设置就完全不落 NAS。RT_DIAG.log 在关闭时会自己短路，
   * 下面的事件监听与 console.error 包装开销可以忽略。
   */
  if (typeof window.RT_DIAG === "undefined") return;
  // 只保留短消息与阶段名，排除 URL / token / 路径。
  const brief = (v) => String(v == null ? "" : v).slice(0, 120);
  // EJS 已知无害噪声：本地核心文件缺失时的 CDN FAILSAFE 警告、压缩 worker
  // 的权限 rejection、缺翻译、beta 更新提示、无效按钮名。它们都出现在
  // ejs_start 前后而游戏照常运行，记成 fatal 会淹没真正的阻断错误。
  const NOISE_PATTERNS = [
    "THIS METHOD IS A FAILSAFE",
    "Permission was denied",
    "Permission denied",
    "Translation not found for",
    "not a valid button",
    "Using EmulatorJS beta version",
  ];
  const isNoise = (s) => NOISE_PATTERNS.some((p) => s.indexOf(p) !== -1);
  let lastFatal = "";
  let lastNoise = "";
  function fatal(phase, detail) {
    const d = brief(detail);
    if (isNoise(d)) {
      const sig = phase + "|" + d;
      if (lastNoise === sig) return;
      lastNoise = sig;
      window.RT_DIAG.log("ejs_noise", { phase: brief(phase), detail: d, gameId });
      return;
    }
    if (lastFatal === phase + "|" + d) return;
    lastFatal = phase + "|" + d;
    window.RT_DIAG.log("ejs_fatal", { phase: brief(phase), detail: d, gameId });
  }

  function ejsSettingsHasData(s) {
    return !!s && (
      (s.controlSettings && Object.keys(s.controlSettings).length > 0) ||
      (s.settings && Object.keys(s.settings).length > 0)
    );
  }

  /**
   * 把 NAS 上的 EJS 设置合并进 localStorage，EJS startGame 的 loadSettings 会读取。
   *
   * 只有拿到 NAS 结果（loaded）才合并和放行回写：启动时设置 GET 超过 2 秒
   * 会先继续进游戏；若此时就用本地默认值覆盖 NAS，用户设置会被永久清空。
   * 浏览器已经被 EJS 启动后才拿到 NAS 设置时，本轮不回写（EJS 已按旧值
   * 初始化，回写只会把默认值传上去），只把合并结果留给下一次启动。
   */
  function applyServerEjsSettings() {
    const emu = window.EJS_emulator;
    if (!emu) return false;
    if (state.ejsSettingsFetch !== "loaded") return false;
    if (emu.__rtServerSettingsApplied) return true;

    const server = state.ejsServerSettings;
    if (server && (server.orientation === "left" || server.orientation === "right" || server.orientation === "portrait")) {
      state.orientation = server.orientation;
    }
    // 上一轮因为网络失败/切后台没来得及上传的本地改动：本地优先，
    // 否则这次从 NAS 拉回的旧值会把用户刚改的设置盖掉。
    const dirtyKey = "rt-ejs-dirty:" + gameId;
    let localDirty = false;
    try { localDirty = localStorage.getItem(dirtyKey) === "1"; } catch (e) {}
    const mergeKeys = (localPart, serverPart) => localDirty
      ? Object.assign({}, serverPart || {}, localPart || {})
      : Object.assign({}, localPart || {}, serverPart || {});
    try {
      if (typeof emu.getLocalStorageKey === "function") {
        const key = emu.getLocalStorageKey();
        if (key) {
          let local = {};
          try { local = JSON.parse(localStorage.getItem(key) || "{}") || {}; } catch {}
          // loadSettings 要求 cheats 是数组，否则会直接 return，连音量都不加载。
          const merged = {
            controlSettings: mergeKeys(local.controlSettings, server && server.controlSettings),
            settings: mergeKeys(local.settings, server && server.settings),
            cheats: Array.isArray(local.cheats) ? local.cheats : [],
          };
          // 核心自带的 FPS 画在画面里；统一关掉，改用画面外的角标显示。
          if (!merged.settings || typeof merged.settings !== "object") merged.settings = {};
          merged.settings.fps = "hide";
          localStorage.setItem(key, JSON.stringify(merged));
        }
      }
      if (server) {
        if (typeof server.volume === "number") emu.volume = server.volume;
        if (typeof server.muted === "boolean") emu.muted = server.muted;
        localStorage.setItem(
          "ejs-settings",
          JSON.stringify({ volume: emu.volume, muted: emu.muted })
        );
        if (server.cheatGame) {
          try { localStorage.setItem("rt-cheat-game:" + gameId, String(server.cheatGame)); } catch (e) {}
        }
      }
    } catch (e) {}

    // EJS 已经按旧设置跑起来了：控制/画面选项没法无损热应用，本轮只合并不回写。
    if ((emu.started || state.emulatorReady) && ejsSettingsHasData(server)) {
      state.ejsSettingsLate = true;
      window.RT_DIAG.log("ejs_settings_fetch", {
        result: "late", hasSettings: true, gameId,
      });
      return true;
    }

    emu.__rtServerSettingsApplied = true;
    try { rtRestoreOrientation(); } catch (e) {}
    return true;
  }

  let ejsSettingsTimer = 0;

  function ejsSettingsSnapshot() {
    const emu = window.EJS_emulator;
    if (!emu || !emu.__rtServerSettingsApplied || !emu.settingsLoaded) return null;
    const controls = emu.controls || {};
    const settings = emu.settings || {};
    /*
     * 空快照保护：NAS 上本来有设置，但当前实例还没载入（或已被后台失败
     * 重置成空）时，绝不能上传——这正是「重新缓存 ROM 后设置丢失」的
     * 直接原因。只有 NAS 本来也为空时，空快照才没有破坏性。
     */
    if (ejsSettingsHasData(state.ejsServerSettings) &&
        Object.keys(controls).length === 0 && Object.keys(settings).length === 0) {
      window.RT_DIAG.log("ejs_settings_upload", {
        result: "skip", reason: "empty_local", gameId,
      });
      return null;
    }
    const snapshot = {
      controlSettings: controls,
      settings,
      volume: emu.volume,
      muted: emu.muted,
      orientation: state.orientation,
    };
    try {
      const cheatGame = localStorage.getItem("rt-cheat-game:" + gameId);
      if (cheatGame) snapshot.cheatGame = cheatGame;
    } catch (e) {}
    return snapshot;
  }

  function flushEjsSettings(keepalive) {
    const emu = window.EJS_emulator;
    if (!emu || !emu.__rtServerSettingsApplied) return;
    const settings = ejsSettingsSnapshot();
    if (!settings) return;
    const url = api(`/api/games/${gameId}/ejs-settings`);
    const body = JSON.stringify({ settings });
    // 切后台 / 退出页面时 sendBeacon 比 keepalive fetch 可靠；服务端同时
    // 接受 POST（见 server.js 的 ejs-settings 路由）。
    if (keepalive && navigator.sendBeacon) {
      try {
        const blob = new Blob([body], { type: "application/json" });
        if (navigator.sendBeacon(url, blob)) {
          window.RT_DIAG.log("ejs_settings_upload", { result: "ok", source: "beacon", gameId });
          return;
        }
      } catch (e) {}
    }
    try {
      fetch(url, {
        method: keepalive ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        keepalive: !!keepalive,
        body,
      }).then(() => {
        try { localStorage.removeItem("rt-ejs-dirty:" + gameId); } catch (e) {}
        window.RT_DIAG.log("ejs_settings_upload", { result: "ok", gameId });
      }).catch(() => {
        window.RT_DIAG.log("ejs_settings_upload", { result: "failed", gameId });
      });
    } catch (e) {}
  }

  function queueEjsSettingsUpload() {
    const emu = window.EJS_emulator;
    if (!emu) return;
    if (!emu.__rtServerSettingsApplied) {
      // NAS 设置还没拿到/网络失败：先标脏，保证下次启动本地改动不被旧值覆盖。
      if (emu.settingsLoaded && emu.started) {
        try { localStorage.setItem("rt-ejs-dirty:" + gameId, "1"); } catch (e) {}
      }
      return;
    }
    clearTimeout(ejsSettingsTimer);
    ejsSettingsTimer = setTimeout(() => flushEjsSettings(false), 800);
  }

  function readEjsSettings() {
    if (window.EJS_emulator && window.EJS_emulator.__rtServerSettingsApplied) {
      queueEjsSettingsUpload();
    }
  }
  window.__rtReadEjsSettings = readEjsSettings;
  window.__rtFlushEjsSettings = flushEjsSettings;
  window.__rtApplyEjsSettings = applyServerEjsSettings;

  function installEjsSettingsSync() {
    const emu = window.EJS_emulator;
    if (!emu || emu.__rtEjsSettingsSync || typeof emu.saveSettings !== "function") return;
    emu.__rtEjsSettingsSync = true;
    const prev = emu.saveSettings;
    emu.saveSettings = function () {
      const rv = prev.apply(this, arguments);
      queueEjsSettingsUpload();
      return rv;
    };
  }

  // EJS 在 loader.js 里检查 typeof window.EJS_ready === "function"。
  const prevReady = window.EJS_ready;
  window.EJS_ready = function () {
    window.RT_DIAG.log("ejs_ready", {
      gameId,
      ejsVersion: (window.EJS_emulator && window.EJS_emulator.ejs_version) || "",
      build: RT_BUILD,
      cheatPath: window.EJS_cheatPath || "",
    });
    try { installCheatGuard(); } catch (e) {}
    try { installAudioVolumeProbe(); } catch (e) {}
    try { applyServerEjsSettings(); } catch (e) {}
    try { installEjsSettingsSync(); } catch (e) {}
    try { disablePersistedCheats(); } catch (e) {}
    if (typeof prevReady === "function") return prevReady.apply(this, arguments);
  };
  const prevStart = window.EJS_onGameStart;
  window.EJS_onGameStart = function () {
    window.RT_DIAG.log("ejs_start", { gameId });
    try { installCheatGuard(); } catch (e) {}
    try { installAudioVolumeProbe(); } catch (e) {}
    try { applyServerEjsSettings(); } catch (e) {}
    try { installEjsSettingsSync(); } catch (e) {}
    if (typeof prevStart === "function") return prevStart.apply(this, arguments);
  };

  const diagOn = () => !!(window.RT_DIAG && window.RT_DIAG.isEnabled());
  window.addEventListener("error", (ev) => {
    if (!diagOn()) return;
    fatal("onerror", (ev && ev.message) || "script/resource error");
  }, true);
  window.addEventListener("unhandledrejection", (ev) => {
    if (!diagOn()) return;
    const r = ev && ev.reason;
    fatal("unhandledrejection", (r && (r.message || String(r))) || "rejection");
  });
  const origError = console.error;
  console.error = function () {
    if (diagOn()) {
      try {
        const parts = [];
        for (let i = 0; i < arguments.length; i++) {
          parts.push(brief(arguments[i] && arguments[i].message ? arguments[i].message : arguments[i]));
        }
        fatal("console.error", parts.join(" "));
      } catch {}
    }
    return origError.apply(console, arguments);
  };

  // EJS 的 startGameError 只写 .ejs_error_text，不发回调。MutationObserver
  // 盯住它的文本变化，只要出现错误提示就立刻进诊断日志。
  try {
    const hook = () => {
      if (!diagOn()) return;
      const root = document.getElementById("game") || document.body;
      const obs = new MutationObserver(() => {
        const el = document.querySelector("#game .ejs_error_text");
        if (el && el.innerText && el.innerText.trim()) fatal("ejs_error_text", el.innerText.trim());
      });
      obs.observe(root, { childList: true, subtree: true, characterData: true });
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", hook, { once: true });
    } else hook();
  } catch {}
}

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

/**
 * 金手指同步
 *
 * 服务端按「账号 + 游戏」保存，是跨设备的事实源；EJS 自带的 localStorage
 * 只在服务端尚未初始化时作为一次性迁移来源，避免旧设备上的秘籍把已删除
 * 的记录反复“复活”。
 */
function normalizeCheat(c) {
  return {
    desc: String((c && c.desc) || "").trim(),
    code: String((c && c.code) || "").trim(),
    checked: !!(c && c.checked === true),
  };
}
function emuCheatList() {
  const emu = window.EJS_emulator;
  if (!emu || !Array.isArray(emu.cheats)) return [];
  return emu.cheats
    .map(normalizeCheat)
    // 与后端 API 的限制保持一致：超长/空字段直接丢掉，避免整个 PUT 被 400。
    .filter((c) => c.desc && c.code && c.desc.length <= 120 && c.code.length <= 512)
    .slice(0, 200);
}
let cheatSyncTimer = 0;
let cheatSyncInFlight = false;
let cheatSyncQueued = false;
async function pushCheatsToServer() {
  if (!gameId) return;
  const cheats = emuCheatList();
  state.cheats = cheats;
  state.cheatsInitialized = true;
  if (cheatSyncInFlight) {
    cheatSyncQueued = true;
    return;
  }
  cheatSyncInFlight = true;
  try {
    await fetchJSON(`/api/games/${gameId}/cheats`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cheats }),
    });
  } catch {}
  cheatSyncInFlight = false;
  if (cheatSyncQueued) {
    cheatSyncQueued = false;
    pushCheatsToServer();
  }
}
function queueCheatSync() {
  clearTimeout(cheatSyncTimer);
  cheatSyncTimer = setTimeout(pushCheatsToServer, 400);
}
/**
 * EJS 在 startGame 里会先 loadSettings()，把 localStorage 中上次勾选的金手指
 * 直接应用到核心；如果代码有问题，会在页面脚本拿到控制权之前卡死主线程。
 * 启动前把持久化的 checked 全部清掉，金手指一律由用户本次手动开启。
 */
function disablePersistedCheats() {
  const emu = window.EJS_emulator;
  if (!emu) return;
  try {
    if (Array.isArray(emu.cheats)) {
      emu.cheats.forEach((c) => { c.checked = false; });
    }
    if (typeof emu.getLocalStorageKey === "function") {
      const key = emu.getLocalStorageKey();
      if (key) {
        const raw = localStorage.getItem(key);
        if (raw) {
          const obj = JSON.parse(raw);
          if (obj && Array.isArray(obj.cheats)) {
            obj.cheats.forEach((c) => { c.checked = false; });
            localStorage.setItem(key, JSON.stringify(obj));
          }
        }
      }
    }
  } catch (e) {}
}

function applyServerCheats() {
  const emu = window.EJS_emulator;
  if (!emu || !Array.isArray(emu.cheats)) return;
  const local = emuCheatList();
  const migrateLocal = !state.cheatsInitialized && local.length > 0;
  const list = migrateLocal ? local : state.cheats;
  try {
    window.RT_DIAG.log("cheat_apply", { phase: "start", count: list.length });
  } catch (e) {}
  emu.cheats = list.map((c) => {
    const n = normalizeCheat(c);
    // 不在启动时自动启用金手指：部分核心/代码会在首帧前改内存甚至卡死主线程，
    // 而且必须先让用户手动勾选，才能保证「启用前备份」拿到干净状态。
    // 勾选状态仍会在手动启用后同步回服务器。
    return { desc: n.desc, code: n.code, checked: false };
  }).filter((c) => c.desc && c.code);
  try {
    emu.updateCheatUI();
  } catch {}
  try {
    window.RT_DIAG.log("cheat_apply", { phase: "done", result: "ok", count: emu.cheats.length });
  } catch (e) {}
  // 首次连接（或迁移了本地旧记录）写一次：即使列表为空也建立
  // initialized 标记，避免另一台设备再把旧 localStorage 合并回来。
  if (migrateLocal || !state.cheatsInitialized) {
    state.cheats = emuCheatList();
    queueCheatSync();
  }
}
function installCheatSync() {
  const emu = window.EJS_emulator;
  if (!emu || emu.__rtCheatSyncInstalled) return;
  emu.__rtCheatSyncInstalled = true;
  const original = emu.saveSettings;
  if (typeof original === "function") {
    emu.saveSettings = function () {
      const rv = original.apply(this, arguments);
      queueCheatSync();
      return rv;
    };
  }
}

window.EJS_onGameStart = function () {
  state.emulatorReady = true;
  try {
    window.RT_DIAG.log("boot", { phase: "on_game_start", result: "enter" });
  } catch (e) {}
  try {
    applyServerCheats();
    installCheatSync();
  } catch {}
  recordRecentGame();
  // 启动 10 秒后再预取：先让首帧、存档恢复和音频稳定下来，避免后台下载
  // 抢 2Mbps 带宽。排除当前游戏（它已经在本地/正在读），失败完全静默。
  if (window.RT_ROM_CACHE && !state.playPrefetchScheduled) {
    state.playPrefetchScheduled = true;
    RT_ROM_CACHE.startPrefetch({
      reason: "play",
      apiBase: API,
      excludeIds: [gameId],
      delayMs: 10000,
    });
  }
  // 兜底再装一次宿主聚焦门（正常已在 GameManager 构造时装好）。
  try { rtGuardHostFocus(); } catch {}
  // 没有待加载的存档时，自动存档立即可用；有待加载的则在加载流程结束后放开，
  // 避免「加载失败 → 60 秒后拿新游戏的空 SRAM 覆盖 NAS 上的存档」。
  // 注意「用户还没回答」也必须保持关闭：不能因为 onGameStart 先到就把门打开。
  if (!state.pendingLoad || state.loadApplied ||
      (state.loadAnswered && !state.loadOnStart)) {
    state.startupLoadDone = true;
  }
  startAutoSave();
  startPerfSampler();
  installFpsBadge();
  try { rtRestoreOrientation(); } catch (e) {}
  hideStartHint();
  // gameManager 此时已就绪；核心首帧初始化完成后再灌入 NAS 存档
  // （具体等待见 applyPendingLoad / waitEmulatorRunning）。
  setTimeout(applyPendingLoad, 150);
  // 菜单栏这时已经建好，补一次注入（正常由 MutationObserver 抢先）
  injectMenuPadButton();
  // 拦住触摸补发的兼容鼠标事件，避免 EJS 菜单被手势误开
  rtHardenTouchInput();
  setTimeout(() => {
    // 菜单监听可能被 EJS 在设置变更时重建，再补一次
    if (rtTouchCapable()) {
      rtDisarmMenuAutoShow();
      rtHardenVolumeSlider();
    }
  }, 1000);
  // 给 core 一点点时间创建 / 恢复音频上下文，再做兜底检查
  setTimeout(ensureAudio, 300);
  fitCanvas();
  applyPadLayout();
  setTimeout(fitCanvas, 300);   // aspect 这时才稳定
  setTimeout(fitCanvas, 1000);
  try {
    window.RT_DIAG.log("boot", { phase: "on_game_start", result: "done" });
  } catch (e) {}
  // 主线程心跳：如果白屏卡死，日志会停在最后一个成功触发的定时器上。
  [300, 1000, 3000, 6000].forEach((ms) => {
    setTimeout(() => {
      try {
        window.RT_DIAG.log("boot", { phase: "heartbeat_" + ms });
      } catch (e) {}
    }, ms);
  });
};

// ---------------------------------------------------------------- 自动存档

function startAutoSave() {
  stopAutoSave();
  state.autoSaveTimer = setInterval(async () => {
    if (!state.emulatorReady || !state.startupLoadDone) return;
    try {
      const gm = window.EJS_emulator.gameManager;
      const data = gm.getSaveFile();
      if (data && data.length) await uploadSram(data);
    } catch (e) {
      /* 忽略周期错误 */
    }
  }, 60000);
}

function stopAutoSave() {
  if (state.autoSaveTimer) clearInterval(state.autoSaveTimer);
  state.autoSaveTimer = null;
}

// ---------------------------------------------------------------- 启动

function buildCoreSelect() {
  const sel = $("#core-select");
  sel.innerHTML = "";
  const cores = (state.system && state.system.cores) || [];
  for (const c of cores) {
    const opt = document.createElement("option");
    opt.value = c;
    opt.textContent = c;
    sel.appendChild(opt);
  }
  sel.value = state.core;
  sel.disabled = cores.length <= 1;
  sel.addEventListener("change", () => {
    const url = new URL(location.href);
    url.searchParams.set("core", sel.value);
    location.href = url.toString();
  });
}

async function boot() {
  if (!gameId) {
    showStageMsg("缺少游戏 ID");
    return;
  }
  const detail = await fetchJSON(`/api/games/${gameId}`);
  state.game = detail.game;
  state.system = detail.system;
  state.saves = detail.saves;

  // 金手指是可选能力：接口失败/旧服务端时退化为本地 EJS 菜单，不阻断启动。
  try {
    const cheatData = await fetchJSON(`/api/games/${gameId}/cheats`);
    state.cheats = Array.isArray(cheatData.cheats) ? cheatData.cheats : [];
    state.cheatsInitialized = cheatData.initialized === true;
  } catch {
    state.cheats = [];
    state.cheatsInitialized = false;
  }

  /*
   * EJS 的音量/控制/画面设置同步在 NAS；localStorage 会随反代端口/origin 变化丢失。
   * 启动最多等 2 秒以免拖慢进游戏；超时后继续后台重试，重试期间保持
   * ejsSettingsFetch=pending，禁止任何回写——否则慢网络下会用启动默认值
   * 覆盖 NAS 上的设置（手机重新缓存 ROM 时最容易触发）。
   */
  state.ejsSettingsFetch = "pending";
  let resolveFirstSettings;
  const firstSettingsAttempt = new Promise((resolve) => (resolveFirstSettings = resolve));
  const loadServerEjsSettings = async (attempt = 0) => {
    const now = () => ((window.performance && performance.now) ? performance.now() : Date.now());
    const startedAt = now();
    try {
      const data = await fetchJSON(`/api/games/${gameId}/ejs-settings`);
      state.ejsServerSettings =
        data && data.settings && typeof data.settings === "object" ? data.settings : null;
      state.ejsSettingsFetch = "loaded";
      const serverHasData = !!(state.ejsServerSettings && (
        (state.ejsServerSettings.controlSettings &&
          Object.keys(state.ejsServerSettings.controlSettings).length > 0) ||
        (state.ejsServerSettings.settings &&
          Object.keys(state.ejsServerSettings.settings).length > 0)
      ));
      window.RT_DIAG.log("ejs_settings_fetch", {
        result: "ok", attempt, hasSettings: serverHasData,
        elapsedMs: Math.round(now() - startedAt), gameId,
      });
      try { window.__rtApplyEjsSettings && window.__rtApplyEjsSettings(); } catch (e) {}
      return true;
    } catch (e) {
      if (attempt < 2) {
        setTimeout(() => loadServerEjsSettings(attempt + 1), 1500);
        return false;
      }
      state.ejsSettingsFetch = "failed";
      window.RT_DIAG.log("ejs_settings_fetch", { result: "failed", attempt, gameId });
      return false;
    } finally {
      if (attempt === 0) resolveFirstSettings();
    }
  };
  loadServerEjsSettings(0);
  await Promise.race([firstSettingsAttempt, new Promise((resolve) => setTimeout(resolve, 2000))]);

  // ROM 缓存的版本键由服务端实时 stat 得出；旧服务端没有该字段时强制关闭，
  // 否则 EJS 会把所有游戏共用 "rom" 这个缓存键，可能串档。
  const romVersion = state.game.romVersion || "";
  const wantRomCache = !!window.RT_ROM_CACHE && RT_ROM_CACHE.enabled() && !!romVersion;

  // 诊断默认关闭：RT_DIAG.log 内部早退，captureEnv 也只在开启后才值得调用。
  if (window.RT_DIAG) {
    try {
      RT_DIAG.noteRomVersion(gameId, romVersion);
      const expectedKey = romVersion && window.RT_ROM_CACHE
        ? RT_ROM_CACHE.key(gameId, romVersion)
        : null;
      RT_DIAG.captureEnv()
        .then((env) => {
          RT_DIAG.log("game_enter", Object.assign({
            gameId: String(gameId),
            romVersion,
            wantRomCache,
            expectedKey,
            db: "retrotoys-roms",
            source: "play",
          }, env));
        })
        .catch(() => {});
      logRomCacheDbStats();
    } catch (e) {}
  }

  const wanted = params.get("core");
  const cores = (state.system && state.system.cores) || [];
  state.core = cores.includes(wanted) ? wanted : state.game.core || cores[0];

  document.title = `${state.game.name} · RetroToys`;
  $("#game-name").textContent = state.game.name;
  const sysKey = (state.system && state.system.key) || state.game.system;
  const sysLabel =
    SYSTEM_SHORT_LABELS[sysKey] ||
    (state.system && state.system.label) ||
    state.game.systemLabel ||
    sysKey;
  $("#game-sub").textContent = `${sysLabel} · ${state.core}`;
  buildCoreSelect();
  renderSaves();
  // 缓存/ROM 下载可能持续一会儿，先给用户一个可见提示（启动成功后移除）
  showStartHint();

  // 启动时检测 NAS 存档：有就询问是否加载并继续。用户在加载 EmulatorJS
  // 期间就能作答，选择结果等 EJS_onGameStart（gameManager 就绪）后执行。
  state.pendingLoad = pickLatestSave(state.saves);
  state.loadOnStart = false;
  // 「重新进入」前存下的即时状态：跳过 NAS 存档询问，启动后自动恢复。
  state.recoveryState = takeRecoveryState();
  if (state.recoveryState) {
    state.loadAnswered = true;
    state.startupLoadDone = false;
    maybeAutoStart();
  } else if (state.pendingLoad) {
    // SRAM 提前下载：点「开始游戏」后要赶在核心 callMain 之前写入文件系统。
    // 复用同一个 Promise，armSramPreload 里就不用再发一次请求。
    if (state.pendingLoad.kind === "sram") {
      state.sramPromise = downloadSram()
        .then((data) => {
          state.sramData = data;
          return data;
        })
        .catch(() => null);
    }
    askLoadSave(state.pendingLoad).then((yes) => {
      state.loadAnswered = true;
      state.loadOnStart = yes;
      if (!yes) {
        state.startupLoadDone = true;
        clearPendingLoadRetry();
      }
      // 用户在游戏启动后才点「加载并继续」时，EJS_onGameStart 可能已经把
      // startupLoadDone 提前放开；这里重新关门，防止自动存档在加载完成前
      // 用新游戏的空 SRAM 覆盖 NAS 上的存档。
      else if (!state.loadApplied) state.startupLoadDone = false;
      // 用户思考时间可能比加载核心还长：若此时游戏已经启动，
      // EJS_onGameStart 里的那次调用已经错过了，这里补一次。
      if (yes && state.emulatorReady) applyPendingLoad();
      // 回答完才自动启动：这次点击本身是手势，音频解锁更可靠；
      // 同时也保证「加载并继续」的预写 SRAM 赶在核心 callMain 之前。
      maybeAutoStart();
    });
  } else {
    state.loadAnswered = true;
    state.startupLoadDone = true;
    // 没有存档询问时直接自动启动；首次进入没有用户手势，音频若被挂起
    // 由 ensureAudio 提示「点击画面以启用声音」。
    maybeAutoStart();
  }

  // BIOS（可选）
  let biosUrl;
  if (state.system && state.system.bios) {
    try {
      const b = await fetchJSON(`/api/bios/${state.system.key}`);
      const zip = b.files.find((f) => f.toLowerCase().endsWith(".zip"));
      if (zip) biosUrl = api(`/api/bios/${state.system.key}/${encodeURIComponent(zip)}`);
    } catch {}
  }

  // 版本化 URL：同一游戏的同一 ROM 版本 URL 恒定，便于本地缓存按版本失效；
  // gameId 必须带上，批量拷贝的 ROM 常出现大小与 mtime 完全相同，只拼版本仍会串档。
  const romApiUrl =
    api(`/api/games/${gameId}/rom`) +
    (romVersion ? `?v=${encodeURIComponent(gameId)}-${romVersion}` : "");

  // 缓存优先：缓存层直接返回 ArrayBuffer，同步交给 EJS，全程不经过 Blob。
  // EmulatorJS 的 downloadRom() 对非 http(s) URL 会先 HEAD（空 headers）
  // 再 fetch(blob:) 并 revokeObjectURL，然后拿 blob: 的随机 UUID 当键去查
  // IndexedDB 缓存；最坏情况下（对象 URL 早被回收 / 缓存行复用）fetch 返回
  // -1，直接显示「网络错误」——这正是第二次进才挂、且日志停在 cache_read
  // 之后的形态。传 ArrayBuffer 时 EJS 的 toData() 会短路 HEAD/GET，彻底
  // 避开对象 URL 与它自己的 ROM 缓存。
  // 未命中的首次下载在这里完成并写入 IndexedDB（进度显示在开始提示里）；
  // 旧版 Blob 记录由 prepare() 内部完成全量校验与迁移，失败则删除重下。
  let emuGameUrl = romApiUrl;
  let emuGameName = state.game.name;
  let emuGameData = null;
  const diagLog = (type, data) => {
    if (window.RT_DIAG && window.RT_DIAG.isEnabled()) window.RT_DIAG.log(type, data);
  };
  const romCacheOpts = {
    onStatus: (text) => setStartHint(text),
    onProgress: (loaded, total, isDecoded) => {
      const text = formatRomCacheProgress(loaded, total, isDecoded);
      // 只有文案里确实带百分比时才画进度条；MB 阶段保持阶段文字。
      const m = /(\d+)%$/.exec(text);
      setStartHint(text, m ? Number(m[1]) : null);
    },
  };
  if (wantRomCache) {
    let cached = null;
    let prepareError = null;
    try {
      cached = await RT_ROM_CACHE.prepare(state.game, romVersion, romApiUrl, romCacheOpts);
    } catch (err) {
      prepareError = err;
      console.warn("[rom-cache] 准备缓存失败，回退直连", err);
      diagLog("rom_handoff", {
        phase: "prepare",
        result: "failed",
        reason: "download_failed",
        detail: String((err && err.message) || err).slice(0, 120),
        gameId,
      });
    }

    if (cached && cached.data && cached.data.byteLength > 0) {
      // 不再补「100%」帧：下载块到达不均匀时最后一帧可能只到 52%，
      // 强行补 100% 正是老大看到的跳变；prepare 结束直接切阶段文字。
      emuGameData = cached.data;
      diagLog("rom_handoff", {
        phase: "arraybuffer",
        result: "ok",
        size: emuGameData.byteLength,
        migrated: !!cached.migrated,
        gameId,
      });
      // 名字补扩展名：EJS 用 EJS_gameName 当 ROM 文件名做核心/压缩检测。
      if (state.game.ext) emuGameName = `${state.game.name}.${state.game.ext}`;
    } else if (!(cached && cached.oversize)) {
      // prepare 失败/中止：EJS 会用自己的下载器再取一次。
      diagLog("rom_handoff", {
        phase: "fallback_url",
        result: "fallback_url",
        reason: prepareError ? "prepare_failed" : "prepare_empty",
        gameId,
      });
      setStartHint("正在交给模拟器直接读取 ROM…");
    }
  }

  // EmulatorJS 全局配置
  window.EJS_player = "#game";
  window.EJS_core = state.core;
  window.EJS_gameName = emuGameName;
  // 4.3 的 download() 对 ArrayBuffer 只返回裸字节，startGameFromDownload()
  // 却按 romData.files 消费，直接传 ArrayBuffer 会抛错。包成 File 走它完整
  // 的「本地文件」分支：压缩检测、缓存键和 romData.files 都由该分支构造。
  window.EJS_gameUrl = emuGameData
    ? new File([emuGameData], emuGameName || "game", { type: "application/octet-stream" })
    : emuGameUrl;
  // 4.3 loader 会给相对 EJS_pathtodata 补 "../"；页面又注入了 <base>，
  // 非根网关前缀下会解析到应用根之外。传绝对 URL，让 loader 原样使用。
  //
  // 路径里带构建号（服务端会映射回 emulatorjs/）：loader.js / emulator.min.js
  // 以及它们动态 import 的 src/* 都不带查询参数，一旦旧版本用长缓存存过，
  // 仅靠 no-cache 响应头无法让 WebView 重新请求（iOS WKWebView 尤其明显，
  // 会混用新版 play.js + 旧版 4.2.3 运行时）。换路径才能强制换新缓存键。
  const ejsBasePath = RT_BUILD ? `emulatorjs/v${RT_BUILD}/` : "emulatorjs/";
  window.EJS_pathtodata = new URL(ejsBasePath, document.baseURI).href;
  // 金手指码库：官方「添加作弊 → 从数据库导入」会读 <cheatPath><system>.json。
  // 同一核心会被多个系统复用（genesis_plus_gx 在 4.3 里会被判定为 segaMS），
  // 所以用 RetroToys 自己的系统目录隔离，目录内放 EJS 实际会请求的文件名。
  const cheatSystem = (state.system && state.system.key) || (state.game && state.game.system) || "misc";
  window.EJS_cheatPath = new URL(`cheats/${encodeURIComponent(cheatSystem)}/`, document.baseURI).href;
  // 4.3 本地化文件名规范化为 zh.json，不再使用 zh-CN.json。
  window.EJS_language = "zh";
  // 不用 EJS 自己的 startOnLoad：它在页面加载时就启动，既拿不到用户手势，
  // 也会早于存档询问的作答。这里保持按钮模式，但由 play.js 在用户回答
  // 存档询问后程序化点击（按钮被 CSS 隐藏），见 maybeAutoStart / armAutoStart。
  window.EJS_startOnLoaded = false;
  window.EJS_startButtonName = "开始游戏";
  // ROM 已由 RT_ROM_CACHE 管理；4.3 的 EJS 缓存会按内容哈希再存一份 File，
  // 而核心都在本地，收益有限。关闭，避免手机存储双份占用。
  // 旧的 EJS_disableDatabases 在 4.3 loader 中已不再传递，EJS_CacheLimit
  // 也被标记为 deprecated 且语义变为总量 MB，因此不再设置。
  window.EJS_cacheConfig = { enabled: false, cacheMaxSizeMB: 512, cacheMaxAgeMins: 7200 };
  window.EJS_disableLocalStorage = false;
  /*
   * 触屏设备禁止 EJS 自动聚焦 #game。
   * EJS 会在核心启动、画布 mousedown/touchstart、全屏切换三处调用
   * parent.focus()。Android WebView 会把全屏里的焦点变化当成「正在输入」，
   * 偶发弹「检测到你在输入，是否退出全屏」——这正是那个提示的残留来源。
   * 桌面端必须保留自动聚焦：EJS 的键盘监听挂在 #game 上，不聚焦收不到键。
   */
  window.EJS_noAutoFocus = rtTouchCapable();
  window.EJS_defaultOptions = { "save-state-location": "browser" };
  // 精简包只附带 plain WebGL2 变体的核心。固定 WebGL2 开启、线程关闭，
  // 避免 EJS 去请求本地不存在的 *-legacy / *-thread 文件而回退到外网 CDN。
  window.EJS_defaultOptions["webgl2Enabled"] = "enabled";
  window.EJS_defaultOptions["ejs_threads"] = "disabled";
  // FPS 由画面外的角标显示，核心内置的 OSD 不再画在游戏画面上。
  window.EJS_defaultOptions["fps"] = "hide";
  // 手机（触屏）上给 mGBA 开自动跳帧：CPU 跟不上时丢渲染帧保音频，
  // 画面会略顿但声音不爆。桌面/键鼠不启用，保持满帧。
  const touchOnly = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  if (touchOnly && state.core === "mgba") {
    window.EJS_defaultOptions["mgba_frameskip"] = "auto";
    // EmulatorJS 只有在本地已有该游戏设置时才会把 defaultOptions 合并进
    // retroarch.cfg；首次游玩时先种一条设置，确保跳帧真正生效。
    try {
      const gid = parseInt(String(gameId).slice(0, 8), 16) || 1;
      window.EJS_gameID = gid;
      const key = `ejs-${gid}-${state.system ? state.system.key : state.core}-${emuGameName}-settings`;
      const saved = JSON.parse(localStorage.getItem(key) || "{}");
      if (!saved.settings || typeof saved.settings !== "object") saved.settings = {};
      if (!saved.controlSettings || typeof saved.controlSettings !== "object") saved.controlSettings = {};
      if (!Array.isArray(saved.cheats)) saved.cheats = [];
      if (!("mgba_frameskip" in saved.settings)) saved.settings.mgba_frameskip = "auto";
      localStorage.setItem(key, JSON.stringify(saved));
    } catch {}
  }
  // 多线程核心：服务端在 localhost/HTTPS 下发送 COOP/COEP，浏览器支持
  // SharedArrayBuffer 时会加载 mGBA 的 *-thread-wasm；手机上音频线程独立后
  // 爆音和掉帧会明显减少。注意必须用 crossOriginIsolated 判断：COOP/COEP 在
  // http://局域网IP 下会被浏览器忽略，此时 EJS_threads=true 会直接报错。
  window.EJS_threads = false;
  if (biosUrl) window.EJS_biosUrl = biosUrl;

  installRuntimeDiagnostics();
  installFpsBadge();

  // 往 EmulatorJS 右上角汉堡菜单里加一个「布局」入口。
  // 不能用 window.EJS_Buttons：buildButtonOptions 遇到默认按钮表里没有的
  // key 会直接 `continue` 并打 "is not a valid button"，custom:true 那条
  // 分支永远走不到，自定义项会被丢掉。所以这里等菜单栏建好后自己追加。
  armMenuPadButton();

  // 挂 SRAM 预加载钩子：优先在 EJS_GameManager 构造时同步包住 startGame，
  // 避免轮询错过「gameManager 建好 → 真正启动」之间的短窗口；轮询留作兜底。
  trapGameManagerConstructor();
  watchSramPreload();

  // 自动启动：先隐藏 EJS 的开始按钮，轮询等它创建后程序化点击。
  const host = $("#game");
  if (host) host.classList.add("rt-autostart");
  armAutoStart();

  // NAS 上的布局/画面偏好可能比页面晚一点到达：到达后补一次应用
  // （核心启动前元素还不存在时是空操作，不会影响启动）。
  if (window.RT_PREFS) {
    RT_PREFS.ready
      .then(() => {
        applyPadLayout();
        scheduleFitCanvas(0);
      })
      .catch(() => {});
  }

  // 载入运行时之前挂上阶段翻译：EJS 自己的底部加载文字全部隐藏，
  // 由同一套顶部提示显示「下载/解压核心、下载 ROM、启动」。
  watchEjsStage();

  const script = document.createElement("script");
  script.src = `${ejsBasePath}loader.js`;
  script.onerror = () => showStageMsg("模拟器运行库加载失败，请检查应用文件是否完整。");
  document.body.appendChild(script);
}

window.addEventListener("beforeunload", () => {
  stopAutoSave();
});
window.addEventListener("pagehide", () => {
  try { window.__rtFlushEjsSettings && window.__rtFlushEjsSettings(true); } catch (e) {}
});

let rtBackTimer = 0;
function rtLandscapeViewport() {
  return rtLandActive() || window.innerWidth > window.innerHeight;
}
function rtClearBackArm() {
  clearTimeout(rtBackTimer);
  rtBackTimer = 0;
  const btn = document.getElementById("back");
  if (btn) btn.classList.remove("is-armed");
}
$("#back").addEventListener("click", () => {
  // 横屏下按钮贴近屏幕边缘，改为 3 秒内双击才返回，避免误触
  if (!rtLandscapeViewport()) {
    history.back();
    return;
  }
  const btn = document.getElementById("back");
  if (rtBackTimer) {
    rtClearBackArm();
    history.back();
    return;
  }
  if (btn) btn.classList.add("is-armed");
  if (!rtLandActive()) toast("再点一次返回");
  rtBackTimer = setTimeout(rtClearBackArm, 3000);
});
/*
 * 临时方向检测面板：验证 fnOS WebView 里能否锁定竖屏、物理旋转后有哪些
 * 信号可用（screen.orientation / window.orientation / 传感器 / safe-area）。
 * 检测通过后再把「横屏」按钮接成页面内旋转布局；当前先不改变布局。
 */
function openOrientTest() {
  if (document.getElementById("orient-test")) return;
  const host = document.getElementById("game") || document.body;
  const mask = document.createElement("div");
  mask.id = "orient-test";
  mask.className = "orient-test";
  mask.innerHTML = `
    <div class="orient-card">
      <h2>横屏 / 竖屏锁定检测</h2>
      <p class="orient-tip">① 点「锁定竖屏」；② 把手机横过来；③ 看下面数值是否变化；④ 截图或复制报告发我。此版本只做检测，不改布局。</p>
      <div class="orient-actions">
        <button type="button" data-act="lock">锁定竖屏</button>
        <button type="button" data-act="motion">申请方向传感器</button>
        <button type="button" data-act="copy">复制报告</button>
        <button type="button" data-act="close">关闭</button>
      </div>
      <pre class="orient-report"></pre>
    </div>`;
  host.appendChild(mask);

  const pre = mask.querySelector(".orient-report");
  let lockState = "未尝试";
  let motion = { permission: "未申请", alpha: null, beta: null, gamma: null };
  let timer = 0;
  const emu = window.EJS_emulator;
  const wasPaused = !!(emu && emu.paused);
  if (emu && emu.started && !wasPaused) {
    try { emu.pause(); } catch (e) {}
  }

  const safe = (name) => {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name);
    return (v || "0px").trim();
  };
  const num = (v) => (typeof v === "number" ? Math.round(v) : v ?? "-");
  const report = () => {
    const so = screen.orientation || {};
    const vv = window.visualViewport || {};
    return [
      `screen.orientation: ${so.type || "-"} / angle ${so.angle ?? "-"}`,
      `window.orientation: ${window.orientation ?? "-"}`,
      `portrait media: ${matchMedia("(orientation: portrait)").matches} / landscape: ${matchMedia("(orientation: landscape)").matches}`,
      `inner: ${innerWidth} × ${innerHeight}`,
      `visualViewport: ${num(vv.width)} × ${num(vv.height)}`,
      `screen: ${screen.width} × ${screen.height} @${devicePixelRatio}`,
      `safe-area: top ${safe("--safe-top")} right ${safe("--safe-right")} bottom ${safe("--safe-bottom")} left ${safe("--safe-left")}`,
      `light: ${matchMedia("(pointer: coarse)").matches ? "coarse" : "fine"}`,
      `lock: ${lockState}`,
      `motion: ${motion.permission} / alpha ${num(motion.alpha)} beta ${num(motion.beta)} gamma ${num(motion.gamma)}`,
      `UA: ${navigator.userAgent.slice(0, 110)}`,
    ].join("\n");
  };
  const update = () => { pre.textContent = report(); };

  const tryLock = async () => {
    if (!screen.orientation || typeof screen.orientation.lock !== "function") {
      lockState = "unsupported (SDK 不支持)";
      update();
      return;
    }
    try {
      await screen.orientation.lock("portrait");
      lockState = "resolved (已锁定竖屏)";
    } catch (e) {
      lockState = "rejected: " + ((e && e.message) || e);
    }
    window.RT_DIAG.log("orient", { phase: "lock", result: lockState.slice(0, 80), gameId });
    update();
  };

  const askMotion = async () => {
    try {
      if (typeof DeviceOrientationEvent !== "undefined" &&
          typeof DeviceOrientationEvent.requestPermission === "function") {
        motion.permission = await DeviceOrientationEvent.requestPermission();
      } else {
        motion.permission = "无需权限";
      }
    } catch (e) {
      motion.permission = "error: " + ((e && e.message) || e);
    }
    const onMotion = (ev) => {
      motion.alpha = ev.alpha;
      motion.beta = ev.beta;
      motion.gamma = ev.gamma;
    };
    window.addEventListener("deviceorientation", onMotion);
    update();
  };

  const copy = async () => {
    const text = report();
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        toast("报告已复制");
        return;
      }
    } catch (e) {}
    try {
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("copy");
      toast("报告已复制");
    } catch (e) {
      toast("复制失败，请直接截图");
    }
  };

  const close = () => {
    clearInterval(timer);
    try { screen.orientation && screen.orientation.unlock && screen.orientation.unlock(); } catch (e) {}
    mask.remove();
    if (emu && emu.started && !wasPaused) {
      try { emu.play(); } catch (e) {}
    }
  };

  mask.addEventListener("click", (e) => {
    const act = e.target && e.target.getAttribute && e.target.getAttribute("data-act");
    if (act === "lock") tryLock();
    else if (act === "motion") askMotion();
    else if (act === "copy") copy();
    else if (act === "close") close();
  });
  window.addEventListener("resize", update);
  window.addEventListener("orientationchange", update);
  update();
  timer = setInterval(update, 500);
}

$("#landscape").addEventListener("click", rtToggleLandscape);

/* ---------------------------------------------------------------- 页面内横屏 */

const RT_LAND_LEFT = "rt-land-left";
const RT_LAND_RIGHT = "rt-land-right";
let rtLandManual = false;
let rtLastBeta = 90;
let rtLastGamma = 0;
let rtLandTimer = 0;

function rtLandActive() {
  return document.body.classList.contains("rt-land");
}

let rtSensorSeen = false;

function rtPersistOrientation() {
  state.orientation = rtLandActive()
    ? (document.body.classList.contains("rt-land-right") ? "right" : "left")
    : "portrait";
  // 跟随 EJS 设置一起写 NAS（按键/连发/金手指同一套「账号 + 游戏」配置）
  try { window.__rtReadEjsSettings && window.__rtReadEjsSettings(); } catch (e) {}
}

/** 进入游戏/恢复存档时：传感器还没上报方向，就按 NAS 上的游戏配置恢复横竖屏。 */
function rtRestoreOrientation() {
  if (rtSensorSeen || rtLandActive()) return;
  if (state.orientation === "left" || state.orientation === "right") {
    rtApplyLandscape(true, state.orientation);
  }
}

function rtApplyLandscape(on, side) {
  const body = document.body;
  // 浏览器已经被系统转成横屏时不再做页面内旋转，避免二次旋转；
  // 此时直接使用页面原有的原生横屏布局。
  if (on && window.innerWidth > window.innerHeight) {
    body.classList.remove("rt-land", RT_LAND_LEFT, RT_LAND_RIGHT);
    const btn0 = document.getElementById("landscape");
    if (btn0) btn0.textContent = "横屏";
    return;
  }
  body.classList.remove("rt-land", RT_LAND_LEFT, RT_LAND_RIGHT);
  if (on) {
    body.classList.add("rt-land", side === "right" ? RT_LAND_RIGHT : RT_LAND_LEFT);
  }
  const btn = document.getElementById("landscape");
  if (btn) btn.textContent = on ? "竖屏" : "横屏";
  rtPersistOrientation();
  try { window.dispatchEvent(new Event("resize")); } catch (e) {}
  try { scheduleFitCanvas(80); } catch (e) {}
  window.RT_DIAG.log("boot", {
    phase: "landscape", result: on ? (side === "right" ? "right" : "left") : "portrait", gameId,
  });
}

function rtSyncLandscapeViewport() {
  if (window.innerWidth > window.innerHeight && rtLandActive()) {
    rtApplyLandscape(false);
  }
}
window.addEventListener("resize", rtSyncLandscapeViewport);
window.addEventListener("orientationchange", rtSyncLandscapeViewport);

function rtToggleLandscape() {
  rtLandManual = true;
  if (rtLandActive()) rtApplyLandscape(false);
  else rtApplyLandscape(true, rtLastGamma > 0 ? "left" : "right");
}

/**
 * 物理横屏判定（用户实测）：横屏 alpha 90/270、beta 0、gamma ±90。
 * gamma < 0 刘海在左，gamma > 0 刘海在右；竖屏时 beta≈90、gamma≈0。
 */
function rtOnDeviceOrientation(ev) {
  if (typeof ev.beta !== "number" || typeof ev.gamma !== "number") return;
  rtLastBeta = ev.beta;
  rtLastGamma = ev.gamma;
  rtSensorSeen = true;
  if (rtLandManual) return;
  const isLandscape = Math.abs(ev.beta) < 35 && Math.abs(ev.gamma) > 55;
  const isPortrait = Math.abs(ev.beta) > 55 || Math.abs(ev.gamma) < 35;
  if (!isLandscape && !isPortrait) return;
  clearTimeout(rtLandTimer);
  rtLandTimer = setTimeout(() => {
    if (rtLandManual) return;
    if (isLandscape) rtApplyLandscape(true, ev.gamma < 0 ? "right" : "left");
    else if (isPortrait) rtApplyLandscape(false);
  }, 250);
}

function installLandscapeAuto() {
  if (window.__rtLandInstalled) return;
  window.__rtLandInstalled = true;
  if (typeof DeviceOrientationEvent === "undefined") return;
  // 飞牛 WebView 实测不需要授权弹窗，直接监听即可；若系统要求手势，
  // 第一次触摸时再补一次 requestPermission。
  window.addEventListener("deviceorientation", rtOnDeviceOrientation, true);
  if (typeof DeviceOrientationEvent.requestPermission === "function") {
    const ask = () => {
      try { DeviceOrientationEvent.requestPermission().catch(() => {}); } catch (e) {}
      window.removeEventListener("pointerdown", ask, true);
    };
    window.addEventListener("pointerdown", ask, true);
  }
}

/*
 * 页面旋转 90° 后，EJS 的 dpad 仍用 clientX - rect.left 算方向，
 * 上下左右会互换。横屏模式下在 capture 阶段接管 dpad，把触摸点逆变换
 * 回页面坐标系后再模拟输入；竖屏/非横屏仍交给 EJS 原逻辑。
 */
let rtDpadPrev = { up: 0, down: 0, left: 0, right: 0 };

function rtDpadClasses(up, down, left, right) {
  const dpad = document.querySelector("#game .ejs_dpad_main");
  if (!dpad) return;
  dpad.classList.toggle("ejs_dpad_up_pressed", !!up);
  dpad.classList.toggle("ejs_dpad_down_pressed", !!down);
  dpad.classList.toggle("ejs_dpad_left_pressed", !!left);
  dpad.classList.toggle("ejs_dpad_right_pressed", !!right);
}

function rtDpadRelease() {
  if (!rtDpadPrev.up && !rtDpadPrev.down && !rtDpadPrev.left && !rtDpadPrev.right) return;
  const gm = window.EJS_emulator && window.EJS_emulator.gameManager;
  rtDpadPrev = { up: 0, down: 0, left: 0, right: 0 };
  if (gm) {
    try {
      for (const n of [4, 5, 6, 7]) gm.simulateInput(0, n, 0);
    } catch (e) {}
  }
  rtDpadClasses(0, 0, 0, 0);
}

function rtDpadSet(up, down, left, right) {
  const gm = window.EJS_emulator && window.EJS_emulator.gameManager;
  if (!gm) return;
  if (rtDpadPrev.up !== up) { try { gm.simulateInput(0, 4, up ? 1 : 0); } catch (e) {} }
  if (rtDpadPrev.down !== down) { try { gm.simulateInput(0, 5, down ? 1 : 0); } catch (e) {} }
  if (rtDpadPrev.left !== left) { try { gm.simulateInput(0, 6, left ? 1 : 0); } catch (e) {} }
  if (rtDpadPrev.right !== right) { try { gm.simulateInput(0, 7, right ? 1 : 0); } catch (e) {} }
  rtDpadPrev = { up, down, left, right };
  rtDpadClasses(up, down, left, right);
}

function rtDpadFromTouch(dpad, touch) {
  const rect = dpad.getBoundingClientRect();
  const px = touch.clientX - (rect.left + rect.width / 2);
  const py = touch.clientY - (rect.top + rect.height / 2);
  let u, v;
  if (document.body.classList.contains("rt-land-right")) {
    // 现在 rt-land-right 用 rotate(90deg)：frame(x,y) -> physical(-y, x)
    u = py;
    v = -px;
  } else {
    // 现在 rt-land-left 用 rotate(-90deg)：frame(x,y) -> physical(y, -x)
    u = -py;
    v = px;
  }
  rtDpadSet(v < -10, v > 10, u < -10, u > 10);
}

function rtInstallDpadFix() {
  const el = document.querySelector("#game .ejs_dpad_main");
  if (!el || el.__rtDpadFix) return;
  el.__rtDpadFix = true;
  const stop = (e) => {
    if (!rtLandActive()) return false;
    e.preventDefault();
    e.stopImmediatePropagation();
    return true;
  };
  el.addEventListener("touchstart", (e) => {
    if (!stop(e) || !e.touches || !e.touches[0]) return;
    rtDpadFromTouch(el, e.touches[0]);
  }, { capture: true, passive: false });
  el.addEventListener("touchmove", (e) => {
    if (!stop(e) || !e.touches || !e.touches[0]) return;
    rtDpadFromTouch(el, e.touches[0]);
  }, { capture: true, passive: false });
  el.addEventListener("touchend", (e) => {
    if (!stop(e)) return;
    rtDpadRelease();
  }, { capture: true, passive: false });
  el.addEventListener("touchcancel", (e) => {
    if (!stop(e)) return;
    rtDpadRelease();
  }, { capture: true, passive: false });
}
setInterval(rtInstallDpadFix, 1000);

$("#save-state").addEventListener("click", async () => {
  try {
    const gm = window.EJS_emulator?.gameManager;
    if (!gm) return toast("模拟器还没准备好");
    const data = gm.getState();
    await uploadState("1", data);
  } catch (e) {
    toast("存档失败：" + e.message);
  }
});
$("#load-state").addEventListener("click", () => {
  loadStateWithUndo("1", "已读取存档位 1");
});
$("#recovery-restore")?.addEventListener("click", restoreEmergencyBackup);

// 只挂 document 级捕获监听，立即可装，不依赖 EJS 的 ready/start 事件时序。
installCheatGuard();
watchCheatGamePicker();
installLandscapeAuto();
installAudioDestinationHook();
installAudioVolumeSync();
boot().catch((e) => showStageMsg("加载失败：" + e.message));
