/*
 * RetroToys 本地诊断（完全离线）
 *
 * 设计约束：
 *  - 默认关闭；关闭时 log() 直接返回，不写 localStorage、不发任何网络请求；
 *  - 事件只允许白名单字段，绝不记录 URL、token、uid、Cookie；
 *  - 环形缓冲最多 200 条，超出丢最旧并累加 dropped；
 *  - localStorage 写入失败（含配额）只停止持久化，不抛错，不影响游戏。
 */
(function () {
  "use strict";

  var STORAGE_KEY = "retrotoys.diag.v1";
  var MAX_EVENTS = 200;
  var MAX_VERSIONS = 50;
  var MAX_STRING = 300;
  var MAX_ARRAY = 50;

  // 只允许这些字段进入诊断事件；未知字段直接丢弃，避免误传敏感信息。
  var FIELD_KEYS = [
    "gameId", "romVersion", "origin", "ua", "platform", "persisted",
    "usage", "quota", "db", "keys", "bytes", "expectedKey", "actualKey",
    "hit", "miss", "deleted", "reason", "writeError", "elapsedMs",
    "source", "wantRomCache", "touched", "size", "at", "before", "after",
    "error", "from", "to", "count", "candidates", "skipped", "budget",
    "plays", "score", "favorite",
    // ROM 缓存命中校验（只记首尾 32 字节指纹，不含 URL/路径）
    "expectedSize", "expectedHead", "head", "expectedTail", "tail",
  ];
  var FIELD_SET = {};
  for (var i = 0; i < FIELD_KEYS.length; i++) FIELD_SET[FIELD_KEYS[i]] = true;
  var DELETED_KEYS = ["key", "size", "at", "reason"];

  var state = null;
  var quotaBroken = false;

  function emptyState() {
    return { enabled: false, events: [], versions: {}, dropped: 0 };
  }

  function load() {
    if (state) return state;
    state = emptyState();
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return state;
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object") return state;
      state.enabled = obj.enabled === true;
      state.events = Array.isArray(obj.events) ? obj.events.slice(-MAX_EVENTS) : [];
      state.dropped = Number.isFinite(obj.dropped) ? obj.dropped : 0;
      if (obj.versions && typeof obj.versions === "object") {
        var ids = Object.keys(obj.versions).slice(-MAX_VERSIONS);
        for (var j = 0; j < ids.length; j++) {
          var v = obj.versions[ids[j]];
          if (typeof v === "string") state.versions[ids[j]] = v.slice(0, MAX_STRING);
        }
      }
    } catch (e) {
      state = emptyState();
    }
    return state;
  }

  function persist() {
    if (quotaBroken) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      // 配额或隐私模式：停止写盘，但保留内存事件，不打断游戏。
      quotaBroken = true;
    }
  }

  function cleanScalar(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "boolean") return v;
    if (typeof v === "string") return v.length > MAX_STRING ? v.slice(0, MAX_STRING) : v;
    return null;
  }

  function cleanValue(key, v) {
    if (key === "deleted") {
      if (!Array.isArray(v)) return [];
      return v.slice(0, MAX_ARRAY).map(function (item) {
        var out = {};
        if (item && typeof item === "object") {
          for (var k = 0; k < DELETED_KEYS.length; k++) {
            var dk = DELETED_KEYS[k];
            if (Object.prototype.hasOwnProperty.call(item, dk)) out[dk] = cleanScalar(item[dk]);
          }
        }
        return out;
      });
    }
    if (Array.isArray(v)) {
      return v.slice(0, MAX_ARRAY).map(cleanScalar).filter(function (x) { return x !== null; });
    }
    return cleanScalar(v);
  }

  function isEnabled() {
    return load().enabled === true;
  }

  function setEnabled(on) {
    var st = load();
    st.enabled = on === true;
    persist();
    return st.enabled;
  }

  function log(type, data) {
    var st = load();
    if (!st.enabled) return;
    var ev = { t: new Date().toISOString(), type: String(type || "event").slice(0, 60) };
    if (data && typeof data === "object") {
      for (var k in data) {
        if (!Object.prototype.hasOwnProperty.call(data, k)) continue;
        if (!FIELD_SET[k]) continue;
        ev[k] = cleanValue(k, data[k]);
      }
    }
    st.events.push(ev);
    if (st.events.length > MAX_EVENTS) {
      var drop = st.events.length - MAX_EVENTS;
      st.events.splice(0, drop);
      st.dropped += drop;
    }
    persist();
  }

  function withTimeout(p, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error("timeout")); }, ms);
      Promise.resolve(p).then(
        function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); }
      );
    });
  }

  /** 浏览器/WebView 环境快照；任何一项失败都降级为 null。 */
  function captureEnv() {
    var env = {
      origin: (typeof location !== "undefined" && location.origin) || null,
      ua: (typeof navigator !== "undefined" && navigator.userAgent) || null,
      platform: null,
      persisted: null,
      usage: null,
      quota: null,
    };
    try {
      if (navigator.userAgentData && navigator.userAgentData.platform) {
        env.platform = navigator.userAgentData.platform;
      } else if (navigator.platform) {
        env.platform = navigator.platform;
      }
    } catch (e) {}
    var storage = null;
    try { storage = navigator.storage || null; } catch (e) {}
    var jobs = [];
    if (storage && typeof storage.persisted === "function") {
      jobs.push(
        withTimeout(Promise.resolve().then(function () { return storage.persisted(); }), 1500)
          .then(function (v) { env.persisted = v === true; })
          .catch(function () {})
      );
    }
    if (storage && typeof storage.estimate === "function") {
      jobs.push(
        withTimeout(Promise.resolve().then(function () { return storage.estimate(); }), 1500)
          .then(function (v) {
            if (v && typeof v === "object") {
              env.usage = Number.isFinite(v.usage) ? v.usage : null;
              env.quota = Number.isFinite(v.quota) ? v.quota : null;
            }
          })
          .catch(function () {})
      );
    }
    return Promise.all(jobs).then(function () { return env; });
  }

  /** 记录每个游戏 ROM 版本变化；只保留最近 50 个 gameId。 */
  function noteRomVersion(gameId, version) {
    if (!gameId || !version) return;
    var st = load();
    if (!st.enabled) return;
    var prev = st.versions[gameId] || null;
    if (prev === version) return;
    st.versions[gameId] = String(version).slice(0, MAX_STRING);
    var ids = Object.keys(st.versions);
    if (ids.length > MAX_VERSIONS) {
      delete st.versions[ids[0]];
    }
    log("rom_version", { gameId: gameId, romVersion: version, from: prev, to: version });
  }

  function stamp() {
    var d = new Date();
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate()) +
      "-" + pad(d.getHours()) + pad(d.getMinutes());
  }

  /** 导出为本地 JSON 文件（Blob + a[download]），不经过任何网络。 */
  function exportData() {
    var st = load();
    return captureEnv().then(function (env) {
      var payload = {
        app: "RetroToys",
        exportedAt: new Date().toISOString(),
        env: env,
        diag: {
          enabled: st.enabled,
          dropped: st.dropped,
          versions: st.versions,
          events: st.events,
        },
      };
      var blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      var href = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = href;
      a.download = "retrotoys-diag-" + stamp() + ".json";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(href); }, 1000);
      return payload;
    });
  }

  function clear() {
    var st = load();
    st.events = [];
    st.dropped = 0;
    st.versions = {};
    quotaBroken = false;
    persist();
  }

  function count() {
    var st = load();
    return { events: st.events.length, dropped: st.dropped };
  }

  window.RT_DIAG = {
    isEnabled: isEnabled,
    setEnabled: setEnabled,
    log: log,
    captureEnv: captureEnv,
    noteRomVersion: noteRomVersion,
    export: exportData,
    clear: clear,
    count: count,
  };
})();
