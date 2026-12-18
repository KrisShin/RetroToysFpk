"use strict";
/**
 * 在线封面刮削（libretro-thumbnails）。
 *
 * 数据来源：https://github.com/libretro-thumbnails（各平台封面仓库，
 * Named_Boxarts / Named_Snaps / Named_Titles）。文件列表通过 GitHub Git Tree
 * API 获取并缓存到共享目录 7 天，图片通过 jsDelivr CDN 下载（可在国内访问，
 * 也允许用环境变量换成自建镜像），下载后写入共享目录的本地缓存。
 *
 * 只在用户主动点击「刮削封面」或开启自动刮削时才访问外网；不发送任何用户
 * 或 NAS 信息，请求的只是按 ROM 名称匹配到的公开图片。
 *
 * 环境变量：
 *   RETRO_BOXART_DISABLED=1      完全关闭刮削
 *   RETRO_BOXART_TREE_API        默认 https://api.github.com/repos/libretro-thumbnails
 *   RETRO_BOXART_CDN_BASE        默认 https://cdn.jsdelivr.net/gh/libretro-thumbnails
 *   RETRO_BOXART_CDN_FALLBACKS  逗号分隔的备用图片地址模板（{repo} / {path} 占位符），
 *                               默认 gh-proxy.com；设为空字符串可禁用备用地址
 *   RETRO_BOXART_GITHUB_TOKEN    可选，用于提高 GitHub API 限额
 */

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const execFileAsync = promisify(execFile);

// RetroToys 系统 key -> libretro-thumbnails 仓库名（按优先级）
const SYSTEM_REPOS = {
  nes: ["Nintendo_-_Nintendo_Entertainment_System", "Nintendo_-_Family_Computer_Disk_System"],
  snes: ["Nintendo_-_Super_Nintendo_Entertainment_System"],
  gb: ["Nintendo_-_Game_Boy"],
  gbc: ["Nintendo_-_Game_Boy_Color"],
  gba: ["Nintendo_-_Game_Boy_Advance"],
  segaMD: ["Sega_-_Mega_Drive_-_Genesis"],
  sega32x: ["Sega_-_32X"],
  segaMS: ["Sega_-_Master_System_-_Mark_III"],
  segaGG: ["Sega_-_Game_Gear"],
  segaSG: ["Sega_-_SG-1000"],
  segaCD: ["Sega_-_Mega-CD_-_Sega_CD"],
  arcade: ["FBNeo_-_Arcade_Games"],
  atari2600: ["Atari_-_2600"],
  atari7800: ["Atari_-_7800"],
  atari5200: ["Atari_-_5200"],
  pce: ["NEC_-_PC_Engine_-_TurboGrafx_16"],
  ngp: ["SNK_-_Neo_Geo_Pocket", "SNK_-_Neo_Geo_Pocket_Color"],
  ws: ["Bandai_-_WonderSwan", "Bandai_-_WonderSwan_Color"],
  lynx: ["Atari_-_Lynx"],
  vb: ["Nintendo_-_Virtual_Boy"],
  coleco: ["Coleco_-_ColecoVision"],
  amiga: ["Commodore_-_Amiga"],
  c64: ["Commodore_-_64"],
  vic20: ["Commodore_-_VIC-20"],
  plus4: ["Commodore_-_Plus-4"],
  // 没有独立的 C128 封面仓库；同款游戏复用 C64 封面，匹配不到时按未找到处理
  c128: ["Commodore_-_64"],
  cpc: ["Amstrad_-_CPC"],
  zx: ["Sinclair_-_ZX_Spectrum"],
  zx81: ["Sinclair_-_ZX_81"],
};

const THUMB_FOLDERS = ["Named_Boxarts/", "Named_Snaps/", "Named_Titles/"];
const IMAGE_EXTS = ["png", "jpg", "jpeg", "webp", "gif"];
const TREE_TTL_MS = 7 * 24 * 3600 * 1000;
const NEG_TTL_MS = 5 * 60 * 1000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const INDEX_TIMEOUT_MS = 20000;
const IMAGE_TIMEOUT_MS = 10000;
const DEFAULT_CDN_FALLBACKS = "https://gh-proxy.com/https://raw.githubusercontent.com/libretro-thumbnails/{repo}/master/{path}";
const GENERIC_TITLE_WORDS = new Set(["the", "a", "an", "version"]);

