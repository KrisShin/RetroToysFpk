"use strict";
/**
 * RetroToys —— 飞牛 fnOS 复古游戏站后端（零依赖，Node >= 18）
 *
 * 环境变量：
 *   PORT              HTTP 端口（无 SOCKET_PATH 时使用）
 *   SOCKET_PATH       Unix Socket 路径（统一网关，优先）
 *   GATEWAY_PREFIX    网关前缀，默认 /app/com-kris-retrotoys
 *   RETRO_ROM_DIRS    冒号分隔的 ROM 根目录
 *   RETRO_DATA_DIR    配置/BIOS 根目录（默认 devdata/data）
 *   RETRO_SAVE_DIR    存档根目录（默认 <DATA_DIR>/saves）
 *   RETRO_WWW_DIR     静态资源目录（默认 ../www）
 */

const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const { promisify } = require("node:util");
const { detectSystem, listSystems, getSystem, allExtensions } = require("./systems");
const { createBoxartService } = require("./boxart");
const { readRomInfo: readRomInfoFromFile, crc32File } = require("./rominfo");

const PORT = Number(process.env.PORT || 0);
const SOCKET_PATH = process.env.SOCKET_PATH || "";
const GATEWAY_PREFIX = (process.env.GATEWAY_PREFIX || "/app/com-kris-retrotoys").replace(/\/+$/, "");
const WWW_DIR = path.resolve(process.env.RETRO_WWW_DIR || path.join(__dirname, "..", "www"));
const DATA_DIR = path.resolve(process.env.RETRO_DATA_DIR || path.join(__dirname, "..", "..", "devdata", "data"));
const SAVE_DIR = path.resolve(process.env.RETRO_SAVE_DIR || path.join(DATA_DIR, "saves"));
const BASE_ROM_DIRS = (process.env.RETRO_ROM_DIRS || path.join(__dirname, "..", "..", "devdata", "roms"))
  // 用平台分隔符：Linux/fnOS 是冒号；Windows 本地调试是分号，
  // 否则 "D:\roms" 会被冒号拆成 "D" 和 "\roms"。
  .split(path.delimiter)
  .map((p) => p.trim())
  .filter(Boolean)
  .map((p) => path.resolve(p));
let ROM_DIRS = BASE_ROM_DIRS.slice();

// 应用中心「授权目录」写入的路径在启动时通过 TRIM_DATA_ACCESSIBLE_PATHS
// 注入；新增授权后环境变量不会变化，必须走开放 API 动态查询才能免重启。
const AUTH_SCOPE_SOCKET = process.env.RETROTOYS_AUTH_SOCKET || "/var/run/trim_open_gateway_apiscope.socket";
const AUTH_APP_NAME = "com.kris.retrotoys";
const ROM_DIRS_STATE = path.join(SAVE_DIR, ".retrotoys", "config", "rom-dirs.json");

// 1.1.5：逐个打印 ROM 根目录及其来源，便于确认用户挂载目录是否被扫描。
// 不记录 URL/token，路径是本 NAS 上的本地目录。
ROM_DIRS.forEach((root, i) => {
  console.log(new Date().toISOString(), `rom-root[${i + 1}]=${root}`);
});

const APP_VERSION = process.env.TRIM_APPVER || "dev";

// ---------------------------------------------------------------- ROM gzip
//
// ROM 在 2 Mbps 中继下首次下载很慢。对「游戏镜像类」文件（非 zip/7z/chd/cso
// 等已压缩格式）在服务端预压缩成 .gz，用 Content-Encoding: gzip 让浏览器
// 自动解压，前端可以继续按 Blob 缓存解压后的内容。
//
// 红线：
//  - HEAD 与 GET 必须走同一套 representation 选择，否则 EJS 回退路径的
//    content-length 比较会错位；
//  - ETag 保留 base `size-mtime`，gzip 变体只追加 `-gz`，`?v=` immutable
//    判断用 baseVersion 比较；
//  - 所有 ROM 响应（含 304/416）都带 Vary: Accept-Encoding；
//  - Range 请求强制 identity，避免 gzip + 206 的复杂语义。
const ROM_GZIP_ENABLED = process.env.RETROTOYS_ROM_GZIP !== "0";
const ROM_GZIP_MIN_SIZE = 64 * 1024;              // 小于 64KB 不压缩
const ROM_GZIP_MAX_SIZE = 64 * 1024 * 1024;       // 与前端单文件缓存上限一致
// 实测（33MB GBA / 512KB NES / 384KB NES / 256KB NES / 64KB GB）：
// L6 比 L9 平均只大约 0.3%，压缩耗时约为 L9 的 1/3；L1 虽快但体积多 3%~5%。
const ROM_GZIP_LEVEL = 6;
// 压缩产物放共享目录（SAVE_DIR）：飞牛重装/升级 fpk 会清空 TRIM_PKGVAR（DATA_DIR），
// 共享目录不会，避免下次重新下载时整库重压。RETROTOYS_ROM_GZIP_DIR 保留覆盖能力。
const ROM_GZIP_CACHE_DIR = path.resolve(
  process.env.RETROTOYS_ROM_GZIP_DIR || path.join(SAVE_DIR, ".retrotoys", "rom-gzip")
);
const ROM_GZIP_SKIP_EXT = new Set([
  ".zip", ".7z", ".chd", ".cso", ".gz", ".adz", ".lha", ".rar", ".dms",
]);
const romGzipJobs = new Map();      // cachePath -> Promise<stat|null>（single-flight）
const romGzipFailed = new Map();    // cachePath -> 失败时间（30 秒负缓存）
const ROM_GZIP_TOUCH_INTERVAL = 6 * 3600 * 1000;
let romGzipChain = Promise.resolve(); // 压缩任务串行，保护 NAS CPU

/**
 * 构建指纹：内容哈希而不是「安装时间」。同一个 fpk 无论重装多少次都得到
 * 同一个值，代码一改就必然变化。HTML 里所有本地 css/js 引用都会带上
 * `?v=<BUILD_ID>`，配合 HTML 的 no-store，确保网关/浏览器/WebView 不会
 * 继续使用上一版的前端脚本。
 */
function computeBuildId() {
  const files = [
    __filename,
    path.join(WWW_DIR, "index.html"),
    path.join(WWW_DIR, "play.html"),
    path.join(WWW_DIR, "js", "prefs.js"),
    path.join(WWW_DIR, "js", "diag.js"),
    path.join(WWW_DIR, "js", "rom-cache.js"),
    path.join(WWW_DIR, "js", "app.js"),
    path.join(WWW_DIR, "js", "play.js"),
    path.join(WWW_DIR, "js", "play-core.js"),
    path.join(WWW_DIR, "js", "play-background.js"),
    path.join(WWW_DIR, "js", "play-touch.js"),
    path.join(WWW_DIR, "js", "play-saves.js"),
    path.join(WWW_DIR, "js", "play-cheats.js"),
    path.join(WWW_DIR, "js", "play-audio.js"),
    path.join(WWW_DIR, "js", "play-pad.js"),
    path.join(WWW_DIR, "js", "play-diagnostics.js"),
    path.join(WWW_DIR, "js", "play-view.js"),
    path.join(WWW_DIR, "js", "play-cheatsync.js"),
    path.join(WWW_DIR, "js", "cheat-game-zh.js"),
    path.join(WWW_DIR, "css", "style.css"),
    path.join(WWW_DIR, "css", "play.css"),
    // EmulatorJS 运行时文件名不带版本号（loader.js 再动态 import
    // emulator.min.js 与 src/*），升级时只换内容不换路径。把关键文件纳入
    // 构建指纹，至少让 X-Retro-Build 与版本观测能反映运行时变化。
    path.join(WWW_DIR, "emulatorjs", "version.json"),
    path.join(WWW_DIR, "emulatorjs", "loader.js"),
    path.join(WWW_DIR, "emulatorjs", "emulator.min.js"),
    path.join(WWW_DIR, "emulatorjs", "emulator.min.css"),
    path.join(__dirname, "boxart.js"),
    path.join(__dirname, "rominfo.js"),
    path.join(__dirname, "gba-serials.json"),
    path.join(__dirname, "game-aliases-zh.json"),
  ];
  // 各系统 CRC32 -> 官方标题数据库也纳入构建指纹
  try {
    const dbDir = path.join(__dirname, "title-db");
    for (const name of fs.readdirSync(dbDir).filter((n) => n.endsWith(".json.gz")).sort()) {
      files.push(path.join(dbDir, name));
    }
  } catch {}
  // 机型 Logo 也纳入构建指纹，改图后带 ?v= 的图标 URL 会一起失效。
  try {
    const iconDir = path.join(WWW_DIR, "icons", "systems");
    for (const name of fs.readdirSync(iconDir).filter((n) => n.endsWith(".svg")).sort()) {
      files.push(path.join(iconDir, name));
    }
  } catch {}
  const h = crypto.createHash("sha256");
  h.update(`retrotoys-build\0${APP_VERSION}\0`);
  for (const file of files) {
    const name = path.relative(WWW_DIR, file) || path.basename(file);
    try {
      const buf = fs.readFileSync(file);
      h.update(`${name}\0${buf.length}\0`);
      h.update(buf);
    } catch {
      h.update(`${name}\0missing\0`);
    }
  }
  return h.digest("hex").slice(0, 12);
}

const BUILD_ID = process.env.RETRO_BUILD_ID || computeBuildId();

/** 给 HTML 里的本地资源引用加上构建版本参数；绝对/协议/锚点地址保持原样。 */
function versionAssetUrl(url) {
  const raw = String(url || "");
  if (!raw || /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(raw)) return raw;
  if (/[?&]v=/.test(raw)) return raw;
  const hashAt = raw.indexOf("#");
  const base = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const frag = hashAt >= 0 ? raw.slice(hashAt) : "";
  return base + (base.includes("?") ? "&" : "?") + "v=" + BUILD_ID + frag;
}

