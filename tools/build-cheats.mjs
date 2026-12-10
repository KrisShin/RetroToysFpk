#!/usr/bin/env node
/**
 * 从 libretro-database 的 cht/ 生成 EmulatorJS 动态金手指码库。
 *
 * 用法：
 *   node tools/build-cheats.mjs <libretro-database 目录> [输出目录]
 *
 * 默认输出 app/www/cheats/<system>/<ejs-system>.json：
 *   - 目录名用 RetroToys 自己的系统 key（segaMD、gb…），因为同一核心可能
 *     被多个系统复用；
 *   - 文件名用 EmulatorJS getCore(true) 实际会请求的 key（genesis_plus_gx
 *     在 4.3 的 consts 顺序里先命中 segaMS，所以 Sega 各目录里都是
 *     segaMS.json）。play.js 把 EJS_cheatPath 指向当前系统目录。
 *
 * 数据来源：https://github.com/libretro/libretro-database （CC-BY-SA 4.0）。
 * 生成物是改编数据，按 CC-BY-SA 4.0 分发；README.md 会写入来源与署名。
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { translateCheatDesc } from "./cheat-zh.mjs";

const [, , dbDirArg, outDirArg] = process.argv;
if (!dbDirArg) {
    console.error("用法: node tools/build-cheats.mjs <libretro-database 目录> [输出目录]");
    process.exit(2);
}
const DB_DIR = path.resolve(dbDirArg);
const OUT_DIR = path.resolve(outDirArg || path.join("app", "www", "cheats"));

// 人工修订：按系统/游戏/代码精确匹配，重命名误导性描述或补充更可靠的代码。
const OVERRIDES = JSON.parse(
    fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "cheat-overrides.json"), "utf8")
);

/**
 * RetroToys 系统 -> { cht 目录, EmulatorJS 会请求的文件名 }。
 * ejsFiles 只放实际会用到的默认核心；例如 GB/GBC 默认 gambatte -> gb.json，
 * 不复制 gba.json，避免把同一份数据存两遍。
 */
const SYSTEMS = {
    nes: { folders: ["Nintendo - Nintendo Entertainment System", "Nintendo - Family Computer Disk System"], ejsFiles: ["nes"] },
    snes: { folders: ["Nintendo - Super Nintendo Entertainment System", "Nintendo - Satellaview"], ejsFiles: ["snes"] },
    gb: { folders: ["Nintendo - Game Boy", "Nintendo - Game Boy Color"], ejsFiles: ["gb"] },
    gbc: { folders: ["Nintendo - Game Boy", "Nintendo - Game Boy Color"], ejsFiles: ["gb"] },
    gba: { folders: ["Nintendo - Game Boy Advance"], ejsFiles: ["gba"] },
    segaMD: { folders: ["Sega - Mega Drive - Genesis"], ejsFiles: ["segaMS"] },
    sega32x: { folders: ["Sega - 32X"], ejsFiles: ["segaMS"] },
    segaMS: { folders: ["Sega - Master System - Mark III"], ejsFiles: ["segaMS"] },
    segaGG: { folders: ["Sega - Game Gear"], ejsFiles: ["segaMS"] },
    segaCD: { folders: ["Sega - Mega-CD - Sega CD"], ejsFiles: ["segaMS"] },
    arcade: { folders: ["FBNeo - Arcade Games"], ejsFiles: ["arcade"] },
    atari2600: { folders: ["Atari - 2600"], ejsFiles: ["atari2600"] },
    atari7800: { folders: ["Atari - 7800"], ejsFiles: ["atari7800"] },
    atari5200: { folders: ["Atari - 5200"], ejsFiles: ["atari5200"] },
    pce: { folders: ["NEC - PC Engine - TurboGrafx 16", "NEC - PC Engine CD - TurboGrafx-CD"], ejsFiles: ["pce"] },
    ngp: { folders: ["SNK - Neo Geo Pocket", "SNK - Neo Geo Pocket Color"], ejsFiles: ["ngp"] },
    ws: { folders: ["Bandai - WonderSwan", "Bandai - WonderSwan Color"], ejsFiles: ["ws"] },
    lynx: { folders: ["Atari - Lynx"], ejsFiles: ["lynx"] },
    vb: { folders: ["Nintendo - Virtual Boy"], ejsFiles: ["vb"] },
    coleco: { folders: ["Coleco - ColecoVision"], ejsFiles: ["coleco"] },
    amiga: { folders: [], ejsFiles: ["amiga"] },
    c64: { folders: [], ejsFiles: ["vice_x64"] },
    cpc: { folders: ["Amstrad - GX4000"], ejsFiles: ["cap32", "crocods"] },
    zx: { folders: ["Sinclair - ZX Spectrum +3"], ejsFiles: ["fuse"] },
};

