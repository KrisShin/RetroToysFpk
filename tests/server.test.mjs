import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "app", "server", "server.js");
const WWW = path.join(ROOT, "app", "www");

// 1x1 透明 PNG
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lKs2vQAAAABJRU5ErkJggg==",
  "base64"
);
const LOCAL_PNG = Buffer.concat([PNG_1X1, Buffer.from("local-cover-marker")]);

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function rawRequest(port, urlPath, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: options.method || "GET",
        headers: options.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function waitForServer(port, proc, getLog) {
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error("server exited: " + getLog());
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/me`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("server did not start: " + getLog());
}

function createMockUpstream() {
  const hits = { tree: 0, image: 0, fallback: 0 };
  const trees = {
    "Nintendo_-_Game_Boy_Advance": {
      tree: [
        { path: "Named_Boxarts/Pokemon - Emerald Version (USA, Europe).png", type: "blob" },
        { path: "Named_Snaps/Pokemon - Emerald Version (USA, Europe).png", type: "blob" },
        { path: "Named_Boxarts/README.md", type: "blob" },
      ],
    },
    "Nintendo_-_Nintendo_Entertainment_System": {
      tree: [
        { path: "Named_Boxarts/Streemerz (USA).png", type: "blob" },
        { path: "Named_Boxarts/Local Game (USA).png", type: "blob" },
        { path: "Named_Boxarts/Fallback Game (USA).png", type: "blob" },
      ],
    },
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://mock");
    let m = /^\/repos\/([^/]+)\/git\/trees\/HEAD$/.exec(url.pathname);
    if (m) {
      hits.tree++;
      const repo = decodeURIComponent(m[1]);
      const data = trees[repo];
      if (!data) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Not Found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(Object.assign({ sha: "mock", truncated: false }, data)));
      return;
    }
    m = /^\/cdn-fallback\/([^/]+)\/master\/(.+)$/.exec(url.pathname);
    if (m) {
      hits.fallback++;
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": PNG_1X1.length });
      res.end(PNG_1X1);
      return;
    }
    m = /^\/cdn\/([^/]+)\/master\/(.+)$/.exec(url.pathname);
    if (m) {
      hits.image++;
      const rel = decodeURIComponent(m[2]);
      if (rel.includes("Fallback Game")) {
        // 模拟 jsDelivr 对大仓库 301 到 raw.githubusercontent.com
        res.writeHead(301, { Location: "https://raw.githubusercontent.com/should-not-be-followed/" + rel });
        res.end();
        return;
      }
      if (rel.startsWith("Named_Boxarts/") && rel.endsWith(".png")) {
        res.writeHead(200, { "Content-Type": "image/png", "Content-Length": PNG_1X1.length });
        res.end(PNG_1X1);
        return;
      }
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, hits, port: server.address().port });
    });
  });
}

function makeRom(name, size, fill = "pattern") {
  let buf;
  if (fill === "local-cover-marker") {
    buf = LOCAL_PNG;
  } else {
    // 可压缩但非全零的内容，保证 >64KB 的 ROM 会被 gzip 压缩。
    buf = Buffer.alloc(size);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 31 + (i >> 8) * 7) & 0xff;
    if (buf.length >= 16) {
      const text = Buffer.from(`RETROTOYS-TEST-ROM:${name}`);
      text.copy(buf, 0);
    }
  }
  return buf;
}

test("RetroToys server optimizations, boxart scraping and storage locks", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "retrotoys-test-"));
  const romRoot = path.join(tmp, "roms");
  const romNes = path.join(romRoot, "nes");
  const romGba = path.join(romRoot, "gba");
  const dataDir = path.join(tmp, "data");
  const saveDir = path.join(tmp, "saves");
  await fs.mkdir(romNes, { recursive: true });
  await fs.mkdir(romGba, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(saveDir, { recursive: true });

  // 测试库：12 个并发收藏用 NES、1 个可 gzip 的 ROM、1 个带本地封面的 ROM、
  // 1 个 GBA 用于刮削匹配、1 个中文名用于验证未匹配。
  const favNames = [];
  for (let i = 0; i < 12; i++) {
    const name = `Fav Game ${String(i).padStart(2, "0")} (USA)`;
    favNames.push(name);
    await fs.writeFile(path.join(romNes, `${name}.nes`), makeRom(name, 1024));
  }
  await fs.writeFile(path.join(romNes, "Streemerz (USA).nes"), makeRom("Streemerz", 300 * 1024));
  await fs.writeFile(path.join(romNes, "Local Game (USA).nes"), makeRom("Local Game", 1024));
  await fs.writeFile(path.join(romNes, "Local Game (USA).png"), LOCAL_PNG);
  await fs.writeFile(path.join(romNes, "Fallback Game (USA).nes"), makeRom("Fallback Game", 1024));
  await fs.writeFile(path.join(romNes, "口袋妖怪-绿宝石(test).nes"), makeRom("cn", 1024));
  await fs.writeFile(path.join(romGba, "Pokemon Emerald (U).gba"), makeRom("emerald", 160 * 1024));
  await fs.writeFile(path.join(romGba, "口袋妖怪-绿宝石.gba"), makeRom("emerald-cn", 1024));

  const mock = await createMockUpstream();
  const port = await freePort();
  let serverLog = "";
  const proc = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port),
      RETRO_ROM_DIRS: romRoot,
      RETRO_DATA_DIR: dataDir,
      RETRO_SAVE_DIR: saveDir,
      RETRO_BOXART_TREE_API: `http://127.0.0.1:${mock.port}/repos`,
      RETRO_BOXART_CDN_BASE: `http://127.0.0.1:${mock.port}/cdn`,
      RETRO_BOXART_CDN_FALLBACKS: `http://127.0.0.1:${mock.port}/cdn-fallback/{repo}/master/{path}`,
      RETROTOYS_AUTH_SOCKET: path.join(tmp, "no-auth.sock"),
      TRIM_API_TOKEN: "",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => (serverLog += d.toString()));
  proc.stderr.on("data", (d) => (serverLog += d.toString()));

  t.after(async () => {
    proc.kill("SIGKILL");
    mock.server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  await waitForServer(port, proc, () => serverLog);
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, opts = {}) => {
    const res = await fetch(base + p, Object.assign({ headers: { "Content-Type": "application/json" } }, opts));
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };

  const me = await api("/api/me");
  const build = me.data.build;
  assert.ok(build && build.length >= 6);

  await t.test("library refresh and API JSON gzip", async () => {
    const refresh = await api("/api/library/refresh", { method: "POST" });
    assert.equal(refresh.status, 200);
    assert.equal(refresh.data.total, 18);

    const raw = await rawRequest(port, "/api/games", { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(raw.status, 200);
    assert.equal(raw.headers["content-encoding"], "gzip");
    assert.equal(raw.headers.vary, "Accept-Encoding");
    const decoded = JSON.parse(zlib.gunzipSync(raw.body).toString("utf8"));
    assert.equal(decoded.games.length, 18);
    for (const game of decoded.games) {
      assert.ok(game.systemShort, "game should expose short system label");
      assert.ok(game.systemLabel, "game should expose full system label");
    }

    const systems = await api("/api/systems");
    assert.equal(systems.data.systems.length, 29);
    for (const sys of systems.data.systems) {
      assert.ok(sys.short, `system ${sys.key} missing short label`);
      const icon = await rawRequest(port, `/icons/systems/${sys.key}.svg?v=${build}`, {
        headers: { "Accept-Encoding": "gzip" },
      });
      assert.equal(icon.status, 200, `system icon missing: ${sys.key}`);
      assert.equal(icon.headers["content-type"], "image/svg+xml");
      assert.equal(icon.headers["cache-control"], "public, max-age=31536000, immutable");
    }
  });

  await t.test("static assets gzip, immutable versioned cache and 304", async () => {
    const appJs = await fs.readFile(path.join(WWW, "js", "app.js"));
    const versioned = await rawRequest(port, `/js/app.js?v=${build}`, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(versioned.status, 200);
    assert.equal(versioned.headers["content-encoding"], "gzip");
    assert.equal(versioned.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.deepEqual(zlib.gunzipSync(versioned.body), appJs);

    const plain = await rawRequest(port, "/js/app.js?v=oldversion", { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(plain.headers["cache-control"], "no-cache");

    const etag = versioned.headers.etag;
    const notModified = await rawRequest(port, `/js/app.js?v=${build}`, {
      headers: { "Accept-Encoding": "gzip", "If-None-Match": etag },
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.body.length, 0);

    const cheatJson = await rawRequest(port, "/cheats/gba/gba.json", { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(cheatJson.status, 200);
    assert.equal(cheatJson.headers["content-encoding"], "gzip");
    const expected = await fs.readFile(path.join(WWW, "cheats", "gba", "gba.json"));
    assert.deepEqual(zlib.gunzipSync(cheatJson.body), expected);

    const ejs = await rawRequest(port, `/emulatorjs/v${build}/loader.js`, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(ejs.status, 200);
    assert.equal(ejs.headers["cache-control"], "public, max-age=31536000, immutable");

    // play.html 拆分的播放页模块按顺序加载，并都带构建号与长期缓存
    const playRes = await rawRequest(port, "/play.html");
    assert.equal(playRes.status, 200);
    const html = playRes.body.toString("utf8");
    const scriptSrcs = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => m[1]);
    const scriptNames = scriptSrcs.map((src) => src.replace(/\?.*$/, ""));
    assert.ok(scriptNames.includes("js/play-core.js"));
    assert.ok(scriptNames.includes("js/play-saves.js"));
    assert.ok(scriptNames.indexOf("js/play-core.js") < scriptNames.indexOf("js/play.js"));
    assert.ok(scriptSrcs[scriptSrcs.length - 1].startsWith("js/play.js?v="));
    for (const src of scriptSrcs) {
      assert.match(src, /\?v=[0-9a-f]{6,}$/, `missing build version: ${src}`);
      const mod = await rawRequest(port, "/" + src, { headers: { "Accept-Encoding": "gzip" } });
      assert.equal(mod.status, 200, `module not served: ${src}`);
      assert.equal(mod.headers["content-encoding"], "gzip", `module not gzipped: ${src}`);
      assert.equal(mod.headers["cache-control"], "public, max-age=31536000, immutable", `not immutable: ${src}`);
    }
  });

  await t.test("ROM gzip uses level 6 and refreshes cache mtime on access", async () => {
    const games = (await api("/api/games")).data.games;
    const game = games.find((g) => g.file === "Streemerz (USA).nes");
    assert.ok(game);
    const romSource = await fs.readFile(path.join(romNes, "Streemerz (USA).nes"));
    const first = await rawRequest(port, `/api/games/${game.id}/rom`, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(first.status, 200);
    assert.equal(first.headers["content-encoding"], "gzip");
    assert.match(first.headers.etag, /-gz"$/);
    assert.deepEqual(zlib.gunzipSync(first.body), romSource);

    const cacheRoot = path.join(saveDir, ".retrotoys", "rom-gzip");
    const files = (await fs.readdir(cacheRoot)).filter((f) => f.endsWith(".gz"));
    assert.equal(files.length, 1);
    const cacheFile = path.join(cacheRoot, files[0]);
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    await fs.utimes(cacheFile, old, old);
    const before = (await fs.stat(cacheFile)).mtimeMs;

    const second = await rawRequest(port, `/api/games/${game.id}/rom`, { headers: { "Accept-Encoding": "gzip" } });
    assert.equal(second.status, 200);
    let refreshed = false;
    for (let i = 0; i < 30; i++) {
      const now = (await fs.stat(cacheFile)).mtimeMs;
      if (now > before) {
        refreshed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(refreshed, "gzip cache mtime should be touched when served");
  });

  await t.test("concurrent favorites and prefs writes are serialized without loss", async () => {
    const games = (await api("/api/games")).data.games;
    const favGames = games.filter((g) => g.name.startsWith("Fav Game"));
    assert.equal(favGames.length, 12);
    await Promise.all(favGames.map((g) =>
      api("/api/favorites", { method: "POST", body: JSON.stringify({ id: g.id, favorite: true }) })
    ));
    const favs = await api("/api/favorites");
    assert.equal(favs.data.favorites.length, 12);

    // 并发写不同字段的 prefs：互不覆盖
    await Promise.all([
      api("/api/prefs", { method: "POST", body: JSON.stringify({ prefs: { romPrefetch: false } }) }),
      api("/api/prefs", { method: "POST", body: JSON.stringify({ prefs: { romPrefetchWifiOnly: true } }) }),
      api("/api/prefs", {
        method: "POST",
        body: JSON.stringify({ prefs: { recentGames: [{ id: games[0].id, name: games[0].name, at: 100, plays: 2 }] } }),
      }),
    ]);
    const prefs = (await api("/api/prefs")).data.prefs;
    assert.equal(prefs.romPrefetch, false);
    assert.equal(prefs.romPrefetchWifiOnly, true);
    assert.equal(prefs.recentGames.length, 1);
    assert.equal(prefs.recentGames[0].plays, 2);
  });

  await t.test("settings sanitization, boxart auto toggle and EJS orientation merge", async () => {
    const initial = await api("/api/settings");
    assert.equal(initial.data.autoScrapeBoxart, true);
    const updated = await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({ autoScrapeBoxart: false, theme: "hacker" }),
    });
    assert.equal(updated.data.autoScrapeBoxart, false);
    assert.equal(updated.data.theme, "dark");

    const games = (await api("/api/games")).data.games;
    const gid = games[0].id;
    const put1 = await api(`/api/games/${gid}/ejs-settings`, {
      method: "PUT",
      body: JSON.stringify({ settings: { orientation: "left", volume: 0.7 } }),
    });
    assert.equal(put1.status, 200);
    // 旧版客户端不带 orientation，不应清掉已有值
    const put2 = await api(`/api/games/${gid}/ejs-settings`, {
      method: "PUT",
      body: JSON.stringify({ settings: { volume: 0.4 } }),
    });
    assert.equal(put2.status, 200);
    assert.equal(put2.data.settings.orientation, "left");
    assert.equal(put2.data.settings.volume, 0.4);

    const badCheats = await api(`/api/games/${gid}/cheats`, {
      method: "PUT",
      body: JSON.stringify({ cheats: [{ desc: "bad", code: "1234\u0000" }] }),
    });
    assert.equal(badCheats.status, 400);
  });

  await t.test("online boxart scraping: job, match, cache and local priority", async () => {
    const games = (await api("/api/games")).data.games;
    const gba = games.find((g) => g.file === "Pokemon Emerald (U).gba");
    const local = games.find((g) => g.name === "Local Game (USA)");
    const cn = games.find((g) => g.file === "口袋妖怪-绿宝石(test).nes");

    // 本地用户图片优先
    const localRes = await rawRequest(port, `/api/boxart/${local.id}`);
    assert.equal(localRes.status, 200);
    assert.deepEqual(localRes.body, LOCAL_PNG);

    // 本地已有封面时，missingOnly 任务不应把本地封面算作缺失
    const skipJob = await api("/api/boxart/scrape", {
      method: "POST",
      body: JSON.stringify({ ids: [local.id], missingOnly: true }),
    });
    assert.equal(skipJob.status, 200);
    assert.equal(skipJob.data.jobId, null);
    assert.equal(skipJob.data.scopeTotal, 1);
    assert.equal(skipJob.data.existing, 1);
    assert.equal(skipJob.data.pendingTotal, 0);
    assert.equal(skipJob.data.total, 0);

    // GBA：Pokemon Emerald (U) 匹配 libretro 的 Pokemon - Emerald Version (USA, Europe)
    const before = await rawRequest(port, `/api/boxart/${gba.id}`);
    assert.equal(before.status, 404);
    const started = await api("/api/boxart/scrape", {
      method: "POST",
      body: JSON.stringify({ ids: [gba.id, cn.id], limit: 10 }),
    });
    assert.equal(started.status, 200);
    assert.ok(started.data.jobId);
    assert.equal(started.data.total, 2);

    let job = started.data;
    for (let i = 0; i < 60 && job.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      job = (await api(`/api/boxart/scrape/${job.jobId}`)).data;
    }
    assert.equal(job.state, "done");
    assert.equal(job.found, 1);
    assert.equal(job.notFound, 1);

    const img = await rawRequest(port, `/api/boxart/${gba.id}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers["content-type"], "image/png");
    assert.deepEqual(img.body, PNG_1X1);
    assert.match(img.headers["cache-control"], /max-age=86400/);

    // 列表缩略图：有图像工具时返回 WebP 缩略图，否则回退原图
    const thumbImg = await rawRequest(port, `/api/boxart/${gba.id}?thumb=1`);
    assert.equal(thumbImg.status, 200);
    assert.match(thumbImg.headers["content-type"], /^image\/(webp|png|jpeg)/);
    assert.ok(thumbImg.body.length > 0);

    // 再次点击刮削只统计缺失封面：已有封面的游戏不重刮
    const repeat = await api("/api/boxart/scrape", {
      method: "POST",
      body: JSON.stringify({ ids: [gba.id], missingOnly: true }),
    });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.data.jobId, null);
    assert.equal(repeat.data.scopeTotal, 1);
    assert.equal(repeat.data.existing, 1);
    assert.equal(repeat.data.pendingTotal, 0);

    // 再次刮削同一个系统时索引应命中缓存（不重复请求树接口）
    const cnSingle = await api(`/api/boxart/${cn.id}/scrape`, { method: "POST", body: "{}" });
    assert.equal(cnSingle.status, 200);
    assert.equal(cnSingle.data.found, false);
    assert.equal(cnSingle.data.status, "not_found");
    assert.equal(mock.hits.image, 1);
    // GBA 一次 + NES 两个候选仓库各一次（NES 无匹配会继续查 FDS 仓库），
    // 且后续单条刮削命中索引缓存，不再请求树接口。
    assert.equal(mock.hits.tree, 3);

    // 中文命名 ROM：口袋妖怪-绿宝石 能匹配到 Pokemon - Emerald Version
    const cnGba = games.find((g) => g.file === "口袋妖怪-绿宝石.gba");
    const cnGbaScrape = await api(`/api/boxart/${cnGba.id}/scrape`, { method: "POST", body: "{}" });
    assert.equal(cnGbaScrape.data.found, true);
    assert.equal(cnGbaScrape.data.status, "found");
    const cnGbaImg = await rawRequest(port, `/api/boxart/${cnGba.id}`);
    assert.equal(cnGbaImg.status, 200);
    assert.deepEqual(cnGbaImg.body, PNG_1X1);

    // 主 CDN 返回 301 时不跟随，立刻回退到备用地址模板
    const fb = games.find((g) => g.name === "Fallback Game (USA)");
    const fbRes = await api(`/api/boxart/${fb.id}/scrape`, { method: "POST", body: "{}" });
    assert.equal(fbRes.status, 200);
    assert.equal(fbRes.data.found, true);
    assert.equal(fbRes.data.status, "found");
    assert.equal(mock.hits.image, 3);
    assert.equal(mock.hits.fallback, 1);
    assert.equal(mock.hits.tree, 3); // 仍命中索引缓存
    const fbImg = await rawRequest(port, `/api/boxart/${fb.id}`);
    assert.equal(fbImg.status, 200);
    assert.deepEqual(fbImg.body, PNG_1X1);
  });
});
