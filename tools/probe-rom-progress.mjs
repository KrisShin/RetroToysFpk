#!/usr/bin/env node
/**
 * ROM 首次缓存进度口径测试（零依赖 VM harness）。
 *
 * 覆盖：
 *  - X-Retro-Rom-Size 可信时，loaded/total 平滑到 100%；
 *  - header 缺失、只剩 gzip 压缩 Content-Length 时，退化为 MB 展示，
 *    不会被旧逻辑 clamp 成 100%；
 *  - header 与实际解压字节冲突时，从冲突那一刻起降级；
 *  - total=0、loaded=0、刚好等于 total、gzip 未真正压缩等边界；
 *  - 单文件上限仍优先使用 X-Retro-Rom-Size，header 缺失时回退 Content-Length。
 *
 * 用法：node tools/probe-rom-progress.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MB = 1024 * 1024;

function loadRomCache() {
  const src = fs.readFileSync(path.join(ROOT, "app/www/js/rom-cache.js"), "utf8");
  // ArrayBuffer 化后源码已直接导出 _fetchBlob（兼容名）/ _fetchRomData，
  // 不再需要向源码文本注入测试钩子。
  assert.ok(src.includes("_fetchRomData: fetchRomData"), "rom-cache test hooks not found");

  const windowObj = { addEventListener() {}, RT_DIAG: { log() {} } };
  const context = vm.createContext({
    window: windowObj,
    document: { visibilityState: "visible" },
    navigator: { connection: null, storage: { estimate: async () => ({}) } },
    localStorage: { getItem() { return null; }, setItem() {} },
    fetch: async () => { throw new Error("fetch not configured"); },
    indexedDB: undefined,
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
  return { mod: windowObj.RT_ROM_CACHE, context };
}

function loadProgressFormatter() {
  const src = fs.readFileSync(path.join(ROOT, "app/www/js/play.js"), "utf8");
  const start = src.indexOf("function formatRomCacheProgress(");
  assert.ok(start >= 0, "formatRomCacheProgress not found in play.js");
  const end = src.indexOf("\n}", start);
  assert.ok(end > start, "formatRomCacheProgress closing brace not found");
  const fn = vm.runInContext(
    src.slice(start, end + 2) + "\nformatRomCacheProgress",
    vm.createContext({})
  );
  return fn;
}

function makeResponse({ decoded = null, wire = null, chunks = null }) {
  let index = 0;
  const cancelFlag = { cancelled: false };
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
                async cancel() { cancelFlag.cancelled = true; },
              };
            },
          }
        : null,
      blob: async () => new Blob(chunks || []),
      arrayBuffer: async () => {
        const total = (chunks || []).reduce((n, c) => n + c.length, 0);
        const out = new Uint8Array(total);
        let off = 0;
        for (const c of chunks || []) { out.set(c, off); off += c.length; }
        return out.buffer;
      },
    },
    cancelFlag,
  };
}

async function main() {
  const { mod, context } = loadRomCache();
  const format = loadProgressFormatter();

  async function collect({ decoded = null, wire = null, chunks = null, maxBytes }) {
    const events = [];
    const { response, cancelFlag } = makeResponse({ decoded, wire, chunks });
    context.fetch = async () => response;
    const opts = {
      onProgress(loaded, total, isDecoded) {
        events.push({ loaded, total, isDecoded });
      },
    };
    if (maxBytes !== undefined) opts.maxBytes = maxBytes;
    const result = await mod._fetchBlob("/api/games/test/rom", opts);
    return {
      events: events.map((e) => ({ loaded: e.loaded, total: e.total, isDecoded: e.isDecoded })),
      result,
      cancelFlag,
    };
  }

  // 1) 正常 header：压缩长度 2MB，原始大小 6MB，解压后分 3 块。
  const normal = await collect({
    decoded: 6 * MB,
    wire: 2 * MB,
    chunks: [new Uint8Array(2 * MB), new Uint8Array(2 * MB), new Uint8Array(2 * MB)],
  });
  assert.deepEqual(normal.events, [
    { loaded: 2 * MB, total: 6 * MB, isDecoded: true },
    { loaded: 4 * MB, total: 6 * MB, isDecoded: true },
    { loaded: 6 * MB, total: 6 * MB, isDecoded: true },
  ]);
  assert.deepEqual(
    normal.events.map((e) => format(e.loaded, e.total, e.isDecoded)),
    ["正在缓存 ROM… 33%", "正在缓存 ROM… 67%", "正在缓存 ROM… 100%"]
  );
  assert.equal(normal.result.size, 6 * MB);
  console.log("PASS 正常 header：百分比平滑到 100%");

  // 2) header 缺失：只有压缩 Content-Length=2MB，解压后已累计 3MB。
  //    旧公式 3MB/2MB clamp 到 100%，新逻辑必须显示 3.0 MB。
  const missing = await collect({
    wire: 2 * MB,
    chunks: [new Uint8Array(1.5 * MB), new Uint8Array(1.5 * MB)],
  });
  assert.deepEqual(missing.events, [
    { loaded: 1.5 * MB, total: 2 * MB, isDecoded: false },
    { loaded: 3 * MB, total: 2 * MB, isDecoded: false },
  ]);
  assert.ok(missing.events[1].loaded > missing.events[1].total, "loaded 应超过压缩长度");
  const legacyPct = (loaded, total) =>
    total > 0 ? Math.max(0, Math.min(100, Math.round((loaded / total) * 100))) : null;
  assert.equal(legacyPct(missing.events[1].loaded, missing.events[1].total), 100);
  assert.equal(format(1.5 * MB, 2 * MB, false), "正在下载 ROM… 1.5 MB");
  assert.equal(format(3 * MB, 2 * MB, false), "正在下载 ROM… 3.0 MB");
  console.log("PASS header 缺失：不 clamp 到 100%，退化为 MB");

  // 3) header 存在但不可信：第一次 1.5MB/2MB 仍是 75%，超过 2MB 后降级。
  const unreliable = await collect({
    decoded: 2 * MB,
    wire: 2 * MB,
    chunks: [new Uint8Array(1.5 * MB), new Uint8Array(1.5 * MB)],
  });
  assert.deepEqual(unreliable.events, [
    { loaded: 1.5 * MB, total: 2 * MB, isDecoded: true },
    { loaded: 3 * MB, total: 0, isDecoded: false },
  ]);
  assert.equal(format(unreliable.events[0].loaded, unreliable.events[0].total, true), "正在缓存 ROM… 75%");
  assert.equal(format(unreliable.events[1].loaded, unreliable.events[1].total, false), "正在下载 ROM… 3.0 MB");
  console.log("PASS header 不可信：loaded > total 后立即降级");

  // 4) 边界：total=0、loaded=0、刚好等于 total。
  const zero = await collect({
    wire: 0,
    chunks: [new Uint8Array(0), new Uint8Array(MB)],
  });
  assert.deepEqual(zero.events, [
    { loaded: 0, total: 0, isDecoded: false },
    { loaded: MB, total: 0, isDecoded: false },
  ]);
  assert.equal(format(0, 0, false), "正在下载 ROM… 0.0 MB");
  assert.equal(format(MB, 0, false), "正在下载 ROM… 1.0 MB");
  assert.equal(format(0, 6 * MB, true), "正在缓存 ROM… 0%");
  assert.equal(format(6 * MB, 6 * MB, true), "正在缓存 ROM… 100%");
  assert.equal(format(MB, MB, false), "正在下载 ROM… 1.0 MB");
  console.log("PASS 边界：total=0 / loaded=0 / 刚好等于 total");

  // 5) gzip 未真正压缩（压缩长度≈原始长度）：有 header 正常算，
  //    没 header 仍按不可信处理，不冒险显示百分比。
  const uncompressedTrusted = await collect({
    decoded: 3 * MB,
    wire: 3 * MB,
    chunks: [new Uint8Array(1.5 * MB), new Uint8Array(1.5 * MB)],
  });
  assert.deepEqual(
    uncompressedTrusted.events.map((e) => format(e.loaded, e.total, e.isDecoded)),
    ["正在缓存 ROM… 50%", "正在缓存 ROM… 100%"]
  );
  const uncompressedMissing = await collect({
    wire: 3 * MB,
    chunks: [new Uint8Array(1.5 * MB), new Uint8Array(1.5 * MB)],
  });
  assert.deepEqual(
    uncompressedMissing.events.map((e) => format(e.loaded, e.total, e.isDecoded)),
    ["正在下载 ROM… 1.5 MB", "正在下载 ROM… 3.0 MB"]
  );
  console.log("PASS gzip 未真正压缩：有 header 才算百分比");

  // 6) 单文件上限语义不变：优先 decodedLength，缺失时回退 Content-Length；
  //    流式累计超限仍立即取消。
  const capDecoded = await collect({
    decoded: 5,
    wire: 2,
    chunks: [new Uint8Array(5)],
    maxBytes: 4,
  });
  assert.equal(capDecoded.result.oversize, true);
  assert.equal(capDecoded.result.size, 5);
  assert.equal(capDecoded.events.length, 0);

  const capWire = await collect({
    wire: 5,
    chunks: [new Uint8Array(5)],
    maxBytes: 4,
  });
  assert.equal(capWire.result.oversize, true);
  assert.equal(capWire.result.size, 5);
  assert.equal(capWire.events.length, 0);

  const capStream = await collect({
    wire: 1,
    chunks: [new Uint8Array(6)],
    maxBytes: 4,
  });
  assert.equal(capStream.result.oversize, true);
  assert.equal(capStream.result.size, 6);
  assert.equal(capStream.cancelFlag.cancelled, true);
  assert.equal(capStream.events.length, 0);
  console.log("PASS 上限语义不变：decoded/header 回退与流式 cancel");

  console.log("ALL PASS rom cache progress");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