const ROM_EXT = allExtensions();
const SKIP_DIR = new Set(["@eadir", "#recycle", ".ds_store", "node_modules", ".git", "@appstore", "@tmp"]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".data": "application/octet-stream",
  ".zip": "application/zip",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

// ---------------------------------------------------------------- 工具

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

const boxart = createBoxartService({ saveDir: SAVE_DIR, log });

/** 有并发上限的 map；保持输入顺序返回结果。 */
async function mapLimit(items, limit, fn) {
  const arr = Array.from(items);
  if (!arr.length) return [];
  const results = new Array(arr.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), arr.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= arr.length) return;
      results[i] = await fn(arr[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function md5(s) {
  return crypto.createHash("md5").update(s).digest("hex");
}

// ---- ROM 版本 / ETag / gzip 辅助（纯函数）

/** 与 ETag、前端 IDB key 完全同源的 ROM 版本号：size-mtime（十六进制）。 */
function romVersionOf(stat) {
  return `${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}`;
}

/** identity 变体的强 ETag。 */
function etagBase(version) {
  return `"${version}"`;
}

/** gzip 变体：在结束引号前追加 `-gz`，base 部分保持完全不变。 */
function etagGzip(baseEtag) {
  const raw = String(baseEtag || "").trim();
  if (raw.endsWith('"')) return raw.slice(0, -1) + '-gz"';
  return raw + "-gz";
}

/**
 * 解析 Accept-Encoding。必须处理 `gzip;q=0`、`*;q=0`、大小写和空格，
 * 不能简单 includes("gzip")。
 */
function acceptsGzip(req) {
  const raw = String(req.headers["accept-encoding"] || "").trim();
  if (!raw) return false;
  let gzipQ = null;
  let starQ = null;
  for (const part of raw.split(",")) {
    const bits = String(part).split(";");
    const name = bits[0].trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (let i = 1; i < bits.length; i++) {
      const m = /^\s*q\s*=\s*([0-9]*\.?[0-9]+)\s*$/i.exec(bits[i]);
      if (m) {
        const n = Number(m[1]);
        q = Number.isFinite(n) ? n : 0;
      }
    }
    if (name === "gzip" || name === "x-gzip") gzipQ = q;
    else if (name === "*") starQ = q;
  }
  if (gzipQ !== null) return gzipQ > 0;
  if (starQ !== null) return starQ > 0;
  return false;
}

function isGzipEligible(req, abs, stat) {
  if (!ROM_GZIP_ENABLED) return false;
  if (!stat || !stat.isFile()) return false;
  // Range 强制 identity：gzip + 206 的语义复杂，EJS 也很少对 ROM 发 Range。
  if (req.headers.range) return false;
  if (stat.size < ROM_GZIP_MIN_SIZE || stat.size > ROM_GZIP_MAX_SIZE) return false;
  const ext = path.extname(abs).toLowerCase();
  return !ROM_GZIP_SKIP_EXT.has(ext);
}

/** 缓存文件名用绝对路径 + baseVersion 哈希，避免不同 ROM 的 size-mtime 撞车。 */
function gzipCachePath(abs, baseVersion) {
  return path.join(ROM_GZIP_CACHE_DIR, md5(`${abs}|${baseVersion}`) + ".gz");
}

/**
 * 确保预压缩文件存在。single-flight + 串行执行，HEAD/GET 并发只压一次。
 * 压缩失败只返回 null（调用方回退 identity），不向 HTTP 层抛错。
 */
async function ensureGzipFile(abs, cachePath) {
  const good = async () => {
    try {
      const st = await fsp.stat(cachePath);
      if (st.isFile() && st.size > 0) return st;
    } catch {}
    return null;
  };
  const ready = await good();
  if (ready) {
    // sweepRomGzipCache 用 mtime 判断「最近是否被访问」；命中缓存时按需刷新，
    // 每个文件最多每 6 小时写一次 mtime，避免每次请求都产生磁盘写入。
    if (Date.now() - ready.mtimeMs > ROM_GZIP_TOUCH_INTERVAL) {
      const now = new Date();
      fsp.utimes(cachePath, now, now).catch(() => {});
    }
    return ready;
  }
  const failedAt = romGzipFailed.get(cachePath);
  if (failedAt && Date.now() - failedAt < 30 * 1000) return null;
  if (romGzipJobs.has(cachePath)) return romGzipJobs.get(cachePath);

  const job = romGzipChain.then(async () => {
    // 排队期间可能已被别的请求生成，重新确认一次。
    const again = await good();
    if (again) return again;
    const tmp = `${cachePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await fsp.mkdir(ROM_GZIP_CACHE_DIR, { recursive: true });
      await pipeline(
        fs.createReadStream(abs),
        zlib.createGzip({ level: ROM_GZIP_LEVEL }),
        fs.createWriteStream(tmp)
      );
      await fsp.rename(tmp, cachePath);
      const st = await good();
      if (st) romGzipFailed.delete(cachePath);
      return st;
    } catch (err) {
      log("rom gzip failed", path.basename(abs), err && err.message);
      romGzipFailed.set(cachePath, Date.now());
      try { await fsp.unlink(tmp); } catch {}
      return null;
    }
  });
  // 无论成功失败都让链条继续；看门狗（tracked）只负责清理 single-flight 表。
  romGzipChain = job.then(() => {}, () => {});
  const tracked = job.then(
    (v) => { romGzipJobs.delete(cachePath); return v; },
    (e) => { romGzipJobs.delete(cachePath); throw e; }
  );
  romGzipJobs.set(cachePath, tracked);
  return tracked;
}

/**
 * 选择当前请求应使用的 representation。HEAD 与 GET 必须调用同一个函数，
 * 这样 HEAD 先触发压缩、GET 随后直接命中，两者口径一致。
 */
async function resolveRomRepresentation(req, abs, stat) {
  const baseVersion = romVersionOf(stat);
  const base = {
    kind: "identity",
    file: abs,
    sourceStat: stat,
    version: baseVersion,
    etag: etagBase(baseVersion),
    contentEncoding: null,
    length: stat.size,
    decodedLength: stat.size,
  };
  if (!acceptsGzip(req) || !isGzipEligible(req, abs, stat)) return base;
  const cachePath = gzipCachePath(abs, baseVersion);
  const gzStat = await ensureGzipFile(abs, cachePath);
  if (!gzStat) return base;
  return {
    kind: "gzip",
    file: cachePath,
    sourceStat: stat,
    version: baseVersion,
    etag: etagGzip(base.etag),
    contentEncoding: "gzip",
    length: gzStat.size,
    decodedLength: stat.size,
  };
}

function ifNoneMatch(req, etag) {
  const inm = req.headers["if-none-match"];
  if (!inm) return false;
  return String(inm)
    .split(",")
    .map((s) => s.trim().replace(/^W\//, ""))
    .some((tag) => tag === "*" || tag === etag);
}

/** 发送 gzip 变体（GET/HEAD 共用，304 也带 Vary）。 */
function sendGzipRom(req, res, rep, sourceAbs, filename, cacheControl) {
  const src = rep.sourceStat;
  const ext = path.extname(sourceAbs).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const headers = {
    "Content-Type": type,
    "Content-Encoding": "gzip",
    Vary: "Accept-Encoding",
    "Content-Length": rep.length,
    "Cache-Control": cacheControl,
    ETag: rep.etag,
    "Last-Modified": src.mtime.toUTCString(),
    "X-Retro-Build": BUILD_ID,
    "X-Retro-Rom-Size": String(rep.decodedLength),
    "Content-Disposition": `inline; filename*=UTF-8''${filename}`,
    "Accept-Ranges": "none",
  };
  if (ifNoneMatch(req, rep.etag)) {
    const h304 = Object.assign({}, headers);
    delete h304["Content-Length"];
    delete h304["Content-Encoding"];
    delete h304["Accept-Ranges"];
    res.writeHead(304, h304);
    return res.end();
  }
  res.writeHead(200, headers);
  if (req.method === "HEAD") return res.end();
  const stream = fs.createReadStream(rep.file);
  stream.on("error", (err) => {
    log("rom gzip stream error", err && err.message);
    try { res.destroy(err); } catch {}
  });
  return stream.pipe(res);
}

/**
 * 预压缩缓存清理：启动后 best-effort 跑一次，不阻塞监听。
 * 规则：先删 30 天未访问的文件；若总量仍超过 2GB，再按 mtime 从旧到新删。
 * 失败不影响服务（缓存本来就可再生）。
 */
async function sweepRomGzipCache() {
  const maxAgeMs = 30 * 24 * 3600 * 1000;
  const maxTotal = 2 * 1024 * 1024 * 1024;
  let names = [];
  try {
    names = await fsp.readdir(ROM_GZIP_CACHE_DIR);
  } catch {
    return;
  }
  const now = Date.now();
  const rows = [];
  let total = 0;
  for (const name of names) {
    if (!name.endsWith(".gz")) continue;
    const abs = path.join(ROM_GZIP_CACHE_DIR, name);
    try {
      const st = await fsp.stat(abs);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs > maxAgeMs) {
        await fsp.unlink(abs).catch(() => {});
        continue;
      }
      rows.push({ abs, size: st.size, mtime: st.mtimeMs });
      total += st.size;
    } catch {}
  }
  if (total > maxTotal) {
    rows.sort((a, b) => a.mtime - b.mtime);
    for (const row of rows) {
      if (total <= maxTotal) break;
      await fsp.unlink(row.abs).catch(() => {});
      total -= row.size;
    }
  }
}

function sanitizeId(v) {
  return String(v || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "local";
}

class AuthError extends Error {}

/** 当前用户：只信任网关注入的 Header；本地开发无网关时才回退到 local */
function currentUser(req) {
  const uid = req.headers["x-trim-userid"];
  const name = req.headers["x-trim-username"];
  const isAdmin = req.headers["x-trim-isadmin"] === "true";
  if (uid) return { id: sanitizeId(uid), uid: String(uid), name: name || String(uid), isAdmin, source: "gateway" };
  // 网关模式下缺少身份 Header，说明请求不是经过飞牛网关的，拒绝而不是降级成本地管理员
  if (SOCKET_PATH) throw new AuthError("unauthorized");
  return { id: "local", uid: "local", name: "本机", isAdmin: true, source: "local" };
}

function requireAdmin(req) {
  const user = currentUser(req);
  if (!user.isAdmin) {
    const err = new Error("admin required");
    err.status = 403;
    throw err;
  }
  return user;
}

/**
 * 规范化并确保路径位于 base 内，返回绝对路径或 null。
 * 调用方传入的 rel 已经过一次 URL 解码（route 参数或扫描结果），
 * 这里不再二次解码，避免文件名中的字面 % 被误解码或抛错。
 */
function safeJoin(base, rel) {
  if (typeof rel !== "string" || rel.includes("\0")) return null;
  const normalized = path.normalize(rel).replace(/^([/\\])+/, "");
  const abs = path.resolve(base, normalized);
  const rootWithSep = base.endsWith(path.sep) ? base : base + path.sep;
  if (abs !== base && !abs.startsWith(rootWithSep)) return null;
  return abs;
}

function sendJSON(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  const req = res.req;
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Retro-Build": BUILD_ID,
  };
  if (req && acceptsGzip(req) && body.length >= 1024) {
    let gz;
    try {
      gz = zlib.gzipSync(body, { level: 6 });
    } catch {
      gz = null;
    }
    if (gz) {
      headers["Content-Encoding"] = "gzip";
      headers.Vary = "Accept-Encoding";
      headers["Content-Length"] = gz.length;
      res.writeHead(code, headers);
      return res.end(gz);
    }
  }
  headers["Content-Length"] = body.length;
  res.writeHead(code, headers);
  res.end(body);
}

function sendError(res, code, message) {
  sendJSON(res, code, { error: message });
}

async function readBody(req, limit) {
  const max = limit || 64 * 1024 * 1024;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > max) {
      const err = new Error("payload too large");
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJSONBody(req, limit) {
  const buf = await readBody(req, limit || 1024 * 1024);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    const err = new Error("invalid json");
    err.status = 400;
    throw err;
  }
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 库扫描

/** 游戏库：id -> game */
let library = new Map();
let libraryScannedAt = 0;
let scanPromise = null;

function gameIdOf(rootIndex, relPath) {
  return md5(`${rootIndex}:${relPath}`).slice(0, 12);
}

async function walk(dir, rootIndex, out, depth) {
  if (depth > 8) return;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    return;
  }
  await mapLimit(entries, 12, async (ent) => {
    const name = ent.name;
    if (name.startsWith(".") || SKIP_DIR.has(name.toLowerCase())) return;
    const full = path.join(dir, name);
    if (ent.isDirectory()) {
      await walk(full, rootIndex, out, depth + 1);
      return;
    }
    if (!ent.isFile()) return;
    const dot = name.lastIndexOf(".");
    if (dot <= 0) return;
    const ext = name.slice(dot + 1).toLowerCase();
    if (!ROM_EXT.has(ext)) return;
    const relPath = path.relative(ROM_DIRS[rootIndex], full).split(path.sep).join("/");
    const det = detectSystem(relPath);
    if (!det.system) return;
    const id = gameIdOf(rootIndex, relPath);
    const stat = await fsp.stat(full).catch(() => null);
    out.set(id, {
      id,
      rootIndex,
      relPath,
      name: name.slice(0, dot),
      file: name,
      ext,
      system: det.system,
      core: det.core,
      size: stat ? stat.size : 0,
      mtime: stat ? stat.mtimeMs : 0,
      folder: relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "",
    });
  });
}

/**
 * 动态读取应用中心授权目录。
 *
 * 系统在启动脚本环境里注入的 TRIM_DATA_ACCESSIBLE_PATHS 是静态快照；
 * 用户在应用中心新增授权目录后，只有重启应用才会更新。开放 API
 * trim.file.getSharedAccessibleFolders 会返回当前真实授权列表，扫描时
 * 重新查询即可立刻看到新目录，不需要停用/启用应用。
 */
function querySharedAccessibleFolders() {
  return new Promise((resolve) => {
    const token = process.env.TRIM_API_TOKEN;
    if (!token) return resolve({ ok: false, paths: [] });
    const payload = JSON.stringify({
      reqId: String(Date.now()),
      req: "trim.file.getSharedAccessibleFolders",
      appName: AUTH_APP_NAME,
      data: {},
    });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    let req;
    try {
      req = http.request({
        socketPath: AUTH_SCOPE_SOCKET,
        path: "/api/v1/trimapp",
        method: "POST",
        timeout: 5000,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          Authorization: `Bearer ${token}`,
        },
      }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body);
            if (parsed && parsed.code === 0 && parsed.data && Array.isArray(parsed.data.paths)) {
              finish({ ok: true, paths: parsed.data.paths.filter((p) => typeof p === "string" && p.startsWith("/")) });
            } else {
              log("rom-auth-query failed", parsed && parsed.code, parsed && parsed.message);
              finish({ ok: false, paths: [] });
            }
          } catch (e) {
            log("rom-auth-query parse failed:", e.message);
            finish({ ok: false, paths: [] });
          }
        });
      });
    } catch (e) {
      log("rom-auth-query request failed:", e.message);
      return finish({ ok: false, paths: [] });
    }
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (e) => {
      log("rom-auth-query error:", e.message);
      finish({ ok: false, paths: [] });
    });
    req.end(payload);
  });
}

async function readPersistedRomDirs() {
  try {
    const data = JSON.parse(await fsp.readFile(ROM_DIRS_STATE, "utf8"));
    return Array.isArray(data) ? data.filter((p) => typeof p === "string" && p.startsWith("/")) : [];
  } catch {
    return [];
  }
}

async function writePersistedRomDirs(paths) {
  try {
    await ensureDir(path.dirname(ROM_DIRS_STATE));
    const tmp = `${ROM_DIRS_STATE}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(Array.from(new Set(paths)), null, 2));
    await fsp.rename(tmp, ROM_DIRS_STATE);
  } catch (e) {
    log("rom-dirs state write failed:", e.message);
  }
}

async function refreshRomDirsFromAuth() {
  const { ok, paths } = await querySharedAccessibleFolders();
  const merged = BASE_ROM_DIRS.slice();
  const add = async (dir) => {
    const resolved = path.resolve(dir);
    if (merged.includes(resolved)) return;
    const stat = await fsp.stat(resolved).catch(() => null);
    if (!stat || !stat.isDirectory()) return;
    merged.push(resolved);
  };
  // 本次 API 授权目录优先；API 不可用（旧包/未声明 scope）时读上次保存的记录，
  // 只要 ACL 还在仍可继续使用。
  const authorized = ok ? paths : await readPersistedRomDirs();
  for (const dir of authorized) await add(dir);
  ROM_DIRS = merged;
  if (ok) await writePersistedRomDirs(paths);
  log(`rom-auth-refresh: api=${ok ? "ok" : "unavailable"} authorized=${authorized.length} total=${ROM_DIRS.length}`);
  return ok;
}

async function scanLibrary() {
  const started = Date.now();
  const next = new Map();
  for (let i = 0; i < ROM_DIRS.length; i++) {
    const root = ROM_DIRS[i];
    if (!(await exists(root))) {
      log("rom dir missing:", root);
      continue;
    }
    await walk(root, i, next, 0);
  }
  library = next;
  libraryScannedAt = Date.now();
  log(`library scanned: ${next.size} games in ${Date.now() - started}ms`);
  return next.size;
}

function ensureScan() {
  if (!scanPromise) {
    scanPromise = scanLibrary().finally(() => {
      scanPromise = null;
    });
  }
  return scanPromise;
}

function publicGame(g) {
  const sys = getSystem(g.system);
  return {
    id: g.id,
    name: g.name,
    file: g.file,
    ext: g.ext,
    system: g.system,
    systemShort: sys ? sys.short : g.system,
    systemLabel: sys ? sys.label : g.system,
    core: g.core,
    size: g.size,
    folder: g.folder,
  };
}

// ---------------------------------------------------------------- 用户数据

// 用户配置（收藏 / 设置 / 手柄布局 / 最近游玩）保存在 NAS 存档共享目录里：
// 飞牛升级或重装 fpk 会清空 TRIM_PKGVAR（DATA_DIR），共享目录不会。
const CONFIG_DIR = path.join(SAVE_DIR, ".retrotoys", "config");
// 1.1.x 及更早版本把配置写在 ${TRIM_PKGVAR}/config/{uid}/，读取时顺手迁移。
const LEGACY_CONFIG_DIR = path.join(DATA_DIR, "config");

function userDir(user) {
  return path.join(CONFIG_DIR, user.id);
}

async function ensureDir(p) {
  await fsp.mkdir(p, { recursive: true });
  return p;
}

// 同一用户配置文件的读改写串行化，避免多标签页/多设备同时修改时互相覆盖。
const configWriteChains = new Map();
function withConfigWriteLock(file, fn) {
  const prev = configWriteChains.get(file) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  configWriteChains.set(file, tail);
  tail.then(() => {
    if (configWriteChains.get(file) === tail) configWriteChains.delete(file);
  });
  return run;
}

// 用户配置读取的短 TTL 缓存：/api/games 等高频接口不必每次读盘。
// 本进程写入后立即更新缓存；TTL 只用于兜底外部手工修改/迁移场景。
const userJsonCache = new Map(); // file -> { raw, at }
const USER_JSON_CACHE_TTL = 5000;

async function readUserJSON(user, name, fallback) {
  const file = path.join(userDir(user), `${name}.json`);
  const cached = userJsonCache.get(file);
  if (cached && Date.now() - cached.at < USER_JSON_CACHE_TTL) {
    try {
      return JSON.parse(cached.raw);
    } catch {
      userJsonCache.delete(file);
    }
  }
  try {
    const raw = await fsp.readFile(file, "utf8");
    const data = JSON.parse(raw);
    userJsonCache.set(file, { raw, at: Date.now() });
    return data;
  } catch {}
  const legacy = path.join(LEGACY_CONFIG_DIR, user.id, `${name}.json`);
  try {
    const data = JSON.parse(await fsp.readFile(legacy, "utf8"));
    // 迁移失败不影响本次读取；下次写入仍会落到 NAS。
    writeUserJSONUnlocked(user, name, data).catch(() => {});
    return data;
  } catch {
    return fallback;
  }
}

async function writeUserJSONUnlocked(user, name, data) {
  const dir = await ensureDir(userDir(user));
  const file = path.join(dir, `${name}.json`);
  // 唯一临时文件：并发写入时不会互相覆盖临时名
  const json = JSON.stringify(data, null, 2);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, json);
  await fsp.rename(tmp, file);
  userJsonCache.set(file, { raw: json, at: Date.now() });
}

async function writeUserJSON(user, name, data) {
  const file = path.join(userDir(user), `${name}.json`);
  return withConfigWriteLock(file, () => writeUserJSONUnlocked(user, name, data));
}

/** 在配置写锁内完成「读取 -> 修改 -> 写回」，返回写入后的值。 */
async function mutateUserJSON(user, name, fallback, mutator) {
  const file = path.join(userDir(user), `${name}.json`);
  return withConfigWriteLock(file, async () => {
    const current = await readUserJSON(user, name, fallback);
    const next = await mutator(current);
    await writeUserJSONUnlocked(user, name, next);
    return next;
  });
}

function saveDirOf(user, gameId) {
  return path.join(SAVE_DIR, user.id, gameId);
}

// cheat：首次启用金手指前自动保存的状态；与普通存档位分开，避免覆盖。
const SLOT_RE = /^(auto|quick|cheat|[1-9])$/;

async function listSaves(user, gameId) {
  const dir = saveDirOf(user, gameId);
  // backup 是「误触读档前的紧急备份」，故意不放进 states，避免污染正常存档列表；
  // 只把元数据带给前端，用于显示「恢复」入口。
  const result = { sram: null, states: [], cheat: null, backup: null };
  let entries = [];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return result;
  }
  const metas = await mapLimit(entries, 8, async (name) => {
    const full = path.join(dir, name);
    const stat = await fsp.stat(full).catch(() => null);
    if (!stat || !stat.isFile()) return null;
    return { name, size: stat.size, updatedAt: stat.mtimeMs };
  });
  for (const meta of metas) {
    if (!meta) continue;
    const { name } = meta;
    if (name === "backup.state") {
      result.backup = { size: meta.size, updatedAt: meta.updatedAt };
      continue;
    }
    const m = /^(auto|quick|cheat|[1-9])\.(state|sram)$/.exec(name);
    if (!m) continue;
    const item = { slot: m[1], kind: m[2], size: meta.size, updatedAt: meta.updatedAt };
    if (m[1] === "cheat") {
      // 新核心支持即时存档时优先用 cheat.state；旧的 cheat.sram 仅作兜底。
      if (m[2] === "state" || !result.cheat) result.cheat = item;
    } else if (m[2] === "sram") result.sram = item;
    else result.states.push(item);
  }
  result.states.sort((a, b) => b.updatedAt - a.updatedAt);
  return result;
}

// ---------------------------------------------------------------- 静态文件

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 返回 HTML 时在 <head> 后注入 <base href="<网关前缀>/">。
 * 页面里的资源引用全部是相对路径（css/style.css、js/app.js、play.html?id=…），
 * 地址栏是否带尾部斜杠、是否被网关/iframe 改写都不应影响它们解析到正确位置。
 */
async function sendHtmlWithBase(req, res, abs) {
  let html;
  try {
    html = await fsp.readFile(abs, "utf8");
  } catch {
    return sendError(res, 404, "not found");
  }
  if (!/<base\s/i.test(html)) {
    const tag = `<base href="${escapeHtml(GATEWAY_PREFIX + "/")}">`;
    html = /<head[^>]*>/i.test(html)
      ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${tag}`)
      : tag + html;
  }
  // 本地 css/js 引用统一带构建指纹。即使外层 WebView/网关缓存了 HTML，
  // 页面里的脚本地址也已经变了，不会再命中上一版缓存。
  html = html.replace(/\b(href|src)=("|')([^"']*)\2/gi, (m, attr, quote, url) => {
    return `${attr}=${quote}${versionAssetUrl(url)}${quote}`;
  });
  const body = Buffer.from(html, "utf8");
  res.writeHead(200, {
    "Content-Type": MIME[".html"],
    "Content-Length": body.length,
    // 必须 no-store：no-cache 只要求重验证，部分网关/WebView 仍会复用旧页面。
    // HTML 很小，每次重新取取代价可以忽略。
    "Cache-Control": "no-store, max-age=0",
    Pragma: "no-cache",
    Expires: "0",
    "X-Retro-Build": BUILD_ID,
  });
  if (req.method === "HEAD") return res.end();
  return res.end(body);
}

async function serveStatic(req, res, urlPath) {
  let rel = urlPath.replace(/^\/+/, "");
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  // EmulatorJS 运行时路径带构建指纹：/emulatorjs/v<build>/... 映射回实际
  // 目录。loader.js 动态 import 的 emulator.min.js、src/*、cores/* 都不带
  // 查询参数，旧版本被 WebView 按 max-age 缓存后不会再请求；换路径段才能
  // 强制换缓存键。保留原路径请求以兼容尚未刷新的旧页面。
  let ejsCurrentBuild = false;
  const ejsVersioned = /^emulatorjs\/v([0-9a-f]{6,})\/(.+)$/i.exec(rel);
  if (ejsVersioned) {
    ejsCurrentBuild = ejsVersioned[1].toLowerCase() === String(BUILD_ID).toLowerCase();
    rel = `emulatorjs/${ejsVersioned[2]}`;
  }
  // 兼容旧版 EmulatorJS 前端：4.3 的码库加载器会先请求
  // cheats/<system>/cheats.json。RetroToys 每个系统目录只放 <system>.json，
  // 这里做同名别名。否则该请求 404，而飞牛网关会把 404 回退成 200 的前端
  // HTML，前端 JSON.parse 失败后会把「从数据库导入」整块隐藏。
  if (/^cheats\/[^/]+\/cheats\.json$/.test(rel)) {
    const systemDir = rel.split("/")[1];
    rel = `cheats/${systemDir}/${systemDir}.json`;
  }
  const abs = safeJoin(WWW_DIR, rel);
  if (!abs) return sendError(res, 400, "bad path");
  const stat = await fsp.stat(abs).catch(() => null);
  // 前端是 index.html / play.html 两个静态页面，不做 SPA 回退：
  // 未知路径直接 404，避免把不存在或被 URL 归一化后的请求伪装成 200。
  if (!stat || !stat.isFile()) return sendError(res, 404, "not found");
  const ext = path.extname(abs).toLowerCase();
  // HTML 需要动态注入 <base>，其余静态资源继续走 sendFile（支持 Range）
  if (ext === ".html" || ext === ".htm") return sendHtmlWithBase(req, res, abs);

  // 带当前构建指纹的资源（HTML 里注入的 css/js ?v=BUILD_ID，以及
  // /emulatorjs/v<build>/）内容不会随版本变化，可以交给浏览器长期缓存；
  // 其余资源（手机从旧页面直接请求的 js/cheats 等）保持 no-cache 重验证。
  let versionParam = "";
  try {
    versionParam = new URL(req.url || "/", "http://localhost").searchParams.get("v") || "";
  } catch {}
  const queryVersioned = versionParam === BUILD_ID && /^(?:\.css|\.js|\.svg)$/i.test(ext);
  const cache = (queryVersioned || ejsCurrentBuild)
    ? "public, max-age=31536000, immutable"
    : "no-cache";
  return sendFile(req, res, abs, stat, cache);
}

// ---------------------------------------------------------------- 静态文件压缩
// 中继带宽较低时，play.js（~180KB）、金手指 JSON（单系统最大 ~3.5MB）等文本
// 资源压缩收益明显。压缩结果按 (路径, size-mtime) 缓存在内存中，上限 64MB。
const gzipAsync = promisify(zlib.gzip);
const STATIC_GZIP_MIN_SIZE = 1024;
const STATIC_GZIP_MAX_SIZE = 16 * 1024 * 1024;
const STATIC_GZIP_CACHE_MAX = 64 * 1024 * 1024;
const staticGzipCache = new Map();
const staticGzipInflight = new Map();
let staticGzipBytes = 0;

function isCompressibleMime(type) {
  return /^(?:text\/|application\/(?:javascript|json|xml|x-javascript)|image\/svg\+xml)/i.test(String(type || ""));
}

function storeStaticGzip(abs, key, buf) {
  const prev = staticGzipCache.get(abs);
  if (prev) staticGzipBytes -= prev.buf.length;
  staticGzipCache.set(abs, { key, buf, at: Date.now() });
  staticGzipBytes += buf.length;
  while (staticGzipBytes > STATIC_GZIP_CACHE_MAX && staticGzipCache.size > 1) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [k, v] of staticGzipCache) {
      if (v.at < oldestAt) {
        oldestAt = v.at;
        oldestKey = k;
      }
    }
    if (oldestKey === null) break;
    const old = staticGzipCache.get(oldestKey);
    staticGzipCache.delete(oldestKey);
    staticGzipBytes -= old.buf.length;
  }
  return buf;
}

async function getStaticGzip(abs, stat) {
  const key = `${stat.size}-${Math.floor(stat.mtimeMs)}`;
  const hit = staticGzipCache.get(abs);
  if (hit && hit.key === key) {
    hit.at = Date.now();
    return hit.buf;
  }
  const flightKey = `${abs}|${key}`;
  if (staticGzipInflight.has(flightKey)) return staticGzipInflight.get(flightKey);
  const job = (async () => {
    try {
      const raw = await fsp.readFile(abs);
      const gz = await gzipAsync(raw, { level: 6 });
      return storeStaticGzip(abs, key, gz);
    } catch {
      return null;
    } finally {
      staticGzipInflight.delete(flightKey);
    }
  })();
  staticGzipInflight.set(flightKey, job);
  return job;
}

async function sendFile(req, res, abs, stat, cacheControl, extraHeaders) {
  const ext = path.extname(abs).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const cc = cacheControl || "no-cache";
  const noStore = /(?:^|,)\s*no-store\b/i.test(cc);
  const etagBaseValue = (extraHeaders && extraHeaders.ETag) || `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModified = stat.mtime.toUTCString();
  const wantsGzip = Boolean(
    req &&
    acceptsGzip(req) &&
    !req.headers.range &&
    isCompressibleMime(type) &&
    stat.size >= STATIC_GZIP_MIN_SIZE &&
    stat.size <= STATIC_GZIP_MAX_SIZE &&
    !(extraHeaders && extraHeaders["Content-Encoding"])
  );
  let gzBody = null;
  if (wantsGzip) gzBody = await getStaticGzip(abs, stat);
  const useGzip = Boolean(gzBody);
  const etag = useGzip ? etagGzip(etagBaseValue) : etagBaseValue;
  const vary = isCompressibleMime(type) ? { Vary: "Accept-Encoding" } : {};

  const headers = Object.assign(
    {
      "Content-Type": type,
      "Accept-Ranges": useGzip ? "none" : "bytes",
      "Cache-Control": cc,
      "X-Retro-Build": BUILD_ID,
    },
    vary,
    noStore ? {} : { ETag: etag, "Last-Modified": lastModified },
    extraHeaders || {}
  );
  if (useGzip) {
    headers["Content-Encoding"] = "gzip";
    headers["Content-Length"] = gzBody.length;
  }

  // 普通静态资源的条件请求：ETag 优先，其次 Last-Modified。
  // 大文件（前端脚本/ROM）命中 304 时不再重复传输。
  if (!noStore && (req.method === "GET" || req.method === "HEAD")) {
    const inm = req.headers["if-none-match"];
    let notModified = false;
    if (inm) {
      notModified = String(inm)
        .split(",")
        .map((s) => s.trim().replace(/^W\//, ""))
        .some((tag) => tag === "*" || tag === etag);
    } else if (req.headers["if-modified-since"]) {
      const since = Date.parse(req.headers["if-modified-since"]);
      // HTTP 日期精度只到秒，比较前把 mtime 也截到秒。
      if (!Number.isNaN(since) && Math.floor(stat.mtimeMs / 1000) * 1000 <= since) notModified = true;
    }
    if (notModified) {
      const h304 = Object.assign({}, headers);
      delete h304["Content-Length"];
      delete h304["Content-Type"];
      if (!useGzip) delete h304["Accept-Ranges"];
      h304.ETag = etag;
      h304["Last-Modified"] = lastModified;
      h304["Cache-Control"] = cc;
      h304["X-Retro-Build"] = BUILD_ID;
      res.writeHead(304, h304);
      return res.end();
    }
  }

  if (useGzip) {
    res.writeHead(200, headers);
    if (req.method === "HEAD") return res.end();
    return res.end(gzBody);
  }

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      let start = m[1] === "" ? null : Number(m[1]);
      let end = m[2] === "" ? null : Number(m[2]);
      if (start === null && end !== null) {
        start = Math.max(0, stat.size - end);
        end = stat.size - 1;
      } else if (start !== null && end === null) {
        end = stat.size - 1;
      }
      if (start === null) start = 0;
      if (end === null || end >= stat.size) end = stat.size - 1;
      if (start > end || start >= stat.size) {
        const h416 = {
          "Content-Range": `bytes */${stat.size}`,
          ETag: etag,
          "Last-Modified": lastModified,
          "Cache-Control": cc,
          "X-Retro-Build": BUILD_ID,
        };
        if (headers.Vary) h416.Vary = headers.Vary;
        res.writeHead(416, h416);
        return res.end();
      }
      headers["Content-Range"] = `bytes ${start}-${end}/${stat.size}`;
      headers["Content-Length"] = end - start + 1;
      res.writeHead(206, headers);
      if (req.method === "HEAD") return res.end();
      return fs.createReadStream(abs, { start, end }).pipe(res);
    }
  }

  headers["Content-Length"] = stat.size;
  res.writeHead(200, headers);
  if (req.method === "HEAD") return res.end();
  return fs.createReadStream(abs).pipe(res);
}

// ---------------------------------------------------------------- 路由

const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const regex = new RegExp(
    "^" +
      pattern
        .replace(/\/+$/, "")
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\\\*/g, "*")
        .replace(/:(\w+)/g, (_, k) => {
          keys.push(k);
          return "([^/]+)";
        })
        .replace(/\*/g, ".*") +
      "/?$"
  );
  routes.push({ method, regex, keys, handler });
}

