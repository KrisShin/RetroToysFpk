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
    // 运行时版本诊断：确认页面实际加载的是哪一版 EmulatorJS / 前端构建
    "ejsVersion", "build", "cheatPath",
    "usage", "quota", "db", "keys", "bytes", "expectedKey", "actualKey",
    "hit", "miss", "deleted", "reason", "writeError", "elapsedMs",
    "source", "wantRomCache", "touched", "size", "at", "before", "after", "requested",
    "error", "from", "to", "count", "candidates", "skipped", "budget",
    "plays", "score", "favorite",
    // ROM 缓存命中校验（只记首尾 32 字节指纹，不含 URL/路径）
    "expectedSize", "expectedHead", "head", "expectedTail", "tail",
    // 缓存记录格式（data/blob 迁移诊断）；migrated 表示本次是否完成 Blob→ArrayBuffer 迁移
    "format", "migrated",
    // EJS/运行时阶段调试（只记阶段名、短消息、字节数，不含 URL/路径）
    "stage", "result", "status", "phase", "detail", "len", "byteLength",
    "method", "wireBytes", "decodedBytes",
    // 金手指码库加载（只记系统键如 gba、条数与错误消息，不含 URL/路径）
    "system",
    // 音量/静音诊断（AL 上下文数量、主 gain、我们的 master gain、AudioContext 状态）
    "volume", "contexts", "gain", "masters", "master", "audioState",
    // 设置同步 / 性能采样（只记结果、键数量与帧号，不含设置内容）
    "hasSettings", "attempt", "fps", "frames", "paused", "hidden", "dt",
  ];
  var FIELD_SET = {};
  for (var i = 0; i < FIELD_KEYS.length; i++) FIELD_SET[FIELD_KEYS[i]] = true;
  var DELETED_KEYS = ["key", "size", "at", "reason"];

  var state = null;
  var quotaBroken = false;

  // 1.1.5 持久化实验：本次启动的状态只在内存里，诊断事件才落盘。
  var persistState = {
    requested: false,
    before: null,
    after: null,
    result: null,
    status: "pending", // pending | granted | rejected | unsupported | error
  };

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

  /**
   * 1.1.5 持久化实验（低成本尝试，非根治）：
   * 启动时尽早向浏览器申请持久化存储，缓解 IndexedDB 被按 best-effort 驱逐。
   * 结果只记入本地诊断（默认关闭、零网络请求）；不支持/失败一律静默。
   * 注意：iOS WebView 常拒绝该申请，且不覆盖宿主清理；根治需宿主侧
   * 持久化 WKWebsiteDataStore 或原生容器，网页侧无解。详见 docs/1.1.5-persist-experiment.md。
   */
  function requestPersistence() {
    persistState.requested = true;
    var storage = null;
    try { storage = navigator.storage || null; } catch (e) {}
    if (!storage || typeof storage.persist !== "function") {
      persistState.status = "unsupported";
      log("persist_request", persistSnapshot());
      return;
    }
    withTimeout(Promise.resolve().then(function () { return storage.persisted(); }), 1500)
      .then(function (v) { persistState.before = v === true; })
      .catch(function () {})
      .then(function () {
        return withTimeout(Promise.resolve().then(function () { return storage.persist(); }), 1500);
      })
      .then(function (v) {
        persistState.result = v === true;
        persistState.status = v === true ? "granted" : "rejected";
        // 申请后 persisted() 必须等浏览器真正更新状态；短超时会误报 false，
        // 失败时保留 null（未知），不要伪装成「未持久化」。
        return withTimeout(Promise.resolve().then(function () { return storage.persisted(); }), 5000)
          .catch(function () { return null; });
      })
      .then(function (v) {
        persistState.after = v === null || v === undefined ? null : v === true;
        log("persist_result", persistSnapshot());
      })
      .catch(function () {
        persistState.status = "error";
        log("persist_result", persistSnapshot());
      });
  }

  function persistSnapshot() {
    return {
      source: "startup",
      result: persistState.result,
      status: persistState.status,
      persisted: persistState.after,
      before: persistState.before,
      requested: persistState.requested,
    };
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

  /** 导出/上传共用的数据结构；事件在 log() 时已按白名单清洗。 */
  function buildPayload() {
    var st = load();
    return captureEnv().then(function (env) {
      return {
        app: "RetroToys",
        exportedAt: new Date().toISOString(),
        env: env,
        // 1.1.5 持久化实验：导出时带上本次启动的申请快照，便于真机排查。
        persist: persistSnapshot(),
        diag: {
          enabled: st.enabled,
          dropped: st.dropped,
          versions: st.versions,
          events: st.events,
        },
      };
    });
  }

  /** 导出为本地 JSON 文件（Blob + a[download]）；手机端下载不可用时的回退。 */
  function exportData() {
    return buildPayload().then(function (payload) {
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

  /**
   * 上传到 NAS。endpoint 由 app.js 用 api() 拼好，确保带上网关前缀；
   * 不在这里推导 URL，避免与 <base>/网关前缀逻辑重复。
   */
  function upload(endpoint) {
    if (typeof endpoint !== "string" || !endpoint) {
      return Promise.reject(new Error("缺少上传地址"));
    }
    return buildPayload().then(function (payload) {
      return fetch(endpoint, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }).then(function (res) {
        return res.json().catch(function () { return null; }).then(function (data) {
          if (!res.ok) {
            throw new Error((data && data.error) || ("HTTP " + res.status));
          }
          if (!data || data.ok !== true || typeof data.file !== "string") {
            throw new Error("NAS 返回内容异常");
          }
          return data;
        });
      });
    });
  }

  /** 导入文件同样可能被手工编辑过：事件字段仍按 FIELD_KEYS 白名单清洗。 */
  function sanitizeEvent(raw) {
    if (!raw || typeof raw !== "object") return null;
    var ev = {
      t: cleanScalar(raw.t) || new Date().toISOString(),
      type: typeof raw.type === "string" && raw.type ? raw.type.slice(0, 60) : "imported",
    };
    for (var k in raw) {
      if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
      if (k === "t" || k === "type") continue;
      if (!FIELD_SET[k]) continue;
      ev[k] = cleanValue(k, raw[k]);
    }
    return ev;
  }

  /** 用 NAS 上的诊断覆盖本机记录；返回导入后的条数。 */
  function importPayload(payload) {
    if (!payload || typeof payload !== "object" || !payload.diag ||
        !Array.isArray(payload.diag.events)) {
      throw new Error("诊断文件格式不正确");
    }
    var src = payload.diag;
    var st = load();
    var events = [];
    for (var i = 0; i < src.events.length; i++) {
      var ev = sanitizeEvent(src.events[i]);
      if (ev) events.push(ev);
    }
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);

    st.enabled = src.enabled === true;
    st.events = events;
    st.dropped = Number.isFinite(src.dropped) ? Math.max(0, Math.floor(src.dropped)) : 0;
    st.versions = {};
    if (src.versions && typeof src.versions === "object" && !Array.isArray(src.versions)) {
      var ids = Object.keys(src.versions).slice(-MAX_VERSIONS);
      for (var j = 0; j < ids.length; j++) {
        var v = src.versions[ids[j]];
        if (typeof v === "string") st.versions[ids[j]] = v.slice(0, MAX_STRING);
      }
    }
    // 导入成功后允许重新尝试写盘（此前可能因配额失败）。
    quotaBroken = false;
    persist();
    return count();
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
    requestPersistence: requestPersistence,
    persistSnapshot: persistSnapshot,
    noteRomVersion: noteRomVersion,
    export: exportData,
    upload: upload,
    import: importPayload,
    clear: clear,
    count: count,
  };

  // 越早申请越好：diagnostics 脚本在首页/播放页都是第一个加载的脚本，
  // 此处立即发起（内部 await 不阻塞页面解析），调用失败一律静默。
  requestPersistence();
})();
