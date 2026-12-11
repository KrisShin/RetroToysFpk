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
  const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
  const RECENT_MAX = 50;
  const PLAYS_MAX = 1000000;

  function normalizeAt(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
  }

  /** 最近游玩条目：只保留合法 id / 字符串展示字段 / 非负整数 at、plays。 */
  function normalizeRecentList(raw) {
    const out = [];
    const seen = new Set();
    if (!Array.isArray(raw)) return out;
    for (const item of raw) {
      if (out.length >= RECENT_MAX) break;
      if (!item || typeof item.id !== "string") continue;
      const id = item.id.slice(0, 64);
      if (!ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      let plays = Math.floor(Number(item.plays));
      if (!Number.isFinite(plays) || plays < 0) plays = 0;
      if (plays > PLAYS_MAX) plays = PLAYS_MAX;
      out.push({
        id,
        name: typeof item.name === "string" ? item.name.slice(0, 200) : "",
        systemLabel: typeof item.systemLabel === "string" ? item.systemLabel.slice(0, 40) : "",
        at: normalizeAt(item.at),
        plays,
      });
    }
    return out;
  }

  function normalizeRemovedList(raw) {
    const out = [];
    const seen = new Set();
    if (!Array.isArray(raw)) return out;
    for (const value of raw) {
      if (out.length >= RECENT_MAX) break;
      if (typeof value !== "string") continue;
      const id = value.slice(0, 64);
      if (!ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  function defaults() {
    return {
      recentGames: [], recentGamesRemoved: [], padLayout: {}, canvasAdjust: {},
      romPrefetch: true, romPrefetchWifiOnly: false,
    };
  }

  function normalize(raw) {
    const p = defaults();
    if (Array.isArray(raw.recentGames)) p.recentGames = normalizeRecentList(raw.recentGames);
    if (Array.isArray(raw.recentGamesRemoved)) p.recentGamesRemoved = normalizeRemovedList(raw.recentGamesRemoved);
    if (isObj(raw.padLayout)) p.padLayout = raw.padLayout;
    if (isObj(raw.canvasAdjust)) p.canvasAdjust = raw.canvasAdjust;
    if (typeof raw.romPrefetch === "boolean") p.romPrefetch = raw.romPrefetch;
    if (typeof raw.romPrefetchWifiOnly === "boolean") p.romPrefetchWifiOnly = raw.romPrefetchWifiOnly;
    return p;
  }

  /** 旧版把所有偏好直接散落在 localStorage 的几个键里，这里一次性收拢。 */
  function readLegacy() {
    const p = defaults();
    try {
      const list = JSON.parse(localStorage.getItem(LEGACY_RECENT) || "[]");
      if (Array.isArray(list)) p.recentGames = normalizeRecentList(list);
    } catch {}
    try {
      const keys = [];
      for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
      if (localStorage.getItem("retrotoys.romPrefetch") === "off") p.romPrefetch = false;
      if (localStorage.getItem("retrotoys.romPrefetchWifiOnly") === "on") p.romPrefetchWifiOnly = true;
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
      Object.keys(p.canvasAdjust || {}).length > 0 ||
      p.romPrefetch === false ||
      p.romPrefetchWifiOnly === true
    );
  }

  // 本地缓存优先，页面无需等网络即可渲染；随后用服务端数据校正。
  let prefs = readCache() || readLegacy();
  let mutated = false;
  let timer = null;
  let uploading = false;
  let dirty = false;
  /*
   * 只上传本地真正改过的字段。服务端 POST 会用 base 补齐缺失字段，
   * 因此网络失败/新 origin 时上传默认快照不会把 NAS 上的 padLayout、
   * canvasAdjust 清空——这是「设置丢失」的另一个来源。
   */
  const changed = new Set();
  let resolveReady;
  const ready = new Promise((r) => (resolveReady = r));

  function totalPlays(list) {
    let total = 0;
    if (!Array.isArray(list)) return total;
    for (const item of list) {
      const n = Number(item && item.plays);
      if (Number.isFinite(n) && n > 0) total += n;
    }
    return total;
  }

  function changedSnapshotKeys() {
    return Array.from(changed);
  }

  function changedPrefsBody() {
    const subset = {};
    for (const key of changed) subset[key] = prefs[key];
    return JSON.stringify({ prefs: subset });
  }

  async function upload() {
    if (uploading) {
      dirty = true;
      return;
    }
    if (!changed.size) {
      dirty = false;
      clearTimeout(timer);
      timer = null;
      return;
    }
    uploading = true;
    clearTimeout(timer);
    timer = null;
    dirty = false;
    const sentKeys = changedSnapshotKeys();
    const snapshot = changedPrefsBody();
    try {
      const res = await fetch(API + "/api/prefs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: snapshot,
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      for (const key of sentKeys) changed.delete(key);
      // 诊断只记录合并前后的本地总游玩次数，便于确认 max 合并是否符合预期。
      try {
        const data = await res.json();
        if (window.RT_DIAG && window.RT_DIAG.isEnabled() && data && data.prefs) {
          window.RT_DIAG.log("prefs_merge", {
            before: totalPlays(prefs.recentGames),
            after: totalPlays(data.prefs.recentGames),
          });
        }
      } catch {}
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
    if (!changed.size) {
      dirty = false;
      clearTimeout(timer);
      timer = null;
      return;
    }
    if (!dirty && !timer) return;
    clearTimeout(timer);
    timer = null;
    // 切后台/退出页面时 sendBeacon 比 keepalive fetch 可靠（iOS WKWebView）。
    const sentKeys = changedSnapshotKeys();
    const body = changedPrefsBody();
    try {
      if (navigator.sendBeacon) {
        const blob = new Blob([body], { type: "application/json" });
        if (navigator.sendBeacon(API + "/api/prefs", blob)) {
          for (const key of sentKeys) changed.delete(key);
          dirty = false;
          return;
        }
      }
    } catch {}
    try {
      fetch(API + "/api/prefs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        keepalive: true,
        body,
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
        if (hasData(server) || !hasData(prefs)) {
          prefs = server;
          changed.clear();
        }
        writeCache();
      } else {
        // 用户已经等不及网络改了偏好：只补齐本地还空着的字段。
        for (const key of ["recentGames", "recentGamesRemoved", "padLayout", "canvasAdjust", "romPrefetch", "romPrefetchWifiOnly"]) {
          let localEmpty;
          if (key === "romPrefetch") localEmpty = prefs.romPrefetch !== false;
          else if (key === "romPrefetchWifiOnly") localEmpty = prefs.romPrefetchWifiOnly !== true;
          else localEmpty = Array.isArray(prefs[key]) ? !prefs[key].length : !Object.keys(prefs[key] || {}).length;
          if (localEmpty && hasData(server)) prefs[key] = server[key];
        }
      }
      if (!hasData(server) && hasData(prefs)) {
        // 首次迁移：只把本地确实有值的字段推到 NAS。
        if (prefs.recentGames.length) changed.add("recentGames");
        if (prefs.recentGamesRemoved.length) changed.add("recentGamesRemoved");
        if (Object.keys(prefs.padLayout).length) changed.add("padLayout");
        if (Object.keys(prefs.canvasAdjust).length) changed.add("canvasAdjust");
        if (prefs.romPrefetch === false) changed.add("romPrefetch");
        if (prefs.romPrefetchWifiOnly === true) changed.add("romPrefetchWifiOnly");
        schedule(0);
      }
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
      changed.add(key);
      writeCache();
      schedule();
    },
    flush,
  };
})();