function matchRoute(method, pathname) {
  for (const r of routes) {
    if (r.method !== method && !(r.method === "GET" && method === "HEAD")) continue;
    const m = r.regex.exec(pathname);
    if (!m) continue;
    const params = {};
    r.keys.forEach((k, i) => {
      // pathname 已经过一次 decodeURI，这里只处理 %2F 等保留字符；
      // 非法转义（例如文件名里的字面 %）保留原值，交给 safeJoin 判定
      try {
        params[k] = decodeURIComponent(m[i + 1]);
      } catch {
        params[k] = m[i + 1];
      }
    });
    return { handler: r.handler, params };
  }
  return null;
}

function getGame(id) {
  return library.get(id) || null;
}

function romPathOf(game) {
  const root = ROM_DIRS[game.rootIndex];
  if (!root) return null;
  return safeJoin(root, game.relPath);
}

// --- 基本信息
route("GET", "/api/me", async (req, res) => {
  const user = currentUser(req);
  sendJSON(res, 200, {
    user: { id: user.id, name: user.name, uid: user.uid, isAdmin: user.isAdmin, source: user.source },
    version: APP_VERSION,
    build: BUILD_ID,
    gatewayPrefix: GATEWAY_PREFIX,
    romDirs: ROM_DIRS.map((p) => path.basename(p)),
    boxartDisabled: boxart.disabled,
  });
});

