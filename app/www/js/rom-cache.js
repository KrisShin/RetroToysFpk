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
  // 命中校验只读首尾各 32 字节：Android WebView 里 IndexedDB 记录可能
  // 「size > 0 但 Blob 数据已读不出来」，EJS fetch(blob:) 会直接报
  // Network Error。首尾指纹能发现不可读/截断/内容不符，开销可忽略。
  var SIG_BYTES = 32;
  var SIG_TIMEOUT_MS = 2000;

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
   * 校验一条缓存记录是否可安全交给 EJS：
   *  - blob 存在且非空；
   *  - 元数据 size 与 blob.size 一致；
   *  - 首尾字节真的读得出来（WebView 里 IDB Blob 失联会在这里暴露）；
   *  - 若写入时存了指纹，首尾必须完全一致。
   * 返回 { ok, reason, sig, expected }。
   */
  async function inspectRecord(rec) {
    var expected = {
      size: rec && Number.isFinite(Number(rec.size)) ? Number(rec.size) : 0,
      head: (rec && typeof rec.head === "string") ? rec.head : "",
      tail: (rec && typeof rec.tail === "string") ? rec.tail : "",
    };
    if (!rec || !rec.blob || typeof rec.blob.size !== "number" || rec.blob.size <= 0) {
      return { ok: false, reason: "invalid_record", sig: null, expected: expected };
    }
    var actualSize = rec.blob.size;
    var sig = null;
    try {
      sig = await blobSig(rec.blob);
    } catch (err) {
      return { ok: false, reason: "unreadable", sig: null, expected: expected };
    }
    if (expected.size > 0 && expected.size !== actualSize) {
      return { ok: false, reason: "size_mismatch", sig: sig, expected: expected };
    }
    if (expected.head && expected.head !== sig.head) {
      return { ok: false, reason: "head_mismatch", sig: sig, expected: expected };
    }
    if (expected.tail && expected.tail !== sig.tail) {
      return { ok: false, reason: "tail_mismatch", sig: sig, expected: expected };
    }
    return { ok: true, reason: "", sig: sig, expected: expected };
  }

  async function deleteCacheKey(db, cacheKey) {
    try {
      var tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(cacheKey);
      await idbTxDone(tx);
      return true;
    } catch (e) {
      return false;
    }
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
   * 读取缓存。touch=true 时刷新 at（真实游玩）；异常/无效记录返回 null。
   * onBad(reason, hadRecord) 只用于调用方提示「缓存失效/被清理」，
   * 不参与缓存判定。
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
      // 坏记录（典型：IDB 里 size 还在、Blob 已读不出来）先删掉，
      // 让 prepare() 当 miss 重新下载并覆盖，避免第二次进入必现网络错误。
      diag("cache_bad", {
        expectedKey: cacheKey,
        reason: checked.reason,
        size: rec && rec.blob && Number(rec.blob.size) || 0,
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
    var touched = false;
    if (touch) {
      try {
        var wtx = db.transaction(STORE, "readwrite");
        var store = wtx.objectStore(STORE);
        var req = store.get(cacheKey);
        req.onsuccess = function () {
          var cur = req.result;
          if (cur && cur.blob && cur.blob.size > 0) {
            var next = Object.assign({}, cur, { at: Date.now() });
            // 旧记录没有指纹时顺手补上，后续命中就能发现截断/内容不符。
            if (checked.sig && cur.blob.size === rec.blob.size) {
              if (!next.head) next.head = checked.sig.head;
              if (!next.tail) next.tail = checked.sig.tail;
            }
            try { store.put(next, cacheKey); } catch (e) {}
          }
        };
        await idbTxDone(wtx);
        touched = true;
      } catch (err) {
        logWriteError({ expectedKey: cacheKey, error: String((err && err.message) || err), source: "touch" });
      }
    }
    diag("cache_read", {
      expectedKey: cacheKey,
      hit: true,
      size: rec.blob.size,
      expectedSize: checked.expected.size,
      head: checked.sig ? checked.sig.head : "",
      at: Number(rec.at) || 0,
      touched: touched,
      elapsedMs: Date.now() - started,
    });
    return rec;
  }

  /** 逐 key 读取元数据，绝不 getAll()（避免一次性把 Blob 拉进内存）。 */
  async function statsInternal(db) {
    var keys = await idbRequest(
      db.transaction(STORE, "readonly").objectStore(STORE).getAllKeys()
    );
    var rows = [];
    var total = 0;
    for (var i = 0; i < keys.length; i++) {
      var rec = null;
      try {
        rec = await idbRequest(
          db.transaction(STORE, "readonly").objectStore(STORE).get(keys[i])
        );
      } catch (e) {}
      var size = Number(rec && rec.size) || Number(rec && rec.blob && rec.blob.size) || 0;
      rows.push({ key: keys[i], size: size, at: Number(rec && rec.at) || 0 });
      total += size;
    }
    return { rows: rows, total: total };
  }

  async function deleteKeys(db, keys) {
    if (!keys.length) return;
    var tx = db.transaction(STORE, "readwrite");
    var store = tx.objectStore(STORE);
    for (var i = 0; i < keys.length; i++) store.delete(keys[i]);
    await idbTxDone(tx);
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

  async function writeInternal(db, cacheKey, gameId, blob, opts) {
    opts = opts || {};
    var prefetch = opts.prefetch === true;
    // 指纹只是首尾各 32 字节；算不出来不影响写入，命中时退化为可读性校验。
    var sig = null;
    try { sig = await blobSig(blob); } catch (e) {}
    var tx = db.transaction(STORE, "readwrite");
    var record = {
      gameId: gameId,
      size: blob.size,
      // 预取记录 at=0：一旦容量吃紧，优先淘汰没真正玩过的预取内容。
      at: prefetch ? 0 : Date.now(),
      source: prefetch ? "prefetch" : "play",
      blob: blob,
    };
    if (sig) {
      record.head = sig.head;
      record.tail = sig.tail;
    }
    tx.objectStore(STORE).put(record, cacheKey);
    await idbTxDone(tx);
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
   * 流式下载 ROM。gzip 时 Content-Length 是压缩长度、body 是解压后字节，
   * 进度与上限优先用 X-Retro-Rom-Size（原始大小）。
   */
  async function fetchBlob(url, opts) {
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
      var whole = await res.blob();
      if (whole.size > maxBytes) return { oversize: true, size: whole.size };
      if (!whole.size) throw new Error("ROM 为空");
      return {
        blob: whole,
        size: whole.size,
        expectedSize: decodedLength,
        // fetch 会自动解压 Content-Encoding: gzip；解压后字节应与
        // X-Retro-Rom-Size 一致。不一致说明拿到的不是可直接播放的字节，
        // 本次仍可尝试启动，但绝不能写进缓存，否则下次进入必坏。
        decodedMismatch: decodedLength > 0 && whole.size !== decodedLength,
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
    if (!loaded) throw new Error("ROM 为空");
    return {
      blob: new Blob(chunks),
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
        if (hit) {
          // 命中路径不经过下面的 finally（那段只包住下载/写入），手动关闭。
          try { db.close(); } catch (e) {}
          if (opts.onStatus) opts.onStatus("已从本地缓存读取 ROM，正在启动模拟器…");
          return { blob: hit.blob, hit: true };
        }
      } catch (err) {
        console.warn("[rom-cache] 读取缓存失败", err);
      }
    }

    // skipRead 是「blob 读不出来」后的重下重试，调用方已经给过更准确的提示。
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
      var got = await fetchBlob(url, {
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
        return { blob: got.blob };
      }
      var written = false;
      if (db) {
        try {
          var sig = await writeInternal(db, cacheKey, game.id, got.blob, {});
          written = true;
          markCached();
          diag("cache_write", {
            expectedKey: cacheKey,
            size: got.blob.size,
            expectedSize: got.expectedSize || 0,
            head: sig ? sig.head : "",
            hit: false,
          });
        } catch (err) {
          logWriteError({
            expectedKey: cacheKey,
            size: got.blob.size,
            error: String((err && err.message) || err),
            source: "rom_cache_write",
          });
          console.warn("[rom-cache] 写入缓存失败（不影响本次游戏）", err);
        }
      }
      if (opts.onStatus) {
        opts.onStatus(written ? "ROM 已缓存，正在启动模拟器…" : "ROM 下载完成，正在启动模拟器…");
      }
      return { blob: got.blob };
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
        try {
          var hit = await readInternal(db, cacheKey, false);
          if (hit) {
            stats0.hits++;
            diag("cache_hit", { gameId: pick.id, expectedKey: cacheKey, size: hit.blob.size, touched: false });
            continue;
          }
        } catch (e) {}
        // 预取不淘汰真实记录：容量不足就跳过，而不是 prune。
        if (entryCount >= MAX_ENTRIES || cacheBytes + size > MAX_TOTAL) {
          stats0.skipped++;
          diag("prefetch_skip", { gameId: pick.id, reason: "cache_full", size: size });
          continue;
        }
        var romUrl = apiBase + "/api/games/" + encodeURIComponent(pick.id) +
          "/rom?v=" + encodeURIComponent(pick.id + "-" + item.romVersion);
        try {
          var got = await fetchBlob(romUrl, { signal: signal, maxBytes: PREFETCH_MAX_FILE });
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
          if (got.blob.size > PREFETCH_MAX_FILE) {
            stats0.skipped++;
            diag("prefetch_skip", { gameId: pick.id, reason: "oversize", size: got.blob.size });
            continue;
          }
          if (sessionBytes + got.blob.size > PREFETCH_TOTAL_BUDGET) {
            stats0.skipped++;
            diag("prefetch_skip", { gameId: pick.id, reason: "budget", size: got.blob.size });
            continue;
          }
          await writeInternal(db, cacheKey, pick.id, got.blob, { prefetch: true, prune: false });
          entryCount++;
          cacheBytes += got.blob.size;
          sessionBytes += got.blob.size;
          stats0.bytes += got.blob.size;
          // 实际 Blob 比接口 size 大导致超限：删掉刚写入的预取项，不碰真实记录。
          if (entryCount > MAX_ENTRIES || cacheBytes > MAX_TOTAL) {
            try { await deleteKeys(db, [cacheKey]); } catch (e) {}
            entryCount--;
            cacheBytes -= got.blob.size;
            sessionBytes -= got.blob.size;
            stats0.bytes -= got.blob.size;
            stats0.skipped++;
            diag("prefetch_skip", { gameId: pick.id, reason: "cache_full", size: got.blob.size });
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
  };
})();
