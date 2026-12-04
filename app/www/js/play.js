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

function fmtTime(ms) {
  if (!ms) return "-";
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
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

window.EJS_onGameStart = function () {
  state.emulatorReady = true;
  startAutoSave();
};

// ---------------------------------------------------------------- 自动存档

function startAutoSave() {
  stopAutoSave();
  state.autoSaveTimer = setInterval(async () => {
    if (!state.emulatorReady) return;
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

  const wanted = params.get("core");
  const cores = (state.system && state.system.cores) || [];
  state.core = cores.includes(wanted) ? wanted : state.game.core || cores[0];

  document.title = `${state.game.name} · RetroToys`;
  $("#game-name").textContent = state.game.name;
  $("#game-sub").textContent = `${state.system ? state.system.label : state.game.system} · ${state.core}`;
  buildCoreSelect();
  renderSaves();

  // BIOS（可选）
  let biosUrl;
  if (state.system && state.system.bios) {
    try {
      const b = await fetchJSON(`/api/bios/${state.system.key}`);
      const zip = b.files.find((f) => f.toLowerCase().endsWith(".zip"));
      if (zip) biosUrl = api(`/api/bios/${state.system.key}/${encodeURIComponent(zip)}`);
    } catch {}
  }

  // EmulatorJS 全局配置
  window.EJS_player = "#game";
  window.EJS_core = state.core;
  window.EJS_gameName = state.game.name;
  window.EJS_gameUrl = api(`/api/games/${gameId}/rom`);
  window.EJS_pathtodata = "emulatorjs/";
  window.EJS_language = "zh-CN";
  window.EJS_startOnLoaded = true;
  window.EJS_disableDatabases = true;
  window.EJS_disableLocalStorage = false;
  window.EJS_defaultOptions = { "save-state-location": "browser" };
  if (biosUrl) window.EJS_biosUrl = biosUrl;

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
  const stage = document.querySelector(".play-stage");
  if (!document.fullscreenElement) stage.requestFullscreen?.();
  else document.exitFullscreen?.();
});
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