route("GET", "/api/systems", async (req, res) => {
  sendJSON(res, 200, { systems: listSystems() });
});

route("GET", "/api/games", async (req, res) => {
  const url = new URL(req.url, "http://x");
  const system = url.searchParams.get("system") || "";
  const q = (url.searchParams.get("q") || "").toLowerCase().trim();
  const sort = url.searchParams.get("sort") || "name";
  const onlyFav = url.searchParams.get("favorite") === "1";
  const user = currentUser(req);
  const favs = new Set((await readUserJSON(user, "favorites", [])).map((f) => f.id));

  let items = [...library.values()];
  if (onlyFav) items = items.filter((g) => favs.has(g.id));
  if (system && system !== "all") items = items.filter((g) => g.system === system);
  if (q) items = items.filter((g) => g.name.toLowerCase().includes(q) || g.file.toLowerCase().includes(q));
  if (sort === "recent") items.sort((a, b) => b.mtime - a.mtime);
  else if (sort === "size") items.sort((a, b) => b.size - a.size);
  else items.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));

  const counts = {};
  for (const g of library.values()) counts[g.system] = (counts[g.system] || 0) + 1;

  sendJSON(res, 200, {
    total: items.length,
    libraryTotal: library.size,
    favoriteTotal: [...favs].filter((id) => library.has(id)).length,
    scannedAt: libraryScannedAt,
    counts,
    games: items.map((g) => Object.assign(publicGame(g), { favorite: favs.has(g.id) })),
  });
});

route("POST", "/api/library/refresh", async (req, res) => {
  // 先刷新授权目录，再扫描；新授权的挂载目录无需重启应用。
  await refreshRomDirsFromAuth();
  await scanLibrary();
  boxartLookupCache.clear();
  sendJSON(res, 200, { ok: true, total: library.size, scannedAt: libraryScannedAt, romDirs: ROM_DIRS.length });
});

