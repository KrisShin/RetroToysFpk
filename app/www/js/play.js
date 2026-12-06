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

const state = {
  game: null,
  system: null,
  saves: { sram: null, states: [] },
  core: "",
  autoSaveTimer: null,
  emulatorReady: false,
  // 启动时的存档检测结果与用户选择（见 askLoadSave / applyPendingLoad）
  pendingLoad: null,
  loadOnStart: false,
  // SRAM 在核心启动前就写进虚拟文件系统（见 armSramPreload）
  sramData: null,
  sramApplied: false,
  loading: false,
  loadApplied: false,
  startupLoadDone: false,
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

function toast(msg) {
  let el = $("#toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    el.className = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (el.hidden = true), 2400);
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

function fmtTime(ms) {
  if (!ms) return "-";
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------------------------------------------------------------- 启动存档检测

/** ROM 缓存默认开启；在 localStorage 里设 "off" 可退回「每次重新下载」。 */
function romCacheEnabled() {
  try {
    return localStorage.getItem("retrotoys.romCache") !== "off";
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------- 最近游玩记录

const RECENT_KEY = "retrotoys.recentGames"; // 旧版本遗留键，prefs.js 会迁移
const RECENT_MAX = 20;

/** 真正进入游戏时记一条；同一游戏去重后置顶，最多 20 条。 */
function recordRecentGame() {
  if (!state.game?.id) return;
  try {
    let list = [];
    if (window.RT_PREFS) {
      list = RT_PREFS.get("recentGames") || [];
      if (!Array.isArray(list)) list = [];
      list = list.filter((x) => x && x.id !== state.game.id);
      list.unshift({
        id: state.game.id,
        name: state.game.name,
        systemLabel: state.system?.label || state.game.systemLabel || "",
        at: Date.now(),
      });
      RT_PREFS.set("recentGames", list.slice(0, RECENT_MAX));
      return;
    }
    try { list = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch {}
    if (!Array.isArray(list)) list = [];
    list = list.filter((x) => x && x.id !== state.game.id);
    list.unshift({
      id: state.game.id,
      name: state.game.name,
      systemLabel: state.system?.label || state.game.systemLabel || "",
      at: Date.now(),
    });
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
  } catch {}
}

// ---------------------------------------------------------------- ROM 本地缓存
//
// 为什么不用 EJS 自带的 IndexedDB 缓存：它的命中和写入都依赖 HEAD 响应的
// Content-Length，飞牛网关/中继可能剥掉该头，比较 `content-length === xxx`
// 永远为假（NaN < limit 也为假），于是每次都静默重下。这里由前端自己把
// ROM 存成 Blob：第二次进入直接用 blob: URL 交给 EJS，连 HEAD 都不发。
// 首次填充就是一次普通的 GET（和 EJS 原来那次下载相同），不额外占带宽。

const ROM_CACHE_DB = "retrotoys-roms";
const ROM_CACHE_STORE = "roms";
const ROM_CACHE_MAX_FILE = 64 * 1024 * 1024;   // 单文件上限，排除 PS1 大镜像
const ROM_CACHE_MAX_TOTAL = 512 * 1024 * 1024; // 本地缓存总量上限
const ROM_CACHE_MAX_ENTRIES = 24;

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + " 超时")), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

function idbOpenRomCache() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
      reject(new Error("IndexedDB 不可用"));
      return;
    }
    let req;
    try {
      req = indexedDB.open(ROM_CACHE_DB, 1);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(ROM_CACHE_STORE)) {
        db.createObjectStore(ROM_CACHE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("打开 IndexedDB 失败"));
    req.onblocked = () => reject(new Error("IndexedDB 被其他页面占用"));
  });
}

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB 请求失败"));
  });
}

function idbTxDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB 事务失败"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB 事务中止"));
  });
}

function romCacheKey(id, version) {
  return `${id}@${version}`;
}

async function romCacheRead(db, key) {
  const tx = db.transaction(ROM_CACHE_STORE, "readonly");
  const rec = await idbRequest(tx.objectStore(ROM_CACHE_STORE).get(key));
  if (!rec || !rec.blob || typeof rec.blob.size !== "number" || rec.blob.size <= 0) return null;
  return rec;
}

