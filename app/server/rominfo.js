"use strict";
/**
 * ROM 头部信息读取（用于封面匹配，不参与模拟执行）：
 *  - GBA：内部标题 + 4 字节卡带编号
 *  - GB / GBC：内部标题
 *  - SNES：LoROM/HiROM 内部标题
 *  - MD / Genesis / 32X：内部标题（需 SEGA 头校验）
 * 另外提供流式 CRC32，配合 libretro-database RDB 生成的全平台
 * CRC→官方标题表，可识别任意改名/多语言/版本的原版 ROM。
 */

const fs = require("node:fs");
const fsp = require("node:fs/promises");

function asciiTitle(buf, start, len) {
  if (!buf || start < 0 || start >= buf.length) return "";
  const raw = buf.subarray(start, Math.min(buf.length, start + len));
  const end = raw.indexOf(0);
  const slice = end >= 0 ? raw.subarray(0, end) : raw;
  const text = slice.toString("latin1").trim();
  if (text.length < 3 || text.length > 80) return "";
  if (!/^[\x20-\x7e]+$/.test(text)) return "";
  return text;
}

async function readRomInfo(abs, system) {
  if (!abs || !system) return null;
  let readSize = 0;
  if (system === "gba") readSize = 0xc0;
  else if (system === "gb" || system === "gbc") readSize = 0x150;
  else if (system === "snes") readSize = 0x10000;
  else if (system === "segaMD" || system === "sega32x") readSize = 0x200;
  else return null;

  let fh = null;
  try {
    fh = await fsp.open(abs, "r");
    const buf = Buffer.alloc(readSize);
    const { bytesRead } = await fh.read(buf, 0, readSize, 0);
    if (bytesRead < 0x10) return null;

    if (system === "gba") {
      if (bytesRead < 0xc0) return null;
      const rawTitle = buf.subarray(0xa0, 0xac).toString("latin1").replace(/\0.*$/, "").trim();
      const rawSerial = buf.subarray(0xac, 0xb0).toString("latin1").trim().toUpperCase();
      const serial = /^[A-Z0-9]{4}$/.test(rawSerial) ? rawSerial : "";
      const title = /^[\x20-\x7e]{3,}$/.test(rawTitle) ? rawTitle : "";
      if (!serial && !title) return null;
      return { serial, title };
    }

    if (system === "gb" || system === "gbc") {
      // 0x134..0x142 标题（0x143 是 CGB 标志/标题末字节，不取）
      const title = asciiTitle(buf, 0x134, 15);
      return title ? { title } : null;
    }

    if (system === "snes") {
      const titles = [];
      for (const offset of [0x7fc0, 0xffc0]) {
        if (bytesRead < offset + 21) continue;
        const t = asciiTitle(buf, offset, 21);
        if (t) titles.push(t);
      }
      if (!titles.length) return null;
      // 若两个位置都像标题，优先更像正常标题（字母更多、非全空格）的一个
      titles.sort((a, b) => b.trim().length - a.trim().length);
      return { title: titles[0] };
    }

    if (system === "segaMD" || system === "sega32x") {
      if (bytesRead < 0x150) return null;
      const sig = buf.subarray(0x100, 0x110).toString("latin1");
      if (!/SEGA/i.test(sig)) return null;
      const title = asciiTitle(buf, 0x120, 48);
      return title ? { title } : null;
    }
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
  return null;
}

let CRC_TABLE = null;
function crc32Update(buf, crc) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[i] = c >>> 0;
    }
  }
  let c = crc >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

async function crc32File(abs) {
  let crc = 0xffffffff;
  const stream = fs.createReadStream(abs);
  for await (const chunk of stream) {
    crc = crc32Update(chunk, crc);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  return crc.toString(16).padStart(8, "0");
}

module.exports = { readRomInfo, crc32File, asciiTitle };
