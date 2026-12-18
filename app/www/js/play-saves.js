"use strict";
/* 最近游玩、存档读写、SRAM 预载与读档撤销（与 play.js 按加载顺序共享全局作用域） */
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