// 预取候选的实时版本/大小。必须排在 /api/games/:id 之前，否则
// "rom-versions" 会被当成游戏 ID。只返回库内存在且 ROM 文件仍可读的条目，
// 不暴露绝对路径；ids 上限 20，避免被当成批量扫描接口滥用。
route("GET", "/api/games/rom-versions", async (req, res) => {
  let rawIds = [];
  try {
    const ids = new URL(req.url, "http://localhost").searchParams.get("ids") || "";
    rawIds = ids.split(",").slice(0, 20);
  } catch {}
  const seen = new Set();
  const items = [];
  for (const raw of rawIds) {
    const id = String(raw || "").trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const game = getGame(id);
    if (!game) continue;
    const abs = romPathOf(game);
    if (!abs) continue;
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat || !stat.isFile()) continue;
    items.push({
      id,
      romVersion: romVersionOf(stat),
      size: stat.size,
      mtime: Math.floor(stat.mtimeMs),
      ext: game.ext || path.extname(game.file).slice(1).toLowerCase(),
    });
  }
  sendJSON(res, 200, { items });
});

route("GET", "/api/games/:id", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const user = currentUser(req);
  const sys = getSystem(game.system);
  const saves = await listSaves(user, game.id);
  // 实时 stat ROM：不能用扫描快照的 size/mtime，否则用户直接替换同名 ROM
  // 而没重新扫描时，前端缓存的版本号不会变，会继续加载旧内容。
  // 公式必须与 /api/games/:id/rom 的 ETag 一致（size-mtime，均十六进制）。
  const romAbs = romPathOf(game);
  const romStat = romAbs ? await fsp.stat(romAbs).catch(() => null) : null;
  const romVersion = romStat && romStat.isFile() ? romVersionOf(romStat) : "";
  sendJSON(res, 200, {
    game: Object.assign(publicGame(game), { romVersion }),
    system: sys,
    saves,
  });
});

route("GET", "/api/games/:id/rom", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const abs = romPathOf(game);
  if (!abs) return sendError(res, 400, "bad rom path");
  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) return sendError(res, 404, "rom file missing");
  const filename = encodeURIComponent(game.file);
  // ROM 体积大（GBA 常见 8–16 MB），飞牛中继带宽只有 2 Mbps 时首次加载要
  // 半分钟以上。这里给 ROM 加 ETag + 强制重验证：浏览器把文件缓存住，
  // 之后每次打开只发一个很小的条件请求，未改动就返回 304，几乎不耗流量。
  const baseVersion = romVersionOf(stat);
  // 前端把 `<gameId>-<romVersion>` 拼进 query。版本与当前文件一致时说明这个
  // URL 的响应内容永不变化，可以交给浏览器长期缓存（配合 EJS 的 IndexedDB
  // 缓存做第二层兜底）；否则保持强制重验证。网关前缀剥离只改 pathname，
  // query 会保留，所以这里直接从 req.url 取 v。
  // 注意：比较必须用不带 `-gz` 的 baseVersion，否则 gzip 变体会把 immutable
  // 判断打回 must-revalidate，白白丢掉浏览器缓存。
  let romQueryVersion = "";
  try {
    romQueryVersion = new URL(req.url, "http://localhost").searchParams.get("v") || "";
  } catch {}
  const cacheControl = romQueryVersion.endsWith("-" + baseVersion)
    ? "private, max-age=31536000, immutable"
    : "private, max-age=0, must-revalidate";
  // HEAD/GET 走同一个 representation 选择函数，保证 EJS 回退路径的
  // content-length 判断口径一致；gzip 不可用/未协商时自动回退 identity。
  const rep = await resolveRomRepresentation(req, abs, stat);
  if (rep.kind === "gzip") {
    return sendGzipRom(req, res, rep, abs, filename, cacheControl);
  }
  return sendFile(req, res, abs, stat, cacheControl, {
    "Content-Disposition": `inline; filename*=UTF-8''${filename}`,
    ETag: rep.etag,
    Vary: "Accept-Encoding",
    "X-Retro-Rom-Size": String(stat.size),
  });
});

// --- 存档
route("GET", "/api/games/:id/saves", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  sendJSON(res, 200, await listSaves(currentUser(req), game.id));
});

function saveFile(user, gameId, slot, kind) {
  if (!SLOT_RE.test(slot)) return null;
  return path.join(saveDirOf(user, gameId), `${slot}.${kind}`);
}

/**
 * 误触读档的紧急备份。文件名故意避开 listSaves 的 (auto|quick|[1-9]) 规则，
 * 因此永远不会出现在正常存档列表里；只通过 /backup 专用路由读写。
 */
function backupFile(user, gameId) {
  return path.join(saveDirOf(user, gameId), "backup.state");
}

// 同一存档文件的并发写串行化；配合「临时文件 + rename」保证不会出现半截文件。
const saveWriteChains = new Map();
// 进程内严格递增的时间戳：同一毫秒内连续写不同槽位时，listSaves 仍能分出先后，
// 前端 pickLatestSave 不会再因为 updatedAt 并列而挑错存档。
let lastSaveStamp = 0;

function withSaveWriteLock(file, fn) {
  const prev = saveWriteChains.get(file) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  saveWriteChains.set(file, tail);
  tail.then(() => {
    if (saveWriteChains.get(file) === tail) saveWriteChains.delete(file);
  });
  return run;
}

async function writeSaveFileAtomic(file, body) {
  return withSaveWriteLock(file, async () => {
    await ensureDir(path.dirname(file));
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await fsp.writeFile(tmp, body);
      const prev = await fsp.stat(file).catch(() => null);
      await fsp.rename(tmp, file);
      // 显式把 mtime 调到严格递增，跨文件也不会并列。
      const stamp = Math.max(
        Date.now(),
        Math.floor(prev ? prev.mtimeMs : 0) + 1,
        lastSaveStamp + 1
      );
      lastSaveStamp = stamp;
      await fsp.utimes(file, stamp / 1000, stamp / 1000).catch(() => {});
      return stamp;
    } finally {
      await fsp.unlink(tmp).catch(() => {});
    }
  });
}

route("GET", "/api/games/:id/save/:slot", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const file = saveFile(currentUser(req), game.id, params.slot, "sram");
  if (!file) return sendError(res, 400, "bad slot");
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat) return sendError(res, 404, "no save");
  return sendFile(req, res, file, stat, "no-store", { "Content-Type": "application/octet-stream" });
});

route("POST", "/api/games/:id/save/:slot", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const user = currentUser(req);
  const file = saveFile(user, game.id, params.slot, "sram");
  if (!file) return sendError(res, 400, "bad slot");
  const body = await readBody(req, 16 * 1024 * 1024);
  // 临时文件 + rename 原子替换，避免写到一半掉电/中断留下半截 SRAM。
  const updatedAt = await writeSaveFileAtomic(file, body);
  sendJSON(res, 200, { ok: true, size: body.length, updatedAt });
});

route("GET", "/api/games/:id/state/:slot", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const file = saveFile(currentUser(req), game.id, params.slot, "state");
  if (!file) return sendError(res, 400, "bad slot");
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat) return sendError(res, 404, "no state");
  return sendFile(req, res, file, stat, "no-store", { "Content-Type": "application/octet-stream" });
});

route("POST", "/api/games/:id/state/:slot", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const user = currentUser(req);
  const file = saveFile(user, game.id, params.slot, "state");
  if (!file) return sendError(res, 400, "bad slot");
  const body = await readBody(req, 64 * 1024 * 1024);
  // 与 SRAM 相同：原子替换 + 单调递增 mtime，避免半截文件和同毫秒排序歧义。
  const updatedAt = await writeSaveFileAtomic(file, body);
  sendJSON(res, 200, { ok: true, size: body.length, updatedAt });
});

route("DELETE", "/api/games/:id/save/:slot", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const user = currentUser(req);
  let removed = 0;
  for (const kind of ["sram", "state"]) {
    const file = saveFile(user, game.id, params.slot, kind);
    if (!file) continue;
    if (await exists(file)) {
      await fsp.rm(file, { force: true });
      removed++;
    }
  }
  sendJSON(res, 200, { ok: true, removed });
});

// 误触读档前的紧急备份：独立隐藏文件，不参与正常存档列表/删除。
route("GET", "/api/games/:id/backup", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const file = backupFile(currentUser(req), game.id);
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat) return sendError(res, 404, "no backup");
  return sendFile(req, res, file, stat, "no-store", { "Content-Type": "application/octet-stream" });
});

route("POST", "/api/games/:id/backup", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const file = backupFile(currentUser(req), game.id);
  const body = await readBody(req, 64 * 1024 * 1024);
  if (!body.length) return sendError(res, 400, "empty backup");
  const updatedAt = await writeSaveFileAtomic(file, body);
  sendJSON(res, 200, { ok: true, size: body.length, updatedAt });
});

// --- 金手指
//
// 按「用户 + 游戏」存储，和存档同目录，但不参与存档列表解析。EmulatorJS
// 自己的 localStorage 只在本设备有效；这里把金手指同步到 NAS，换设备/换
// 浏览器后仍能恢复。存储格式带 version/initialized，便于以后兼容旧数据。
const CHEAT_MAX_ITEMS = 200;
const CHEAT_DESC_MAX = 120;
const CHEAT_CODE_MAX = 512;

function cheatsFileOf(user, gameId) {
  return path.join(saveDirOf(user, gameId), "cheats.json");
}

function sanitizeCheats(input) {
  if (!Array.isArray(input) || input.length > CHEAT_MAX_ITEMS) return null;
  const out = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const desc = typeof raw.desc === "string" ? raw.desc.trim() : "";
    const code = typeof raw.code === "string" ? raw.code.trim() : "";
    if (!desc || !code || desc.length > CHEAT_DESC_MAX || code.length > CHEAT_CODE_MAX) return null;
    // 描述会通过 EJS 的 innerText 渲染，仍拒绝控制字符，避免把异常字节写盘。
    if (/[\u0000-\u001f\u007f]/.test(desc) || /[\u0000-\u001f\u007f]/.test(code)) return null;
    out.push({ desc, code, checked: raw.checked === true });
  }
  return out;
}

async function readCheats(user, gameId) {
  let data;
  try {
    data = JSON.parse(await fsp.readFile(cheatsFileOf(user, gameId), "utf8"));
  } catch {
    return { initialized: false, cheats: [] };
  }
  const list = Array.isArray(data) ? data : data && Array.isArray(data.cheats) ? data.cheats : [];
  return { initialized: true, cheats: sanitizeCheats(list) || [] };
}

async function writeCheats(user, gameId, cheats) {
  const dir = await ensureDir(saveDirOf(user, gameId));
  const file = path.join(dir, "cheats.json");
  await withSaveWriteLock(file, async () => {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ version: 1, initialized: true, cheats }, null, 2));
    await fsp.rename(tmp, file);
  });
}

route("GET", "/api/games/:id/cheats", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  sendJSON(res, 200, await readCheats(currentUser(req), game.id));
});

route("PUT", "/api/games/:id/cheats", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const user = currentUser(req);
  let body;
  try {
    body = await readJSONBody(req, 256 * 1024);
  } catch {
    return sendError(res, 400, "invalid cheats payload");
  }
  const cheats = sanitizeCheats(body && body.cheats);
  if (!cheats) return sendError(res, 400, "invalid cheats payload");
  await writeCheats(user, game.id, cheats);
  sendJSON(res, 200, { ok: true, initialized: true, cheats });
});

// ---------------------------------------------------------------- EJS 游戏设置
//
// EmulatorJS 把音量、控制设置、画面/核心选项存在 localStorage。手机通过飞牛
// 内置浏览器访问时，反代端口变化会导致 origin 变化、localStorage 全部丢失。
// 这里按「账号 + 游戏」把 EJS 的 coreSpecific 设置同步到 NAS 存档目录，
// localStorage 只作为本机缓存。

const EJS_SETTINGS_MAX = 256 * 1024;

