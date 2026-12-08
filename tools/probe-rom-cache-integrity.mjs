#!/usr/bin/env node
/**
 * ROM 缓存 ArrayBuffer 化 / 元数据 / 迁移探针（零依赖 VM harness）。
 *
 * 覆盖（对应方案 5.5）：
 *  1. 新格式 data 命中：无网络、不 put ROM key，只刷新小元数据；
 *  2. 旧 Blob 可全量读：原地迁移为 data，无网络；
 *  3. 旧 Blob 小切片可读但全量读失败：cache_bad + 删除 + 重下一次，
 *     修好后第二次进入不再下载；
 *  4. 新格式 size/head/tail 不符：cache_bad + 重下；
 *  5. decodedMismatch：本次可玩，但不写缓存；
 *  6. stats() 对 3 条新格式记录不 get 数据 key（只 get 元数据），无读放大；
 *  7. 命中 touch 不 put ROM key，只 put 小元数据；
 *  8. 旧格式 touch=false：返回 format=blob/data:null，不迁移、不删除；
 *  9. skipRead：直接下载，不读缓存；
 * 10. 元数据缺失时 statsInternal 回填；孤儿元数据被清理。
 *
 * 用法：node tools/probe-rom-cache-integrity.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DB_NAME = "retrotoys-roms";
const STORE = "roms";
const META_KEY = "__retrotoys_rom_meta__";
const SIG_BYTES = 32;
const KEY = "game1@v1";

function toHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const h = bytes[i].toString(16);
    out += h.length < 2 ? "0" + h : h;
  }
  return out;
}

function sigOfBytes(bytes) {
  const n = Math.min(SIG_BYTES, bytes.length);
  const head = toHex(bytes.subarray(0, n));
  if (bytes.length <= n) return { head, tail: head };
  return { head, tail: toHex(bytes.subarray(bytes.length - n)) };
}

function makeBytes(seed, length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (seed + i) % 256;
  return bytes;
}

function arrayBufferOf(bytes) {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

function isAB(v) {
  return Object.prototype.toString.call(v) === "[object ArrayBuffer]";
}

/**
 * 最小 IndexedDB 子集 + put/get/delete/getAllKeys 调用计数。
 * ops 里记录的是 key（getAllKeys 记 null），用于验证“没有 get 33MB 记录”。
 */
function createFakeIDB() {
  const dbs = new Map();
  const ops = { get: [], put: [], delete: [], getAllKeys: [] };

  function storesOf(name) {
    if (!dbs.has(name)) dbs.set(name, new Map());
    return dbs.get(name);
  }

  function makeDB(stores) {
    return {
      objectStoreNames: { contains: (name) => stores.has(name) },
      createObjectStore(name) {
        if (!stores.has(name)) stores.set(name, new Map());
      },
      close() {},
      transaction(name) {
        const map = stores.get(name) || new Map();
        const tx = { oncomplete: null, onerror: null, onabort: null };
        let pending = 0;
        let done = false;

        function finish() {
          setTimeout(() => {
            if (done || pending > 0) return;
            done = true;
            if (typeof tx.oncomplete === "function") tx.oncomplete();
          }, 0);
        }
        function enqueue(fn) {
          pending += 1;
          setTimeout(() => {
            try {
              fn();
            } finally {
              pending -= 1;
              if (pending === 0) finish();
            }
          }, 0);
        }

        tx.objectStore = () => ({
          get(key) {
            const req = { result: undefined };
            ops.get.push(key);
            enqueue(() => {
              req.result = map.get(key);
              if (typeof req.onsuccess === "function") req.onsuccess();
            });
            return req;
          },
          put(value, key) {
            ops.put.push(key);
            enqueue(() => { map.set(key, value); });
          },
          delete(key) {
            ops.delete.push(key);
            enqueue(() => { map.delete(key); });
          },
          getAllKeys() {
            const req = { result: undefined };
            ops.getAllKeys.push(null);
            enqueue(() => {
              req.result = Array.from(map.keys());
              if (typeof req.onsuccess === "function") req.onsuccess();
            });
            return req;
          },
        });
        // 即使没有任何请求，事务也要在下一轮事件循环完成。
        finish();
        return tx;
      },
    };
  }

  return {
    open(name) {
      const req = {};
      setTimeout(() => {
        const stores = storesOf(name);
        req.result = makeDB(stores);
        if (!stores.has(STORE)) {
          if (typeof req.onupgradeneeded === "function") req.onupgradeneeded();
          if (!stores.has(STORE)) stores.set(STORE, new Map());
        }
        if (typeof req.onsuccess === "function") req.onsuccess();
      }, 0);
      return req;
    },
    seed(key, record) {
      const stores = storesOf(DB_NAME);
      if (!stores.has(STORE)) stores.set(STORE, new Map());
      stores.get(STORE).set(key, record);
    },
    get(key) {
      const stores = storesOf(DB_NAME);
      if (!stores.has(STORE)) return undefined;
      return stores.get(STORE).get(key);
    },
    clearOps() {
      ops.get.length = 0;
      ops.put.length = 0;
      ops.delete.length = 0;
      ops.getAllKeys.length = 0;
    },
    ops,
  };
}

