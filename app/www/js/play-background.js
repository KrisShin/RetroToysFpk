"use strict";
/* 切后台恢复、帧率角标、性能采样与可见性钩子（与 play.js 按加载顺序共享全局作用域） */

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
