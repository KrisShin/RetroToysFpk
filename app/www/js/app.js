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

const state = {
  games: [],
  systems: [],
  counts: {},
  libraryTotal: 0,
  favoriteTotal: 0,
  filter: "all",
  query: "",
  sort: "name",
  me: null,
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

// ---------------------------------------------------------------- 渲染

function renderSystems() {
  const nav = $("#systems");
  const total = state.libraryTotal || Object.values(state.counts).reduce((a, b) => a + b, 0);
  const items = [{ key: "all", label: "全部游戏", count: total }];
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
    items.push({ key: k, label: sysMap.get(k)?.label || k, count: state.counts[k] });
  }

  nav.innerHTML = "";
  for (const it of items) {
    const btn = document.createElement("button");
    btn.className = "sys-item" + (state.filter === it.key ? " active" : "");
    btn.dataset.key = it.key;
    btn.innerHTML = `<span class="label"></span><span class="count"></span>`;
    btn.querySelector(".label").textContent = it.label;
    btn.querySelector(".count").textContent = it.count;
    btn.addEventListener("click", () => {
      state.filter = it.key;
      renderSystems();
      loadGames();
    });
    nav.appendChild(btn);
  }
}

function coverFor(game) {
  const url = api(`/api/boxart/${encodeURIComponent(game.id)}`);
  const el = document.createElement("div");
  el.className = "card-cover";
  const ph = document.createElement("div");
  ph.className = "placeholder";
  ph.textContent = (game.ext || "??").slice(0, 4);
  el.appendChild(ph);
  const img = new Image();
  img.loading = "lazy";
  img.alt = "";
  img.onload = () => {
    ph.remove();
    el.appendChild(img);
  };
  img.src = url;
  return el;
}

function renderGames() {
  const grid = $("#grid");
  grid.innerHTML = "";
  $("#empty").hidden = state.games.length > 0;
  $("#loading").hidden = true;

  const frag = document.createDocumentFragment();
  for (const g of state.games) {
    const card = document.createElement("article");
    card.className = "card";
    card.dataset.id = g.id;

    card.appendChild(coverFor(g));

    const badge = document.createElement("span");
    badge.className = "card-badge";
    badge.textContent = g.systemLabel;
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
  else params.set("system", state.filter);
  const data = await fetchJSON(`/api/games?${params}`);
  state.games = data.games;
  state.counts = data.counts;
  state.libraryTotal = data.libraryTotal || 0;
  state.favoriteTotal = data.favoriteTotal || 0;
  const sysRes = state.systems.length ? null : await fetchJSON("/api/systems");
  if (sysRes) state.systems = sysRes.systems;
  renderSystems();
  renderGames();
  $("#subtitle").textContent = `${data.libraryTotal} 个游戏 · ${Object.keys(data.counts).length} 种机型`;
}

async function loadMe() {
  try {
    state.me = await fetchJSON("/api/me");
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

$("#refresh").addEventListener("click", async () => {
  $("#refresh").disabled = true;
  try {
    await fetchJSON("/api/library/refresh", { method: "POST" });
    await loadGames();
    toast("扫描完成");
  } catch (e) {
    toast("扫描失败：" + e.message);
  } finally {
    $("#refresh").disabled = false;
  }
});

(async function init() {
  try {
    await loadMe();
    await loadGames();
  } catch (e) {
    $("#loading").textContent = "加载失败：" + e.message;
  }
})();
