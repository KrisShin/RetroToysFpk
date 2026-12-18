import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { createBoxartService, normalizeTitle, titleAliases, loadTitleDb } = require(path.join(ROOT, "app/server/boxart.js"));
const serials = require(path.join(ROOT, "app/server/gba-serials.json"));

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lKs2vQAAAABJRU5ErkJggg==",
  "base64"
);

function mockUpstream(treeFiles) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://mock");
    if (url.pathname.startsWith("/repos/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        sha: "mock",
        truncated: false,
        tree: treeFiles.map((p) => ({ path: p, type: "blob" })),
      }));
      return;
    }
    if (url.pathname.startsWith("/cdn/")) {
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": PNG_1X1.length });
      res.end(PNG_1X1);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port }));
  });
}

test("boxart matching: ampersand normalization and GBA cartridge serial lookup", async (t) => {
  await t.test("& and _ normalize to the same tokens", () => {
    assert.equal(
      normalizeTitle("Pokemon Pinball - Ruby & Sapphire (Japan)"),
      normalizeTitle("Pokemon Pinball - Ruby _ Sapphire (Japan)")
    );
    assert.equal(
      normalizeTitle("Legend of Zelda, The - A Link to the Past & Four Swords (USA)"),
      normalizeTitle("Legend of Zelda, The - A Link to the Past _ Four Swords (USA)")
    );
  });

  await t.test("multilingual normalization: full-width tags, versions, Unicode scripts", () => {
    assert.equal(normalizeTitle("Super Mario World (Rev 1)"), "super mario world");
    assert.equal(normalizeTitle("Super Mario World v1.1"), "super mario world");
    assert.equal(normalizeTitle("Super Mario World（简体中文版）"), "super mario world");
    assert.equal(normalizeTitle("Super Mario World [汉化版]"), "super mario world");
    assert.equal(normalizeTitle("ドラゴンクエスト（日本）"), "ドラゴンクエスト");
    assert.equal(normalizeTitle("Pokémon - Version Rubis (France)"), "pokemon rubis");
    assert.ok(titleAliases("塞尔达传说 - 众神的三角力量").includes("The Legend of Zelda - A Link to the Past"));
    assert.ok(titleAliases("超级马里奥世界（中文版）").some((x) => normalizeTitle(x) === "super mario world"));
  });

  await t.test("per-system CRC title database is loaded", () => {
    const snes = loadTitleDb("snes");
    const gb = loadTitleDb("gb");
    assert.equal(snes["b19ed489"], "Super Mario World (USA)");
    assert.equal(gb["46df91ad"], "Tetris (World) (Rev 1)");
    assert.ok(loadTitleDb("nes") && Object.keys(loadTitleDb("nes")).length > 20000);
  });

  await t.test("serial database contains common GBA cart codes", () => {
    assert.ok(serials.BPEE?.some((n) => /Pokemon - Emerald Version/.test(n)));
    assert.ok(serials.AMTC?.some((n) => /Miteluode Ronghe/.test(n)));
    assert.ok(Object.keys(serials).length > 2500);
  });

  await t.test("Chinese-named GBA ROM matches via serial and Chinese alias", async () => {
    const mock = await mockUpstream([
      "Named_Boxarts/Pokemon - Emerald Version (USA, Europe).png",
      "Named_Boxarts/Dragon Ball - Advanced Adventure (USA).png",
      "Named_Boxarts/Tetris (World) (Rev 1).png",
    ]);
    const saveDir = await fs.mkdtemp(path.join(os.tmpdir(), "retrotoys-boxart-test-"));
    try {
      const service = createBoxartService({
        saveDir,
        log: () => {},
        env: {
          RETRO_BOXART_TREE_API: `http://127.0.0.1:${mock.port}/repos`,
          RETRO_BOXART_CDN_BASE: `http://127.0.0.1:${mock.port}/cdn`,
          RETRO_BOXART_CDN_FALLBACKS: "",
        },
      });

      // 文件名完全本地化且没有可用的中文别名，但保留原版卡带编号 BPEE
      const serialHit = await service.scrapeGame(
        { id: "gba-serial", name: "完全未知的中文译名", system: "gba" },
        { romInfo: { serial: "BPEE", title: "POKEMON EMER" } }
      );
      assert.equal(serialHit.status, "found");
      assert.ok(await service.findCached({ id: "gba-serial", system: "gba" }));

      // 无有效卡带编号时走中文标题覆盖表
      const aliasHit = await service.scrapeGame(
        { id: "gba-alias", name: "龙珠大冒险", system: "gba" },
        { romInfo: { serial: "", title: "fciq_tgbus" } }
      );
      assert.equal(aliasHit.status, "found");
      assert.ok(await service.findCached({ id: "gba-alias", system: "gba" }));

      // 截断的 ROM 内部标题（POKEMON EMER）走宽松前缀匹配
      const looseHit = await service.scrapeGame(
        { id: "gba-loose", name: "完全未知的中文译名 2", system: "gba" },
        { romInfo: { serial: "", title: "POKEMON EMER" } }
      );
      assert.equal(looseHit.status, "found");
      assert.ok(await service.findCached({ id: "gba-loose", system: "gba" }));

      // 名称和内部标题都没有信息时，用 CRC32 查 RDB 映射
      const crcHit = await service.scrapeGame(
        { id: "gb-crc", name: "完全未知文件名", system: "gb" },
        { getCrc: async () => "46df91ad" }
      );
      assert.equal(crcHit.status, "found");
      assert.ok(await service.findCached({ id: "gb-crc", system: "gb" }));

      // 中文系列别名 + 中文版/括号标签
      const aliasZhHit = await service.scrapeGame(
        { id: "gb-zh", name: "俄罗斯方块（中文版）", system: "gb" },
        {}
      );
      assert.equal(aliasZhHit.status, "found");
    } finally {
      mock.server.close();
      await fs.rm(saveDir, { recursive: true, force: true });
    }
  });
});
