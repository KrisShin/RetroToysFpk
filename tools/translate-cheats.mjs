#!/usr/bin/env node
/**
 * 把已生成的 app/www/cheats/**\/*.json 里的 desc 做离线汉化。
 *
 * 用法：
 *   node tools/translate-cheats.mjs [码库目录]
 *
 * 只改 desc，不动 code；无法完整翻译的条目保留英文，避免中英混杂。
 * 翻译规则见 tools/cheat-zh.mjs。
 */
import fs from "node:fs";
import path from "node:path";
import { translateCheatDesc } from "./cheat-zh.mjs";

const root = path.resolve(process.argv[2] || path.join("app", "www", "cheats"));

let files = 0;
let total = 0;
let translated = 0;
let games = 0;
let bytes = 0;

for (const sys of fs.readdirSync(root)) {
    const sysDir = path.join(root, sys);
    if (!fs.statSync(sysDir).isDirectory()) continue;
    for (const file of fs.readdirSync(sysDir)) {
        if (!file.endsWith(".json")) continue;
        const abs = path.join(sysDir, file);
        const data = JSON.parse(fs.readFileSync(abs, "utf8"));
        for (const name of Object.keys(data)) {
            games++;
            const list = data[name];
            if (!Array.isArray(list)) continue;
            for (const c of list) {
                total++;
                const next = translateCheatDesc(c.desc);
                if (next !== c.desc) {
                    c.desc = next;
                    translated++;
                }
            }
        }
        const json = JSON.stringify(data);
        fs.writeFileSync(abs, json);
        bytes += Buffer.byteLength(json);
        files++;
    }
}

console.log(
    `cheats: ${files} files, ${games} games, ${total} cheats, ` +
    `translated ${translated} (${total ? ((translated / total) * 100).toFixed(1) : 0}%), ` +
    `${(bytes / 1024 / 1024).toFixed(2)} MB -> ${root}`
);
