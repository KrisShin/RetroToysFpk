"use strict";
/**
 * 游戏库页面逻辑。
 * 所有请求使用相对路径，配合 <base> 前缀或网关前缀自动生效。
 */

const API = (() => {
  // 优先使用服务端注入的 <base>：它等于真实的网关前缀，不受地址栏
  // 是否带尾部斜杠（或被网关/iframe 改写路径）的影响。
  const el = document.querySelector("base[href]");
  if (el) {
    try {
      const p = new URL(el.getAttribute("href"), location.href).pathname.replace(/\/+$/, "");
      if (p) return p; // 例如 /app/com-kris-retrotoys
    } catch {}
  }
  // 没有 <base> 时回退到从当前路径推导
  const m = /^\/app\/[^/]+/.exec(location.pathname);
  return m ? m[0] : "";
})();

/*
 * 记住上次停留的 tab。play → home 在 iOS WebView 里通常是整页重载
 * （不是 bfcache），只存在内存里会退回「全部游戏」，所以写 localStorage。
 * 机型 tab 的 key 由服务端目录名决定，用保守字符集过滤脏值。
 */
const FILTER_KEY = "retrotoys.filter";
function readSavedFilter() {
  try {
    const v = localStorage.getItem(FILTER_KEY);
    if (!v) return "all";
    if (v === "all" || v === "recent" || v === "favorites") return v;
    return /^[a-zA-Z0-9_-]{1,32}$/.test(v) ? v : "all";
  } catch {
    return "all";
  }
}
function saveFilter() {
  try { localStorage.setItem(FILTER_KEY, state.filter); } catch {}
}

const state = {
  games: [],
  systems: [],
  counts: {},
  libraryTotal: 0,
  favoriteTotal: 0,
  filter: readSavedFilter(),
  query: "",
  sort: "name",
  me: null,
  settings: null,
  boxartRev: 0,
};

const $ = (sel) => document.querySelector(sel);

function api(path) {
  return API + path;
}

function fmtSize(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (el.hidden = true), 2400);
}

async function fetchJSON(path, opts) {
  const res = await fetch(api(path), opts);
  if (!res.ok) {
    let msg = res.statusText;
    try {
      msg = (await res.json()).error || msg;
    } catch {}
    throw new Error(msg);
  }
  return res.json();
}

// ---------------------------------------------------------------- 最近游玩

// 记录由 play.js 在游戏真正启动时写入；首页只负责读取与排序。
// 数据经 js/prefs.js 同步到 NAS（升级/重装应用不丢），localStorage 仅作缓存。
const RECENT_KEY = "retrotoys.recentGames"; // 旧版本遗留键，prefs.js 会迁移
const RECENT_REMOVED_KEY = "retrotoys.recentGamesRemoved";
const RECENT_MAX = 50;

