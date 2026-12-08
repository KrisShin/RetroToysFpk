#!/usr/bin/env node
/**
 * ROM 缓存命中校验 / 自愈测试（零依赖 VM harness）。
 *
 * 覆盖：
 *  - 正常记录命中：不发网络请求，at 被刷新；
 *  - 旧记录（无 head/tail）仍可命中，并顺手补指纹；
 *  - 记录「size > 0 但 Blob 读不出来」→ 删除 + 重新下载 + 重写；
 *  - 元数据 size 不符 / 首字节不符 / 尾字节不符 → 均视为坏记录；
 *  - fetch 解压后字节与 X-Retro-Rom-Size 不符时：本次可玩，但不写缓存；
 *  - 修复后的记录下一次命中不再下载（自愈闭环）。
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
const SIG_BYTES = 32;

function toHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const h = bytes[i].toString(16);
    out += h.length < 2 ? "0" + h : h;
  }
  return out;
}

async function sigOf(blob) {
  const n = Math.min(SIG_BYTES, blob.size);
  const head = toHex(new Uint8Array(await blob.slice(0, n).arrayBuffer()));
  if (blob.size <= n) return { head, tail: head };
  const tail = toHex(new Uint8Array(await blob.slice(blob.size - n, blob.size).arrayBuffer()));
  return { head, tail };
}

/** 只实现 rom-cache.js 用到的最小 IndexedDB 子集（异步、事务完成事件）。 */
function createFakeIDB() {
  const dbs = new Map();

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
            enqueue(() => {
              req.result = map.get(key);
              if (typeof req.onsuccess === "function") req.onsuccess();
            });
            return req;
          },
          put(value, key) {
            enqueue(() => { map.set(key, value); });
          },
          delete(key) {
            enqueue(() => { map.delete(key); });
          },
          getAllKeys() {
            const req = { result: undefined };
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
        // 真 IDB 在 onupgradeneeded 里就能拿到 req.result。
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
    size() {
      const stores = storesOf(DB_NAME);
      return stores.has(STORE) ? stores.get(STORE).size : 0;
    },
  };
}

function loadRomCache(fake) {
  let src = fs.readFileSync(path.join(ROOT, "app/www/js/rom-cache.js"), "utf8");
  const marker = "    _pickCandidates: pickCandidates,";
  assert.ok(src.includes(marker), "rom-cache exports marker not found");
  src = src.replace(marker, marker + "\n    _fetchBlob: fetchBlob,");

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
      blob: async () => new Blob(chunks || []),
    },
  };
}

function makeBytes(seed, length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (seed + i) % 256;
  return bytes;
}

