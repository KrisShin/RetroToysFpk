"use strict";
/* 播放页启动流程、页面内横屏、虚拟方向键与页面绑定（与 play.js 按加载顺序共享全局作用域） */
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
    (state.system && state.system.short) ||
    SYSTEM_SHORT_LABELS[sysKey] ||
    state.game.systemShort ||
    (state.system && state.system.label) ||
    state.game.systemLabel ||
    sysKey;
  $("#game-sub").textContent = `${sysLabel} · ${state.core}`;
  const logoEl = $("#game-logo");
  if (logoEl && sysKey) {
    const logoUrl = new URL(
      `icons/systems/${encodeURIComponent(sysKey)}.svg${RT_BUILD ? `?v=${encodeURIComponent(RT_BUILD)}` : ""}`,
      document.baseURI
    ).href;
    logoEl.onload = () => { logoEl.hidden = false; };
    logoEl.onerror = () => { logoEl.hidden = true; };
    logoEl.src = logoUrl;
  }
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
