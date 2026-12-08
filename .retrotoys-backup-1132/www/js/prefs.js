"use strict";
/**
 * 用户界面偏好（最近游玩 / 手柄布局 / 画面微调）的持久化层。
 *
 * 同时写两处：
 *  - localStorage：页面加载后立即可用，也是断网时的兜底缓存；
 *  - 服务端 /api/prefs：落在 NAS 存档共享目录，飞牛升级或重装 fpk 不丢。
 *
 * 首次运行会把旧版本留在 localStorage 里的数据迁移到 NAS（最近游玩、
 * retrotoys.pad.*、retrotoys.canvas.*）。服务端已有数据时以服务端为准，
 * 这样换设备/清浏览器缓存后仍能从 NAS 恢复。
 */
window.RT_PREFS = (function () {
  const CACHE_KEY = "retrotoys.prefs.v1";
  const LEGACY_RECENT = "retrotoys.recentGames";
  const LEGACY_PAD = "retrotoys.pad.";
  const LEGACY_CANVAS = "retrotoys.canvas.";

  const API = (() => {
    const el = document.querySelector("base[href]");
    if (el) {
      try {
        const p = new URL(el.getAttribute("href"), location.href).pathname.replace(/\/+$/, "");
        if (p) return p;
      } catch {}
    }
    const m = /^\/app\/[^/]+/.exec(location.pathname);
    return m ? m[0] : "";
  })();

  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

  function defaults() {
    return { recentGames: [], padLayout: {}, canvasAdjust: {} };
  }

  function normalize(raw) {
    const p = defaults();
    if (Array.isArray(raw.recentGames)) {
      p.recentGames = raw.recentGames.filter((x) => x && typeof x.id === "string" && x.id);
    }
    if (isObj(raw.padLayout)) p.padLayout = raw.padLayout;
    if (isObj(raw.canvasAdjust)) p.canvasAdjust = raw.canvasAdjust;
    return p;
  }

  /** 旧版把所有偏好直接散落在 localStorage 的几个键里，这里一次性收拢。 */
  function readLegacy() {
    const p = defaults();
    try {
      const list = JSON.parse(localStorage.getItem(LEGACY_RECENT) || "[]");
      if (Array.isArray(list)) p.recentGames = list.filter((x) => x && typeof x.id === "string" && x.id);
    } catch {}
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
      for (const key of keys) {
        if (!key) continue;
        if (key.startsWith(LEGACY_PAD)) {
          const sys = key.slice(LEGACY_PAD.length);
          if (!sys) continue;
          try {
            const v = JSON.parse(localStorage.getItem(key) || "null");
            if (isObj(v) && Object.keys(v).length) p.padLayout[sys] = v;
          } catch {}
        } else if (key.startsWith(LEGACY_CANVAS)) {
          const sys = key.slice(LEGACY_CANVAS.length);
          if (!sys) continue;
          try {
            const v = JSON.parse(localStorage.getItem(key) || "null");
            if (isObj(v)) p.canvasAdjust[sys] = v;
          } catch {}
        }
      }
    } catch {}
    return p;
  }

  function readCache() {
    try {
      const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      if (isObj(raw)) return normalize(raw);
    } catch {}
    return null;
  }

  function writeCache() {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(prefs));
    } catch {}
  }

  function hasData(p) {
    return (
      (p.recentGames && p.recentGames.length > 0) ||
      Object.keys(p.padLayout || {}).length > 0 ||
      Object.keys(p.canvasAdjust || {}).length > 0
    );
  }

  // 本地缓存优先，页面无需等网络即可渲染；随后用服务端数据校正。
  let prefs = readCache() || readLegacy();
  let mutated = false;
  let timer = null;
  let uploading = false;
  let dirty = false;
  let resolveReady;
  const ready = new Promise((r) => (resolveReady = r));

  async function upload() {
    if (uploading) {
      dirty = true;
      return;
    }
    uploading = true;
    clearTimeout(timer);
    timer = null;
    dirty = false;
    const snapshot = JSON.stringify({ prefs });
    try {
      const res = await fetch(API + "/api/prefs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: snapshot,
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
    } catch (err) {
      console.warn("[prefs] 保存到 NAS 失败，稍后重试", err);
      dirty = true;
    } finally {
      uploading = false;
      // 上传期间又有改动：按最新内容再传一次，避免最后一次修改丢失。
      if (dirty) schedule(500);
    }
  }

  function schedule(delay) {
    dirty = true;
    if (uploading) return;
    clearTimeout(timer);
    timer = setTimeout(upload, typeof delay === "number" ? delay : 500);
  }

  function flush() {
    if (!dirty && !timer) return;
    clearTimeout(timer);
    timer = null;
    try {
      fetch(API + "/api/prefs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        keepalive: true,
        body: JSON.stringify({ prefs }),
      });
    } catch {}
  }

  (async function load() {
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const abortTimer = ctrl ? setTimeout(() => ctrl.abort(), 2500) : null;
    let server = null;
    try {
      const res = await fetch(API + "/api/prefs", {
        credentials: "same-origin",
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (res.ok) server = normalize((await res.json()).prefs || {});
    } catch (err) {
      console.warn("[prefs] 读取 NAS 偏好失败，使用本地缓存", err);
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
    }

    if (server) {
      if (!mutated) {
        // 服务端有数据时以它为准；服务端为空而本地有旧数据时保留本地。
        if (hasData(server) || !hasData(prefs)) prefs = server;
        writeCache();
      } else {
        // 用户已经等不及网络改了偏好：只补齐本地还空着的字段。
        for (const key of ["recentGames", "padLayout", "canvasAdjust"]) {
          const localEmpty = Array.isArray(prefs[key]) ? !prefs[key].length : !Object.keys(prefs[key] || {}).length;
          if (localEmpty && hasData(server)) prefs[key] = server[key];
        }
      }
      if (!hasData(server) && hasData(prefs)) schedule(0);
    }

    resolveReady(prefs);
  })();

  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);

  return {
    ready,
    get(key) {
      return prefs[key];
    },
    set(key, value) {
      prefs[key] = value;
      mutated = true;
      writeCache();
      schedule();
    },
    flush,
  };
})();