function openDB(fake) {
  return new Promise((resolve, reject) => {
    const req = fake.open(DB_NAME);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(new Error("open failed"));
  });
}

function seedMeta(fake, entries) {
  fake.seed(META_KEY, { metaVersion: 1, entries: entries || {} });
}

function loadRomCache(fake) {
  const src = fs.readFileSync(path.join(ROOT, "app/www/js/rom-cache.js"), "utf8");
  const events = [];
  const windowObj = {
    addEventListener() {},
    RT_DIAG: { log(type, data) { events.push({ type, data }); } },
    indexedDB: fake,
  };
  const context = vm.createContext({
    window: windowObj,
    document: { visibilityState: "visible" },
    navigator: { connection: null, storage: { estimate: async () => ({}) } },
    // 镜像不参与这些断言；getItem 返回 null 避免测试之间串数据。
    localStorage: { getItem() { return null; }, setItem() {} },
    fetch: async () => { throw new Error("fetch not configured"); },
    indexedDB: fake,
    AbortController,
    Blob,
    Uint8Array,
    Date,
    setTimeout,
    clearTimeout,
    Promise,
    console,
  });
  vm.runInContext(src, context, { filename: "rom-cache.js" });
  return { mod: windowObj.RT_ROM_CACHE, context, events };
}

function makeResponse({ decoded = null, wire = null, chunks = null }) {
  let index = 0;
  return {
    response: {
      ok: true,
      status: 200,
      headers: {
        get(name) {
          const key = String(name).toLowerCase();
          if (key === "x-retro-rom-size") return decoded === null ? null : String(decoded);
          if (key === "content-length") return wire === null ? null : String(wire);
          return null;
        },
      },
      body: chunks
        ? {
            getReader() {
              return {
                async read() {
                  if (index >= chunks.length) return { done: true };
                  return { done: false, value: chunks[index++] };
                },
                async cancel() {},
              };
            },
          }
        : null,
      // 非流式路径（fetchRomData 的 res.arrayBuffer()）
      arrayBuffer: async () => {
        const total = (chunks || []).reduce((n, c) => n + c.length, 0);
        const out = new Uint8Array(total);
        let off = 0;
        for (const c of chunks || []) { out.set(c, off); off += c.length; }
        return out.buffer;
      },
    },
  };
}

function downloadResponse(bytes) {
  return makeResponse({ decoded: bytes.length, wire: bytes.length, chunks: [bytes] }).response;
}

function hasEvent(events, type, predicate) {
  return events.some((e) => e.type === type && (!predicate || predicate(e.data || {})));
}