// GBA 卡带编号（ROM header 0xAC..0xAF）-> No-Intro 官方标题，由 libretro-database
// 的 Nintendo - Game Boy Advance.rdb 生成；中文 ROM 常保留原版卡带编号，
// 即使文件名完全本地化也能准确反查封面标题。
let GBA_SERIALS = {};
try {
  GBA_SERIALS = require("./gba-serials.json");
} catch {}

// 全平台 CRC32 -> No-Intro/官方标题映射（由 libretro-database 各系统 RDB 生成），
// 按系统懒加载，用来识别改名、外语文件名、不同版本的原版 ROM。
const TITLE_DB_DIR = path.join(__dirname, "title-db");
const titleDbCache = new Map();
function loadTitleDb(system) {
  const key = String(system || "");
  if (titleDbCache.has(key)) return titleDbCache.get(key);
  let map = null;
  try {
    const file = path.join(TITLE_DB_DIR, `${key.replace(/[^A-Za-z0-9_-]/g, "_")}.json.gz`);
    map = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
  } catch {
    map = null;
  }
  titleDbCache.set(key, map);
  return map;
}

// 常见中文 ROM 名补全为英文标题候选，方便「口袋妖怪-绿宝石」这类中文命名
// 的 ROM 也能匹配到 libretro-thumbnails 的英文条目。
// 完整中文标题到 libretro/No-Intro 英文标题的精确覆盖（中文汉化/改版常见译名）
const CN_TITLE_OVERRIDES = [
  [/007\s*末日危机/, "007 - Everything or Nothing"],
  [/X\s*战警/i, "X-Men - Reign of Apocalypse"],
  [/古惑狼\s*4/, "Crash Bandicoot - The Huge Adventure"],
  [/最终幻想\s*1\s*[+＋]\s*2/, "Final Fantasy I & II - Dawn of Souls"],
  [/忍者神龟\s*2/, "Teenage Mutant Ninja Turtles 2 - Battle Nexus"],
  [/泡泡龙/, "Super Bust-A-Move"],
  [/雷曼\s*4/, "Rayman - Hoodlum's Revenge"],
  [/世界传说.*换装迷宫\s*3/, "Tales of the World - Narikiri Dungeon 3"],
  [/龙珠大冒险/, "Dragon Ball - Advanced Adventure"],
];