// 同一清理规则用于 ROM 文件名与码库 key：EmulatorJS 在自动匹配前会
// 去掉 ROM 名的 (...) / [...] 标签，所以 key 也必须去掉才会命中。
function cleanGameName(name) {
    return name
        .replace(/\.[^.]+$/, "")
        .replace(/\((?:code\s*breaker|game\s*shark|game\s*genie|action\s*replay|pro\s*action\s*replay|par|raw|hack|trainer)\)/gi, " ")
        .replace(/\([^)]*\)/g, " ")
        .replace(/\[[^\]]*\]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function unquote(raw) {
    let v = raw.trim();
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
        v = v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    return v.trim();
}

function parseCht(file) {
    const text = fs.readFileSync(file, "utf8");
    const byIndex = new Map();
    for (const line of text.split(/\r?\n/)) {
        const m = /^\s*cheat(\d+)_(desc|code|enable)\s*=\s*(.*)$/.exec(line);
        if (!m) continue;
        const idx = Number(m[1]);
        const key = m[2];
        const value = unquote(m[3]);
        let item = byIndex.get(idx);
        if (!item) {
            item = { desc: "", code: "" };
            byIndex.set(idx, item);
        }
        if (key === "desc" || key === "code") item[key] = value;
    }
    const out = [];
    for (const idx of [...byIndex.keys()].sort((a, b) => a - b)) {
        const item = byIndex.get(idx);
        if (!item.desc || !item.code) continue;
        // 控制字符会让 JSON/前端显示异常；超长字段与后端 API 的限制保持一致。
        if (/[\u0000-\u001f\u007f]/.test(item.desc) || /[\u0000-\u001f\u007f]/.test(item.code)) continue;
        if (item.desc.length > 120 || item.code.length > 512) continue;
        // 描述离线汉化；无法完整翻译的条目保留英文。
        out.push({ desc: translateCheatDesc(item.desc), code: item.code });
    }
    return out;
}

function loadSystem(system) {
    const games = new Map();
    let files = 0;
    for (const folder of system.folders) {
        const dir = path.join(DB_DIR, "cht", folder);
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            console.warn(`warn: 缺少目录 ${dir}`);
            continue;
        }
        for (const ent of entries) {
            if (!ent.isFile() || !/\.cht$/i.test(ent.name)) continue;
            files++;
            const gameName = cleanGameName(ent.name);
            if (!gameName) continue;
            const cheats = parseCht(path.join(dir, ent.name));
            if (!cheats.length) continue;
            let list = games.get(gameName);
            if (!list) {
                list = [];
                games.set(gameName, list);
            }
            const seen = new Set(list.map((c) => c.desc + "\u0000" + c.code));
            for (const c of cheats) {
                const k = c.desc + "\u0000" + c.code;
                if (seen.has(k)) continue;
                seen.add(k);
                list.push(c);
            }
        }
    }
    // 按游戏名排序，方便前端下拉列表稳定展示。
    const sorted = {};
    for (const name of [...games.keys()].sort((a, b) => a.localeCompare(b, "en"))) {
        sorted[name] = games.get(name);
    }
    return { games: sorted, files };
}