async function main() {
  const bytes = makeBytes(7, 100);
  const sig = await sigOf(new Blob([bytes]));
  const key = "game1@v1";

  // 1) 正常记录命中：不下载。
  {
    const fake = createFakeIDB();
    const { mod, context, events } = loadRomCache(fake);
    fake.seed(key, { gameId: "game1", size: bytes.length, at: 1, source: "play", blob: new Blob([bytes]), ...sig });
    let fetches = 0;
    context.fetch = async () => { fetches += 1; throw new Error("should not fetch"); };
    const got = await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(got.hit, true);
    assert.equal(got.blob.size, bytes.length);
    assert.equal(fetches, 0, "valid cache must not hit the network");
    assert.ok(fake.get(key).at > 1, "valid hit should refresh at");
    assert.ok(events.some((e) => e.type === "cache_read" && e.data.hit === true && e.data.head === sig.head));
    console.log("ok 1 - valid hit");
  }

  // 2) 旧记录没有指纹：仍命中，并补写指纹。
  {
    const fake = createFakeIDB();
    const { mod, context } = loadRomCache(fake);
    fake.seed(key, { gameId: "game1", size: bytes.length, at: 1, source: "play", blob: new Blob([bytes]) });
    let fetches = 0;
    context.fetch = async () => { fetches += 1; throw new Error("should not fetch"); };
    const got = await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(got.hit, true);
    assert.equal(fetches, 0);
    const rec = fake.get(key);
    assert.equal(rec.head, sig.head, "legacy record should gain head signature");
    assert.equal(rec.tail, sig.tail, "legacy record should gain tail signature");
    console.log("ok 2 - legacy record upgraded");
  }

  // 3) Blob 读不出来：删除 + 下载 + 重写；下一次命中不再下载。
  {
    const fake = createFakeIDB();
    const { mod, context, events } = loadRomCache(fake);
    const badBlob = {
      size: bytes.length,
      slice() {
        return { arrayBuffer: async () => { throw new Error("blob data missing"); } };
      },
    };
    fake.seed(key, { gameId: "game1", size: bytes.length, at: 1, source: "play", blob: badBlob, ...sig });
    let fetches = 0;
    context.fetch = async () => {
      fetches += 1;
      return makeResponse({ decoded: bytes.length, wire: bytes.length, chunks: [bytes] }).response;
    };
    const got = await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(fetches, 1, "bad cache must fall back to network");
    assert.equal(got.hit, undefined);
    assert.equal(got.blob.size, bytes.length);
    assert.ok(
      events.some((e) => e.type === "cache_bad" && e.data.reason === "unreadable"),
      "unreadable blob should be reported as cache_bad"
    );
    const repaired = fake.get(key);
    assert.equal(repaired.blob.size, bytes.length, "bad record should be replaced by fresh download");
    assert.equal(repaired.head, sig.head);
    const again = await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(again.hit, true);
    assert.equal(fetches, 1, "repaired record should hit without another download");
    console.log("ok 3 - unreadable blob self-heals");
  }

  // 4) 元数据 size 不符。
  {
    const fake = createFakeIDB();
    const { mod, context, events } = loadRomCache(fake);
    fake.seed(key, { gameId: "game1", size: bytes.length + 1, at: 1, source: "play", blob: new Blob([bytes]), ...sig });
    let fetches = 0;
    context.fetch = async () => {
      fetches += 1;
      return makeResponse({ decoded: bytes.length, wire: bytes.length, chunks: [bytes] }).response;
    };
    await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(fetches, 1);
    assert.ok(events.some((e) => e.type === "cache_bad" && e.data.reason === "size_mismatch"));
    console.log("ok 4 - size mismatch rejected");
  }

  // 5) 首字节不符。
  {
    const fake = createFakeIDB();
    const { mod, context, events } = loadRomCache(fake);
    fake.seed(key, {
      gameId: "game1", size: bytes.length, at: 1, source: "play", blob: new Blob([bytes]),
      head: "00".repeat(SIG_BYTES), tail: sig.tail,
    });
    context.fetch = async () => makeResponse({ decoded: bytes.length, wire: bytes.length, chunks: [bytes] }).response;
    await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.ok(events.some((e) => e.type === "cache_bad" && e.data.reason === "head_mismatch"));
    console.log("ok 5 - head mismatch rejected");
  }

  // 6) 尾字节不符。
  {
    const fake = createFakeIDB();
    const { mod, context, events } = loadRomCache(fake);
    fake.seed(key, {
      gameId: "game1", size: bytes.length, at: 1, source: "play", blob: new Blob([bytes]),
      head: sig.head, tail: "ff".repeat(SIG_BYTES),
    });
    context.fetch = async () => makeResponse({ decoded: bytes.length, wire: bytes.length, chunks: [bytes] }).response;
    await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.ok(events.some((e) => e.type === "cache_bad" && e.data.reason === "tail_mismatch"));
    console.log("ok 6 - tail mismatch rejected");
  }

  // 7) 解压后大小与 X-Retro-Rom-Size 不符：可玩但不写缓存。
  {
    const fake = createFakeIDB();
    const { mod, context, events } = loadRomCache(fake);
    let fetches = 0;
    context.fetch = async () => {
      fetches += 1;
      return makeResponse({ decoded: bytes.length, wire: 40, chunks: [bytes.slice(0, 40)] }).response;
    };
    const got = await mod.prepare({ id: "game1" }, "v1", "/rom", {});
    assert.equal(fetches, 1);
    assert.equal(got.blob.size, 40, "current session still gets the downloaded bytes");
    assert.equal(fake.size(), 0, "mismatched bytes must not be cached");
    assert.ok(events.some((e) => e.type === "cache_skip" && e.data.reason === "size_mismatch"));
    console.log("ok 7 - decoded size mismatch not cached");
  }

  // 8) fetchBlob 直接返回 decodedMismatch 标记。
  {
    const fake = createFakeIDB();
    const { mod, context } = loadRomCache(fake);
    context.fetch = async () => makeResponse({ decoded: 100, wire: 42, chunks: [bytes.slice(0, 42)] }).response;
    const got = await mod._fetchBlob("/rom", {});
    assert.equal(got.size, 42);
    assert.equal(got.expectedSize, 100);
    assert.equal(got.decodedMismatch, true);
    console.log("ok 8 - fetchBlob flags decoded mismatch");
  }

  // 9) 坏记录：提示文案要说明「缓存已失效」，不能假装命中。
  {
    const fake = createFakeIDB();
    const { mod, context } = loadRomCache(fake);
    fake.seed(key, { gameId: "game1", size: bytes.length + 1, at: 1, source: "play", blob: new Blob([bytes]), ...sig });
    context.fetch = async () => makeResponse({ decoded: bytes.length, wire: bytes.length, chunks: [bytes] }).response;
    const statuses = [];
    await mod.prepare({ id: "game1" }, "v1", "/rom", { onStatus: (t) => statuses.push(t) });
    assert.ok(
      statuses.includes("本地缓存已失效，正在重新下载 ROM…"),
      "bad record should be reported as invalidated, got: " + statuses.join(" | ")
    );
    console.log("ok 9 - bad record status message");
  }

  // 10) skipRead：跳过已知读不出的记录，直接重下，不重复报「缓存失效」。
  {
    const fake = createFakeIDB();
    const { mod, context } = loadRomCache(fake);
    const badBlob = {
      size: bytes.length,
      slice() {
        return { arrayBuffer: async () => { throw new Error("blob data missing"); } };
      },
    };
    fake.seed(key, { gameId: "game1", size: bytes.length, at: 1, source: "play", blob: badBlob, ...sig });
    let fetches = 0;
    context.fetch = async () => {
      fetches += 1;
      return makeResponse({ decoded: bytes.length, wire: bytes.length, chunks: [bytes] }).response;
    };
    const statuses = [];
    const got = await mod.prepare({ id: "game1" }, "v1", "/rom", {
      skipRead: true,
      onStatus: (t) => statuses.push(t),
    });
    assert.equal(fetches, 1);
    assert.equal(got.blob.size, bytes.length);
    assert.ok(
      !statuses.some((t) => t.indexOf("缓存已失效") >= 0),
      "skipRead retry should not repeat the invalidated hint"
    );
    console.log("ok 10 - skipRead retries download without re-reading blob");
  }

  console.log("\nall rom-cache integrity probes passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