const CN_SERIES_ALIASES = [
  [/超级马里奥兄弟/g, "Super Mario Bros"],
  [/马里奥赛车/g, "Mario Kart"],
  [/马里奥派对/g, "Mario Party"],
  [/马里奥/g, "Mario"],
  [/塞尔达传说/g, "The Legend of Zelda"],
  [/火焰之纹章|火焰纹章/g, "Fire Emblem"],
  [/最终幻想/g, "Final Fantasy"],
  [/勇者斗恶龙/g, "Dragon Quest"],
  [/星之卡比/g, "Kirby"],
  [/洛克人/g, "Mega Man"],
  [/魂斗罗/g, "Contra"],
  [/恶魔城/g, "Castlevania"],
  [/忍者龙剑传/g, "Ninja Gaiden"],
  [/合金弹头/g, "Metal Slug"],
  [/拳皇/g, "King of Fighters"],
  [/街头霸王/g, "Street Fighter"],
  [/刺猬索尼克|索尼克/g, "Sonic"],
  [/俄罗斯方块/g, "Tetris"],
  [/吃豆人/g, "Pac-Man"],
  [/炸弹人/g, "Bomberman"],
  [/牧场物语/g, "Harvest Moon"],
  [/黄金太阳/g, "Golden Sun"],
  [/逆转裁判/g, "Ace Attorney"],
  [/动物森友会/g, "Animal Crossing"],
  [/大金刚/g, "Donkey Kong"],
  [/瓦里奥/g, "Wario"],
  [/耀西/g, "Yoshi"],
  [/银河战士|密特罗德/g, "Metroid"],
  [/浪漫沙加/g, "Romancing SaGa"],
  [/圣剑传说/g, "Secret of Mana"],
  [/时空之轮/g, "Chrono Trigger"],
  [/幻想传说/g, "Tales of Phantasia"],
  [/超级机器人大战|机战/g, "Super Robot Taisen"],
  [/实况足球/g, "Winning Eleven"],
  [/龙珠/g, "Dragon Ball"],
  [/海贼王/g, "One Piece"],
  [/火影忍者/g, "Naruto"],
  [/名侦探柯南/g, "Detective Conan"],
  [/哆啦A梦/g, "Doraemon"],
  [/蜡笔小新/g, "Crayon Shin-chan"],
  [/数码宝贝|数码怪兽/g, "Digimon"],
  [/游戏王/g, "Yu-Gi-Oh"],
  [/高达/g, "Gundam"],
  [/网球王子/g, "Prince of Tennis"],
  [/忍者神龟/g, "Teenage Mutant Ninja Turtles"],
  [/蜘蛛侠/g, "Spider-Man"],
  [/哈利波特|哈里波特/g, "Harry Potter"],
  [/指环王/g, "The Lord of the Rings"],
  [/星球大战/g, "Star Wars"],
  [/波斯王子/g, "Prince of Persia"],
  [/古墓丽影/g, "Tomb Raider"],
  [/极品飞车/g, "Need for Speed"],
  [/模拟人生/g, "The Sims"],
  [/乐高/g, "LEGO"],
  [/冰河世纪/g, "Ice Age"],
  [/海绵宝宝/g, "SpongeBob"],
  [/真人快打/g, "Mortal Kombat"],
  [/铁拳/g, "Tekken"],
];
const CN_POKE_VERSIONS = [
  ["绿宝石", "emerald"], ["红宝石", "ruby"], ["蓝宝石", "sapphire"],
  ["火红", "firered"], ["叶绿", "leafgreen"], ["心金", "heartgold"], ["魂银", "soulsilver"],
  ["钻石", "diamond"], ["珍珠", "pearl"], ["白金", "platinum"], ["水晶", "crystal"],
  ["黑2", "black 2"], ["白2", "white 2"], ["黑", "black"], ["白", "white"],
  ["金", "gold"], ["银", "silver"], ["红", "red"], ["蓝", "blue"], ["绿", "green"], ["黄", "yellow"],
  ["皮卡丘", "pikachu"], ["不可思议的迷宫", "mystery dungeon"], ["弹珠台", "pinball"],
];

/**
 * 标题归一化：兼容全角标点（NFKC）、去重音、去括号/地区/语言/版本/汉化标签、
 * 统一 & 与 _，并保留中日韩/拉丁等所有 Unicode 字母数字。
 */
function normalizeTitle(raw) {
  let t = String(raw || "")
    .normalize("NFKC")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC");
  // 去掉各种括号内的地区/语言/版本/标签（半角与全角）
  t = t.replace(/\([^)]*\)|\[[^\]]*\]|【[^】]*】|「[^」]*」|『[^』]*』|《[^》]*》|〔[^〕]*〕/g, " ");
  // 去掉方括号外的常见汉化/版本/语言标记
  t = t.replace(
    /(?:简体中文|繁体中文|中文版|汉化版|汉化修正版|汉化|中文化|简体版|繁体版|简中版|繁中版|中文|日文版|英文版|日版|美版|欧版|修正版|测试版|试玩版|正式版|完全版|漢化版|繁體中文|簡體中文|日本語版|英語版|한글판)/g,
    " "
  );
  // 去掉括号外的版本号/修订号，如 v1.1 / Ver.1.2 / Rev 1
  t = t.replace(/\b(?:v|ver\.?|version)\s*\d+(?:\.\d+)*[a-z]?\b/gi, " ");
  t = t.replace(/\b(?:rev(?:ision)?\.?)\s*\d+\b/gi, " ");
  // libretro-thumbnails 会把 & 写成 _，两边都归一成空格即可对齐
  t = t.toLowerCase().replace(/&/g, " ");
  t = t.replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
  const tokens = t.split(" ").filter((w) => w && !GENERIC_TITLE_WORDS.has(w));
  return tokens.join(" ");
}

