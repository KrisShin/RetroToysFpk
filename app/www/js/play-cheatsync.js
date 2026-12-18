"use strict";
/* 金手指同步、EJS_onGameStart 与自动存档（与 play.js 按加载顺序共享全局作用域） */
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