function readRecent() {
  try {
    const list = window.RT_PREFS ? RT_PREFS.get("recentGames") : JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    if (!Array.isArray(list)) return [];
    return list.filter((x) => x && typeof x.id === "string" && x.id).slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

/**
 * 写回最近游玩，可同时上报删除墓碑。
 * 墓碑只增不减地 union（新删除的优先保留），同一 id 再次游玩时会由 play.js 清除。
 */
function writeRecent(list, removedIds) {
  const next = list.slice(0, RECENT_MAX);
  let existing = [];
  try {
    if (window.RT_PREFS) existing = RT_PREFS.get("recentGamesRemoved") || [];
    else existing = JSON.parse(localStorage.getItem(RECENT_REMOVED_KEY) || "[]");
  } catch {}
  if (!Array.isArray(existing)) existing = [];
  const removed = [];
  const seen = new Set();
  const incoming = Array.isArray(removedIds) ? removedIds : [];
  for (const id of [...incoming, ...existing]) {
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    removed.push(id);
    if (removed.length >= RECENT_MAX) break;
  }
  try {
    if (window.RT_PREFS) {
      RT_PREFS.set("recentGames", next);
      RT_PREFS.set("recentGamesRemoved", removed);
    } else {
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
      localStorage.setItem(RECENT_REMOVED_KEY, JSON.stringify(removed));
    }
  } catch {}
}

// ---------------------------------------------------------------- 渲染

function systemIconUrl(key) {
  const v = state.me && state.me.build ? `?v=${encodeURIComponent(state.me.build)}` : "";
  return api(`/icons/systems/${encodeURIComponent(key)}.svg`) + v;
}

const SPECIAL_SYSTEM_ICONS = {
  all: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5" fill="currentColor"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" fill="currentColor" opacity=".55"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" fill="currentColor" opacity=".55"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" fill="currentColor"/></svg>',
  recent: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 7.5V12l3 2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  favorites: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.6l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.8l5.9-.9z" fill="currentColor"/></svg>',
};

function appendSystemIcon(btn, key) {
  if (SPECIAL_SYSTEM_ICONS[key]) {
    const span = document.createElement("span");
    span.className = "sys-logo sys-glyph";
    span.innerHTML = SPECIAL_SYSTEM_ICONS[key];
    btn.appendChild(span);
    return;
  }
  const img = document.createElement("img");
  img.className = "sys-logo";
  img.width = 24;
  img.height = 24;
  img.alt = "";
  img.loading = "lazy";
  img.src = systemIconUrl(key);
  btn.appendChild(img);
}

function renderSystems() {
  const nav = $("#systems");
  const total = state.libraryTotal || Object.values(state.counts).reduce((a, b) => a + b, 0);
  const items = [{ key: "all", label: "全部游戏", count: total }];
  // 最近游玩：即使为空也显示（点进去给空状态提示），手机窄屏侧栏仍可见。
  items.push({ key: "recent", label: "最近游玩", count: readRecent().length });
  if (state.favoriteTotal > 0 || state.filter === "favorites") {
    items.push({ key: "favorites", label: "收藏", count: state.favoriteTotal });
  }

  const sysMap = new Map(state.systems.map((s) => [s.key, s]));
  const keys = Object.keys(state.counts).sort((a, b) => {
    const la = sysMap.get(a)?.label || a;
    const lb = sysMap.get(b)?.label || b;
    return la.localeCompare(lb, "zh-Hans-CN");
  });
  for (const k of keys) {
    const sys = sysMap.get(k);
    items.push({
      key: k,
      label: (sys && (sys.short || sys.label)) || k,
      fullLabel: (sys && sys.label) || k,
      count: state.counts[k],
    });
  }

  nav.innerHTML = "";
  for (const it of items) {
    const btn = document.createElement("button");
    btn.className = "sys-item" + (state.filter === it.key ? " active" : "");
    btn.dataset.key = it.key;
    if (it.fullLabel) btn.title = it.fullLabel;
    appendSystemIcon(btn, it.key);
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = it.label;
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = it.count;
    btn.append(label, count);
    btn.addEventListener("click", () => {
      state.filter = it.key;
      saveFilter();
      renderSystems();
      loadGames();
    });
    nav.appendChild(btn);
  }
}

function coverFor(game) {
  const query = new URLSearchParams({ thumb: "1" });
  if (state.boxartRev) query.set("t", state.boxartRev);
  const url = api(`/api/boxart/${encodeURIComponent(game.id)}`) + "?" + query.toString();
  const el = document.createElement("div");
  el.className = "card-cover";
  const ph = document.createElement("div");
  ph.className = "placeholder placeholder-logo";
  const phLogo = document.createElement("img");
  phLogo.src = systemIconUrl(game.system);
  phLogo.alt = "";
  phLogo.width = 56;
  phLogo.height = 56;
  phLogo.onerror = () => {
    phLogo.remove();
    ph.classList.remove("placeholder-logo");
    ph.textContent = (game.ext || "??").slice(0, 4);
  };
  ph.appendChild(phLogo);
  el.appendChild(ph);
  const img = new Image();
  img.className = "cover-img";
  img.loading = "lazy";
  img.decoding = "async";
  img.alt = "";
  img.onload = () => {
    img.classList.add("loaded");
    ph.remove();
  };
  img.onerror = () => {
    img.remove();
  };
  // 必须先挂进 DOM 再设置 src：游离的 loading="lazy" 图片在刮削后重渲染时
  // 不会发起请求，onload 永不触发，会一直停在兜底机型 Logo。
  el.appendChild(img);
  img.src = url;
  return el;
}

// 空状态要有针对性，避免「最近游玩」为空时仍提示去放 ROM。
function renderEmptyState() {
  const empty = $("#empty");
  const h2 = empty.querySelector("h2");
  const desc = empty.querySelector("p");
  const hint = empty.querySelector(".hint");
  if (!h2 || !desc) return;
  const libraryEmpty = !state.libraryTotal;
  if (hint) hint.hidden = !libraryEmpty;
  if (libraryEmpty) {
    h2.textContent = "还没有识别到游戏";
    desc.innerHTML = '把 ROM 文件放进共享目录 <code>com.kris.retrotoys/roms</code>，或在应用中心授权外部 ROM 目录，再点右上角「扫描」即可识别；新增授权目录无需重启应用。';
    return;
  }
  if (state.query) {
    h2.textContent = "没有找到匹配的游戏";
    desc.textContent = `没有与「${state.query}」匹配的游戏，换个关键词试试。`;
  } else if (state.filter === "recent") {
    h2.textContent = "还没有最近游玩记录";
    desc.textContent = "进入任意游戏并点「开始游戏」后，这里会按最近顺序列出，下次就不用再翻找或搜索了。";
  } else if (state.filter === "favorites") {
    h2.textContent = "还没有收藏";
    desc.textContent = "在游戏卡片右上角点星标即可收藏。";
  } else {
    h2.textContent = "这个机型还没有游戏";
    desc.textContent = "换个分类，或点右上角「扫描」重新识别 ROM。";
  }
}

function renderGames() {
  const grid = $("#grid");
  grid.innerHTML = "";
  const empty = $("#empty");
  empty.hidden = state.games.length > 0;
  if (!empty.hidden) renderEmptyState();
  $("#loading").hidden = true;

  const frag = document.createDocumentFragment();
  for (const g of state.games) {
    const card = document.createElement("article");
    card.className = "card";
    card.dataset.id = g.id;

    card.appendChild(coverFor(g));

    const badge = document.createElement("span");
    badge.className = "card-badge";
    if (g.systemLabel) badge.title = g.systemLabel;
    const badgeLogo = document.createElement("img");
    badgeLogo.className = "badge-logo";
    badgeLogo.width = 14;
    badgeLogo.height = 14;
    badgeLogo.alt = "";
    badgeLogo.loading = "lazy";
    badgeLogo.src = systemIconUrl(g.system);
    const badgeText = document.createElement("span");
    badgeText.textContent = g.systemShort || g.systemLabel;
    badge.append(badgeLogo, badgeText);
    card.querySelector(".card-cover").appendChild(badge);

    const fav = document.createElement("button");
    fav.className = "card-fav" + (g.favorite ? " on" : "");
    fav.title = g.favorite ? "取消收藏" : "收藏";
    fav.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15"><path d="M12 3.6l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.8l5.9-.9z" fill="currentColor"/></svg>`;
    fav.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        const r = await fetchJSON("/api/favorites", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: g.id, favorite: !g.favorite }),
        });
        g.favorite = r.favorite;
        fav.classList.toggle("on", g.favorite);
        state.favoriteTotal += g.favorite ? 1 : -1;
        if (state.favoriteTotal < 0) state.favoriteTotal = 0;
        renderSystems();
        if (state.filter === "favorites" && !g.favorite) renderGames();
        toast(g.favorite ? "已收藏" : "已取消收藏");
      } catch (err) {
        toast("操作失败：" + err.message);
      }
    });
    card.querySelector(".card-cover").appendChild(fav);

    const body = document.createElement("div");
    body.className = "card-body";
    const title = document.createElement("div");
    title.className = "card-title";
    title.textContent = g.name;
    title.title = g.name;
    const meta = document.createElement("div");
    meta.className = "card-meta";
    meta.textContent = `${fmtSize(g.size)} · ${g.ext.toUpperCase()}`;
    body.append(title, meta);
    card.appendChild(body);

    card.addEventListener("click", () => {
      // 离开首页时中止后台预取，别让预取和游戏页的首帧/存档抢带宽。
      if (window.RT_ROM_CACHE) RT_ROM_CACHE.stopPrefetch();
      location.href = `play.html?id=${encodeURIComponent(g.id)}`;
    });
    frag.appendChild(card);
  }
  grid.appendChild(frag);
}

