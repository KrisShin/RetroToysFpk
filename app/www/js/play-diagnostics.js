"use strict";
/* 运行时诊断采样与错误捕获（与 play.js 按加载顺序共享全局作用域） */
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
