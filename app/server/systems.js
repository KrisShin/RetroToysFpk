"use strict";
/**
 * 系统（主机）与 libretro 核心的映射表。
 * 只收录本应用实际打包的核心（见 tools/build-www.sh 的 CORES 列表）。
 *
 * 字段：
 *   key     —— EmulatorJS 的 EJS_core（system）标识
 *   label   —— 界面显示名
 *   exts    —— 归属该系统的 ROM 扩展名
 *   cores   —— 可用的核心（第一个为默认）
 *   save    —— SRAM 文件后缀（用于界面提示）
 *   bios    —— 需要的 BIOS 包名（对应 <bios>/<name>.zip），null 表示不需要
 *   folder  —— 目录名提示关键字（当扩展名有歧义时优先匹配）
 */

const SYSTEMS = [
  { key: "nes", label: "FC / NES", exts: ["nes", "unf", "unif", "fds"], cores: ["fceumm", "nestopia"], save: "srm", bios: null },
  { key: "snes", label: "SFC / SNES", exts: ["sfc", "smc", "swc", "fig", "bs", "st"], cores: ["snes9x"], save: "srm", bios: null },
  { key: "gb", label: "Game Boy", exts: ["gb", "dmg"], cores: ["gambatte", "mgba"], save: "srm", bios: null },
  { key: "gbc", label: "Game Boy Color", exts: ["gbc"], cores: ["gambatte", "mgba"], save: "srm", bios: null },
  { key: "gba", label: "Game Boy Advance", exts: ["gba"], cores: ["mgba"], save: "srm", bios: "gba" },
  { key: "segaMD", label: "MD / Genesis", exts: ["md", "gen", "smd", "68k", "sgd"], cores: ["genesis_plus_gx", "picodrive"], save: "srm", bios: null },
  { key: "sega32x", label: "32X", exts: ["32x"], cores: ["picodrive"], save: "srm", bios: null },
  { key: "segaMS", label: "Master System", exts: ["sms"], cores: ["smsplus", "genesis_plus_gx"], save: "srm", bios: null },
  { key: "segaGG", label: "Game Gear", exts: ["gg"], cores: ["genesis_plus_gx"], save: "srm", bios: null },
  { key: "segaCD", label: "Mega CD", exts: ["cue", "chd"], cores: ["genesis_plus_gx"], save: "srm", bios: "segacd", folder: ["segacd", "megacd", "sega cd"], folderOnly: true },
  { key: "arcade", label: "街机 (FBNeo)", exts: ["zip", "7z"], cores: ["fbneo", "fbalpha2012_cps1", "fbalpha2012_cps2"], save: null, bios: "arcade", folder: ["arcade", "cps", "neogeo", "mame"] },
  { key: "atari2600", label: "Atari 2600", exts: ["a26"], cores: ["stella2014"], save: null, bios: null },
  { key: "atari7800", label: "Atari 7800", exts: ["a78"], cores: ["prosystem"], save: null, bios: null },
  { key: "atari5200", label: "Atari 5200", exts: ["a52"], cores: ["a5200"], save: "srm", bios: null },
  { key: "pce", label: "PC Engine", exts: ["pce"], cores: ["mednafen_pce"], save: "srm", bios: null },
  { key: "ngp", label: "Neo Geo Pocket", exts: ["ngp", "ngc"], cores: ["mednafen_ngp"], save: "srm", bios: null },
  { key: "ws", label: "WonderSwan", exts: ["ws", "wsc", "pc2"], cores: ["mednafen_wswan"], save: "srm", bios: null },
  { key: "lynx", label: "Atari Lynx", exts: ["lnx"], cores: ["handy"], save: null, bios: "lynx" },
  { key: "vb", label: "Virtual Boy", exts: ["vb", "vboy"], cores: ["beetle_vb"], save: "srm", bios: null },
  { key: "coleco", label: "ColecoVision", exts: ["col", "cv"], cores: ["gearcoleco"], save: "srm", bios: "coleco" },
  { key: "amiga", label: "Amiga", exts: ["adf", "adz", "dms", "fdi", "ipf", "hdf", "lha", "uae"], cores: ["puae"], save: "nvr", bios: "amiga" },
  { key: "c64", label: "Commodore 64", exts: ["d64", "d71", "d81", "t64", "prg", "crt", "x64"], cores: ["vice_x64"], save: "nvr", bios: null },
  { key: "cpc", label: "Amstrad CPC", exts: ["dsk", "sna", "cdt", "voc", "cpr"], cores: ["cap32", "crocods"], save: "SNA", bios: null },
  { key: "zx", label: "ZX Spectrum", exts: ["tzx", "tap", "z80", "rzx", "scl", "trd"], cores: ["fuse"], save: null, bios: null },
];

// 扩展名 -> 系统（无歧义的那些）
const EXT_MAP = new Map();
// 有歧义的扩展名：按目录名/文件名提示再决定
const AMBIGUOUS = new Map();

for (const sys of SYSTEMS) {
  // folderOnly 的扩展名只按目录提示识别，避免 PS1 的 .cue 被误判成 Mega CD
  if (sys.folderOnly) continue;
  for (const ext of sys.exts) {
    if (EXT_MAP.has(ext)) {
      if (!AMBIGUOUS.has(ext)) AMBIGUOUS.set(ext, [EXT_MAP.get(ext)]);
      AMBIGUOUS.get(ext).push(sys.key);
    } else {
      EXT_MAP.set(ext, sys.key);
    }
  }
}

const BY_KEY = new Map(SYSTEMS.map((s) => [s.key, s]));

/** 目录/文件名里的提示词，用于消解扩展名歧义 */
function hintFromPath(relPath) {
  const lower = relPath.toLowerCase();
  for (const sys of SYSTEMS) {
    if (!sys.folder) continue;
    for (const kw of sys.folder) {
      if (lower.includes(kw)) return sys.key;
    }
  }
  return null;
}

/**
 * 依据文件名（以及所在目录）推断系统。
 * 返回 { system, core, ambiguous }
 */
function detectSystem(relPath) {
  const name = relPath.split("/").pop() || relPath;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const hint = hintFromPath(relPath);

  if (AMBIGUOUS.has(ext)) {
    const candidates = AMBIGUOUS.get(ext);
    if (hint && candidates.includes(hint)) return pick(hint, true);
    return pick(candidates[0], true);
  }

  if (EXT_MAP.has(ext)) return pick(EXT_MAP.get(ext), false);
  // folderOnly 的系统（如 Mega CD 的 .cue/.chd）只按目录提示识别
  if (hint) return pick(hint, false);
  return { system: null, core: null, ambiguous: false, ext };
}

function pick(key, ambiguous) {
  const sys = BY_KEY.get(key);
  if (!sys) return { system: null, core: null, ambiguous, ext: null };
  return { system: sys.key, core: sys.cores[0], ambiguous, ext: null };
}

function listSystems() {
  return SYSTEMS.map((s) => ({
    key: s.key,
    label: s.label,
    exts: s.exts,
    cores: s.cores,
    save: s.save,
    bios: s.bios,
  }));
}

function getSystem(key) {
  return BY_KEY.get(key) || null;
}

/** 所有可识别扩展名（用于扫描 ROM 目录） */
function allExtensions() {
  const set = new Set();
  for (const sys of SYSTEMS) for (const ext of sys.exts) set.add(ext);
  return set;
}

module.exports = { SYSTEMS, detectSystem, listSystems, getSystem, allExtensions, BY_KEY };