// ---------------------------------------------------------------- 数据

async function loadGames() {
  const params = new URLSearchParams({ q: state.query, sort: state.sort });
  if (state.filter === "favorites") params.set("favorite", "1");
  // recent 不传 system：取全库（可带搜索词），再按本机游玩记录重排。
  else if (state.filter !== "recent") params.set("system", state.filter);
  const data = await fetchJSON(`/api/games?${params}`);
  state.counts = data.counts;
  state.libraryTotal = data.libraryTotal || 0;
  state.favoriteTotal = data.favoriteTotal || 0;
  // 上次记录的机型可能已被删除/改名：回退到「全部游戏」，
  // 否则会出现网格空白且侧栏没有任何选中项。
  const filterKnown = state.filter === "all" || state.filter === "recent" ||
    state.filter === "favorites" ||
    Object.prototype.hasOwnProperty.call(data.counts, state.filter);
  if (!filterKnown) {
    state.filter = "all";
    saveFilter();
    return loadGames();
  }
  if (state.filter === "recent") {
    const byId = new Map(data.games.map((g) => [g.id, g]));
    const seen = new Set();
    const ordered = [];
    for (const rec of readRecent()) {
      const g = byId.get(rec.id);
      if (!g || seen.has(g.id)) continue;
      seen.add(g.id);
      ordered.push(g);
    }
    state.games = ordered;
    // 只在浏览全库时清掉已从库里删除的记录；搜索时保留，避免误删。
    if (!state.query) {
      const allIds = new Set(data.games.map((g) => g.id));
      const saved = readRecent();
      const kept = saved.filter((rec) => allIds.has(rec.id));
      if (kept.length !== saved.length) {
        const removed = saved.filter((rec) => !allIds.has(rec.id)).map((rec) => rec.id);
        writeRecent(kept, removed);
      }
    }
  } else {
    state.games = data.games;
  }
  const sysRes = state.systems.length ? null : await fetchJSON("/api/systems");
  if (sysRes) state.systems = sysRes.systems;
  renderSystems();
  renderGames();
  $("#subtitle").textContent = state.filter === "recent"
    ? `最近游玩 ${state.games.length} 个 · 记录保存在 NAS`
    : `${data.libraryTotal} 个游戏 · ${Object.keys(data.counts).length} 种机型`;
}