async function romCacheDelete(db, keys) {
  if (!keys.length) return;
  const tx = db.transaction(ROM_CACHE_STORE, "readwrite");
  const store = tx.objectStore(ROM_CACHE_STORE);
  for (const k of keys) store.delete(k);
  await idbTxDone(tx);
}

/** 写入后清理：同游戏的旧版本立即删，其余按写入时间淘汰到上限以内。 */
async function romCachePrune(db, keepKey, keepGameId) {
  const keys = await idbRequest(
    db.transaction(ROM_CACHE_STORE, "readonly").objectStore(ROM_CACHE_STORE).getAllKeys()
  );
  const prefix = `${keepGameId}@`;
  const stale = keys.filter(
    (k) => typeof k === "string" && k.startsWith(prefix) && k !== keepKey
  );
  await romCacheDelete(db, stale);

  const remainingKeys = await idbRequest(
    db.transaction(ROM_CACHE_STORE, "readonly").objectStore(ROM_CACHE_STORE).getAllKeys()
  );
  const values = await idbRequest(
    db.transaction(ROM_CACHE_STORE, "readonly").objectStore(ROM_CACHE_STORE).getAll()
  );
  const entries = remainingKeys
    .map((k, i) => ({
      key: k,
      at: Number(values[i] && values[i].at) || 0,
      size: Number(values[i] && values[i].size) || 0,
    }))
    .sort((a, b) => a.at - b.at);
  let total = entries.reduce((sum, e) => sum + e.size, 0);
  let count = entries.length;
  const drop = [];
  for (const e of entries) {
    if (count <= ROM_CACHE_MAX_ENTRIES && total <= ROM_CACHE_MAX_TOTAL) break;
    if (e.key === keepKey) continue;
    drop.push(e.key);
    total -= e.size;
    count--;
  }
  await romCacheDelete(db, drop);
}

async function romCacheWrite(db, key, id, blob) {
  const tx = db.transaction(ROM_CACHE_STORE, "readwrite");
  tx.objectStore(ROM_CACHE_STORE).put(
    { gameId: id, size: blob.size, at: Date.now(), blob },
    key
  );
  await idbTxDone(tx);
  await romCachePrune(db, key, id);
}

/** 流式读取 ROM 并组 Blob；网关不给 Content-Length 也能按实际字节判断上限。 */
async function fetchRomBlob(url, onProgress) {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length")) || 0;
  if (declared > ROM_CACHE_MAX_FILE) return { oversize: true, size: declared };

  if (!res.body || typeof res.body.getReader !== "function") {
    const blob = await res.blob();
    if (blob.size > ROM_CACHE_MAX_FILE) return { oversize: true, size: blob.size };
    if (!blob.size) throw new Error("ROM 为空");
    return { blob };
  }

  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.length) {
      chunks.push(value);
      loaded += value.length;
    }
    if (loaded > ROM_CACHE_MAX_FILE) {
      try { await reader.cancel(); } catch {}
      return { oversize: true, size: loaded };
    }
    if (onProgress) onProgress(loaded, declared);
  }
  if (!loaded) throw new Error("ROM 为空");
  return { blob: new Blob(chunks) };
}

/**
 * 优先读本地缓存；未命中则下载并写入。任何失败都返回 null，
 * 调用方回退到原来的直连 URL，不影响游戏本身能否启动。
 */
async function prepareRomCache(game, version, url) {
  const key = romCacheKey(game.id, version);
  let db = null;
  try {
    db = await withTimeout(idbOpenRomCache(), 4000, "IndexedDB");
  } catch (err) {
    console.warn("[rom-cache] IndexedDB 不可用，回退直连", err);
  }

  if (db) {
    try {
      const hit = await romCacheRead(db, key);
      if (hit) {
        try { db.close(); } catch {}
        console.info("[rom-cache] 命中本地缓存", key, hit.blob.size);
        return { blob: hit.blob, hit: true };
      }
    } catch (err) {
      console.warn("[rom-cache] 读取缓存失败", err);
    }
  }

  const got = await fetchRomBlob(url, (loaded, total) => {
    if (total > 0) {
      setStartHint(`首次缓存 ROM… ${Math.min(100, Math.round((loaded / total) * 100))}%`);
    } else {
      setStartHint(`正在下载 ROM… ${(loaded / 1048576).toFixed(1)} MB`);
    }
  });
  if (got.oversize) {
    try { db && db.close(); } catch {}
    console.info("[rom-cache] ROM 超过单文件上限，不缓存", got.size);
    return { oversize: true };
  }
  if (db) {
    try {
      await romCacheWrite(db, key, game.id, got.blob);
      console.info("[rom-cache] 已写入本地缓存", key, got.blob.size);
    } catch (err) {
      console.warn("[rom-cache] 写入缓存失败（不影响本次游戏）", err);
    }
    try { db.close(); } catch {}
  }
  return { blob: got.blob };
}

