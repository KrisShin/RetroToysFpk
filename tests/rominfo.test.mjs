import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { readRomInfo, crc32File } = require(path.join(ROOT, "app/server/rominfo.js"));

test("ROM header parsing and CRC32 helper for multiple systems", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "retrotoys-rominfo-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  await t.test("GBA title + cartridge serial", async () => {
    const buf = Buffer.alloc(0x200);
    buf.write("POKEMON EMER", 0xa0, "latin1");
    buf.write("BPEE", 0xac, "latin1");
    const p = path.join(dir, "test.gba");
    await fs.writeFile(p, buf);
    assert.deepEqual(await readRomInfo(p, "gba"), { serial: "BPEE", title: "POKEMON EMER" });
  });

  await t.test("GB/GBC internal title", async () => {
    const buf = Buffer.alloc(0x400);
    buf.write("POKEMON BLUE", 0x134, "latin1");
    const p = path.join(dir, "test.gb");
    await fs.writeFile(p, buf);
    assert.deepEqual(await readRomInfo(p, "gb"), { title: "POKEMON BLUE" });
    assert.deepEqual(await readRomInfo(p, "gbc"), { title: "POKEMON BLUE" });
  });

  await t.test("SNES LoROM / HiROM internal title", async () => {
    const lo = Buffer.alloc(0x10000);
    lo.write("SUPER MARIO WORLD", 0x7fc0, "latin1");
    const p1 = path.join(dir, "lo.sfc");
    await fs.writeFile(p1, lo);
    assert.deepEqual(await readRomInfo(p1, "snes"), { title: "SUPER MARIO WORLD" });

    const hi = Buffer.alloc(0x10000);
    hi.write("CHRONO TRIGGER", 0xffc0, "latin1");
    const p2 = path.join(dir, "hi.sfc");
    await fs.writeFile(p2, hi);
    assert.deepEqual(await readRomInfo(p2, "snes"), { title: "CHRONO TRIGGER" });
  });

  await t.test("Mega Drive / 32X internal title with SEGA header", async () => {
    const buf = Buffer.alloc(0x200);
    buf.write("SEGA MEGA DRIVE", 0x100, "latin1");
    buf.write("SONIC THE HEDGEHOG", 0x120, "latin1");
    const p = path.join(dir, "test.md");
    await fs.writeFile(p, buf);
    assert.deepEqual(await readRomInfo(p, "segaMD"), { title: "SONIC THE HEDGEHOG" });
    assert.deepEqual(await readRomInfo(p, "sega32x"), { title: "SONIC THE HEDGEHOG" });
  });

  await t.test("crc32File matches standard CRC32", async () => {
    const p = path.join(dir, "crc.bin");
    await fs.writeFile(p, Buffer.from("123456789"));
    assert.equal(await crc32File(p), "cbf43926");
  });
});
