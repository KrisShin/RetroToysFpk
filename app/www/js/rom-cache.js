/*
 * RetroToys ROM 本地缓存 + 后台预取（共享模块）
 *
 * 首页 index.html 与游戏页 play.html 都加载本文件，统一使用
 * window.RT_ROM_CACHE，避免两套缓存实现漂移。
 *
 * 约束：
 *  - 零依赖、纯原生前端；IndexedDB 版本保持 1，不新增 store；
 *  - 真实游玩读取命中刷新 at（LRU）；预取命中只 peek，不刷新 at；
 *  - 预取单并发、可 abort、单文件 ≤32MB、单次总量 ≤96MB；
 *  - 预取只在缓存有余量时写入，绝不淘汰真实游玩记录；
 *  - 任何缓存/预取失败都不影响游戏启动，只记本地诊断。
 */
(function () {
  "use strict";

  var DB_NAME = "retrotoys-roms";
  var STORE = "roms";
  var MAX_FILE = 64 * 1024 * 1024;        // 单文件缓存上限（真实游玩）
  var MAX_TOTAL = 512 * 1024 * 1024;      // 缓存总量上限
  var MAX_ENTRIES = 24;                   // 缓存条目上限
  // 命中校验只读首尾各 32 字节：新格式直接对内存 ArrayBuffer 取指纹；
  // 旧 Blob 记录可能「size > 0 但数据已读不出来」（Android WebView），
  // 首尾指纹能发现不可读/截断/内容不符，开销可忽略。
  var SIG_BYTES = 32;
  var SIG_TIMEOUT_MS = 2000;

  // ArrayBuffer 化后的元数据：
  //  - 字节记录（data: ArrayBuffer）与元数据记录同 store，DB version 仍为 1；
  //  - 小元数据让 stats/prune/预取命中不必逐条 get 33MB，避免读放大；
  //  - localStorage 镜像在 IDB 元数据丢失/写失败时兜底，避免逐条重建。
  var META_KEY = "__retrotoys_rom_meta__";
  var META_MIRROR_KEY = "retrotoys.romCacheMeta.v1";
  var META_MAX = 64;
  // 旧 Blob 迁移必须全量读一次；33MB 本地读通常远小于 15s，
  // 不能沿用 SIG_TIMEOUT_MS=2000 的小切片超时。
  var MIGRATE_TIMEOUT_MS = 15000;

  // 预取上限（老大拍板：所有候选单文件统一 32MB，不再分层）
  var PREFETCH_MAX = 10;
  var PREFETCH_MAX_FILE = 32 * 1024 * 1024;
  var PREFETCH_TOTAL_BUDGET = 96 * 1024 * 1024;
  var PREFETCH_HOME_DELAY_MS = 5000;
  var PREFETCH_PLAY_DELAY_MS = 10000;

  // 分桶候选（阶段三）：最近桶 + 高频桶，收藏保底，其余按分数补足。
  var BUCKET_SIZE = 6;
  var PLAYS_CAP = 20;
  var RECENCY_DAYS = 30;
  var DAY_MS = 86400000;
  var FAV_SLOTS = 1;
  var FAV_SLOTS_WHEN_MANY = 2;

  var KILL_KEY = "retrotoys.romPrefetch";
  var WIFI_KEY = "retrotoys.romPrefetchWifiOnly";
  var RECENT_KEY = "retrotoys.recentGames";
  // 只用于区分提示文案：曾经写入过 ROM 缓存、这次却 miss，说明是被
  // 系统清理/失效，而不是第一次下载。localStorage 本身也可能被清，
  // 所以它只是「锦上添花」，缺失时仍显示中性的下载提示。
  var SEEN_KEY = "retrotoys.romCacheSeen";

  function everCached() {
    try { return localStorage.getItem(SEEN_KEY) === "1"; } catch (e) { return false; }
  }

  function markCached() {
    try { localStorage.setItem(SEEN_KEY, "1"); } catch (e) {}
  }

  function diag(type, data) {
    try {
      if (window.RT_DIAG) window.RT_DIAG.log(type, data);
    } catch (e) {}
  }

  function enabled() {
    try {
      return localStorage.getItem("retrotoys.romCache") !== "off";
    } catch (e) {
      return true;
    }
  }

  function prefetchEnabled() {
    if (!enabled()) return false;
    try {
      return localStorage.getItem(KILL_KEY) !== "off";
    } catch (e) {
      return true;
    }
  }

  function wifiOnly() {
    try {
      return localStorage.getItem(WIFI_KEY) === "on";
    } catch (e) {
      return false;
    }
  }

  /**
   * 网络判断。识别不到就不假装识别：
   *  - saveData 永远不预取；
   *  - 仅 Wi-Fi 时：有 type 只允许 wifi/ethernet；只有 effectiveType 时
   *    跳过 slow-2g/2g/3g，4g 放行；两者都没有则跳过。
   */
  function networkAllowed() {
    var conn = null;
    try {
      conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
    } catch (e) {}
    if (conn && conn.saveData === true) return { ok: false, reason: "save_data" };
    if (!wifiOnly()) return { ok: true, reason: "" };
    if (!conn) return { ok: false, reason: "wifi_unknown" };
    if (conn.type) {
      var t = String(conn.type).toLowerCase();
      return t === "wifi" || t === "ethernet"
        ? { ok: true, reason: "" }
        : { ok: false, reason: "wifi_type" };
    }
    if (conn.effectiveType) {
      var et = String(conn.effectiveType).toLowerCase();
      return et === "slow-2g" || et === "2g" || et === "3g"
        ? { ok: false, reason: "slow_network" }
        : { ok: true, reason: "" };
    }
    return { ok: false, reason: "wifi_unknown" };
  }

  function withTimeout(promise, ms, label) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error(label + " 超时")); }, ms);
      Promise.resolve(promise).then(
        function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); }
      );
    });
  }

  function bytesToHex(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i++) {
      var h = bytes[i].toString(16);
      out += h.length < 2 ? "0" + h : h;
    }
    return out;
  }

  /**
   * 跨 realm 的 ArrayBuffer 判定：VM/iframe 里 instanceof 可能失效，
   * 用 Object.prototype.toString 兜底。
   */
  function isArrayBuffer(v) {
    return !!v && (v instanceof ArrayBuffer ||
      Object.prototype.toString.call(v) === "[object ArrayBuffer]");
  }

  /** 直接对内存字节取首尾指纹，成本 64 字节，无需 Blob 二次物化。 */
  function dataSig(data) {
    var n = Math.min(SIG_BYTES, data.byteLength);
    if (n <= 0) return { head: "", tail: "" };
    var u8 = new Uint8Array(data);
    var head = bytesToHex(u8.subarray(0, n));
    if (data.byteLength <= n) return { head: head, tail: head };
    return { head: head, tail: bytesToHex(u8.subarray(data.byteLength - n)) };
  }

  /** 记录字节数：新格式看 data，旧格式退回 size / blob.size。 */
  function recordSize(rec) {
    if (isArrayBuffer(rec && rec.data)) return rec.data.byteLength;
    if (rec && Number.isFinite(Number(rec.size)) && Number(rec.size) > 0) return Number(rec.size);
    if (rec && rec.blob && Number(rec.blob.size) > 0) return Number(rec.blob.size);
    return 0;
  }

  function normalizeMeta(raw) {
    var out = { metaVersion: 1, entries: {} };
    if (!raw || typeof raw !== "object" || !raw.entries || typeof raw.entries !== "object") return out;
    for (var k in raw.entries) {
      if (!Object.prototype.hasOwnProperty.call(raw.entries, k)) continue;
      var e = raw.entries[k];
      if (!e || typeof e !== "object") continue;
      var size = Number(e.size);
      var at = Number(e.at);
      if (!Number.isFinite(size) || size < 0) continue;
      out.entries[k] = {
        size: size,
        at: Number.isFinite(at) ? at : 0,
        source: e.source === "prefetch" ? "prefetch" : "play",
      };
    }
    return out;
  }

  function readMetaMirror() {
    try {
      return normalizeMeta(JSON.parse(localStorage.getItem(META_MIRROR_KEY) || "null"));
    } catch (e) {
      return normalizeMeta(null);
    }
  }

  function writeMetaMirror(meta) {
    try {
      var keys = Object.keys(meta.entries);
      if (keys.length > META_MAX) {
        keys.sort(function (a, b) { return meta.entries[a].at - meta.entries[b].at; });
        for (var i = 0; i < keys.length - META_MAX; i++) delete meta.entries[keys[i]];
      }
      localStorage.setItem(META_MIRROR_KEY, JSON.stringify(meta));
    } catch (e) {}
  }

  /** 读 IDB 元数据并与 localStorage 镜像合并；按 at 取较新者。 */
  async function readMeta(db) {
    var meta = normalizeMeta(null);
    try {
      var raw = await idbRequest(
        db.transaction(STORE, "readonly").objectStore(STORE).get(META_KEY)
      );
      meta = normalizeMeta(raw);
    } catch (e) {}
    var mirror = readMetaMirror();
    var changed = false;
    for (var k in mirror.entries) {
      if (!Object.prototype.hasOwnProperty.call(mirror.entries, k)) continue;
      var m = mirror.entries[k];
      var cur = meta.entries[k];
      if (!cur || m.at > cur.at) {
        meta.entries[k] = m;
        changed = true;
      }
    }
    return { meta: meta, changed: changed };
  }

  /** 返回 IDB 是否写成功；镜像始终尽力写，失败也不抛错。 */
  async function writeMeta(db, meta) {
    var ok = false;
    try {
      var tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(meta, META_KEY);
      await idbTxDone(tx);
      ok = true;
    } catch (e) {
      // 元数据写失败不影响字节缓存；下次 stats 可重建。
    }
    writeMetaMirror(meta);
    return ok;
  }

  async function updateMetaEntry(db, cacheKey, entry) {
    try {
      var got = await readMeta(db);
      got.meta.entries[cacheKey] = entry;
      // IDB 失败时镜像已尽量写入，调用方据此记 cache_meta，但不阻断字节缓存。
      return await writeMeta(db, got.meta);
    } catch (e) {
      try {
        var mirror = readMetaMirror();
        mirror.entries[cacheKey] = entry;
        writeMetaMirror(mirror);
        return true;
      } catch (e2) {
        return false;
      }
    }
  }

  async function touchMeta(db, cacheKey, at, rec) {
    return updateMetaEntry(db, cacheKey, {
      size: recordSize(rec),
      at: at,
      source: (rec && rec.source === "prefetch") ? "prefetch" : "play",
    });
  }

  /**
   * 首尾指纹。读取失败/超时会 reject，调用方按「记录不可用」处理。
   * 旧记录没有 head/tail 时只做可读性校验，向后兼容。
   */
  async function blobSig(blob) {
    var n = Math.min(SIG_BYTES, blob.size);
    if (n <= 0) return { head: "", tail: "" };
    var headBuf = await withTimeout(blob.slice(0, n).arrayBuffer(), SIG_TIMEOUT_MS, "读取缓存头");
    var head = bytesToHex(new Uint8Array(headBuf));
    if (blob.size <= n) return { head: head, tail: head };
    var tailBuf = await withTimeout(
      blob.slice(blob.size - n, blob.size).arrayBuffer(),
      SIG_TIMEOUT_MS,
      "读取缓存尾"
    );
    return { head: head, tail: bytesToHex(new Uint8Array(tailBuf)) };
  }

  /**
   * 校验一条缓存记录。新格式直接对内存字节校验；旧 Blob 只能证明
   * 「小切片可读」，全量可用性由 migrateLegacy 在真实游玩时验证。
   * 返回 { ok, kind, reason, size, data?/blob?, sig, expected }。
   */
  async function inspectRecord(rec) {
    var expected = {
      size: rec && Number.isFinite(Number(rec.size)) ? Number(rec.size) : 0,
      head: (rec && typeof rec.head === "string") ? rec.head : "",
      tail: (rec && typeof rec.tail === "string") ? rec.tail : "",
    };

    // 新格式：ArrayBuffer 随记录走，不需要二次物化。
    if (rec && isArrayBuffer(rec.data)) {
      var data = rec.data;
      var size = data.byteLength;
      if (size <= 0) {
        return { ok: false, kind: "data", reason: "invalid_record", size: 0, sig: null, expected: expected };
      }
      var sig = dataSig(data);
      if (expected.size > 0 && expected.size !== size) {
        return { ok: false, kind: "data", reason: "size_mismatch", size: size, sig: sig, expected: expected };
      }
      if (expected.head && expected.head !== sig.head) {
        return { ok: false, kind: "data", reason: "head_mismatch", size: size, sig: sig, expected: expected };
      }
      if (expected.tail && expected.tail !== sig.tail) {
        return { ok: false, kind: "data", reason: "tail_mismatch", size: size, sig: sig, expected: expected };
      }
      return { ok: true, kind: "data", reason: "", size: size, data: data, sig: sig, expected: expected };
    }

    // 旧格式：沿用原逻辑；small slice 可读不代表全量可读。
    if (!rec || !rec.blob || typeof rec.blob.size !== "number" || rec.blob.size <= 0) {
      return { ok: false, kind: "blob", reason: "invalid_record", size: 0, sig: null, expected: expected };
    }
    var actualSize = rec.blob.size;
    var sig2 = null;
    try {
      sig2 = await blobSig(rec.blob);
    } catch (err) {
      return { ok: false, kind: "blob", reason: "unreadable", size: actualSize, sig: null, expected: expected };
    }
    if (expected.size > 0 && expected.size !== actualSize) {
      return { ok: false, kind: "blob", reason: "size_mismatch", size: actualSize, sig: sig2, expected: expected };
    }
    if (expected.head && expected.head !== sig2.head) {
      return { ok: false, kind: "blob", reason: "head_mismatch", size: actualSize, sig: sig2, expected: expected };
    }
    if (expected.tail && expected.tail !== sig2.tail) {
      return { ok: false, kind: "blob", reason: "tail_mismatch", size: actualSize, sig: sig2, expected: expected };
    }
    return { ok: true, kind: "blob", reason: "", size: actualSize, blob: rec.blob, sig: sig2, expected: expected };
  }

  async function deleteCacheKey(db, cacheKey) {
    return deleteKeys(db, [cacheKey]);
  }

  /** 异步读取配额估算；失败/超时返回空对象，绝不阻塞缓存主流程。 */
  function storageEstimate() {
    return new Promise(function (resolve) {
      var nav = typeof navigator !== "undefined" ? navigator : null;
      if (!nav || !nav.storage || typeof nav.storage.estimate !== "function") {
        resolve({});
        return;
      }
      withTimeout(
        Promise.resolve().then(function () { return nav.storage.estimate(); }),
        1500,
        "storage.estimate"
      ).then(
        function (est) {
          var info = {};
          if (est && Number.isFinite(est.usage)) info.usage = est.usage;
          if (est && Number.isFinite(est.quota)) info.quota = est.quota;
          resolve(info);
        },
        function () { resolve({}); }
      );
    });
  }

  /** 写入失败的诊断异步补上 usage/quota；调用方不等待。 */
  function logWriteError(data) {
    storageEstimate().then(function (info) {
      diag("write_error", Object.assign({}, data, info));
    });
  }

  function idbOpen() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error("IndexedDB 不可用"));
        return;
      }
      var req;
      try {
        req = indexedDB.open(DB_NAME, 1); // 版本必须保持 1，回滚旧版才打得开
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error("打开 IndexedDB 失败")); };
      req.onblocked = function () { reject(new Error("IndexedDB 被其他页面占用")); };
    });
  }

  function idbRequest(req) {
    return new Promise(function (resolve, reject) {
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error("IndexedDB 请求失败")); };
    });
  }

  function idbTxDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error("IndexedDB 事务失败")); };
      tx.onabort = function () { reject(tx.error || new Error("IndexedDB 事务中止")); };
    });
  }

  function key(id, version) {
    return String(id) + "@" + String(version);
  }

  /**
   * 旧 Blob 记录迁移：先全量读原 Blob（必须在任何 put 之前），校验通过后
   * 原地写 data 记录。读不出/校验不符返回 null，由调用方删除 key 并重下。
   * 写失败仍返回内存数据，让本次游戏先启动；旧记录保留，下次再试。
   */
  async function migrateLegacy(db, cacheKey, rec, checked) {
    var started = Date.now();
    var buf = null;
    try {
      // 关键：读的是原 Blob，且发生在任何 put 之前；不要先 touch 再读。
      buf = await withTimeout(
        Promise.resolve().then(function () { return checked.blob.arrayBuffer(); }),
        MIGRATE_TIMEOUT_MS,
        "读取旧缓存"
      );
    } catch (err) {
      diag("cache_migrate", {
        expectedKey: cacheKey,
        result: "failed",
        reason: "unreadable",
        detail: String((err && err.message) || err).slice(0, 120),
        size: checked.size,
        elapsedMs: Date.now() - started,
      });
      return null;
    }

    var size = buf.byteLength;
    var sig = dataSig(buf);
    if (!size ||
        (checked.expected.size > 0 && checked.expected.size !== size) ||
        (checked.expected.head && checked.expected.head !== sig.head) ||
        (checked.expected.tail && checked.expected.tail !== sig.tail)) {
      diag("cache_migrate", {
        expectedKey: cacheKey,
        result: "failed",
        reason: "mismatch",
        size: size,
        expectedSize: checked.expected.size,
        head: sig.head,
        expectedHead: checked.expected.head,
        tail: sig.tail,
        expectedTail: checked.expected.tail,
        elapsedMs: Date.now() - started,
      });
      return null;
    }

    var at = Number(rec && rec.at) || 0;
    var gameId = (rec && rec.gameId) || String(cacheKey).split("@")[0];
    var source = (rec && rec.source === "prefetch") ? "prefetch" : "play";
    var next = { gameId: gameId, size: size, at: at, source: source, data: buf, head: sig.head, tail: sig.tail };
    try {
      var tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(next, cacheKey);
      await idbTxDone(tx);
      await updateMetaEntry(db, cacheKey, { size: size, at: at, source: source });
      diag("cache_migrate", {
        expectedKey: cacheKey,
        result: "ok",
        size: size,
        elapsedMs: Date.now() - started,
      });
      return { data: buf, size: size, at: at, format: "data", migrated: true };
    } catch (err) {
      // 写失败不阻塞本次游戏：数据已在内存里；旧记录保留，下次再试。
      diag("cache_migrate", {
        expectedKey: cacheKey,
        result: "failed",
        reason: "write_failed",
        detail: String((err && err.message) || err).slice(0, 120),
        size: size,
        elapsedMs: Date.now() - started,
      });
      return { data: buf, size: size, at: at, format: "data", migrated: false };
    }
  }

  /**
   * 读取缓存。touch=true（真实游玩）时：
   *  - 新格式 data 直接命中；
   *  - 旧 Blob 全量读一次，成功则迁移为 data，失败则删除 key 返回 null；
   *  - touch 只写小元数据，绝不重新 put 33MB 字节记录。
   * touch=false（预取/peek）时旧 Blob 存在即命中，不迁移、不删除。
   * onBad(reason, hadRecord) 只用于调用方提示，不参与缓存判定。
   */
  async function readInternal(db, cacheKey, touch, onBad) {
    var started = Date.now();
    var rec = null;
    try {
      var tx = db.transaction(STORE, "readonly");
      rec = await idbRequest(tx.objectStore(STORE).get(cacheKey));
    } catch (err) {
      diag("cache_read", { expectedKey: cacheKey, hit: false, error: String((err && err.message) || err) });
      if (onBad) { try { onBad("read_error", false); } catch (e) {} }
      return null;
    }

    var checked = await inspectRecord(rec);
    if (!checked.ok) {
      if (onBad) { try { onBad(checked.reason, !!rec); } catch (e) {} }
      // 坏记录先删掉，让 prepare() 当 miss 重新下载并覆盖，避免反复失败。
      diag("cache_bad", {
        expectedKey: cacheKey,
        reason: checked.reason,
        size: checked.size || recordSize(rec),
        expectedSize: checked.expected.size,
        expectedHead: checked.expected.head,
        head: checked.sig ? checked.sig.head : "",
        expectedTail: checked.expected.tail,
        tail: checked.sig ? checked.sig.tail : "",
        elapsedMs: Date.now() - started,
      });
      if (rec) await deleteCacheKey(db, cacheKey);
      diag("cache_read", { expectedKey: cacheKey, hit: false, reason: checked.reason, elapsedMs: Date.now() - started });
      return null;
    }

    var hit = null;
    if (checked.kind === "data") {
      hit = { data: checked.data, size: checked.size, at: Number(rec.at) || 0, format: "data" };
    } else if (touch) {
      // 真实游玩：旧 Blob 必须全量读一次确认可用，再决定迁移/删除。
      var migrated = await migrateLegacy(db, cacheKey, rec, checked);
      if (!migrated) {
        if (onBad) { try { onBad("legacy_unreadable", true); } catch (e) {} }
        diag("cache_bad", {
          expectedKey: cacheKey,
          reason: "legacy_unreadable",
          size: checked.size,
          expectedSize: checked.expected.size,
          head: checked.sig ? checked.sig.head : "",
          tail: checked.sig ? checked.sig.tail : "",
          elapsedMs: Date.now() - started,
        });
        await deleteCacheKey(db, cacheKey);
        diag("cache_read", {
          expectedKey: cacheKey,
          hit: false,
          reason: "legacy_unreadable",
          elapsedMs: Date.now() - started,
        });
        return null;
      }
      hit = migrated;
    } else {
      // 预取/peek：不付全量读成本；真实游玩时再迁移。
      hit = { data: null, size: checked.size, at: Number(rec.at) || 0, format: "blob", legacy: true };
    }

    // LRU 的 at 以元数据为准；元数据缺失时退回记录里的 at。
    var metaInfo = await readMeta(db);
    var metaEntry = metaInfo.meta.entries[cacheKey];
    if (metaEntry && Number.isFinite(metaEntry.at)) hit.at = metaEntry.at;
    if (metaInfo.changed) await writeMeta(db, metaInfo.meta);

    var touched = false;
    if (touch) {
      var now = Date.now();
      // 关键：只写小元数据，不 put 33MB 记录，也不重新 put Blob。
      touched = await touchMeta(db, cacheKey, now, rec);
      if (touched) hit.at = now;
    }

    diag("cache_read", {
      expectedKey: cacheKey,
      hit: true,
      size: hit.size,
      expectedSize: checked.expected.size,
      head: checked.sig ? checked.sig.head : "",
      at: hit.at,
      touched: touched,
      format: hit.format,
      migrated: !!hit.migrated,
      elapsedMs: Date.now() - started,
    });
    return hit;
  }

  /**
   * 统计只用小元数据，绝不逐条 get 数据记录（ArrayBuffer 化后那是 33MB×N）。
   * 元数据缺失的未知 key 才回退 get 一次并回填；META_KEY 不计入条目/字节。
   */
  async function statsInternal(db) {
    var keys = await idbRequest(
      db.transaction(STORE, "readonly").objectStore(STORE).getAllKeys()
    );
    var got = await readMeta(db);
    var meta = got.meta;
    var changed = got.changed;
    var rows = [];
    var total = 0;
    var actual = {};

    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k === META_KEY) continue;
      actual[k] = true;
      var e = meta.entries[k];
      if (!e || !Number.isFinite(Number(e.size))) {
        // 元数据缺失（旧客户端写入/元数据丢失）：只对未知 key 做一次 get。
        // 旧 Blob 的 get 很便宜；新 ArrayBuffer 记录通常不会走到这里。
        var rec = null;
        try {
          rec = await idbRequest(
            db.transaction(STORE, "readonly").objectStore(STORE).get(k)
          );
        } catch (err) {}
        e = {
          size: recordSize(rec),
          at: Number(rec && rec.at) || 0,
          source: (rec && rec.source === "prefetch") ? "prefetch" : "play",
        };
        meta.entries[k] = e;
        changed = true;
      }
      rows.push({ key: k, size: e.size, at: e.at });
      total += e.size;
    }

    // 清理已不存在记录的孤儿元数据。
    for (var ek in meta.entries) {
      if (!Object.prototype.hasOwnProperty.call(meta.entries, ek)) continue;
      if (!actual[ek]) { delete meta.entries[ek]; changed = true; }
    }

    if (changed) {
      try { await writeMeta(db, meta); } catch (e) {}
    }
    return { rows: rows, total: total };
  }

  async function deleteKeys(db, keys) {
    if (!keys.length) return false;
    try {
      var tx = db.transaction(STORE, "readwrite");
      var store = tx.objectStore(STORE);
      for (var i = 0; i < keys.length; i++) store.delete(keys[i]);
      await idbTxDone(tx);
      var got = await readMeta(db);
      var changed = false;
      for (var j = 0; j < keys.length; j++) {
        if (Object.prototype.hasOwnProperty.call(got.meta.entries, keys[j])) {
          delete got.meta.entries[keys[j]];
          changed = true;
        }
      }
      if (changed) await writeMeta(db, got.meta);
      return true;
    } catch (e) {
      return false;
    }
  }

  /** 真实游玩写入后的清理：同游戏旧版本先删，再按 at 淘汰到上限。 */
  async function pruneInternal(db, keepKey, keepGameId) {
    var before;
    try {
      before = await statsInternal(db);
    } catch (err) {
      diag("prune", { db: DB_NAME, error: String((err && err.message) || err), expectedKey: keepKey });
      return;
    }
    var deleted = [];
    var dropSet = {};
    var prefix = String(keepGameId) + "@";
    before.rows.forEach(function (row) {
      if (row.key !== keepKey && typeof row.key === "string" && row.key.indexOf(prefix) === 0) {
        deleted.push({ key: row.key, size: row.size, at: row.at, reason: "stale_version" });
        dropSet[row.key] = true;
      }
    });

    var rows = before.rows.filter(function (r) { return !dropSet[r.key]; });
    rows.sort(function (a, b) { return a.at - b.at; });
    var total = rows.reduce(function (sum, e) { return sum + e.size; }, 0);
    var count = rows.length;
    for (var i = 0; i < rows.length; i++) {
      if (count <= MAX_ENTRIES && total <= MAX_TOTAL) break;
      var e = rows[i];
      if (e.key === keepKey) continue;
      var reason = count > MAX_ENTRIES ? "max_entries" : "max_total";
      deleted.push({ key: e.key, size: e.size, at: e.at, reason: reason });
      dropSet[e.key] = true;
      total -= e.size;
      count--;
    }

    try {
      await deleteKeys(db, Object.keys(dropSet));
    } catch (err) {
      diag("prune", { db: DB_NAME, error: String((err && err.message) || err), expectedKey: keepKey, deleted: deleted });
      return;
    }
    diag("prune", {
      db: DB_NAME,
      before: before.rows.length,
      after: count,
      bytes: before.total,
      expectedKey: keepKey,
      deleted: deleted,
    });
  }

  async function writeInternal(db, cacheKey, gameId, data, opts) {
    opts = opts || {};
    var prefetch = opts.prefetch === true;
    var size = data && data.byteLength;
    if (!size) throw new Error("ROM 为空");
    // 指纹只是首尾各 32 字节；算不出来不影响写入，命中时退化为可读性校验。
    var sig = null;
    try { sig = dataSig(data); } catch (e) {}

    var at = prefetch ? 0 : Date.now();
    var tx = db.transaction(STORE, "readwrite");
    var record = {
      gameId: gameId,
      size: size,
      // 预取记录 at=0：一旦容量吃紧，优先淘汰没真正玩过的预取内容。
      at: at,
      source: prefetch ? "prefetch" : "play",
      data: data,
    };
    if (sig) {
      record.head = sig.head;
      record.tail = sig.tail;
    }
    tx.objectStore(STORE).put(record, cacheKey);
    await idbTxDone(tx);

    var metaOk = false;
    try {
      metaOk = await updateMetaEntry(db, cacheKey, { size: size, at: at, source: record.source });
    } catch (e) {}
    if (!metaOk) {
      // 元数据失败不影响字节缓存；stats 会兜底重建。
      diag("cache_meta", {
        expectedKey: cacheKey,
        result: "failed",
        reason: "write_failed",
      });
    }

    if (!prefetch && opts.prune !== false) await pruneInternal(db, cacheKey, gameId);
    return sig;
  }

  /** 公开 stats：只返回数量/字节数，不暴露 Blob。 */
  async function stats() {
    var db = null;
    try {
      db = await withTimeout(idbOpen(), 4000, "IndexedDB");
      var s = await statsInternal(db);
      return { entries: s.rows.length, bytes: s.total };
    } catch (err) {
      diag("db_stats", { db: DB_NAME, error: String((err && err.message) || err) });
      return null;
    } finally {
      try { if (db) db.close(); } catch (e) {}
    }
  }

  async function read(cacheKey, opts) {
    var db = null;
    try {
      db = await withTimeout(idbOpen(), 4000, "IndexedDB");
      return await readInternal(db, cacheKey, !!(opts && opts.touch));
    } catch (err) {
      return null;
    } finally {
      try { if (db) db.close(); } catch (e) {}
    }
  }

  function peek(cacheKey) {
    return read(cacheKey, { touch: false });
  }

  /**
   * 把流式 chunk 拼成连续 ArrayBuffer。已知解码后大小且与实际一致时
   * 预分配精确 buffer，减少“chunks + 拼接副本”的峰值；否则按实际长度。
   */
  function concatChunks(chunks, loaded, expected) {
    if (!loaded) throw new Error("ROM 为空");
    var exact = (expected > 0 && expected === loaded);
    var out = new Uint8Array(exact ? expected : loaded);
    var off = 0;
    for (var i = 0; i < chunks.length; i++) {
      out.set(chunks[i], off);
      off += chunks[i].length;
    }
    return out.buffer;
  }

  /**
   * 流式下载 ROM，返回连续 ArrayBuffer。gzip 时 Content-Length 是压缩长度、
   * body 是解压后字节，进度与上限优先用 X-Retro-Rom-Size（原始大小）。
   */
  async function fetchRomData(url, opts) {
    opts = opts || {};
    // 预取传 32MB，真实游玩走默认 64MB；header 与流式检查必须同一上限。
    var maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_FILE;
    var res = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      signal: opts.signal,
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    var wireLength = Number(res.headers.get("content-length")) || 0;
    var decodedLength = Number(res.headers.get("x-retro-rom-size")) || 0;
    diag("rom_fetch", { wireBytes: wireLength, decodedBytes: decodedLength });
    var limitLength = decodedLength || wireLength;
    if (limitLength > maxBytes) return { oversize: true, size: limitLength };

    if (!res.body || typeof res.body.getReader !== "function") {
      var whole = await res.arrayBuffer(); // 不再产生 Blob
      if (whole.byteLength > maxBytes) return { oversize: true, size: whole.byteLength };
      if (!whole.byteLength) throw new Error("ROM 为空");
      return {
        data: whole,
        size: whole.byteLength,
        expectedSize: decodedLength,
        // fetch 会自动解压 Content-Encoding: gzip；解压后字节应与
        // X-Retro-Rom-Size 一致。不一致说明拿到的不是可直接播放的字节，
        // 本次仍可尝试启动，但绝不能写进缓存，否则下次进入必坏。
        decodedMismatch: decodedLength > 0 && whole.byteLength !== decodedLength,
      };
    }

    var reader = res.body.getReader();
    var chunks = [];
    var loaded = 0;
    var displayTotal = decodedLength || wireLength;
    // 第三个参数表示 displayTotal 是否为可信的原始大小。缺失
    // X-Retro-Rom-Size 时 displayTotal 可能只是压缩长度，不能拿来算百分比；
    // header 与解压后字节冲突时同样降级，避免进度提前到 100%。
    var isDecoded = decodedLength > 0;
    for (;;) {
      var step = await reader.read();
      if (step.done) break;
      if (step.value && step.value.length) {
        chunks.push(step.value);
        loaded += step.value.length;
      }
      if (loaded > maxBytes) {
        try { await reader.cancel(); } catch (e) {}
        return { oversize: true, size: loaded };
      }
      if (isDecoded && loaded > displayTotal) {
        displayTotal = 0;
        isDecoded = false;
      }
      if (opts.onProgress) opts.onProgress(loaded, displayTotal, isDecoded);
    }
    var data = concatChunks(chunks, loaded, decodedLength);
    chunks.length = 0; // 尽快释放引用，降低峰值
    return {
      data: data,
      size: loaded,
      expectedSize: decodedLength,
      // 同上：解码后大小必须与 X-Retro-Rom-Size 对得上才允许入缓存。
      decodedMismatch: decodedLength > 0 && loaded !== decodedLength,
    };
  }

  /**
   * 真实游玩入口：缓存优先，未命中则下载并写入。
   * 失败向上抛给调用方回退直连；AbortError 返回 null（预取复用时不报错）。
   */
  async function prepare(game, version, url, opts) {
    opts = opts || {};
    var cacheKey = key(game.id, version);
    var db = null;
    if (opts.onStatus) opts.onStatus("正在检查 ROM 缓存…");
    try {
      db = await withTimeout(idbOpen(), 4000, "IndexedDB");
    } catch (err) {
      diag("db_stats", { db: DB_NAME, error: String((err && err.message) || err), source: "open" });
    }

    // 坏记录/空库都只影响提示文案，不影响下面的重新下载。
    var badReason = "";
    var badHadRecord = false;
    if (db && !opts.skipRead) {
      try {
        var hit = await readInternal(db, cacheKey, true, function (reason, hadRecord) {
          badReason = reason || "invalid_record";
          badHadRecord = !!hadRecord;
        });
        if (hit && isArrayBuffer(hit.data)) {
          // 命中路径不经过下面的 finally（那段只包住下载/写入），手动关闭。
          try { db.close(); } catch (e) {}
          if (opts.onStatus) opts.onStatus("已从本地缓存读取 ROM，正在启动模拟器…");
          return { data: hit.data, size: hit.size, hit: true, migrated: !!hit.migrated };
        }
        // 防御：正常不会走到这里；旧格式在 touch=true 时要么迁移成功，要么返回 null。
      } catch (err) {
        console.warn("[rom-cache] 读取缓存失败", err);
      }
    }

    // skipRead 保留给「已知记录不可用」的调用方/测试；此时不重复提示缓存失效。
    if (opts.onStatus && !opts.skipRead) {
      if (badHadRecord) {
        opts.onStatus("本地缓存已失效，正在重新下载 ROM…");
      } else if (badReason && everCached()) {
        opts.onStatus("本地缓存已被系统清理，正在重新下载 ROM…");
      } else if (badReason) {
        opts.onStatus("正在下载 ROM…");
      } else {
        // db 打不开但 localStorage 记得缓存过：避免误称「首次」。
        opts.onStatus(everCached() ? "本地缓存不可用，正在重新下载 ROM…" : "正在下载 ROM…");
      }
    }

    try {
      var got = await fetchRomData(url, {
        signal: opts.signal,
        onProgress: function (loaded, total, isDecoded) {
          if (opts.onProgress) opts.onProgress(loaded, total, isDecoded);
        },
      });
      // 下载完成埋点：日志停在 cache_read 之后时，用它区分「下载没完成」
      // 与「下载完成但 EJS 阶段挂掉」。decodedBytes 只记数字。
      diag("rom_download", {
        size: got.size || 0,
        decodedBytes: got.expectedSize || got.size || 0,
      });
      if (got.oversize) {
        diag("cache_skip", { expectedKey: cacheKey, size: got.size, reason: "oversize" });
        if (opts.onStatus) opts.onStatus("ROM 较大，本次不缓存，正在启动模拟器…");
        return { oversize: true };
      }
      if (got.decodedMismatch) {
        // 传输层解码结果与 X-Retro-Rom-Size 不符：可能是旧服务端/中继未按
        // 预期解码，或 ROM 在传输中被替换。先保证本次能玩，不写缓存。
        diag("cache_skip", {
          expectedKey: cacheKey,
          size: got.size,
          expectedSize: got.expectedSize,
          reason: "size_mismatch",
        });
        if (opts.onStatus) opts.onStatus("ROM 大小校验异常，本次不缓存，正在启动模拟器…");
        return { data: got.data, size: got.size };
      }
      var written = false;
      if (db) {
        try {
          var sig = await writeInternal(db, cacheKey, game.id, got.data, {});
          written = true;
          markCached();
          diag("cache_write", {
            expectedKey: cacheKey,
            size: got.data.byteLength,
            expectedSize: got.expectedSize || 0,
            head: sig ? sig.head : "",
            hit: false,
          });
        } catch (err) {
          logWriteError({
            expectedKey: cacheKey,
            size: got.data.byteLength,
            error: String((err && err.message) || err),
            source: "rom_cache_write",
          });
          console.warn("[rom-cache] 写入缓存失败（不影响本次游戏）", err);
        }
      }
      if (opts.onStatus) {
        opts.onStatus(written ? "ROM 已缓存，正在启动模拟器…" : "ROM 下载完成，正在启动模拟器…");
      }
      return { data: got.data, size: got.size };
    } catch (err) {
      if (err && err.name === "AbortError") return null;
      throw err;
    } finally {
      try { if (db) db.close(); } catch (e) {}
    }
  }

  // ---------------------------------------------------------------- 预取

  var prefetchStarted = false;
  var prefetchRunning = false;
  var prefetchController = null;
  var prefetchTimer = null;

  function validId(id) {
    return typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
  }

  function toMs(v) {
    if (typeof v === "string") {
      var parsed = Date.parse(v);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    var n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  /**
   * 分桶候选（阶段三）。
   *
   *  - 桶 A：recent 按 at 降序取前 6；
   *  - 桶 B：recent 中 plays>0 按 plays 降序、at 降序取前 6；
   *  - A 优先、B 补充去重得到 base，超过 10 个时按分数保留；
   *  - 收藏保底 1 个（收藏总数 ≥4 时 2 个），不足 10 个再按分数补足；
   *  - 分数：min(plays,20)/20*4 + 30 天线性新鲜度*6；
   *    仅收藏条目：0.5 + 7 天内 +1.0。
   *
   * 返回 { ids, reasons, details }；details 供诊断记录 score/plays/at/favorite。
   * 兼容旧调用：pickCandidates(recent, favorites, excludeIds, now)。
   */
  function pickCandidates(recentOrOpts, favoritesArg, excludeIdsArg, nowArg) {
    var opts = recentOrOpts && !Array.isArray(recentOrOpts) && typeof recentOrOpts === "object"
      ? recentOrOpts
      : { recent: recentOrOpts, favorites: favoritesArg, excludeIds: excludeIdsArg, now: nowArg };
    var exclude = {};
    (opts.excludeIds || []).forEach(function (id) { exclude[String(id)] = true; });
    var now = Number.isFinite(opts.now) ? opts.now : Date.now();

    var recentById = {};
    var recentList = [];
    (Array.isArray(opts.recent) ? opts.recent : []).forEach(function (r) {
      if (!r || !validId(r.id) || exclude[r.id] || recentById[r.id]) return;
      var plays = Math.floor(Number(r.plays));
      if (!Number.isFinite(plays) || plays < 0) plays = 0;
      if (plays > 1000000) plays = 1000000;
      var at = Number(r.at);
      if (!Number.isFinite(at) || at < 0) at = 0;
      var item = { id: r.id, at: at, plays: plays };
      recentById[r.id] = item;
      recentList.push(item);
    });

    var favById = {};
    var favList = [];
    (Array.isArray(opts.favorites) ? opts.favorites : []).forEach(function (f) {
      if (!f || !validId(f.id) || exclude[f.id] || favById[f.id]) return;
      var item = { id: f.id, addedAt: toMs(f.addedAt) };
      favById[f.id] = item;
      favList.push(item);
    });

    function scoreOf(id) {
      var r = recentById[id];
      if (r) {
        var recency = Math.max(0, Math.min(1, 1 - Math.max(0, now - r.at) / (RECENCY_DAYS * DAY_MS)));
        return Math.min(r.plays, PLAYS_CAP) / PLAYS_CAP * 4 + recency * 6;
      }
      var f = favById[id];
      if (f) {
        var age = now - f.addedAt;
        return 0.5 + (age >= 0 && age <= 7 * DAY_MS ? 1.0 : 0);
      }
      return 0;
    }

    function atOf(id) {
      if (recentById[id]) return recentById[id].at;
      if (favById[id]) return favById[id].addedAt;
      return 0;
    }

    function cmpScore(a, b) {
      var sa = scoreOf(a);
      var sb = scoreOf(b);
      if (sb !== sa) return sb - sa;
      var aa = atOf(a);
      var ab = atOf(b);
      if (ab !== aa) return ab - aa;
      return a < b ? -1 : (a > b ? 1 : 0);
    }

    var bucketA = recentList.slice().sort(function (a, b) {
      return b.at - a.at || b.plays - a.plays || (a.id < b.id ? -1 : 1);
    }).slice(0, BUCKET_SIZE);
    var bucketB = recentList.filter(function (x) { return x.plays > 0; }).sort(function (a, b) {
      return b.plays - a.plays || b.at - a.at || (a.id < b.id ? -1 : 1);
    }).slice(0, BUCKET_SIZE);

    var base = [];
    var baseSeen = {};
    function addBase(id, reason) {
      if (baseSeen[id]) return;
      baseSeen[id] = true;
      base.push({ id: id, reason: reason });
    }
    bucketA.forEach(function (x) { addBase(x.id, "recent"); });
    bucketB.forEach(function (x) { addBase(x.id, "plays"); });

    // A+B 最多 12 个，超过 10 个时保留分数最高的，仍维持 A 优先顺序。
    if (base.length > PREFETCH_MAX) {
      var keep = {};
      base.slice().sort(function (a, b) { return cmpScore(a.id, b.id); })
        .slice(0, PREFETCH_MAX)
        .forEach(function (x) { keep[x.id] = true; });
      base = base.filter(function (x) { return keep[x.id]; });
    }

    var selected = base.slice();
    var selectedSeen = {};
    selected.forEach(function (x) { selectedSeen[x.id] = true; });

    function favCount() {
      var n = 0;
      selected.forEach(function (x) { if (favById[x.id]) n++; });
      return n;
    }

    // 收藏保底：当前选中不足名额时，优先替换分数最低的非收藏条目。
    var favSlots = favList.length >= 4 ? FAV_SLOTS_WHEN_MANY : (favList.length ? FAV_SLOTS : 0);
    var need = Math.max(0, favSlots - favCount());
    var favCandidates = favList.filter(function (f) { return !selectedSeen[f.id]; })
      .sort(function (a, b) { return cmpScore(a.id, b.id); });
    for (var fi = 0; fi < favCandidates.length && need > 0; fi++) {
      var fav = favCandidates[fi];
      if (selected.length < PREFETCH_MAX) {
        selected.push({ id: fav.id, reason: "favorite" });
        selectedSeen[fav.id] = true;
        need--;
        continue;
      }
      var victim = -1;
      var victimScore = Infinity;
      for (var si = 0; si < selected.length; si++) {
        var sid = selected[si].id;
        if (favById[sid]) continue;
        var score = scoreOf(sid);
        if (score < victimScore) {
          victimScore = score;
          victim = si;
        }
      }
      if (victim < 0) break;
      delete selectedSeen[selected[victim].id];
      selected[victim] = { id: fav.id, reason: "favorite" };
      selectedSeen[fav.id] = true;
      need--;
    }

    // 补足到 10：剩余 recent + favorites 按分数、at、id 排序。
    var pool = [];
    recentList.forEach(function (r) {
      if (!selectedSeen[r.id]) pool.push(r.id);
    });
    favList.forEach(function (f) {
      if (!selectedSeen[f.id]) pool.push(f.id);
    });
    pool.sort(cmpScore);
    for (var pi = 0; pi < pool.length && selected.length < PREFETCH_MAX; pi++) {
      selected.push({ id: pool[pi], reason: "fill" });
      selectedSeen[pool[pi]] = true;
    }

    var details = selected.map(function (x) {
      var r = recentById[x.id] || null;
      var f = favById[x.id] || null;
      return {
        id: x.id,
        reason: x.reason,
        score: Math.round(scoreOf(x.id) * 100) / 100,
        plays: r ? r.plays : 0,
        at: r ? r.at : (f ? f.addedAt : 0),
        favorite: !!f,
      };
    });
    var reasons = {};
    details.forEach(function (d) { reasons[d.id] = d.reason; });
    return { ids: details.map(function (d) { return d.id; }), reasons: reasons, details: details };
  }

  async function loadRecent() {
    var recent = [];
    if (window.RT_PREFS) {
      try {
        await withTimeout(window.RT_PREFS.ready, 2000, "prefs");
      } catch (e) {}
      try {
        recent = window.RT_PREFS.get("recentGames") || [];
      } catch (e) {}
    }
    if (!Array.isArray(recent) || !recent.length) {
      try {
        var raw = localStorage.getItem(RECENT_KEY);
        recent = raw ? JSON.parse(raw) : [];
      } catch (e) {
        recent = [];
      }
    }
    return Array.isArray(recent) ? recent : [];
  }

  async function loadFavorites(apiBase, signal) {
    try {
      var res = await fetch(apiBase + "/api/favorites", {
        credentials: "same-origin",
        cache: "no-store",
        signal: signal,
      });
      if (!res.ok) return [];
      var body = await res.json();
      return Array.isArray(body) ? body : (body && Array.isArray(body.favorites) ? body.favorites : []);
    } catch (e) {
      return [];
    }
  }

  async function loadVersions(apiBase, ids, signal) {
    try {
      var res = await fetch(
        apiBase + "/api/games/rom-versions?ids=" + encodeURIComponent(ids.join(",")),
        { credentials: "same-origin", cache: "no-store", signal: signal }
      );
      if (!res.ok) return null;
      var body = await res.json();
      return body && Array.isArray(body.items) ? body.items : null;
    } catch (e) {
      return null;
    }
  }

  async function runPrefetch(reason, apiBase, excludeIds) {
    if (prefetchRunning) return;
    // 定时器等待期间页面可能已切到后台；后台不预取，避免和前台活动抢带宽。
    if (typeof document !== "undefined" && document.visibilityState &&
        document.visibilityState !== "visible") {
      diag("prefetch_skip", { source: reason, reason: "hidden" });
      return;
    }
    // 定时器等待期间用户可能刚关掉开关/切到流量网络，启动前再判定一次。
    if (!prefetchEnabled()) {
      diag("prefetch_skip", { source: reason, reason: "disabled" });
      return;
    }
    var netNow = networkAllowed();
    if (!netNow.ok) {
      diag("prefetch_skip", { source: reason, reason: netNow.reason });
      return;
    }
    prefetchRunning = true;
    var started = Date.now();
    var signal = prefetchController ? prefetchController.signal : undefined;
    var stats0 = { candidates: 0, hits: 0, skipped: 0, bytes: 0 };
    var db = null;
    try {
      var recent = await loadRecent();
      if (signal && signal.aborted) return;
      var favorites = await loadFavorites(apiBase, signal);
      var picked = pickCandidates({ recent: recent, favorites: favorites, excludeIds: excludeIds, now: Date.now() });
      var picks = picked.details;
      stats0.candidates = picks.length;
      diag("prefetch_start", { source: reason, count: picks.length });

      if (!picks.length) {
        diag("prefetch_done", { source: reason, candidates: 0, skipped: 0, bytes: 0, elapsedMs: Date.now() - started });
        return;
      }

      var items = await loadVersions(apiBase, picks.map(function (p) { return p.id; }), signal);
      if (!items || (signal && signal.aborted)) return;
      var meta = {};
      items.forEach(function (it) {
        if (it && it.id && it.romVersion) meta[it.id] = it;
      });

      try {
        db = await withTimeout(idbOpen(), 4000, "IndexedDB");
      } catch (err) {
        diag("db_stats", { db: DB_NAME, error: String((err && err.message) || err), source: "prefetch_open" });
        return;
      }
      var current;
      try {
        current = await statsInternal(db);
      } catch (err) {
        return;
      }
      var known = {};
      current.rows.forEach(function (row) { known[row.key] = row; });
      var entryCount = current.rows.length;
      var cacheBytes = current.total;
      var sessionBytes = 0;

      for (var i = 0; i < picks.length; i++) {
        if (signal && signal.aborted) break;
        var pick = picks[i];
        var item = meta[pick.id];
        if (!item) { stats0.skipped++; continue; }
        var size = Number(item.size) || 0;
        diag("prefetch_candidate", {
          gameId: pick.id,
          reason: pick.reason,
          score: pick.score,
          plays: pick.plays,
          at: pick.at,
          favorite: pick.favorite,
          size: size,
          romVersion: item.romVersion,
        });
        if (!size || size > PREFETCH_MAX_FILE) {
          stats0.skipped++;
          diag("prefetch_skip", { gameId: pick.id, reason: "oversize", size: size });
          continue;
        }
        if (sessionBytes + size > PREFETCH_TOTAL_BUDGET) {
          stats0.skipped++;
          diag("prefetch_skip", { gameId: pick.id, reason: "budget", size: size });
          continue;
        }
        var cacheKey = key(pick.id, item.romVersion);
        // 命中只看 key/元数据，不 get 整条 33MB 记录；坏记录留给真实游玩修复。
        var existing = known[cacheKey];
        if (existing) {
          stats0.hits++;
          diag("cache_hit", {
            gameId: pick.id,
            expectedKey: cacheKey,
            size: existing.size,
            touched: false,
          });
          continue;
        }
        // 预取不淘汰真实记录：容量不足就跳过，而不是 prune。
        if (entryCount >= MAX_ENTRIES || cacheBytes + size > MAX_TOTAL) {
          stats0.skipped++;
          diag("prefetch_skip", { gameId: pick.id, reason: "cache_full", size: size });
          continue;
        }
        var romUrl = apiBase + "/api/games/" + encodeURIComponent(pick.id) +
          "/rom?v=" + encodeURIComponent(pick.id + "-" + item.romVersion);
        try {
          var got = await fetchRomData(romUrl, { signal: signal, maxBytes: PREFETCH_MAX_FILE });
          if (signal && signal.aborted) break;
          if (got.oversize) {
            stats0.skipped++;
            diag("prefetch_skip", { gameId: pick.id, reason: "oversize", size: got.size });
            continue;
          }
          if (got.decodedMismatch) {
            // 与真实游玩一致：解压后大小对不上就不入缓存，避免预取把坏字节写进去。
            stats0.skipped++;
            diag("prefetch_skip", {
              gameId: pick.id,
              reason: "size_mismatch",
              size: got.size,
              expectedSize: got.expectedSize,
            });
            continue;
          }
          // 接口 size 与实际解压后大小不一致时，以实际字节为准再卡一次 32MB。
          if (got.data.byteLength > PREFETCH_MAX_FILE) {
            stats0.skipped++;
            diag("prefetch_skip", { gameId: pick.id, reason: "oversize", size: got.data.byteLength });
            continue;
          }
          if (sessionBytes + got.data.byteLength > PREFETCH_TOTAL_BUDGET) {
            stats0.skipped++;
            diag("prefetch_skip", { gameId: pick.id, reason: "budget", size: got.data.byteLength });
            continue;
          }
          await writeInternal(db, cacheKey, pick.id, got.data, { prefetch: true, prune: false });
          known[cacheKey] = { key: cacheKey, size: got.data.byteLength, at: 0 };
          entryCount++;
          cacheBytes += got.data.byteLength;
          sessionBytes += got.data.byteLength;
          stats0.bytes += got.data.byteLength;
          // 实际字节比接口 size 大导致超限：删掉刚写入的预取项，不碰真实记录。
          if (entryCount > MAX_ENTRIES || cacheBytes > MAX_TOTAL) {
            try { await deleteKeys(db, [cacheKey]); } catch (e) {}
            delete known[cacheKey];
            entryCount--;
            cacheBytes -= got.data.byteLength;
            sessionBytes -= got.data.byteLength;
            stats0.bytes -= got.data.byteLength;
            stats0.skipped++;
            diag("prefetch_skip", { gameId: pick.id, reason: "cache_full", size: got.data.byteLength });
          }
        } catch (err) {
          if (err && err.name === "AbortError") break;
          stats0.skipped++;
          diag("prefetch_skip", {
            gameId: pick.id,
            reason: "download_error",
            error: String((err && err.message) || err),
          });
        }
      }
    } catch (err) {
      diag("prefetch_skip", { source: reason, reason: "fatal", error: String((err && err.message) || err) });
    } finally {
      try { if (db) db.close(); } catch (e) {}
      prefetchRunning = false;
      diag("prefetch_done", {
        source: reason,
        candidates: stats0.candidates,
        hit: stats0.hits,
        skipped: stats0.skipped,
        bytes: stats0.bytes,
        elapsedMs: Date.now() - started,
      });
    }
  }

  /**
   * 启动一次预取（同一页面只启动一次）。delay 默认首页 5s、游戏页 10s。
   * 返回 Promise 仅用于测试/收尾；页面流程不依赖它。
   */
  function startPrefetch(opts) {
    opts = opts || {};
    if (prefetchStarted) return Promise.resolve();
    if (typeof document !== "undefined" && document.visibilityState &&
        document.visibilityState !== "visible") return Promise.resolve();
    if (!prefetchEnabled()) {
      diag("prefetch_skip", { source: opts.reason || "home", reason: "disabled" });
      return Promise.resolve();
    }
    var net = networkAllowed();
    if (!net.ok) {
      diag("prefetch_skip", { source: opts.reason || "home", reason: net.reason });
      return Promise.resolve();
    }
    prefetchStarted = true;
    prefetchController = typeof AbortController !== "undefined" ? new AbortController() : null;
    var reason = opts.reason === "play" ? "play" : "home";
    var delay = Number.isFinite(opts.delayMs)
      ? opts.delayMs
      : (reason === "play" ? PREFETCH_PLAY_DELAY_MS : PREFETCH_HOME_DELAY_MS);
    return new Promise(function (resolve) {
      prefetchTimer = setTimeout(function () {
        prefetchTimer = null;
        runPrefetch(reason, opts.apiBase || "", opts.excludeIds || [])
          .then(resolve, function () { resolve(); });
      }, delay);
    });
  }

  function stopPrefetch() {
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
    if (prefetchController) {
      try { prefetchController.abort(); } catch (e) {}
      prefetchController = null;
    }
    prefetchRunning = false;
    // 允许用户关闭后重新开启时在本页再次启动预取；pagehide 时复位也无副作用。
    prefetchStarted = false;
  }

  // 页面隐藏/关闭立即中断；不报错、不 toast。
  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", stopPrefetch);
    window.addEventListener("beforeunload", stopPrefetch);
  }

  window.RT_ROM_CACHE = {
    enabled: enabled,
    MAX_FILE: MAX_FILE,
    PREFETCH_MAX_FILE: PREFETCH_MAX_FILE,
    PREFETCH_TOTAL_BUDGET: PREFETCH_TOTAL_BUDGET,
    key: key,
    read: read,
    peek: peek,
    stats: stats,
    prepare: prepare,
    startPrefetch: startPrefetch,
    stopPrefetch: stopPrefetch,
    // 供 Phase 3 分桶排序复用/测试
    _pickCandidates: pickCandidates,
    // 测试钩子：_fetchBlob 为历史名称兼容，实际实现已改为 ArrayBuffer
    _fetchBlob: fetchRomData,
    _fetchRomData: fetchRomData,
    _statsInternal: statsInternal,
    _readInternal: readInternal,
    _META_KEY: META_KEY,
  };
})();