async function loadMe() {
  try {
    state.me = await fetchJSON("/api/me");
    const versionEl = $("#app-version");
    if (versionEl) versionEl.textContent = `v${state.me.version || "?"}`;
    if (state.me.boxartDisabled) {
      state.boxartDisabled = true;
      const scrapeBtn = $("#scrape-boxart");
      if (scrapeBtn) {
        scrapeBtn.disabled = true;
        scrapeBtn.title = "在线封面刮削已在服务端关闭";
      }
      const boxartBox = $("#boxart-box");
      if (boxartBox) boxartBox.hidden = true;
      syncAdvancedVisibility();
    }
    const u = state.me.user;
    $("#userbox").innerHTML = "";
    const line1 = document.createElement("div");
    line1.textContent = `当前用户：${u.name}${u.isAdmin ? "（管理员）" : ""}`;
    const line2 = document.createElement("div");
    line2.textContent = `ROM 目录：${state.me.romDirs.join("、") || "未配置"}`;
    $("#userbox").append(line1, line2);
  } catch (e) {
    $("#userbox").textContent = "无法获取用户信息";
  }
}

// ---------------------------------------------------------------- 事件

let searchTimer;
$("#search").addEventListener("input", (e) => {
  state.query = e.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadGames, 220);
});

$("#sort").addEventListener("change", (e) => {
  state.sort = e.target.value;
  loadGames();
});

// 从游戏页返回时浏览器可能直接恢复 bfcache，此时不会重跑 init：
// 刷新侧栏计数，若正停在「最近游玩」则按最新记录重排。
window.addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  renderSystems();
  if (state.filter === "recent") loadGames();
});

$("#refresh").addEventListener("click", async () => {
  $("#refresh").disabled = true;
  try {
    await fetchJSON("/api/library/refresh", { method: "POST" });
    await loadGames();
    maybeAutoScrape(true);
    toast("扫描完成");
  } catch (e) {
    toast("扫描失败：" + e.message);
  } finally {
    $("#refresh").disabled = false;
  }
});