/**
 * 旧 Blob 替身：小切片始终可读；fullRead=true 时全量 arrayBuffer() 抛
 * iOS 上常见的 "The object can not be found here."。
 */
function makeLegacyBlob(bytes, { fullReadFails }) {
  return {
    size: bytes.length,
    slice(start, end) {
      const part = bytes.subarray(start, end);
      return {
        arrayBuffer: async () => arrayBufferOf(part),
      };
    },
    async arrayBuffer() {
      if (fullReadFails) throw new Error("The object can not be found here.");
      return arrayBufferOf(bytes);
    },
  };
}

async function main() {
  const bytes = makeBytes(7, 100);
  const sig = sigOfBytes(bytes);
  const data = arrayBufferOf(bytes);

  // 1) 新格式 data 命中：无网络，不 put ROM key，只刷新小元数据。
  {
    const fake = createFakeIDB();
    const { mod, context, events } = loadRomCache(fake);
    fake.seed(KEY, { gameId: "game1", size: bytes.length, at: 1, source: "play", data, ...sig });
    seedMeta(fake, { [KEY]: { size: bytes.length, at: 1, source: "play" } });
    let fetches = 0;
    context.fetch = async () => { fetches += 1; throw new Error("should not fetch"); };

    const got = await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(got.hit, true);
    assert.equal(got.size, bytes.length);
    assert.ok(isAB(got.data), "prepare must return ArrayBuffer");
    assert.equal(fetches, 0, "valid cache must not hit the network");
    assert.ok(!fake.ops.put.includes(KEY), "hit must not re-put the ROM record");
    assert.ok(fake.ops.put.includes(META_KEY), "hit should refresh small metadata");
    assert.ok(fake.get(META_KEY).entries[KEY].at > 1, "metadata at should be refreshed");
    assert.ok(hasEvent(events, "cache_read", (d) => d.hit === true && d.format === "data"));
    console.log("ok 1 - new-format hit, metadata-only touch");
  }

  // 2) 旧 Blob 可全量读：原地迁移为 data，无网络。
  {
    const fake = createFakeIDB();
    const { mod, context, events } = loadRomCache(fake);
    fake.seed(KEY, { gameId: "game1", size: bytes.length, at: 1, source: "play", blob: new Blob([bytes]) });
    let fetches = 0;
    context.fetch = async () => { fetches += 1; throw new Error("should not fetch"); };

    const got = await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(got.hit, true);
    assert.equal(got.migrated, true);
    assert.equal(fetches, 0);
    const rec = fake.get(KEY);
    assert.ok(isAB(rec.data), "legacy record should be rewritten as ArrayBuffer");
    assert.equal(rec.blob, undefined, "legacy blob field should be gone");
    assert.deepEqual(new Uint8Array(rec.data), bytes);
    assert.ok(hasEvent(events, "cache_migrate", (d) => d.result === "ok"));
    console.log("ok 2 - readable legacy blob migrates in place");
  }

  // 3) 旧 Blob 小切片可读、全量读失败：删除 + 重下一次；修好后不再下载。
  {
    const fake = createFakeIDB();
    const { mod, context, events } = loadRomCache(fake);
    fake.seed(KEY, {
      gameId: "game1", size: bytes.length, at: 1, source: "play",
      blob: makeLegacyBlob(bytes, { fullReadFails: true }), ...sig,
    });
    let fetches = 0;
    context.fetch = async () => {
      fetches += 1;
      return downloadResponse(bytes);
    };

    const got = await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(fetches, 1, "unreadable legacy blob must fall back to network");
    assert.equal(got.hit, undefined);
    assert.equal(got.size, bytes.length);
    assert.ok(hasEvent(events, "cache_migrate", (d) => d.result === "failed" && d.reason === "unreadable"));
    assert.ok(hasEvent(events, "cache_bad", (d) => d.reason === "legacy_unreadable"));
    const repaired = fake.get(KEY);
    assert.ok(isAB(repaired.data), "bad record should be replaced by a data record");
    assert.equal(repaired.blob, undefined);
    assert.deepEqual(new Uint8Array(repaired.data), bytes);

    const again = await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(again.hit, true);
    assert.equal(fetches, 1, "repaired record should hit without another download");
    console.log("ok 3 - unreadable legacy blob self-heals");
  }

  // 4) 新格式 size/head/tail 不符：cache_bad + 重下。
  {
    const cases = [
      { name: "size_mismatch", patch: { size: bytes.length + 1 } },
      { name: "head_mismatch", patch: { head: "00".repeat(SIG_BYTES) } },
      { name: "tail_mismatch", patch: { tail: "ff".repeat(SIG_BYTES) } },
    ];
    for (const c of cases) {
      const fake = createFakeIDB();
      const { mod, context, events } = loadRomCache(fake);
      fake.seed(KEY, {
        gameId: "game1", size: bytes.length, at: 1, source: "play", data, ...sig, ...c.patch,
      });
      let fetches = 0;
      context.fetch = async () => {
        fetches += 1;
        return downloadResponse(bytes);
      };
      await mod.prepare({ id: "game1" }, "v1", "/rom", {});
      assert.equal(fetches, 1, c.name + " should redownload");
      assert.ok(
        hasEvent(events, "cache_bad", (d) => d.reason === c.name),
        c.name + " should be reported as cache_bad"
      );
      console.log("ok 4 - " + c.name + " rejected");
    }
  }

  // 5) decodedMismatch：本次可玩，但不写缓存。
  {
    const fake = createFakeIDB();
    const { mod, context, events } = loadRomCache(fake);
    let fetches = 0;
    context.fetch = async () => {
      fetches += 1;
      return makeResponse({ decoded: bytes.length, wire: 42, chunks: [bytes.subarray(0, 42)] }).response;
    };
    const got = await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(fetches, 1);
    assert.equal(got.size, 42, "current session still gets the downloaded bytes");
    assert.ok(isAB(got.data));
    assert.equal(fake.get(KEY), undefined, "mismatched bytes must not be cached");
    assert.ok(hasEvent(events, "cache_skip", (d) => d.reason === "size_mismatch"));
    console.log("ok 5 - decoded size mismatch not cached");
  }

  // 6) stats() 对 3 条新格式记录不 get 数据 key（只 get 元数据）。
  {
    const fake = createFakeIDB();
    const { mod } = loadRomCache(fake);
    const entries = {};
    for (let i = 0; i < 3; i++) {
      const k = "game" + i + "@v1";
      const b = makeBytes(i + 1, 50 + i);
      fake.seed(k, { gameId: "game" + i, size: b.length, at: i + 1, source: "play", data: arrayBufferOf(b), ...sigOfBytes(b) });
      entries[k] = { size: b.length, at: i + 1, source: "play" };
    }
    seedMeta(fake, entries);
    fake.clearOps();

    const st = await mod.stats();
    assert.equal(st.entries, 3);
    assert.equal(st.bytes, 50 + 51 + 52);
    const dataGets = fake.ops.get.filter((k) => k !== META_KEY);
    assert.deepEqual(dataGets, [], "stats must not get data records: " + dataGets.join(","));
    assert.ok(fake.ops.get.includes(META_KEY), "stats should read metadata");
    console.log("ok 6 - stats reads metadata only");
  }

  // 7) 命中 touch 不 put ROM key，只 put 元数据。
  {
    const fake = createFakeIDB();
    const { mod } = loadRomCache(fake);
    fake.seed(KEY, { gameId: "game1", size: bytes.length, at: 1, source: "play", data, ...sig });
    fake.clearOps();

    const hit = await mod.read(KEY, { touch: true });
    assert.equal(hit.format, "data");
    assert.deepEqual(new Uint8Array(hit.data), bytes);
    assert.ok(!fake.ops.put.includes(KEY), "touch must not re-put the ROM record");
    assert.deepEqual(fake.ops.put.filter((k) => k !== META_KEY), [], "touch should only put metadata");
    assert.ok(fake.ops.put.includes(META_KEY));
    console.log("ok 7 - touch writes metadata only");
  }

  // 8) 旧格式 touch=false：返回 format=blob/data:null，不迁移、不删除。
  {
    const fake = createFakeIDB();
    const { mod } = loadRomCache(fake);
    const legacyBlob = makeLegacyBlob(bytes, { fullReadFails: false });
    fake.seed(KEY, { gameId: "game1", size: bytes.length, at: 1, source: "play", blob: legacyBlob, ...sig });
    fake.clearOps();

    const hit = await mod.peek(KEY);
    assert.equal(hit.format, "blob");
    assert.equal(hit.data, null);
    assert.equal(hit.legacy, true);
    const rec = fake.get(KEY);
    assert.equal(rec.data, undefined, "peek must not migrate");
    assert.equal(rec.blob, legacyBlob, "peek must not delete/rewrite the legacy record");
    assert.ok(!fake.ops.delete.includes(KEY), "peek must not delete");
    assert.deepEqual(fake.ops.put, [], "peek must not write anything");
    console.log("ok 8 - peek returns blob without migrating");
  }

  // 9) skipRead：直接下载，不读缓存。
  {
    const fake = createFakeIDB();
    const { mod, context } = loadRomCache(fake);
    fake.seed(KEY, { gameId: "game1", size: bytes.length, at: 1, source: "play", data, ...sig });
    seedMeta(fake, { [KEY]: { size: bytes.length, at: 1, source: "play" } });
    let fetches = 0;
    context.fetch = async () => {
      fetches += 1;
      return downloadResponse(bytes);
    };
    fake.clearOps();

    const got = await mod.prepare({ id: "game1" }, "v1", "/rom", { skipRead: true });
    assert.equal(fetches, 1);
    assert.equal(got.hit, undefined);
    assert.ok(!fake.ops.get.includes(KEY), "skipRead must not read the cached ROM");
    console.log("ok 9 - skipRead bypasses cache read");
  }

  // 10) 元数据缺失时 statsInternal 回填；孤儿元数据被清理。
  {
    const fake = createFakeIDB();
    const { mod } = loadRomCache(fake);
    const k1 = "game1@v1";
    const k2 = "game2@v1";
    const b1 = makeBytes(1, 60);
    const b2 = makeBytes(2, 70);
    fake.seed(k1, { gameId: "game1", size: b1.length, at: 3, source: "play", data: arrayBufferOf(b1), ...sigOfBytes(b1) });
    fake.seed(k2, { gameId: "game2", size: b2.length, at: 4, source: "prefetch", data: arrayBufferOf(b2), ...sigOfBytes(b2) });
    seedMeta(fake, { "orphan@v1": { size: 5, at: 1, source: "play" } });

    const db = await openDB(fake);
    fake.clearOps();
    const first = await mod._statsInternal(db);
    assert.equal(first.rows.length, 2);
    assert.equal(first.total, b1.length + b2.length);
    const keyGets = fake.ops.get.filter((k) => k !== META_KEY);
    assert.deepEqual(keyGets.sort(), [k1, k2].sort(), "missing metadata should be backfilled with one get each");
    const meta = fake.get(META_KEY);
    assert.ok(meta.entries[k1] && meta.entries[k2], "metadata should be backfilled");
    assert.equal(meta.entries["orphan@v1"], undefined, "orphan metadata should be removed");

    fake.clearOps();
    const second = await mod._statsInternal(db);
    assert.equal(second.rows.length, 2);
    assert.deepEqual(
      fake.ops.get.filter((k) => k !== META_KEY),
      [],
      "second stats must not get data records"
    );
    db.close();
    console.log("ok 10 - metadata backfill and orphan cleanup");
  }

  console.log("\nall rom-cache integrity probes passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
