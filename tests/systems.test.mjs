import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { SYSTEMS, detectSystem, listSystems } = require(path.join(ROOT, "app/server/systems.js"));
const { SYSTEM_REPOS } = require(path.join(ROOT, "app/server/boxart.js"));

test("system matrix: new lightweight platforms, logos, cores and boxart mappings", async (t) => {
  const list = listSystems();
  assert.equal(list.length, 29);
  assert.equal(SYSTEMS.length, 29);

  await t.test("every system has short name, logo and boxart repo mapping", () => {
    const shorts = new Set();
    for (const sys of list) {
      assert.ok(sys.short && sys.short.length <= 8, `bad short for ${sys.key}`);
      assert.ok(!shorts.has(sys.short), `duplicate short name ${sys.short}`);
      shorts.add(sys.short);
      assert.ok(sys.label, `missing label for ${sys.key}`);
      const icon = path.join(ROOT, "app/www/icons/systems", `${sys.key}.svg`);
      assert.ok(fs.existsSync(icon), `missing logo: ${sys.key}`);
      const svg = fs.readFileSync(icon, "utf8");
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      assert.match(svg, /<\/svg>\s*$/);
      assert.doesNotMatch(svg, /<text\b/, `system logo should be graphics, not text: ${sys.key}`);
      const repos = SYSTEM_REPOS[sys.key];
      assert.ok(Array.isArray(repos) && repos.length > 0, `missing boxart mapping: ${sys.key}`);
    }
  });

  await t.test("new systems and ambiguous extensions resolve correctly", () => {
    const cases = [
      ["sg/Sonic.sg", "segaSG", "genesis_plus_gx"],
      ["zx81/maze.p", "zx81", "81"],
      ["zx81/old-game.tzx", "zx81", "81"],
      ["zx/spectrum-game.tzx", "zx", "fuse"],
      ["vic20/game.d64", "vic20", "vice_xvic"],
      ["plus4/game.d64", "plus4", "vice_xplus4"],
      ["c128/game.d64", "c128", "vice_x128"],
      ["c64/game.d64", "c64", "vice_x64"],
      ["unknown/game.d64", "c64", "vice_x64"],
      ["segaCD/minimalcd.iso", "segaCD", "genesis_plus_gx"],
      ["other/minimalcd.iso", null, null],
    ];
    for (const [rel, system, core] of cases) {
      const det = detectSystem(rel);
      assert.equal(det.system, system, `wrong system for ${rel}`);
      assert.equal(det.core, core, `wrong core for ${rel}`);
    }
  });

  await t.test("every core is listed in build-www.sh, cores.json and .manifest", () => {
    const build = fs.readFileSync(path.join(ROOT, "tools/build-www.sh"), "utf8");
    const m = /CORES="([\s\S]*?)"/.exec(build);
    assert.ok(m, "CORES block missing in build-www.sh");
    const buildCores = new Set(m[1].split(/\s+/).filter(Boolean));
    const coresJson = JSON.parse(fs.readFileSync(path.join(ROOT, "app/www/emulatorjs/cores/cores.json"), "utf8"));
    const coreMeta = new Set(coresJson.map((c) => c.name));
    const manifest = new Set(
      fs.readFileSync(path.join(ROOT, "app/www/emulatorjs/cores/.manifest"), "utf8")
        .split(/\s+/).filter(Boolean)
    );
    const used = [...new Set(SYSTEMS.flatMap((s) => s.cores))];
    for (const core of used) {
      assert.ok(buildCores.has(core), `core ${core} missing from build-www.sh CORES`);
      assert.ok(coreMeta.has(core), `core ${core} missing from cores.json`);
      assert.ok(manifest.has(core), `core ${core} missing from cores/.manifest`);
    }
    assert.equal(buildCores.size, manifest.size);
  });
});