// 预取与诊断同属「高级设置」；任意一个模块可用时才显示折叠入口，
// 两个都不可用则整块隐藏，避免留下空菜单。
function syncAdvancedVisibility() {
  const details = $("#advanced-details");
  if (!details) return;
  const anyVisible = ["#prefetch-box", "#boxart-box", "#diag-box"].some((sel) => {
    const el = $(sel);
    return el && !el.hidden;
  });
  details.hidden = !anyVisible;
  const mobileBtn = $("#mobile-settings");
  if (mobileBtn) mobileBtn.hidden = !anyVisible;
}

// 手机端高级设置弹层
(function bindMobileSettings() {
  const details = $("#advanced-details");
  const btn = $("#mobile-settings");
  if (!details || !btn) return;
  const foot = details.closest(".sidebar-foot");
  btn.addEventListener("click", () => {
    details.open = true;
    document.body.classList.add("mobile-settings-open");
  });
  details.addEventListener("toggle", () => {
    if (!details.open) document.body.classList.remove("mobile-settings-open");
  });
  if (foot) {
    foot.addEventListener("click", (e) => {
      if (e.target === foot) details.open = false;
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && details.open && document.body.classList.contains("mobile-settings-open")) {
      details.open = false;
    }
  });
})();

// 诊断入口：默认隐藏，只有 diag.js 成功加载时才显示；开关状态存 localStorage。
function bindDiagnostics() {
  const box = $("#diag-box");
  const toggle = $("#diag-toggle");
  const exportBtn = $("#diag-export");
  const importBtn = $("#diag-import");
  const clearBtn = $("#diag-clear");
  const countEl = $("#diag-count");
  if (!box || !toggle || !exportBtn || !importBtn || !clearBtn || !countEl) return;
  const diag = window.RT_DIAG;
  if (!diag) {
    box.hidden = true;
    syncAdvancedVisibility();
    return;
  }
  box.hidden = false;
  syncAdvancedVisibility();
  const renderCount = () => {
    const c = diag.count();
    countEl.textContent = "本机 " + c.events + " 条事件" +
      (c.dropped ? "（已丢弃 " + c.dropped + " 条）" : "");
  };
  renderCount();
  toggle.checked = diag.isEnabled();
  toggle.addEventListener("change", () => {
    const on = diag.setEnabled(toggle.checked);
    toast(on ? "本地诊断已开启" : "本地诊断已关闭");
  });
  // 手机浏览器无法可靠下载文件，改为把 JSON 存到 NAS 存档共享目录。
  exportBtn.addEventListener("click", async () => {
    try {
      const saved = await diag.upload(api("/api/diag/export"));
      toast("已保存到 NAS: " + saved.file);
    } catch (e) {
      toast("保存失败：" + ((e && e.message) || e));
    }
  });
  // 从 NAS 读回诊断，覆盖本机记录（导入按钮旁有提示）。
  importBtn.addEventListener("click", async () => {
    const input = window.prompt("输入 NAS 上的诊断文件名（如 retrotoys-diag-xxx.json）");
    if (!input) return;
    const name = input.trim();
    if (!name) return;
    try {
      const res = await fetch(api("/api/diag/import?file=" + encodeURIComponent(name)), {
        credentials: "same-origin",
        cache: "no-store",
      });
      let data = null;
      try { data = await res.json(); } catch {}
      if (!res.ok) throw new Error((data && data.error) || ("HTTP " + res.status));
      const result = diag.import(data);
      toggle.checked = diag.isEnabled();
      renderCount();
      toast("已导入 " + result.events + " 条诊断");
    } catch (e) {
      toast("导入失败：" + ((e && e.message) || e));
    }
  });
  clearBtn.addEventListener("click", () => {
    diag.clear();
    renderCount();
    toast("诊断记录已清空");
  });
}

bindDiagnostics();