// 每次全量重建，避免旧系统的文件残留在包里。
fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });
const manifest = { source: "https://github.com/libretro/libretro-database", license: "CC-BY-SA-4.0", generatedAt: new Date().toISOString(), commit: "", systems: {} };
try {
    manifest.commit = execFileSync("git", ["-C", DB_DIR, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch {}

let totalGames = 0;
let totalCheats = 0;
let totalBytes = 0;

for (const [systemKey, system] of Object.entries(SYSTEMS)) {
    const { games, files } = loadSystem(system);
    for (const [gameName, rule] of Object.entries(OVERRIDES[systemKey] || {})) {
        const list = games[gameName];
        if (!Array.isArray(list)) continue;
        const remove = new Set(rule.remove || []);
        if (remove.size) {
            for (let i = list.length - 1; i >= 0; i--) {
                if (remove.has(list[i].code)) list.splice(i, 1);
            }
        }
        for (const cheat of list) {
            if (rule.rename && rule.rename[cheat.code]) cheat.desc = rule.rename[cheat.code];
        }
        for (const extra of rule.add || []) {
            if (extra && extra.desc && extra.code && !list.some((c) => c.code === extra.code)) {
                list.push({ desc: extra.desc, code: extra.code });
            }
        }
    }
    const gameCount = Object.keys(games).length;
    let cheatCount = 0;
    for (const list of Object.values(games)) cheatCount += list.length;
    const json = JSON.stringify(games);
    const bytes = Buffer.byteLength(json);
    if (gameCount === 0) {
        // Atari/Coleco/FBNeo 等系统的 cht 使用 address/value 字段而不是
        // 代码字符串，EmulatorJS 的 {desc, code} JSON 无法表达；不生成空文件，
        // 让内置菜单隐藏“从数据库导入”，用户仍可手动输入。
        manifest.systems[systemKey] = {
            chtFiles: files,
            games: 0,
            cheats: 0,
            files: [],
            bytes: 0,
            skipped: "cht uses address/value fields, not string codes",
        };
        console.log(`${systemKey.padEnd(10)} ${String(files).padStart(5)} cht  skipped (address/value only)`);
        continue;
    }
    const sysDir = path.join(OUT_DIR, systemKey);
    fs.mkdirSync(sysDir, { recursive: true });
    for (const ejsFile of system.ejsFiles) {
        fs.writeFileSync(path.join(sysDir, `${ejsFile}.json`), json);
    }
    totalGames += gameCount;
    totalCheats += cheatCount;
    totalBytes += bytes;
    manifest.systems[systemKey] = {
        chtFiles: files,
        games: gameCount,
        cheats: cheatCount,
        files: system.ejsFiles.map((f) => `${systemKey}/${f}.json`),
        bytes,
    };
    console.log(`${systemKey.padEnd(10)} ${String(files).padStart(5)} cht  ${String(gameCount).padStart(5)} games  ${String(cheatCount).padStart(6)} cheats  ${(bytes / 1024 / 1024).toFixed(2)} MB`);
}

fs.writeFileSync(path.join(OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
fs.writeFileSync(
    path.join(OUT_DIR, "README.md"),
    `# RetroToys 金手指码库\n\n` +
    `由 \`tools/build-cheats.mjs\` 从 [libretro-database](${manifest.source}) 的 \`cht/\` 转换生成。\n\n` +
    `- 源仓库：${manifest.source}\n` +
    `- 源提交：\`${manifest.commit || "unknown"}\`\n` +
    `- 生成时间：${manifest.generatedAt}\n` +
    `- 许可：**CC-BY-SA 4.0**（https://creativecommons.org/licenses/by-sa/4.0/）\n\n` +
    `这些 JSON 是 libretro-database 金手指数据的改编版本，按 CC-BY-SA 4.0 分发；\n` +
    `RetroToys 应用代码本身仍按 GPLv3 分发，两者相互独立。\n\n` +
    `\`\`\`\n` +
    `app/www/cheats/<RetroToys 系统 key>/<EmulatorJS system key>.json\n` +
    `\`\`\`\n\n` +
    `- 目录名是 RetroToys 的系统 key；\n` +
    `- 文件名是 EmulatorJS \`getCore(true)\` 实际请求的 key。\n` +
    `  例如 Sega 系列共用 \`genesis_plus_gx\` 时，4.3 的 consts 顺序会先命中\n` +
    `  \`segaMS\`，因此各目录里都是 \`segaMS.json\`。\n` +
    `- \`desc\` 通过 \`tools/cheat-zh.mjs\` 做离线中文映射；未覆盖的长句保留英文。\n`
);
console.log(`\n合计 ${totalGames} games / ${totalCheats} cheats / ${(totalBytes / 1024 / 1024).toFixed(2)} MB -> ${OUT_DIR}`);