/** 只接受 JSON 安全值，限制深度/键数/字符串长度，顺便挡掉原型污染键。 */
function sanitizeJsonTree(input, depth) {
  if (depth > 6) return undefined;
  if (input === null) return null;
  const type = typeof input;
  if (type === "string") return input.slice(0, 500);
  if (type === "number") return Number.isFinite(input) ? input : undefined;
  if (type === "boolean") return input;
  if (Array.isArray(input)) {
    const out = [];
    for (const item of input.slice(0, 200)) {
      const value = sanitizeJsonTree(item, depth + 1);
      if (value !== undefined) out.push(value);
    }
    return out;
  }
  if (type === "object") {
    const out = {};
    let count = 0;
    for (const [key, raw] of Object.entries(input)) {
      if (count++ >= 200) break;
      if (!key || key.length > 100) continue;
      if (key === "__proto__" || key === "prototype" || key === "constructor") continue;
      const value = sanitizeJsonTree(raw, depth + 1);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  return undefined;
}

function sanitizeEjsSettings(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out = {};
  if (input.controlSettings && typeof input.controlSettings === "object" && !Array.isArray(input.controlSettings)) {
    out.controlSettings = sanitizeJsonTree(input.controlSettings, 0) || {};
  }
  if (input.settings && typeof input.settings === "object" && !Array.isArray(input.settings)) {
    out.settings = sanitizeJsonTree(input.settings, 0) || {};
  }
  if (typeof input.volume === "number" && Number.isFinite(input.volume)) {
    out.volume = clampNum(input.volume, 0, 1, 0.5);
  }
  if (typeof input.muted === "boolean") out.muted = input.muted;
  if (typeof input.cheatGame === "string") out.cheatGame = input.cheatGame.slice(0, 200);
  // 横竖屏偏好跟随「账号 + 游戏」设置同步到 NAS（left/right/portrait）
  if (typeof input.orientation === "string" && /^(portrait|left|right)$/.test(input.orientation)) {
    out.orientation = input.orientation;
  }
  const json = JSON.stringify(out);
  if (Buffer.byteLength(json) > EJS_SETTINGS_MAX) return null;
  return out;
}

function ejsSettingsFileOf(user, gameId) {
  return path.join(saveDirOf(user, gameId), "ejs-settings.json");
}

async function readEjsSettings(user, gameId) {
  try {
    const data = JSON.parse(await fsp.readFile(ejsSettingsFileOf(user, gameId), "utf8"));
    return sanitizeEjsSettings(data);
  } catch {
    return null;
  }
}

async function writeEjsSettingsUnlocked(user, gameId, settings) {
  const dir = await ensureDir(saveDirOf(user, gameId));
  const file = ejsSettingsFileOf(user, gameId);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(settings, null, 2));
  await fsp.rename(tmp, file);
}

async function writeEjsSettings(user, gameId, settings) {
  const file = ejsSettingsFileOf(user, gameId);
  return withSaveWriteLock(file, () => writeEjsSettingsUnlocked(user, gameId, settings));
}

route("GET", "/api/games/:id/ejs-settings", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  sendJSON(res, 200, { settings: await readEjsSettings(currentUser(req), game.id) });
});

async function saveEjsSettings(req, res, params) {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const user = currentUser(req);
  let body;
  try {
    body = await readJSONBody(req, EJS_SETTINGS_MAX + 16 * 1024);
  } catch {
    return sendError(res, 400, "invalid settings payload");
  }
  const settings = sanitizeEjsSettings(body && body.settings);
  if (!settings) return sendError(res, 400, "invalid settings payload");
  // 旧版客户端（1.1.8）不带 orientation：保留 NAS 上已有的横竖屏偏好，
  // 避免另一台设备用旧版上传设置时把它清掉。读改写整段放进写锁，避免并发覆盖。
  const file = ejsSettingsFileOf(user, game.id);
  await withSaveWriteLock(file, async () => {
    if (!settings.orientation) {
      const prev = await readEjsSettings(user, game.id);
      if (prev && prev.orientation) settings.orientation = prev.orientation;
    }
    await writeEjsSettingsUnlocked(user, game.id, settings);
  });
  sendJSON(res, 200, { ok: true, settings });
}

// PUT 供正常回写；POST 供 navigator.sendBeacon（切后台/退出页面时更可靠）。
route("PUT", "/api/games/:id/ejs-settings", saveEjsSettings);
route("POST", "/api/games/:id/ejs-settings", saveEjsSettings);

// --- 收藏
route("GET", "/api/favorites", async (req, res) => {
  const user = currentUser(req);
  const favs = await readUserJSON(user, "favorites", []);
  sendJSON(res, 200, {
    favorites: favs.filter((f) => library.has(f.id)),
  });
});

route("POST", "/api/favorites", async (req, res) => {
  const user = currentUser(req);
  const body = await readJSONBody(req);
  const game = getGame(String(body.id || ""));
  if (!game) return sendError(res, 404, "game not found");
  await mutateUserJSON(user, "favorites", [], (current) => {
    const favs = Array.isArray(current) ? current.filter((f) => f && typeof f === "object") : [];
    const idx = favs.findIndex((f) => f.id === game.id);
    if (body.favorite === false) {
      if (idx >= 0) favs.splice(idx, 1);
    } else if (idx < 0) {
      favs.push({ id: game.id, addedAt: Date.now() });
    }
    return favs;
  });
  sendJSON(res, 200, { ok: true, favorite: body.favorite !== false });
});

// --- 设置
const SETTINGS_DEFAULTS = {
  theme: "dark",
  autoSaveInterval: 60,
  confirmExit: true,
  defaultCore: {},
  showHiddenSystems: false,
  gamepadEnabled: true,
  autoScrapeBoxart: true,
};

const SETTINGS_THEMES = new Set(["dark", "light", "auto"]);

/** 只接受已知字段和合法类型，避免把客户端 JSON 原样写盘 */
function sanitizeSettings(input, base) {
  const next = Object.assign({}, base);
  if (!input || typeof input !== "object" || Array.isArray(input)) return next;

  if (SETTINGS_THEMES.has(input.theme)) next.theme = input.theme;
  if (Number.isFinite(input.autoSaveInterval)) {
    next.autoSaveInterval = Math.min(600, Math.max(0, Math.round(input.autoSaveInterval)));
  }
  for (const key of ["confirmExit", "showHiddenSystems", "gamepadEnabled", "autoScrapeBoxart"]) {
    if (typeof input[key] === "boolean") next[key] = input[key];
  }
  if (input.defaultCore && typeof input.defaultCore === "object" && !Array.isArray(input.defaultCore)) {
    const cores = {};
    for (const [system, core] of Object.entries(input.defaultCore)) {
      const sys = getSystem(system);
      // 只允许该机型声明过的核心，避免把任意字符串写盘并带到播放页
      if (sys && typeof core === "string" && sys.cores.includes(core)) cores[system] = core;
    }
    next.defaultCore = cores;
  }
  return next;
}

route("GET", "/api/settings", async (req, res) => {
  const user = currentUser(req);
  const saved = sanitizeSettings(await readUserJSON(user, "settings", {}), SETTINGS_DEFAULTS);
  sendJSON(res, 200, saved);
});

route("POST", "/api/settings", async (req, res) => {
  const user = currentUser(req);
  const body = await readJSONBody(req);
  const next = await mutateUserJSON(user, "settings", {}, (current) => {
    const saved = sanitizeSettings(current, SETTINGS_DEFAULTS);
    return sanitizeSettings(Object.assign({}, saved, body), saved);
  });
  sendJSON(res, 200, next);
});

// --- 界面偏好（手柄布局 / 画面微调 / 最近游玩）
// 前端 localStorage 只当成本地缓存；权威数据随用户保存在 NAS 上，
// 这样升级或重装 fpk（TRIM_PKGVAR 被清空）后布局和最近游玩不会丢。
const SYSTEM_KEY_RE = /^[a-zA-Z0-9_-]{1,40}$/;
// 与前端 play.js 的画面缩放滑杆范围保持一致
const CANVAS_SCALE_MIN = 0.5;
const CANVAS_SCALE_MAX = 1;