// 后台预取开关：默认开启。localStorage 只存本机偏好，与 NAS 上的
// 最近游玩/收藏数据无关；模块未加载时整块隐藏，不显示无效控件。
function bindPrefetch() {
  const box = $("#prefetch-box");
  const toggle = $("#prefetch-toggle");
  const wifi = $("#prefetch-wifi-toggle");
  if (!box || !toggle || !wifi) return;
  if (!window.RT_ROM_CACHE) {
    box.hidden = true;
    syncAdvancedVisibility();
    return;
  }
  box.hidden = false;
  syncAdvancedVisibility();
  function readPrefetch() {
    let kill = "on";
    let wifiOnly = "off";
    try {
      if (window.RT_PREFS) {
        if (RT_PREFS.get("romPrefetch") === false) kill = "off";
        if (RT_PREFS.get("romPrefetchWifiOnly") === true) wifiOnly = "on";
      } else {
        if (localStorage.getItem("retrotoys.romPrefetch") === "off") kill = "off";
        if (localStorage.getItem("retrotoys.romPrefetchWifiOnly") === "on") wifiOnly = "on";
      }
    } catch {}
    return { kill, wifiOnly };
  }
  const initial = readPrefetch();
  toggle.checked = initial.kill !== "off";
  wifi.checked = initial.wifiOnly === "on";
  wifi.disabled = !toggle.checked;
  if (window.RT_PREFS) {
    RT_PREFS.ready.then(() => {
      const current = readPrefetch();
      toggle.checked = current.kill !== "off";
      wifi.checked = current.wifiOnly === "on";
      wifi.disabled = !toggle.checked;
    }).catch(() => {});
  }
  toggle.addEventListener("change", () => {
    try {
      localStorage.setItem("retrotoys.romPrefetch", toggle.checked ? "on" : "off");
      if (window.RT_PREFS) RT_PREFS.set("romPrefetch", toggle.checked);
    } catch {}
    wifi.disabled = !toggle.checked;
    if (!toggle.checked) {
      // 关闭后立即中断在途预取，避免首页继续占用带宽。
      if (window.RT_ROM_CACHE) RT_ROM_CACHE.stopPrefetch();
    } else if (window.RT_ROM_CACHE) {
      // stopPrefetch 已复位启动标记，重新勾选后按正常延迟再次预取。
      RT_ROM_CACHE.startPrefetch({ reason: "home", apiBase: API });
    }
    toast(toggle.checked ? "已开启后台预取" : "已关闭后台预取");
  });
  wifi.addEventListener("change", () => {
    try {
      localStorage.setItem("retrotoys.romPrefetchWifiOnly", wifi.checked ? "on" : "off");
      if (window.RT_PREFS) RT_PREFS.set("romPrefetchWifiOnly", wifi.checked);
    } catch {}
    toast(wifi.checked ? "仅在 Wi-Fi 下预取" : "不再限制网络类型");
  });
}

bindPrefetch();

// ---------------------------------------------------------------- 在线封面刮削

let boxartScrapePromise = null;

function scrapeScopeSystem() {
  if (!state.filter || state.filter === "all" || state.filter === "recent" || state.filter === "favorites") return "";
  return state.filter;
}

function scrapeScopeName(scope) {
  if (!scope) return "全部游戏";
  if (scope === "selected") return "选中游戏";
  const sys = state.systems.find((s) => s.key === scope);
  return (sys && (sys.short || sys.label)) || scope;
}

function startBoxartScrape(opts) {
  opts = opts || {};
  if (state.boxartDisabled) return Promise.resolve();
  if (boxartScrapePromise) return boxartScrapePromise;
  const silent = opts.silent === true;
  const btn = $("#scrape-boxart");
  const label = btn ? btn.querySelector("span") : null;
  boxartScrapePromise = (async () => {
    // 静默的自动刮削不锁定按钮，用户随时可以手动点击
    if (btn && !silent) btn.disabled = true;
    if (label && !silent) label.textContent = "补缺中…";
    try {
      const system = opts.system !== undefined ? opts.system : scrapeScopeSystem();
      const body = {
        missingOnly: opts.force ? false : true,
        force: opts.force === true,
        limit: Number(opts.limit) || 200,
      };
      if (system) body.system = system;
      const started = await fetchJSON("/api/boxart/scrape", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!started.jobId) {
        if (!silent) {
          const scopeName = scrapeScopeName(started.scope);
          if (started.alreadyRunning) toast("刮削任务正在进行");
          else if (started.scopeTotal > 0) {
            toast(`${scopeName}：共 ${started.scopeTotal} 个游戏，已有 ${started.existing} 张封面，没有需要补缺的`);
          } else {
            toast("当前范围没有可刮削的游戏");
          }
        }
        return;
      }
      if (!silent) {
        const scopeName = scrapeScopeName(started.scope);
        const capNote = started.total < started.pendingTotal ? `，本轮先处理 ${started.total} 张` : "";
        toast(`${scopeName}：共 ${started.scopeTotal} 个，已有 ${started.existing} 张；待补 ${started.pendingTotal} 张${capNote}`);
      }
      let job = started;
      while (job.state === "running") {
        if (label && !silent) label.textContent = `补缺 ${job.done}/${job.total}`;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        job = await fetchJSON(`/api/boxart/scrape/${encodeURIComponent(job.jobId)}`);
      }
      if (job.found > 0) {
        state.boxartRev = Date.now();
        renderGames();
      }
      if (job.state === "error") {
        if (!silent) toast("封面补缺失败：" + (job.error || "未知错误"));
      } else if (!silent) {
        const parts = [`新补 ${job.found} 张`];
        if (job.existing) parts.push(`已有 ${job.existing} 张未重刮`);
        if (job.notFound) parts.push(`未匹配 ${job.notFound} 张`);
        if (job.failed) parts.push(`失败 ${job.failed} 张`);
        if (job.remaining) parts.push(`本轮上限外还剩 ${job.remaining} 张`);
        toast("封面补缺完成：" + parts.join("，"));
      }
    } catch (e) {
      if (!silent) toast("封面补缺失败：" + ((e && e.message) || e));
    } finally {
      if (btn && !silent) btn.disabled = false;
      if (label && !silent) label.textContent = "刮封面";
      boxartScrapePromise = null;
    }
  })();
  return boxartScrapePromise;
}