/** 从 saves 里挑最新的一条（SRAM 与即时存档一起比较 updatedAt）。 */
function pickLatestSave(saves) {
  let best = null;
  const consider = (item, kind) => {
    if (!item || !Number.isFinite(item.updatedAt)) return;
    if (!best || item.updatedAt > best.updatedAt) {
      best = {
        kind,
        slot: kind === "sram" ? "auto" : item.slot,
        updatedAt: item.updatedAt,
      };
    }
  };
  if (saves) {
    consider(saves.sram, "sram");
    for (const st of saves.states || []) consider(st, "state");
  }
  return best;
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
    yesBtn.focus();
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

/**
 * SRAM 的处理：核心在启动时（callMain → retro_load_game）读取存档文件，
 * 启动之后再写文件并 refresh 并不总是能生效。因此在 gameManager 挂载好
 * 文件系统、但核心还没 startGame 的窗口里，把 NAS 上的 SRAM 直接写进
 * EJS 的虚拟文件系统，核心初始化时会自然读入。
 */
function armSramPreload() {
  const emu = window.EJS_emulator;
  if (!emu || !emu.gameManager || emu.__rtSramHooked) return false;
  emu.__rtSramHooked = true;
  const origStartGame = emu.startGame.bind(emu);
  emu.startGame = function () {
    const pending = state.pendingLoad;
    if (state.loadOnStart && pending && pending.kind === "sram" && state.sramData && !state.sramApplied) {
      try {
        const gm = emu.gameManager;
        const savePath = gm.getSaveFilePath();
        // 核心还没初始化时 save_file_path 可能为空或不在 /data/saves 下，
        // 那种情况留给启动后的兜底路径处理。
        if (savePath && savePath.startsWith("/data/saves")) {
          gm.FS.writeFile(savePath, state.sramData);
          state.sramApplied = true;
        }
      } catch (err) {
        console.warn("[save] SRAM 预写入失败，将在启动后重试", err);
      }
    }
    return origStartGame();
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
 * 用户选择「加载并继续」后执行一次。
 * 只处理启动时的一次性加载；顶栏/菜单里的手动存读档不受影响。
 */
async function applyPendingLoad() {
  const pending = state.pendingLoad;
  if (!pending || state.loadApplied || state.loading) return;
  if (!state.loadOnStart && !state.sramApplied) return;
  const gm = window.EJS_emulator?.gameManager;
  if (!gm) return;

  state.loading = true;
  state.loadOnStart = false; // 一次性，避免任何重复触发
  try {
    if (pending.kind === "sram" && state.sramApplied) {
      // 核心启动时已经读到预写入的存档，无需再写一次。
      state.loadApplied = true;
      toast("已加载存档，继续游戏");
      return;
    }

    const running = await waitEmulatorRunning(gm, 3000);
    if (!running) console.warn("[save] 等待核心首帧超时，仍尝试加载存档");

    if (pending.kind === "state") {
      const data = await downloadState(pending.slot);
      gm.loadState(data);
    } else {
      const data = state.sramData || (await downloadSram());
      if (!data || !data.length) throw new Error("存档为空");
      gm.FS.writeFile(gm.getSaveFilePath(), data);
      gm.loadSaveFiles();
    }
    state.loadApplied = true;
    toast("已加载存档，继续游戏");
  } catch (err) {
    toast("加载存档失败：" + err.message);
  } finally {
    state.loading = false;
    state.startupLoadDone = true;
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
  if (!data || !data.length) return;
  await fetch(api(`/api/games/${gameId}/save/auto`), {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: data,
  });
}

async function downloadSram() {
  const res = await fetch(api(`/api/games/${gameId}/save/auto`));
  if (!res.ok) return null;
  return new Uint8Array(await res.arrayBuffer());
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
  try {
    const data = await downloadState("quick");
    const gm = window.EJS_emulator.gameManager;
    gm.loadState(data);
    toast("已读取即时存档");
  } catch (err) {
    toast("读档失败：" + err.message);
  }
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
  try {
    const data = await downloadSram();
    if (!data) return;
    const gm = window.EJS_emulator.gameManager;
    gm.FS.writeFile(gm.getSaveFilePath(), data);
    gm.loadSaveFiles();
  } catch (err) {
    console.warn("sram download failed", err);
  }
};

// ---------------------------------------------------------------- 音频解锁

/**
 * 手机浏览器 / WebView 的自动播放策略：没有用户手势时 AudioContext 会处于
 * suspended，而 EmulatorJS 的主循环依赖音频时钟，表现就是「卡在第一帧、没声音」。
 * 因此播放页不再自动启动（EJS_startOnLoaded = false），由用户点击「开始游戏」
 * 产生手势后再启动；下面再做一个兜底，处理「已点击但音频仍被挂起」的 WebView。
 */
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
  e.preventDefault();
  e.stopPropagation();
}

function onPadPointerDown(e) {
  if (!padEdit) return;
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
      sx: e.clientX,
      sy: e.clientY,
      baseDx: cfg.dx,
      baseDy: cfg.dy,
      dx: cfg.dx,
      dy: cfg.dy,
      scale: cfg.scale,
    };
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
    sx: e.clientX,
    sy: e.clientY,
    baseDx: adj.dx,
    baseDy: adj.dy,
    dx: adj.dx,
    dy: adj.dy,
    scale: adj.scale,
  };
  canvasAdjustDraft = { scale: adj.scale, dx: adj.dx, dy: adj.dy };
  cv.classList.add("canvas-dragging");
  padEdit.selected = null;
  syncPadSelection();
}

function onPadPointerMove(e) {
  if (canvasDrag) {
    e.preventDefault();
    canvasDrag.dx = canvasDrag.baseDx + (e.clientX - canvasDrag.sx);
    canvasDrag.dy = canvasDrag.baseDy + (e.clientY - canvasDrag.sy);
    canvasAdjustDraft = {
      scale: canvasDrag.scale,
      dx: canvasDrag.dx,
      dy: canvasDrag.dy,
    };
    fitCanvas();
    return;
  }
  if (!padDrag) return;
  e.preventDefault();
  padDrag.dx = padDrag.baseDx + (e.clientX - padDrag.sx);
  padDrag.dy = padDrag.baseDy + (e.clientY - padDrag.sy);
  applyPadItem(padDrag.sel, { dx: padDrag.dx, dy: padDrag.dy, scale: padDrag.scale });
}

function onPadPointerUp() {
  if (canvasDrag) {
    canvasDrag.el?.classList.remove("canvas-dragging");
    const drag = canvasDrag;
    canvasDrag = null;
    // 先按 draft 重算一次，让 lastCanvasFit 记下夹紧后的真实中心；
    // 持久化有效位移而不是手指的原始位移，换窗口尺寸时就不会把画面带出界。
    fitCanvas();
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
    fitCanvas();
    return;
  }
  if (!padDrag) return;
  const layout = loadPadLayout();
  layout[padDrag.sel] = { dx: padDrag.dx, dy: padDrag.dy, scale: padDrag.scale };
  savePadLayout(layout);
  padDrag = null;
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

  // 编辑时拦住游戏输入（EmulatorJS 监听的是 touch 事件）
  document.addEventListener("pointerdown", onPadPointerDown, true);
  document.addEventListener("pointermove", onPadPointerMove, true);
  document.addEventListener("pointerup", onPadPointerUp, true);
  document.addEventListener("pointercancel", onPadPointerUp, true);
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
  document.removeEventListener("touchstart", stopPadTouch, true);
  document.removeEventListener("touchmove", stopPadTouch, true);
  document.removeEventListener("touchend", stopPadTouch, true);
  document.removeEventListener("touchcancel", stopPadTouch, true);
  padEdit.box.remove();
  padEdit = null;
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

const START_HINT = "点击「开始游戏」启动 · 声音需要一次点击才能开启";

function showStartHint() {
  if ($("#start-hint")) return;
  const stage = $(".play-stage");
  if (!stage) return;
  const el = document.createElement("div");
  el.id = "start-hint";
  el.className = "start-hint";
  el.textContent = START_HINT;
  stage.appendChild(el);
}

function setStartHint(text) {
  const el = $("#start-hint");
  if (el) el.textContent = text;
}

function hideStartHint() {
  $("#start-hint")?.remove();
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
  const insetBottom = Math.max(
    padReserveBottom(host),
    coarse ? safeInset("--safe-bottom") : 0
  );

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
  ) return;
  cv.style.width = wCss;
  cv.style.height = hCss;
  cv.style.left = leftCss;
  cv.style.top = topCss;
}

let fitTimer = 0;
function scheduleFitCanvas(delay = 150) {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(fitCanvas, delay);
}

window.addEventListener("resize", () => scheduleFitCanvas(150));
window.addEventListener("orientationchange", () => setTimeout(fitCanvas, 300));
// 进入/退出全屏后可用区（刘海、手柄位置）会变，重新量一次。
// 全屏元素切换时把已经打开的布局编辑器搬进新的顶层元素：
// 全屏只渲染 top layer 里的内容，留在外面会让编辑条「消失」，点击落到
// EJS 菜单/退出按钮上，用户看到的就是「调布局却弹退出全屏」。
function onFullscreenChange() {
  scheduleFitCanvas(120);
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

window.EJS_onGameStart = function () {
  state.emulatorReady = true;
  recordRecentGame();
  // 没有待加载的存档时，自动存档立即可用；有待加载的则在加载流程结束后放开，
  // 避免「加载失败 → 60 秒后拿新游戏的空 SRAM 覆盖 NAS 上的存档」。
  if (!state.pendingLoad || !state.loadOnStart) state.startupLoadDone = true;
  startAutoSave();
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

  // ROM 缓存的版本键由服务端实时 stat 得出；旧服务端没有该字段时强制关闭，
  // 否则 EJS 会把所有游戏共用 "rom" 这个缓存键，可能串档。
  const romVersion = state.game.romVersion || "";
  const wantRomCache = romCacheEnabled() && !!romVersion;

  const wanted = params.get("core");
  const cores = (state.system && state.system.cores) || [];
  state.core = cores.includes(wanted) ? wanted : state.game.core || cores[0];

  document.title = `${state.game.name} · RetroToys`;
  $("#game-name").textContent = state.game.name;
  $("#game-sub").textContent = `${state.system ? state.system.label : state.game.system} · ${state.core}`;
  buildCoreSelect();
  renderSaves();
  // 缓存/ROM 下载可能持续一会儿，先给用户一个可见提示（启动成功后移除）
  showStartHint();

  // 启动时检测 NAS 存档：有就询问是否加载并继续。用户在加载 EmulatorJS
  // 期间就能作答，选择结果等 EJS_onGameStart（gameManager 就绪）后执行。
  state.pendingLoad = pickLatestSave(state.saves);
  state.loadOnStart = false;
  if (state.pendingLoad) {
    // SRAM 提前下载：点「开始游戏」后要赶在核心 callMain 之前写入文件系统
    if (state.pendingLoad.kind === "sram") {
      downloadSram()
        .then((data) => { state.sramData = data; })
        .catch(() => {});
    }
    askLoadSave(state.pendingLoad).then((yes) => {
      state.loadOnStart = yes;
      if (!yes) state.startupLoadDone = true;
      // 用户思考时间可能比加载核心还长：若此时游戏已经启动，
      // EJS_onGameStart 里的那次调用已经错过了，这里补一次。
      if (yes && state.emulatorReady) applyPendingLoad();
    });
  } else {
    state.startupLoadDone = true;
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

  // 缓存优先：命中就直接用 blob: URL，EJS 不会发任何 ROM 网络请求；
  // 未命中的首次下载在这里完成并写入 IndexedDB（进度显示在开始提示里）。
  let emuGameUrl = romApiUrl;
  let emuGameName = state.game.name;
  if (wantRomCache) {
    setStartHint("正在检查 ROM 缓存…");
    try {
      const cached = await prepareRomCache(state.game, romVersion, romApiUrl);
      if (cached && cached.blob) {
        emuGameUrl = URL.createObjectURL(cached.blob);
        // blob: URL 下 EJS 用 EJS_gameName 当 ROM 文件名，必须补扩展名，
        // 核心/压缩检测才能按 .nes/.zip/.iso 等正常识别。
        if (state.game.ext) emuGameName = `${state.game.name}.${state.game.ext}`;
        setStartHint(cached.hit ? "已从本地缓存读取 ROM" : "ROM 已缓存，本次启动不再下载");
      } else if (cached && cached.oversize) {
        setStartHint("ROM 较大，本次不缓存");
      } else {
        setStartHint(START_HINT);
      }
    } catch (err) {
      console.warn("[rom-cache] 准备缓存失败，回退直连", err);
      setStartHint(START_HINT);
    }
  }

  // EmulatorJS 全局配置
  window.EJS_player = "#game";
  window.EJS_core = state.core;
  window.EJS_gameName = emuGameName;
  window.EJS_gameUrl = emuGameUrl;
  window.EJS_pathtodata = "emulatorjs/";
  window.EJS_language = "zh-CN";
  // 关键：不要自动启动。自动启动发生在页面加载时，浏览器还没有任何用户手势，
  // AudioContext 会被挂起，而核心主循环依赖音频时钟，导致手机端卡在第一帧且无声。
  // 交给 EmulatorJS 的「开始游戏」按钮，由用户点击产生手势。
  window.EJS_startOnLoaded = false;
  window.EJS_startButtonName = "开始游戏";
  // 开启 EJS 的 IndexedDB 缓存（ROM/核心），省掉低带宽下的重复下载；
  // 版本键不可用时（旧服务端）退回原来的「不缓存」。EJS_CacheLimit 是
  // 单文件上限，不是总量：排除 300–700 MB 的 PS1 镜像，避免塞满手机存储。
  window.EJS_disableDatabases = !wantRomCache;
  window.EJS_CacheLimit = wantRomCache ? 64 * 1024 * 1024 : 0;
  window.EJS_disableLocalStorage = false;
  window.EJS_defaultOptions = { "save-state-location": "browser" };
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
  window.EJS_threads = state.core === "mgba" && window.crossOriginIsolated === true;
  if (biosUrl) window.EJS_biosUrl = biosUrl;

  // 往 EmulatorJS 右上角汉堡菜单里加一个「布局」入口。
  // 不能用 window.EJS_Buttons：buildButtonOptions 遇到默认按钮表里没有的
  // key 会直接 `continue` 并打 "is not a valid button"，custom:true 那条
  // 分支永远走不到，自定义项会被丢掉。所以这里等菜单栏建好后自己追加。
  armMenuPadButton();

  // 挂 SRAM 预加载钩子：等 gameManager 建好（核心下载完成）后包住 startGame，
  // 在核心初始化前把 NAS 存档写入虚拟文件系统。
  watchSramPreload();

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

  // 载入运行时
  const script = document.createElement("script");
  script.src = "emulatorjs/loader.js";
  script.onerror = () => showStageMsg("模拟器运行库加载失败，请检查应用文件是否完整。");
  document.body.appendChild(script);
}

window.addEventListener("beforeunload", () => {
  stopAutoSave();
});

$("#back").addEventListener("click", () => history.back());
$("#fullscreen").addEventListener("click", () => {
  // 和 EJS 菜单里的全屏项保持同一个目标（#game），否则两边对「当前是否全屏」
  // 的判断会错位：EJS 菜单退不出我们的舞台全屏，我们的按钮也接管不了 #game。
  const target = $("#game") || document.querySelector(".play-stage");
  if (!target) return;
  if (!fullscreenElement()) {
    // 进入全屏前释放输入焦点，避免系统把「输入 + 全屏」组合直接弹提示
    const active = document.activeElement;
    if (active && active !== document.body && active.blur) {
      try { active.blur(); } catch {}
    }
    const req = target.requestFullscreen || target.webkitRequestFullscreen;
    if (!req) {
      toast("当前浏览器不支持全屏");
      return;
    }
    try {
      const p = req.call(target, { navigationUI: "hide" });
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {}
  } else {
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) {
      try { exit.call(document); } catch {}
    }
  }
});

$("#pad-layout").addEventListener("click", openPadEditor);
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
$("#load-state").addEventListener("click", async () => {
  try {
    const data = await downloadState("1");
    window.EJS_emulator.gameManager.loadState(data);
    toast("已读取存档位 1");
  } catch (e) {
    toast("读档失败：" + e.message);
  }
});

boot().catch((e) => showStageMsg("加载失败：" + e.message));