function prefsDefaults() {
  return {
    recentGames: [], recentGamesRemoved: [], padLayout: {}, canvasAdjust: {},
    romPrefetch: true, romPrefetchWifiOnly: false,
  };
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampInt(v, min, max, fallback) {
  return Math.trunc(clampNum(v, min, max, fallback));
}

/** 只保留已知字段与合法数值，避免把客户端任意 JSON 原样写盘。 */
function sanitizePrefs(input, base) {
  const next = Object.assign(prefsDefaults(), base || {});
  if (!input || typeof input !== "object" || Array.isArray(input)) return next;

  if (Array.isArray(input.recentGames)) {
    const list = [];
    const seen = new Set();
    for (const item of input.recentGames.slice(0, 50)) {
      if (!item || typeof item !== "object") continue;
      const id = String(item.id || "").slice(0, 64);
      if (!/^[a-zA-Z0-9_-]+$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      list.push({
        id,
        name: typeof item.name === "string" ? item.name.slice(0, 200) : "",
        systemLabel: typeof item.systemLabel === "string" ? item.systemLabel.slice(0, 40) : "",
        at: clampNum(item.at, 0, Number.MAX_SAFE_INTEGER, 0),
        plays: clampInt(item.plays, 0, 1000000, 0),
      });
    }
    next.recentGames = list;
  }

  if (Array.isArray(input.recentGamesRemoved)) {
    const removed = [];
    const seen = new Set();
    for (const value of input.recentGamesRemoved) {
      if (removed.length >= 50) break;
      if (typeof value !== "string") continue;
      const id = value.slice(0, 64);
      if (!/^[a-zA-Z0-9_-]+$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      removed.push(id);
    }
    next.recentGamesRemoved = removed;
  }

  if (typeof input.romPrefetch === "boolean") next.romPrefetch = input.romPrefetch;
  if (typeof input.romPrefetchWifiOnly === "boolean") next.romPrefetchWifiOnly = input.romPrefetchWifiOnly;

  for (const field of ["padLayout", "canvasAdjust"]) {
    const src = input[field];
    if (!src || typeof src !== "object" || Array.isArray(src)) continue;
    const out = {};
    let systemCount = 0;
    for (const [system, value] of Object.entries(src)) {
      if (systemCount >= 64) break;
      if (!SYSTEM_KEY_RE.test(system) || !value || typeof value !== "object" || Array.isArray(value)) continue;
      if (field === "canvasAdjust") {
        out[system] = {
          scale: clampNum(value.scale, CANVAS_SCALE_MIN, CANVAS_SCALE_MAX, 1),
          dx: clampNum(value.dx, -5000, 5000, 0),
          dy: clampNum(value.dy, -5000, 5000, 0),
        };
      } else {
        const items = {};
        let itemCount = 0;
        for (const [sel, cfg] of Object.entries(value)) {
          if (itemCount >= 64) break;
          if (typeof sel !== "string" || !sel || sel.length > 64 || !cfg || typeof cfg !== "object") continue;
          items[sel] = {
            dx: clampNum(cfg.dx, -5000, 5000, 0),
            dy: clampNum(cfg.dy, -5000, 5000, 0),
            scale: clampNum(cfg.scale, 0.1, 5, 1),
          };
          itemCount++;
        }
        out[system] = items;
      }
      systemCount++;
    }
    next[field] = out;
  }
  return next;
}

/**
 * 跨设备合并最近游玩。
 * - 墓碑中的 id 从 base 中剔除；incoming 显式重新出现的 id 视为重新游玩，
 *   清除对应墓碑（play.js 也会主动清，这里兜底旧客户端）。
 * - 同 id：plays / at 取 max，展示字段取 at 更大的一方，at 相同取 incoming。
 * - 输出按 at 降序、plays 降序，最多 50 条。
 */
function mergeRecentGames(baseList, incomingList, removedList) {
  const incomingIds = new Set(
    (Array.isArray(incomingList) ? incomingList : [])
      .map((item) => (item && item.id) || "")
      .filter(Boolean)
  );
  const removedSet = new Set(
    (Array.isArray(removedList) ? removedList : []).filter((id) => !incomingIds.has(id))
  );
  const map = new Map();

  function take(item) {
    if (!item || typeof item !== "object") return;
    const id = String(item.id || "");
    if (!id || removedSet.has(id)) return;
    const at = clampNum(item.at, 0, Number.MAX_SAFE_INTEGER, 0);
    const plays = clampInt(item.plays, 0, 1000000, 0);
    const name = typeof item.name === "string" ? item.name.slice(0, 200) : "";
    const systemLabel = typeof item.systemLabel === "string" ? item.systemLabel.slice(0, 40) : "";
    const prev = map.get(id);
    if (!prev) {
      map.set(id, { id, name, systemLabel, at, plays });
      return;
    }
    // at 更大的一方提供 name/systemLabel；at 相同由后写入的 incoming 覆盖。
    const later = at >= prev.at ? item : prev;
    map.set(id, {
      id,
      name: typeof later.name === "string" ? later.name.slice(0, 200) : prev.name,
      systemLabel: typeof later.systemLabel === "string" ? later.systemLabel.slice(0, 40) : prev.systemLabel,
      at: Math.max(prev.at, at),
      plays: Math.max(prev.plays, plays),
    });
  }

  for (const item of baseList || []) take(item);
  for (const item of incomingList || []) take(item);

  const list = Array.from(map.values())
    .sort((a, b) => b.at - a.at || b.plays - a.plays)
    .slice(0, 50);

  const keptIds = new Set(list.map((item) => item.id));
  const removed = [];
  for (const id of removedSet) {
    if (removed.length >= 50) break;
    if (!keptIds.has(id)) removed.push(id);
  }
  return { list, removed };
}

route("GET", "/api/prefs", async (req, res) => {
  const user = currentUser(req);
  const saved = sanitizePrefs(await readUserJSON(user, "prefs", {}), prefsDefaults());
  sendJSON(res, 200, { prefs: saved });
});

route("POST", "/api/prefs", async (req, res) => {
  const user = currentUser(req);
  const body = await readJSONBody(req, 512 * 1024);
  const raw = body && body.prefs !== undefined ? body.prefs : body;
  const next = await mutateUserJSON(user, "prefs", {}, (current) => {
    const base = sanitizePrefs(current, prefsDefaults());
    const mergedNext = sanitizePrefs(raw, base);
    // 最近游玩按 id 合并，避免两台设备互相覆盖 plays/at；其他字段仍是浅合并。
    if (raw && typeof raw === "object" && !Array.isArray(raw) &&
        (Array.isArray(raw.recentGames) || Array.isArray(raw.recentGamesRemoved))) {
      const incoming = Array.isArray(raw.recentGames) ? mergedNext.recentGames : [];
      const merged = mergeRecentGames(base.recentGames, incoming, mergedNext.recentGamesRemoved);
      mergedNext.recentGames = merged.list;
      mergedNext.recentGamesRemoved = merged.removed;
    }
    return mergedNext;
  });
  sendJSON(res, 200, { ok: true, prefs: next });
});

// --- 诊断日志
//
// 手机上无法可靠地用 <a download> 下载文件，所以诊断改成「上传到 NAS」，
// 需要时再从 NAS 读回前端。和用户配置一样放在 SAVE_DIR 下：飞牛升级或
// 重装 fpk 只会清空 TRIM_PKGVAR（DATA_DIR），共享目录不会被清。
const DIAG_DIR = path.join(SAVE_DIR, ".retrotoys", "diagnostics");
const DIAG_FILE_RE = /^[A-Za-z0-9._-]{1,128}\.json$/;
const DIAG_MAX_FILE = 2 * 1024 * 1024;

// 只返回相对提示，绝不把宿主机绝对路径暴露给前端。
function diagDirHint() {
  const base = path.basename(SAVE_DIR) || "saves";
  return [base, ".retrotoys", "diagnostics"].join("/");
}

function validDiagPayload(obj) {
  return Boolean(
    obj && typeof obj === "object" && !Array.isArray(obj) &&
    typeof obj.app === "string" && obj.app.length <= 64 &&
    obj.diag && typeof obj.diag === "object" && !Array.isArray(obj.diag) &&
    Array.isArray(obj.diag.events)
  );
}

route("POST", "/api/diag/export", async (req, res) => {
  const user = currentUser(req);
  let body;
  try {
    body = await readJSONBody(req, 1024 * 1024);
  } catch {
    // 超大（readBody 抛 413）与非法 JSON 统一按 400 返回，前端只看到
    // 「保存失败」，不需要区分传输层细节。
    return sendError(res, 400, "invalid diagnostics payload");
  }
  if (!validDiagPayload(body)) return sendError(res, 400, "invalid diagnostics payload");

  const dir = await ensureDir(DIAG_DIR);
  const stamp = new Date().toISOString().replace(/:/g, "-");
  const name = `retrotoys-diag-${sanitizeId(user.id)}-${stamp}.json`;
  const file = path.join(dir, name);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(body, null, 2));
  await fsp.rename(tmp, file);
  sendJSON(res, 200, { ok: true, file: name, dir: diagDirHint() });
});

route("GET", "/api/diag/import", async (req, res) => {
  currentUser(req);
  const raw = new URL(req.url, "http://localhost").searchParams.get("file") || "";
  // 只接受纯文件名：basename 必须等于原值，且字符集/后缀/长度全部受限。
  // 这同时挡住 ../、绝对路径、反斜杠、空格与中文文件名。
  if (!raw || path.basename(raw) !== raw || !DIAG_FILE_RE.test(raw)) {
    return sendError(res, 400, "bad diagnostics file name");
  }
  const rootWithSep = DIAG_DIR.endsWith(path.sep) ? DIAG_DIR : DIAG_DIR + path.sep;
  const abs = path.resolve(DIAG_DIR, raw);
  if (!abs.startsWith(rootWithSep)) return sendError(res, 400, "bad diagnostics file name");

  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) return sendError(res, 404, "diagnostics file not found");
  if (stat.size > DIAG_MAX_FILE) return sendError(res, 400, "diagnostics file too large");

  let payload;
  try {
    payload = JSON.parse(await fsp.readFile(abs, "utf8"));
  } catch {
    return sendError(res, 400, "invalid diagnostics file");
  }
  if (!validDiagPayload(payload)) return sendError(res, 400, "invalid diagnostics payload");
  sendJSON(res, 200, payload);
});

// --- BIOS
function biosDirOf(system) {
  const sys = getSystem(system);
  if (!sys) return null;
  return path.join(DATA_DIR, "bios", sys.key);
}

route("GET", "/api/bios", async (req, res) => {
  const out = {};
  for (const sys of listSystems()) {
    if (!sys.bios) continue;
    const dir = biosDirOf(sys.key);
    let files = [];
    try {
      files = (await fsp.readdir(dir)).filter((f) => !f.startsWith("."));
    } catch {
      files = [];
    }
    out[sys.key] = { required: true, files };
  }
  sendJSON(res, 200, { bios: out });
});

route("GET", "/api/bios/:system/:file", async (req, res, params) => {
  const dir = biosDirOf(params.system);
  if (!dir) return sendError(res, 404, "unknown system");
  const abs = safeJoin(dir, params.file);
  if (!abs) return sendError(res, 400, "bad path");
  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) return sendError(res, 404, "bios missing");
  return sendFile(req, res, abs, stat, "private, max-age=3600");
});

route("GET", "/api/bios/:system", async (req, res, params) => {
  const dir = biosDirOf(params.system);
  if (!dir) return sendError(res, 404, "unknown system");
  let files = [];
  try {
    files = (await fsp.readdir(dir)).filter((f) => !f.startsWith("."));
  } catch {
    files = [];
  }
  sendJSON(res, 200, { system: params.system, files });
});

route("POST", "/api/bios/:system/:file", async (req, res, params) => {
  requireAdmin(req);
  const dir = biosDirOf(params.system);
  if (!dir) return sendError(res, 404, "unknown system");
  const abs = safeJoin(dir, params.file);
  if (!abs) return sendError(res, 400, "bad path");
  const body = await readBody(req, 64 * 1024 * 1024);
  await ensureDir(dir);
  await fsp.writeFile(abs, body);
  sendJSON(res, 200, { ok: true, size: body.length });
});

// --- 封面
//
// 查找顺序：
//   1. 用户放在 ROM 同目录 / boxart/ / media/boxart/ 的本地图片（用户素材优先）；
//   2. 在线刮削下载到共享目录 .retrotoys/boxart/ 的缓存。
// 刮削只在用户点击「刮削封面」或开启自动刮削时触发，详见 boxart.js。
const boxartLookupCache = new Map(); // gameId -> { path: string|null, checkedAt }
const BOXART_LOOKUP_TTL = 30 * 1000;

async function findLocalBoxart(game) {
  const romAbs = romPathOf(game);
  if (!romAbs) return null;
  const dir = path.dirname(romAbs);
  const base = path.basename(romAbs, path.extname(romAbs));
  const candidates = [];
  for (const ext of ["png", "jpg", "jpeg", "webp"]) {
    candidates.push(path.join(dir, `${base}.${ext}`));
    candidates.push(path.join(dir, "boxart", `${base}.${ext}`));
    candidates.push(path.join(dir, "media", "boxart", `${base}.${ext}`));
  }
  for (const abs of candidates) {
    const stat = await fsp.stat(abs).catch(() => null);
    if (stat && stat.isFile()) return { abs, stat };
  }
  return null;
}

async function readRomInfo(game) {
  if (!game) return null;
  const abs = romPathOf(game);
  if (!abs) return null;
  return readRomInfoFromFile(abs, game.system);
}

const romCrcCache = new Map();
async function getRomCrc32(game) {
  const abs = romPathOf(game);
  if (!abs) return "";
  const st = await fsp.stat(abs).catch(() => null);
  if (!st || !st.isFile()) return "";
  const key = `${abs}|${st.size}|${Math.floor(st.mtimeMs)}`;
  if (romCrcCache.has(key)) return romCrcCache.get(key);
  let hex = "";
  try {
    hex = await crc32File(abs);
  } catch {
    return "";
  }
  if (romCrcCache.size > 1000) romCrcCache.clear();
  romCrcCache.set(key, hex);
  return hex;
}

async function findBoxart(game) {
  const now = Date.now();
  const cached = boxartLookupCache.get(game.id);
  if (cached && now - cached.checkedAt < BOXART_LOOKUP_TTL) {
    if (!cached.path) return null;
    const stat = await fsp.stat(cached.path).catch(() => null);
    if (stat && stat.isFile()) return { abs: cached.path, stat };
    boxartLookupCache.delete(game.id);
  }
  const local = await findLocalBoxart(game);
  if (local) {
    boxartLookupCache.set(game.id, { path: local.abs, checkedAt: now });
    return local;
  }
  const scraped = await boxart.findCached(game);
  if (scraped) {
    const stat = await fsp.stat(scraped).catch(() => null);
    if (stat && stat.isFile()) {
      boxartLookupCache.set(game.id, { path: scraped, checkedAt: now });
      return { abs: scraped, stat };
    }
  }
  boxartLookupCache.set(game.id, { path: null, checkedAt: now });
  return null;
}

route("GET", "/api/boxart/:id", async (req, res, params) => {
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  const found = await findBoxart(game);
  if (!found) return sendError(res, 404, "no boxart");
  let abs = found.abs;
  let stat = found.stat;
  let wantThumb = false;
  try {
    wantThumb = new URL(req.url, "http://localhost").searchParams.get("thumb") === "1";
  } catch {}
  if (wantThumb) {
    const thumb = await boxart.ensureThumbnail(game, found.abs);
    if (thumb) {
      const thumbStat = await fsp.stat(thumb).catch(() => null);
      if (thumbStat && thumbStat.isFile()) {
        abs = thumb;
        stat = thumbStat;
      }
    }
  }
  return sendFile(req, res, abs, stat, "public, max-age=86400");
});

