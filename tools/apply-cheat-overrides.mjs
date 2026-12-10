#!/usr/bin/env node
/**
 * 对已生成的码库应用人工修订（tools/cheat-overrides.json）。
 *
 * 用途：libretro 原始码不一定适配所有 ROM 版本，或者描述有误导性。这里按
 * 系统/游戏/代码精确匹配，做重命名或追加更可靠的替代代码；不改动其它条目。
 *
 * 用法：node tools/apply-cheat-overrides.mjs [码库目录]
 */
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2] || path.join("app", "www", "cheats"));
const overrideFile = path.join(path.dirname(new URL(import.meta.url).pathname), "cheat-overrides.json");
const overrides = JSON.parse(fs.readFileSync(overrideFile, "utf8"));

let renamed = 0;
let removed = 0;
let added = 0;

for (const [system, games] of Object.entries(overrides)) {
    const dir = path.join(root, system);
    if (!fs.existsSync(dir)) continue;
    for (const [gameName, rule] of Object.entries(games)) {
        const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
        for (const file of files) {
            const abs = path.join(dir, file);
            const data = JSON.parse(fs.readFileSync(abs, "utf8"));
            const list = data[gameName];
            if (!Array.isArray(list)) continue;
            const remove = new Set(rule.remove || []);
            if (remove.size) {
                for (let i = list.length - 1; i >= 0; i--) {
                    if (remove.has(list[i].code)) {
                        list.splice(i, 1);
                        removed++;
                    }
                }
            }
            const rename = rule.rename || {};
            for (const cheat of list) {
                if (rename[cheat.code] && cheat.desc !== rename[cheat.code]) {
                    cheat.desc = rename[cheat.code];
                    renamed++;
                }
            }
            for (const extra of rule.add || []) {
                if (!extra || !extra.desc || !extra.code) continue;
                if (list.some((c) => c.code === extra.code)) continue;
                list.push({ desc: extra.desc, code: extra.code });
                added++;
            }
            fs.writeFileSync(abs, JSON.stringify(data));
        }
    }
}

console.log(`cheat overrides: removed ${removed}, renamed ${renamed}, added ${added} -> ${root}`);