function maybeAutoScrape(afterScan) {
  if (state.boxartDisabled) return;
  if (!state.settings || state.settings.autoScrapeBoxart === false) return;
  if (!state.libraryTotal) return;
  if (!afterScan) {
    try {
      const last = Number(localStorage.getItem("retrotoys.boxartAutoScrapeAt") || "0");
      if (Date.now() - last < 12 * 3600 * 1000) return;
    } catch {}
  }
  try {
    localStorage.setItem("retrotoys.boxartAutoScrapeAt", String(Date.now()));
  } catch {}
  startBoxartScrape({ silent: true, system: "", limit: 120 });
}

async function loadUiSettings() {
  let settings = null;
  try {
    settings = await fetchJSON("/api/settings");
  } catch {}
  state.settings = Object.assign({ autoScrapeBoxart: true }, settings || {});
  const toggle = $("#auto-scrape-toggle");
  if (toggle) toggle.checked = state.settings.autoScrapeBoxart !== false;
}

$("#scrape-boxart")?.addEventListener("click", async () => {
  // 若后台静默自动刮削正在跑，等它结束后再按完整缺失清单补缺，
  // 避免手动点击被自动任务的 120 张上限截断。
  if (boxartScrapePromise) {
    const btn = $("#scrape-boxart");
    const label = btn ? btn.querySelector("span") : null;
    if (btn) btn.disabled = true;
    if (label) label.textContent = "等待当前任务…";
    try { await boxartScrapePromise; } catch {}
    if (btn) btn.disabled = false;
    if (label) label.textContent = "刮封面";
  }
  startBoxartScrape({ limit: 1000 });
});

$("#auto-scrape-toggle")?.addEventListener("change", async (e) => {
  const checked = e.target.checked;
  try {
    const next = await fetchJSON("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoScrapeBoxart: checked }),
    });
    state.settings = Object.assign({}, state.settings, next);
    toast(checked ? "已开启自动刮削封面" : "已关闭自动刮削封面");
    if (checked) maybeAutoScrape(false);
  } catch (err) {
    e.target.checked = !checked;
    toast("保存失败：" + err.message);
  }
});

(async function init() {
  try {
    // 先用本地缓存立即渲染；NAS 上的偏好到达后再刷新「最近游玩」。
    await loadMe();
    await loadUiSettings();
    await loadGames();
  } catch (e) {
    $("#loading").textContent = "加载失败：" + e.message;
    return;
  }
  if (window.RT_PREFS) {
    try {
      await RT_PREFS.ready;
      renderSystems();
      if (state.filter === "recent") await loadGames();
    } catch {}
  }
  // 首页静置 5 秒后才开始预取；点击游戏卡片会立即中止。
  if (window.RT_ROM_CACHE) {
    RT_ROM_CACHE.startPrefetch({ reason: "home", apiBase: API });
  }
  maybeAutoScrape(false);
})();