// --- 在线封面刮削任务
const scrapeJobs = new Map();
let scrapeJobSeq = 0;
let activeScrapeJob = null;

function publicScrapeJob(job) {
  return {
    jobId: job.id,
    state: job.state,
    scope: job.scope || "",
    scopeTotal: job.scopeTotal || 0,
    existing: job.existing || 0,
    pendingTotal: job.pendingTotal || 0,
    total: job.total,
    done: job.done,
    found: job.found,
    notFound: job.notFound,
    failed: job.failed,
    skipped: job.skipped,
    remaining: Math.max(0, (job.pendingTotal || 0) - job.total),
    current: job.current || "",
    error: job.error || null,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
  };
}

async function runScrapeJob(job, targets, force) {
  let consecutiveErrors = 0;
  try {
    await mapLimit(targets, 3, async (game) => {
      if (job.state !== "running") return;
      job.current = game.name;
      let result;
      try {
        result = await boxart.scrapeGame(game, {
          force,
          romInfo: await readRomInfo(game),
          getCrc: () => getRomCrc32(game),
        });
      } catch (err) {
        result = { status: "error", reason: String((err && err.message) || err) };
      }
      if (job.state !== "running") return;
      if (result.status === "found") {
        job.found++;
        boxartLookupCache.delete(game.id);
        consecutiveErrors = 0;
      } else if (result.status === "exists") {
        job.skipped++;
        consecutiveErrors = 0;
      } else if (result.status === "not_found") {
        job.notFound++;
        consecutiveErrors = 0;
      } else {
        job.failed++;
        if (result.reason === "disabled" || result.reason === "invalid_game") consecutiveErrors = 0;
        else consecutiveErrors++;
        if (consecutiveErrors >= 8) {
          job.state = "error";
          job.error = "封面数据源暂时不可用（网络或上游限流）";
        }
      }
      job.done++;
    });
  } catch (err) {
    job.state = "error";
    job.error = String((err && err.message) || err);
  }
  if (job.state === "running") job.state = "done";
  job.current = "";
  job.finishedAt = Date.now();
  if (activeScrapeJob === job) activeScrapeJob = null;
  const timer = setTimeout(() => scrapeJobs.delete(job.id), 10 * 60 * 1000);
  if (timer.unref) timer.unref();
  log(`boxart scrape ${job.state}: scope=${job.scope || "all"} scopeTotal=${job.scopeTotal} existing=${job.existing} pending=${job.pendingTotal} batch=${job.total} found=${job.found} notFound=${job.notFound} failed=${job.failed}`);
}

route("GET", "/api/boxart/scrape/:jobId", async (req, res, params) => {
  const job = scrapeJobs.get(params.jobId);
  if (!job) return sendError(res, 404, "scrape job not found");
  sendJSON(res, 200, publicScrapeJob(job));
});

route("POST", "/api/boxart/scrape", async (req, res) => {
  currentUser(req);
  if (boxart.disabled) return sendError(res, 503, "boxart scraping disabled");
  let body;
  try {
    body = await readJSONBody(req, 64 * 1024);
  } catch {
    return sendError(res, 400, "invalid scrape payload");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) body = {};

  if (activeScrapeJob && activeScrapeJob.state === "running") {
    const existing = publicScrapeJob(activeScrapeJob);
    return sendJSON(res, 200, Object.assign(existing, { alreadyRunning: true }));
  }

  let candidates = [];
  let scope = "";
  if (Array.isArray(body.ids)) {
    scope = "selected";
    const seen = new Set();
    for (const raw of body.ids.slice(0, 500)) {
      const id = String(raw || "").trim();
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || seen.has(id)) continue;
      const game = getGame(id);
      if (!game) continue;
      seen.add(id);
      candidates.push(game);
    }
  } else {
    const system = typeof body.system === "string" && /^[a-zA-Z0-9_-]{1,40}$/.test(body.system) ? body.system : "";
    scope = system;
    for (const game of library.values()) {
      if (system && game.system !== system) continue;
      candidates.push(game);
    }
  }
  const scopeTotal = candidates.length;

  const force = body.force === true;
  const missingOnly = body.missingOnly !== false;
  let existing = 0;
  if (force) candidates = candidates.filter((g) => Boolean(boxart.systemRepos[g.system]));
  else if (missingOnly) {
    const missing = await mapLimit(candidates, 16, async (g) => ((await findBoxart(g)) ? null : g));
    const filtered = missing.filter(Boolean);
    existing = candidates.length - filtered.length;
    candidates = filtered;
  }
  const pendingTotal = candidates.length;
  const rawLimit = Number(body.limit);
  const limit = Number.isFinite(rawLimit) ? Math.min(1000, Math.max(1, Math.trunc(rawLimit))) : 200;
  const targets = candidates.slice(0, limit);
  if (!targets.length) {
    return sendJSON(res, 200, {
      jobId: null,
      state: "done",
      scope,
      scopeTotal,
      existing,
      pendingTotal: 0,
      total: 0,
      done: 0,
      found: 0,
      notFound: 0,
      failed: 0,
      skipped: 0,
      remaining: 0,
    });
  }

  const job = {
    id: `j${Date.now().toString(36)}${++scrapeJobSeq}`,
    state: "running",
    scope,
    scopeTotal,
    existing,
    pendingTotal,
    total: targets.length,
    done: 0,
    found: 0,
    notFound: 0,
    failed: 0,
    skipped: 0,
    current: "",
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  scrapeJobs.set(job.id, job);
  activeScrapeJob = job;
  runScrapeJob(job, targets, force).catch((err) => log("scrape job fatal", err && err.message));
  sendJSON(res, 200, publicScrapeJob(job));
});

route("POST", "/api/boxart/:id/scrape", async (req, res, params) => {
  currentUser(req);
  const game = getGame(params.id);
  if (!game) return sendError(res, 404, "game not found");
  let body = {};
  try {
    body = await readJSONBody(req, 8 * 1024);
  } catch {
    body = {};
  }
  const result = await boxart.scrapeGame(game, {
    force: Boolean(body && body.force),
    romInfo: await readRomInfo(game),
    getCrc: () => getRomCrc32(game),
  });
  if (result.status === "found" || result.status === "exists") {
    boxartLookupCache.delete(game.id);
  }
  sendJSON(res, 200, {
    ok: result.status === "found" || result.status === "exists",
    found: result.status === "found" || result.status === "exists",
    status: result.status,
    reason: result.reason || null,
    file: result.file || null,
  });
});

// ---------------------------------------------------------------- 服务

async function handle(req, res) {
  const rawUrl = req.url || "/";
  // 开启跨源隔离：允许 SharedArrayBuffer，EmulatorJS 才能加载 *-thread-wasm
  // 多线程核心（mGBA / snes9x 等在手机上跑得更稳，音频不易爆音）。
  //
  // 注意：浏览器只在「可信来源」（HTTPS 或 localhost）上接受 COOP/COEP。
  // 手机通过 http://局域网IP 访问时这两个头会被忽略并打印警告，某些浏览器
  // 还会因此拒绝加载页面，所以只在本机或 HTTPS 下发送；其余情况退回单线程核心。
  const hostOnly = String(req.headers.host || "").replace(/:\d+$/, "").toLowerCase();
  const isLocalHost = hostOnly === "localhost" || hostOnly === "127.0.0.1" || hostOnly === "::1" || hostOnly === "[::1]";
  const isHttps = Boolean(req.socket.encrypted) || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
  // 网关模式（SOCKET_PATH）下飞牛桌面本身就是 HTTPS；即使网关没有补
  // X-Forwarded-Proto，也发送隔离头，让浏览器自行决定是否接受。
  if (isLocalHost || isHttps || SOCKET_PATH) {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  }
  let pathname;
  try {
    pathname = decodeURI(new URL(rawUrl, "http://localhost").pathname);
  } catch {
    return sendError(res, 400, "bad url");
  }

  // 网关入口通常配置为 /app/com-kris-retrotoys（无尾部斜杠）。页面内使用相对路径
  // （css/style.css、js/app.js），若浏览器地址栏没有尾部斜杠，相对路径会被
  // 解析到 /app/css/...，导致样式与脚本全部 404。这里统一重定向到带斜杠的地址。
  if (GATEWAY_PREFIX && pathname === GATEWAY_PREFIX) {
    const qs = rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?")) : "";
    res.writeHead(302, {
      Location: `${GATEWAY_PREFIX}/${qs}`,
      "Cache-Control": "no-store",
      "Content-Length": 0,
    });
    return res.end();
  }

  if (GATEWAY_PREFIX && pathname.startsWith(GATEWAY_PREFIX + "/")) {
    pathname = pathname.slice(GATEWAY_PREFIX.length) || "/";
  }
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, "") || "/";

  if (pathname.startsWith("/api/")) {
    // 网关模式下，所有 API 请求都必须带网关身份 Header
    if (SOCKET_PATH && !req.headers["x-trim-userid"]) {
      return sendError(res, 401, "unauthorized");
    }
    const match = matchRoute(req.method, pathname);
    if (!match) return sendError(res, 404, "no such api");
    try {
      return await match.handler(req, res, match.params);
    } catch (e) {
      if (e instanceof AuthError) return sendError(res, 401, "unauthorized");
      if (e && e.status) return sendError(res, e.status, e.message);
      log("api error", pathname, e && e.message);
      if (!res.headersSent) return sendError(res, 500, "internal error");
      return res.end();
    }
  }

  if (req.method !== "GET" && req.method !== "HEAD") return sendError(res, 405, "method not allowed");
  return serveStatic(req, res, pathname);
}

function start() {
  const handler = (req, res) => {
    handle(req, res).catch((e) => {
      log("fatal handler", e);
      if (!res.headersSent) sendError(res, 500, "internal error");
      else res.end();
    });
  };
  const TLS_KEY = process.env.HTTPS_KEY || "";
  const TLS_CERT = process.env.HTTPS_CERT || "";
  let server;
  if (TLS_KEY && TLS_CERT) {
    // 可选 HTTPS：手机通过局域网 IP 访问时，只有 HTTPS 才会被浏览器视为
    // 可信来源并接受 COOP/COEP，从而启用 SharedArrayBuffer / 多线程核心。
    const https = require("node:https");
    server = https.createServer({ key: fs.readFileSync(TLS_KEY), cert: fs.readFileSync(TLS_CERT) }, handler);
  } else {
    server = http.createServer(handler);
  }
  server.on("clientError", (err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  const listen = (target) =>
    new Promise((resolve, reject) => {
      server.listen(target, () => resolve());
      server.once("error", reject);
    });

  (async () => {
    await ensureDir(DATA_DIR);
    await refreshRomDirsFromAuth();
    await ensureScan();
    if (SOCKET_PATH) {
      await fsp.rm(SOCKET_PATH, { force: true });
      await ensureDir(path.dirname(SOCKET_PATH));
      await listen(SOCKET_PATH);
      log(`listening on unix socket ${SOCKET_PATH} (prefix ${GATEWAY_PREFIX})`);
      if (PORT) {
        await listen(PORT).catch((e) => log("port listen failed", e.message));
        log(`listening on port ${PORT}`);
      }
    } else {
      await listen(PORT || 3000);
      log(`listening on port ${PORT || 3000}`);
    }
    log(`build=${BUILD_ID} version=${APP_VERSION}`);
    log(`www=${WWW_DIR} data=${DATA_DIR} saves=${SAVE_DIR} roms=${ROM_DIRS.join(",")}`);
    if (ROM_GZIP_ENABLED) {
      log(`rom-gzip=on level=${ROM_GZIP_LEVEL} dir=${ROM_GZIP_CACHE_DIR}`);
      sweepRomGzipCache().catch((e) => log("rom gzip sweep failed", e && e.message));
    } else {
      log("rom-gzip=off (RETROTOYS_ROM_GZIP=0)");
    }
  })().catch((e) => {
    log("startup failed", e);
    process.exit(1);
  });

  const shutdown = () => {
    log("shutting down");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

start();