/** 同名作品多地区版本时，优先英文封面（USA / World / Europe）。 */
function regionScore(baseName) {
  const s = String(baseName || "").toLowerCase();
  let score = 0;
  if (/\(usa|\(u\)|\(us\)/.test(s)) score += 4;
  if (/\(world|\(w\)/.test(s)) score += 3;
  if (/\(europe|\(e\)/.test(s)) score += 2;
  if (/\(japan|\(j\)/.test(s)) score += 1;
  return score;
}

function buildPreparedIndex(repo, files) {
  const exact = new Map();
  const entries = [];
  for (const rel of files) {
    let folder = -1;
    for (let i = 0; i < THUMB_FOLDERS.length; i++) {
      if (rel.startsWith(THUMB_FOLDERS[i])) {
        folder = i;
        break;
      }
    }
    if (folder < 0) continue;
    const file = rel.slice(rel.indexOf("/") + 1);
    const base = file.replace(/\.(png|jpe?g|webp|gif)$/i, "");
    const norm = normalizeTitle(base);
    if (!norm) continue;
    const entry = {
      repo,
      path: rel,
      base,
      norm,
      tokens: norm.split(" "),
      folder,
      region: regionScore(base),
    };
    entries.push(entry);
    let list = exact.get(norm);
    if (!list) {
      list = [];
      exact.set(norm, list);
    }
    list.push(entry);
  }
  return { repo, exact, entries };
}

// 从 cheat-game-zh.js 的完整中文名反向生成的「中文名 -> 英文官方名」字典
let CN_EXACT_ALIASES = new Map();
try {
  const rawAliases = require("./game-aliases-zh.json");
  for (const [zh, en] of Object.entries(rawAliases)) {
    const key = normalizeTitle(zh);
    if (key && !CN_EXACT_ALIASES.has(key)) CN_EXACT_ALIASES.set(key, en);
  }
} catch {}

/** 返回原文件名以及由常见中文命名推导出的英文标题候选。 */
function titleAliases(raw) {
  const original = String(raw || "");
  const out = [original];
  const exactKey = normalizeTitle(original);
  if (exactKey && CN_EXACT_ALIASES.has(exactKey)) out.push(CN_EXACT_ALIASES.get(exactKey));
  if (!/[\u3400-\u9fff]/.test(original)) return Array.from(new Set(out));

  for (const [re, en] of CN_TITLE_OVERRIDES) {
    if (re.test(original)) {
      re.lastIndex = 0;
      out.push(en);
    }
    re.lastIndex = 0;
  }

  let poke = original.replace(/宝可梦|口袋妖怪|口袋怪兽|神奇宝贝/g, "Pokemon");
  if (poke !== original) {
    for (const [cn, en] of CN_POKE_VERSIONS) {
      if (poke.includes(cn)) poke = poke.split(cn).join(` ${en} `);
    }
    poke = poke.replace(/[\u3400-\u9fff]+/g, " ");
    if (normalizeTitle(poke)) out.push(poke);
  }
  for (const [re, en] of CN_SERIES_ALIASES) {
    if (!re.test(original)) {
      re.lastIndex = 0;
      continue;
    }
    re.lastIndex = 0;
    const mapped = original.replace(re, en).replace(/[\u3400-\u9fff]+/g, " ");
    if (normalizeTitle(mapped)) out.push(mapped);
  }
  return Array.from(new Set(out));
}

function matchPreparedOne(prepared, romName, opts) {
  const qNorm = normalizeTitle(romName);
  if (!qNorm) return null;
  let candidates = prepared.exact.get(qNorm);
  if (!candidates) {
    // 轻微差异（副标题、标点）用 token Dice 相似度，阈值取高避免串台。
    const qTokens = new Set(qNorm.split(" "));
    let best = null;
    let bestScore = 0;
    for (const entry of prepared.entries) {
      if (Math.abs(entry.tokens.length - qTokens.size) > 2) continue;
      const eTokens = new Set(entry.tokens);
      let common = 0;
      for (const token of eTokens) if (qTokens.has(token)) common++;
      if (!common) continue;
      const score = (2 * common) / (eTokens.size + qTokens.size);
      if (score > bestScore + 1e-9 || (Math.abs(score - bestScore) < 1e-9 && entry.region > (best ? best.region : -1))) {
        bestScore = score;
        best = entry;
      }
    }
    if (best && bestScore >= 0.9) candidates = [best];
  }
  if (!candidates && opts && opts.loose) {
    // ROM 内部标题常被截断（如 12~21 字节）或省略空格：做前缀匹配，
    // 但只有归一后唯一命中同一标题时才采用，避免把续作/同系列认错。
    const qCompact = qNorm.replace(/ /g, "");
    if (qCompact.length >= 6) {
      const qTokens = qNorm.split(" ");
      const groups = new Map();
      for (const entry of prepared.entries) {
        const cNorm = entry.norm;
        const cCompact = cNorm.replace(/ /g, "");
        let hit = cNorm.startsWith(qNorm + " ") || cCompact.startsWith(qCompact);
        if (!hit && entry.tokens.length >= qTokens.length) {
          hit = qTokens.every((tok, i) =>
            entry.tokens[i] === tok ||
            (i === qTokens.length - 1 && tok.length >= 3 && entry.tokens[i].startsWith(tok))
          );
        }
        if (!hit) continue;
        const prev = groups.get(cNorm);
        if (!prev || entry.region > prev.region || (entry.region === prev.region && entry.folder < prev.folder)) {
          groups.set(cNorm, entry);
        }
      }
      if (groups.size === 1) candidates = Array.from(groups.values());
    }
  }
  if (!candidates || !candidates.length) return null;
  const penalty = (entry) => {
    const base = entry.base.toLowerCase();
    let p = 0;
    for (const tag of ["virtual console", "collection", "proto", "beta", "demo", "kiosk", "unl", "aftermarket", "sample", "promo", "hack"]) {
      if (base.includes(tag)) p += 4;
    }
    return p;
  };
  const sorted = candidates.slice().sort((a, b) =>
    a.folder - b.folder ||
    penalty(a) - penalty(b) ||
    b.region - a.region ||
    a.path.localeCompare(b.path)
  );
  return sorted[0];
}

function matchPrepared(prepared, romName, opts) {
  for (const alias of titleAliases(romName)) {
    const hit = matchPreparedOne(prepared, alias, opts);
    if (hit) return hit;
  }
  return null;
}

function imageExtFromBuffer(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (buf.toString("ascii", 0, 3) === "GIF") return "gif";
  return null;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({}, options, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

function createBoxartService(opts) {
  const saveDir = opts.saveDir;
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const env = opts.env || process.env;
  const cacheDir = path.join(saveDir, ".retrotoys", "boxart");
  const indexDir = path.join(cacheDir, ".index");
  const cdnBase = String(env.RETRO_BOXART_CDN_BASE || "https://cdn.jsdelivr.net/gh/libretro-thumbnails").replace(/\/+$/, "");
  const treeApi = String(env.RETRO_BOXART_TREE_API || "https://api.github.com/repos/libretro-thumbnails").replace(/\/+$/, "");
  const githubToken = String(env.RETRO_BOXART_GITHUB_TOKEN || "");
  const disabled = env.RETRO_BOXART_DISABLED === "1";
  const fallbackRaw = env.RETRO_BOXART_CDN_FALLBACKS === undefined
    ? DEFAULT_CDN_FALLBACKS
    : String(env.RETRO_BOXART_CDN_FALLBACKS || "");
  const cdnFallbacks = fallbackRaw.split(",").map((s) => s.trim()).filter(Boolean);

  const preparedCache = new Map(); // repo -> { prepared, expires }
  const indexInflight = new Map();
  const indexFailedAt = new Map();
  const scrapeInflight = new Map();
  const thumbInflight = new Map();

  function indexFileOf(repo) {
    return path.join(indexDir, repo.replace(/[^A-Za-z0-9_.-]/g, "_") + ".json");
  }

  async function readDiskIndex(repo) {
    try {
      const data = JSON.parse(await fsp.readFile(indexFileOf(repo), "utf8"));
      if (!data || data.repo !== repo || !Array.isArray(data.files) || !data.files.length) return null;
      return { repo, fetchedAt: Number(data.fetchedAt) || 0, files: data.files };
    } catch {
      return null;
    }
  }

  async function writeDiskIndex(repo, data) {
    await fsp.mkdir(indexDir, { recursive: true });
    const file = indexFileOf(repo);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data));
    await fsp.rename(tmp, file);
  }

  async function fetchIndex(repo) {
    const url = `${treeApi}/${encodeURIComponent(repo)}/git/trees/HEAD?recursive=1`;
    const headers = { "User-Agent": "RetroToys", Accept: "application/vnd.github+json" };
    if (githubToken) headers.Authorization = `Bearer ${githubToken}`;
    const res = await fetchWithTimeout(url, { headers, redirect: "follow" }, INDEX_TIMEOUT_MS);
    if (!res.ok) throw new Error(`index HTTP ${res.status}`);
    const data = await res.json();
    if (!data || !Array.isArray(data.tree)) throw new Error("invalid tree payload");
    const files = [];
    for (const node of data.tree) {
      if (!node || node.type !== "blob" || typeof node.path !== "string") continue;
      if (!/\.(png|jpe?g|webp|gif)$/i.test(node.path)) continue;
      if (THUMB_FOLDERS.some((prefix) => node.path.startsWith(prefix))) files.push(node.path);
    }
    if (!files.length) throw new Error("empty thumbnail index");
    return { repo, fetchedAt: Date.now(), files };
  }

  async function getPreparedIndex(repo) {
    if (disabled) return null;
    const cached = preparedCache.get(repo);
    if (cached && cached.expires > Date.now()) return cached.prepared;
    if (indexInflight.has(repo)) return indexInflight.get(repo);

    const task = (async () => {
      const disk = await readDiskIndex(repo);
      if (disk && Date.now() - disk.fetchedAt < TREE_TTL_MS) {
        return buildPreparedIndex(repo, disk.files);
      }
      const failedAt = indexFailedAt.get(repo);
      if (failedAt && Date.now() - failedAt < NEG_TTL_MS) {
        return disk ? buildPreparedIndex(repo, disk.files) : null;
      }
      try {
        const fresh = await fetchIndex(repo);
        await writeDiskIndex(repo, fresh).catch(() => {});
        indexFailedAt.delete(repo);
        return buildPreparedIndex(repo, fresh.files);
      } catch (err) {
        indexFailedAt.set(repo, Date.now());
        log("boxart index failed", repo, err && err.message);
        if (disk) return buildPreparedIndex(repo, disk.files);
        return null;
      }
    })();

    indexInflight.set(repo, task);
    try {
      const prepared = await task;
      if (prepared) {
        const stale = indexFailedAt.has(repo);
        preparedCache.set(repo, {
          prepared,
          expires: Date.now() + (stale ? NEG_TTL_MS : TREE_TTL_MS),
        });
      }
      return prepared;
    } finally {
      indexInflight.delete(repo);
    }
  }

  function systemCacheDir(system) {
    return path.join(cacheDir, String(system || "misc").replace(/[^A-Za-z0-9_-]/g, "_"));
  }

  function cacheFileCandidates(game) {
    const dir = systemCacheDir(game.system);
    return IMAGE_EXTS.map((ext) => path.join(dir, `${game.id}.${ext}`));
  }

  async function findCached(game) {
    for (const abs of cacheFileCandidates(game)) {
      const stat = await fsp.stat(abs).catch(() => null);
      if (stat && stat.isFile() && stat.size > 0) return abs;
    }
    return null;
  }

  function thumbDirOf(system) {
    return path.join(cacheDir, ".thumbs", String(system || "misc").replace(/[^A-Za-z0-9_-]/g, "_"));
  }

  function thumbPathOf(game) {
    return path.join(thumbDirOf(game.system), `${game.id}.webp`);
  }

  /**
   * 为卡片列表生成小尺寸 WebP 缩略图（360px 宽）。
   * 中继 2Mbps 下原图单张平均 270KB，缩略图约 15~25KB，首屏能快一个数量级。
   * 依赖系统 vips 或 ImageMagick convert；都没有时返回 null，调用方回退原图。
   */
  async function ensureThumbnail(game, sourceAbs) {
    if (!game || !game.id || !sourceAbs) return null;
    const srcStat = await fsp.stat(sourceAbs).catch(() => null);
    if (!srcStat || !srcStat.isFile()) return null;
    const dest = thumbPathOf(game);
    const dstStat = await fsp.stat(dest).catch(() => null);
    if (dstStat && dstStat.isFile() && dstStat.size > 0 && dstStat.mtimeMs >= srcStat.mtimeMs) {
      return dest;
    }
    if (thumbInflight.has(dest)) return thumbInflight.get(dest);
    const job = (async () => {
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp.webp`;
      try {
        let ok = false;
        try {
          await execFileAsync("vips", ["thumbnail", sourceAbs, tmp, "360", "--height", "480"], { timeout: 15000 });
          ok = true;
        } catch {}
        if (!ok) {
          try {
            await execFileAsync("convert", [sourceAbs, "-auto-orient", "-thumbnail", "360x480>", "-quality", "80", tmp], { timeout: 15000 });
            ok = true;
          } catch {}
        }
        if (!ok) return null;
        const st = await fsp.stat(tmp).catch(() => null);
        if (!st || !st.isFile() || st.size <= 0) return null;
        await fsp.rename(tmp, dest);
        return dest;
      } catch {
        return null;
      } finally {
        await fsp.unlink(tmp).catch(() => {});
      }
    })();
    thumbInflight.set(dest, job);
    try {
      return await job;
    } finally {
      thumbInflight.delete(dest);
    }
  }

  async function saveCached(game, buf, ext) {
    const dir = systemCacheDir(game.system);
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, `${game.id}.${ext}`);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, target);
    // 换格式（例如强制刷新时 png 变 jpg）时移除旧扩展名。
    for (const old of cacheFileCandidates(game)) {
      if (old !== target) await fsp.unlink(old).catch(() => {});
    }
    // 封面内容变化后缩略图随之失效，下次显示时重新生成。
    await fsp.unlink(thumbPathOf(game)).catch(() => {});
    return target;
  }

  function imageUrlsOf(repo, relPath) {
    const encodedRepo = encodeURIComponent(repo);
    const encodedPath = relPath.split("/").map((seg) => encodeURIComponent(seg)).join("/");
    const urls = [`${cdnBase}/${encodedRepo}/master/${encodedPath}`];
    for (const template of cdnFallbacks) {
      urls.push(template.replace(/\{repo\}/g, encodedRepo).replace(/\{path\}/g, encodedPath));
    }
    return urls;
  }

  async function downloadImage(repo, relPath) {
    let lastError = null;
    for (const url of imageUrlsOf(repo, relPath)) {
      try {
        // 不自动跟随重定向：jsDelivr 对超大仓库会 301 到 raw.githubusercontent.com，
        // 该域名在部分网络不可达，直接换下一个镜像比等超时快得多。
        const res = await fetchWithTimeout(url, {
          headers: { "User-Agent": "RetroToys", Accept: "image/*" },
          redirect: "manual",
        }, IMAGE_TIMEOUT_MS);
        if (res.status >= 300 && res.status < 400) {
          if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
          throw new Error(`image redirect ${res.status}`);
        }
        if (!res.ok) {
          if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
          throw new Error(`image HTTP ${res.status}`);
        }
        const len = Number(res.headers.get("content-length") || 0);
        if (len > MAX_IMAGE_BYTES) {
          if (res.body && res.body.cancel) res.body.cancel().catch(() => {});
          throw new Error("image too large");
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length || buf.length > MAX_IMAGE_BYTES) throw new Error("image size invalid");
        const ext = imageExtFromBuffer(buf);
        if (!ext) throw new Error("not an image");
        return { buf, ext, url };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error("image download failed");
  }

  async function scrapeGame(game, options) {
    const force = Boolean(options && options.force);
    const romInfo = options && options.romInfo ? options.romInfo : null;
    const getCrc = options && typeof options.getCrc === "function" ? options.getCrc : null;
    if (disabled) return { status: "error", reason: "disabled" };
    if (!game || !game.id || !game.system) return { status: "not_found", reason: "invalid_game" };
    if (!force) {
      const exists = await findCached(game);
      if (exists) return { status: "exists" };
    }
    const repos = SYSTEM_REPOS[game.system];
    if (!repos || !repos.length) return { status: "not_found", reason: "unsupported_system" };

    // 匹配候选顺序：卡带编号/编号反查的官方标题 → 文件名与中文别名 → ROM 内部标题
    const queries = [];
    const seenQueries = new Set();
    const addQuery = (text, loose) => {
      if (typeof text !== "string" || !text.trim()) return;
      const key = `${loose ? "L" : "E"}:${text}`;
      if (seenQueries.has(key)) return;
      seenQueries.add(key);
      queries.push({ text, loose: Boolean(loose) });
    };
    if (romInfo && romInfo.serial) {
      const mapped = GBA_SERIALS[String(romInfo.serial).toUpperCase()];
      if (Array.isArray(mapped)) for (const name of mapped) addQuery(name, false);
    }
    addQuery(game.name, false);
    if (romInfo && romInfo.title && romInfo.title.length >= 3) addQuery(romInfo.title, true);

    const flightKey = `${game.id}|${force ? "force" : "normal"}`;
    if (scrapeInflight.has(flightKey)) return scrapeInflight.get(flightKey);
    const run = (async () => {
      const preparedRepos = [];
      for (const repo of repos) {
        const prepared = await getPreparedIndex(repo);
        if (prepared) preparedRepos.push({ repo, prepared });
      }
      if (!preparedRepos.length) return { status: "error", reason: "index_unavailable" };

      let matchedAny = false;
      let lastError = "";
      const tryQueries = async (list) => {
        for (const { repo, prepared } of preparedRepos) {
          for (const q of list) {
            const match = matchPrepared(prepared, q.text, { loose: q.loose });
            if (!match) continue;
            matchedAny = true;
            try {
              const { buf, ext } = await downloadImage(repo, match.path);
              await saveCached(game, buf, ext);
              return {
                status: "found",
                repository: repo,
                file: match.base + "." + ext,
                path: match.path,
              };
            } catch (err) {
              lastError = String((err && err.message) || err);
              log("boxart download failed", game.name, repo, lastError);
            }
          }
        }
        return null;
      };

      const first = await tryQueries(queries);
      if (first) return first;

      // 名称/标题都没命中时，用 ROM CRC32 对 No-Intro RDB 反查官方标题（覆盖
      // 任意重命名、外语文件名与各版本的原版 ROM；中文改版一般走前面的标题/编号）
      if (getCrc) {
        const crcMap = loadTitleDb(game.system);
        if (crcMap) {
          try {
            const crc = await getCrc();
            const mapped = crc ? crcMap[String(crc).toLowerCase()] : "";
            if (mapped) {
              const second = await tryQueries([{ text: mapped, loose: false }]);
              if (second) return second;
            }
          } catch (err) {
            log("boxart crc lookup failed", game.name, err && err.message);
          }
        }
      }
      if (matchedAny) return { status: "error", reason: lastError || "download_failed" };
      return { status: "not_found", reason: "no_match" };
    })();
    scrapeInflight.set(flightKey, run);
    try {
      return await run;
    } finally {
      scrapeInflight.delete(flightKey);
    }
  }

  return {
    disabled,
    cacheDir,
    systemRepos: SYSTEM_REPOS,
    findCached,
    ensureThumbnail,
    scrapeGame,
    normalizeTitle,
    // 供测试/诊断用
    getPreparedIndex,
  };
}

module.exports = {
  createBoxartService,
  SYSTEM_REPOS,
  normalizeTitle,
  buildPreparedIndex,
  matchPrepared,
  titleAliases,
  loadTitleDb,
  imageExtFromBuffer,
};
