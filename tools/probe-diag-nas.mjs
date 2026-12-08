#!/usr/bin/env node
/**
 * 诊断日志「存到 NAS / 从 NAS 导入」测试（零依赖）。
 *
 * 服务端（真实启动 server.js，临时目录）：
 *  - POST /api/diag/export 写入 SAVE_DIR/.retrotoys/diagnostics，响应不含绝对路径；
 *  - 非法 JSON / 超 1MB / 结构不符 → 400；
 *  - GET /api/diag/import 读回同一份 payload；
 *  - 缺失文件 404，坏 JSON / 结构不符 400；
 *  - 路径穿越（../、绝对路径、反斜杠、子目录、空格/中文、超长、NUL）全部 400。
 *
 * 前端（VM）：
 *  - upload() POST 到 api() 拼出的网关前缀地址，带 same-origin/no-store；
 *  - 失败响应抛错；
 *  - import() 拒绝缺少 diag.events 的 payload，导入后 count() 正确；
 *  - 导入事件仍按 FIELD_KEYS 白名单清洗（url/token 等被丢弃），最多 200 条。
 *
 * 用法：node tools/probe-diag-nas.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "app/server/server.js");
const DIAG_JS = path.join(ROOT, "app/www/js/diag.js");
const APP_JS = path.join(ROOT, "app/www/js/app.js");
const INDEX_HTML = path.join(ROOT, "app/www/index.html");

const payload = {
  app: "RetroToys",
  exportedAt: "2026-12-08T10:00:00.000Z",
  env: { origin: "https://nas.example", ua: "probe", platform: "Linux", persisted: true, usage: 1, quota: 2 },
  diag: {
    enabled: true,
    dropped: 3,
    versions: { g1: "v1", g2: "v2" },
    events: [
      { t: "2026-12-08T09:00:00.000Z", type: "cache_read", hit: true, size: 123 },
      { t: "2026-12-08T09:01:00.000Z", type: "cache_bad", reason: "unreadable", head: "ab" },
    ],
  },
};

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startServer(tmp) {
  const port = await freePort();
  const logs = [];
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      SOCKET_PATH: "",
      GATEWAY_PREFIX: "/app/com-kris-retrotoys",
      RETRO_DATA_DIR: path.join(tmp, "data"),
      RETRO_SAVE_DIR: path.join(tmp, "saves"),
      RETRO_ROM_DIRS: path.join(tmp, "roms"),
      RETRO_WWW_DIR: path.join(ROOT, "app/www"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (b) => logs.push(String(b)));
  child.stderr.on("data", (b) => logs.push(String(b)));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error("server exited:\n" + logs.join(""));
    try {
      const res = await fetch(base + "/api/me");
      if (res.ok) return { child, base, logs };
    } catch {}
    await sleep(100);
  }
  child.kill("SIGKILL");
  throw new Error("server did not start:\n" + logs.join(""));
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((r) => child.once("exit", r)),
    sleep(3000).then(() => child.kill("SIGKILL")),
  ]);
}

async function post(base, pathname, body, headers = { "Content-Type": "application/json" }) {
  const res = await fetch(base + pathname, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

async function get(base, pathname) {
  const res = await fetch(base + pathname);
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

async function testServer() {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "retrotoys-diag-"));
  const saveDir = path.join(tmp, "saves");
  const diagDir = path.join(saveDir, ".retrotoys", "diagnostics");
  await fsp.mkdir(path.join(tmp, "roms"), { recursive: true });
  const { child, base, logs } = await startServer(tmp);
  try {
    // 1) 正常导出：文件落在 SAVE_DIR 下，响应不含绝对路径。
    const exp = await post(base, "/api/diag/export", payload);
    assert.equal(exp.status, 200, JSON.stringify(exp.data));
    assert.equal(exp.data.ok, true);
    assert.match(exp.data.file, /^retrotoys-diag-local-\d{4}-\d{2}-\d{2}T[\d.-]+Z\.json$/);
    assert.equal(exp.data.dir, "saves/.retrotoys/diagnostics");
    assert.ok(!JSON.stringify(exp.data).includes(saveDir), "response must not leak absolute path");
    const savedAbs = path.join(diagDir, exp.data.file);
    assert.ok(fs.existsSync(savedAbs), "diagnostics file should exist under SAVE_DIR");
    assert.deepEqual(JSON.parse(await fsp.readFile(savedAbs, "utf8")), payload);
    console.log("ok 1 - export writes under SAVE_DIR without absolute path");

    // 2) 非法 JSON / 超限 / 结构不符 → 400。
    const badJSON = await post(base, "/api/diag/export", "{not json");
    assert.equal(badJSON.status, 400);
    assert.equal(badJSON.data.error, "invalid diagnostics payload");

    const huge = JSON.stringify({ ...payload, pad: "x".repeat(1024 * 1024 + 4096) });
    const tooBig = await post(base, "/api/diag/export", huge);
    assert.equal(tooBig.status, 400);

    for (const bad of [{ app: "RetroToys" }, { app: "RetroToys", diag: {} },
      { app: "RetroToys", diag: { events: {} } }, null, []]) {
      const r = await post(base, "/api/diag/export", bad);
      assert.equal(r.status, 400, "bad payload should be rejected: " + JSON.stringify(bad));
    }
    console.log("ok 2 - invalid JSON / oversize / bad shape rejected with 400");

    // 3) 正常导入：原样读回。
    const imp = await get(base, "/api/diag/import?file=" + encodeURIComponent(exp.data.file));
    assert.equal(imp.status, 200, JSON.stringify(imp.data));
    assert.deepEqual(imp.data, payload);
    console.log("ok 3 - import returns the exported payload");

    // 4) 缺失 / 坏 JSON / 结构不符。
    const missing = await get(base, "/api/diag/import?file=retrotoys-diag-none.json");
    assert.equal(missing.status, 404);

    await fsp.mkdir(diagDir, { recursive: true });
    await fsp.writeFile(path.join(diagDir, "bad-json.json"), "{oops");
    await fsp.writeFile(path.join(diagDir, "bad-shape.json"), JSON.stringify({ app: "RetroToys" }));
    assert.equal((await get(base, "/api/diag/import?file=bad-json.json")).status, 400);
    assert.equal((await get(base, "/api/diag/import?file=bad-shape.json")).status, 400);
    console.log("ok 4 - missing is 404, broken files are 400");

    // 5) 路径穿越与非法文件名：全部 400，且读不到目录外文件。
    await fsp.writeFile(path.join(saveDir, "secret.json"), JSON.stringify(payload));
    const attacks = [
      "../secret.json",
      "..%2Fsecret.json",
      "/etc/passwd",
      "..\\secret.json",
      "C:\\secret.json",
      "sub/retrotoys-diag-x.json",
      "..",
      "retrotoys-diag-x.txt",
      "retrotoys diag.json",
      "诊断.json",
      "a".repeat(200) + ".json",
      "\0.json",
      "",
    ];
    for (const name of attacks) {
      const r = await get(base, "/api/diag/import?file=" + encodeURIComponent(name));
      assert.equal(r.status, 400, "traversal/invalid name must be 400: " + JSON.stringify(name));
    }
    const noQuery = await get(base, "/api/diag/import");
    assert.equal(noQuery.status, 400);
    console.log("ok 5 - traversal and invalid names all rejected");

    // 6) 诊断目录确实在 SAVE_DIR 下（而不是 DATA_DIR）。
    assert.ok(savedAbs.startsWith(path.join(saveDir, ".retrotoys", "diagnostics") + path.sep));
    assert.ok(!savedAbs.startsWith(path.join(tmp, "data") + path.sep));
    console.log("ok 6 - diagnostics directory is under SAVE_DIR");
  } finally {
    await stopServer(child);
    await fsp.rm(tmp, { recursive: true, force: true });
  }
  return logs;
}

function loadDiag(fetchImpl, seed) {
  const src = fs.readFileSync(DIAG_JS, "utf8");
  const store = new Map();
  if (seed) store.set("retrotoys.diag.v1", JSON.stringify(seed));
  const windowObj = {};
  const documentObj = {
    createElement: () => ({ click() {}, remove() {}, href: "", download: "" }),
    body: { appendChild() {} },
    querySelector: () => null,
  };
  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    location: { origin: "https://nas.example" },
    navigator: { userAgent: "probe-ua", platform: "Linux", storage: null },
    fetch: fetchImpl,
    Blob,
    URL,
    Date,
    Number,
    JSON,
    Object,
    Array,
    Math,
    setTimeout,
    clearTimeout,
    Promise,
    console,
  });
  vm.runInContext(src, context, { filename: "diag.js" });
  return { diag: windowObj.RT_DIAG, store };
}

function loadApi() {
  const src = fs.readFileSync(APP_JS, "utf8");
  const iifeStart = src.indexOf("const API = (() => {");
  assert.ok(iifeStart >= 0, "API IIFE not found");
  const iifeEnd = src.indexOf("})();", iifeStart) + 5;
  const fnStart = src.indexOf("function api(path)");
  assert.ok(fnStart > iifeEnd, "api() not found");
  const fnEnd = src.indexOf("\n}", fnStart) + 2;
  const code = src.slice(iifeStart, iifeEnd).replace("const API", "var API") + "\n" +
    src.slice(fnStart, fnEnd);
  const ctx = vm.createContext({
    document: { querySelector: () => ({ getAttribute: () => "/app/com-kris-retrotoys/" }) },
    location: { href: "https://nas.example/app/com-kris-retrotoys/", pathname: "/app/com-kris-retrotoys/" },
    URL,
  });
  return vm.runInContext(code + "\napi;", ctx);
}

async function testClient() {
  // 1) upload() 使用 api() 拼出的网关前缀，POST + same-origin + no-store。
  const api = loadApi();
  assert.equal(api("/api/diag/export"), "/app/com-kris-retrotoys/api/diag/export");

  const calls = [];
  const { diag } = loadDiag(async (url, opts) => {
    calls.push({ url, opts });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, file: "retrotoys-diag-local-2026.json", dir: "saves/.retrotoys/diagnostics" }),
    };
  }, { enabled: true, events: [{ t: "2026-12-08T00:00:00.000Z", type: "cache_read", hit: true }], versions: {}, dropped: 0 });

  const saved = await diag.upload(api("/api/diag/export"));
  assert.equal(saved.file, "retrotoys-diag-local-2026.json");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/app/com-kris-retrotoys/api/diag/export");
  assert.equal(calls[0].opts.method, "POST");
  assert.equal(calls[0].opts.credentials, "same-origin");
  assert.equal(calls[0].opts.cache, "no-store");
  assert.equal(calls[0].opts.headers["Content-Type"], "application/json");
  const sent = JSON.parse(calls[0].opts.body);
  assert.equal(sent.app, "RetroToys");
  assert.ok(Array.isArray(sent.diag.events));
  assert.equal(sent.diag.events.length, 1);
  console.log("ok 7 - upload posts to gateway-prefixed URL with same-origin/no-store");

  // 2) 失败响应按服务端 error 抛错。
  {
    const { diag: d } = loadDiag(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: "invalid diagnostics payload" }),
    }));
    await assert.rejects(d.upload("/api/diag/export"), /invalid diagnostics payload/);
    const { diag: d2 } = loadDiag(async () => ({
      ok: false,
      status: 502,
      json: async () => { throw new Error("not json"); },
    }));
    await assert.rejects(d2.upload("/api/diag/export"), /HTTP 502/);
    await assert.rejects(d.upload(""), /缺少上传地址/);
    console.log("ok 8 - upload surfaces server errors");
  }

  // 3) import() 校验结构；导入后 count() 正确，事件仍走 FIELD_KEYS 白名单。
  {
    const { diag: d, store } = loadDiag(async () => { throw new Error("no fetch expected"); });
    assert.throws(() => d.import(null), /格式/);
    assert.throws(() => d.import({ app: "RetroToys" }), /格式/);
    assert.throws(() => d.import({ app: "RetroToys", diag: { events: {} } }), /格式/);

    const imported = {
      app: "RetroToys",
      diag: {
        enabled: true,
        dropped: 7,
        versions: { g1: "v1", g2: "v2" },
        events: [
          {
            t: "2026-12-08T01:00:00.000Z", type: "cache_read", hit: true, size: 12,
            url: "https://secret.example", token: "abc", cookie: "sid=1",
            deleted: [{ key: "k", size: 1, reason: "evict", extra: "drop-me" }],
          },
          { t: "2026-12-08T01:01:00.000Z", type: "cache_bad", reason: "unreadable" },
          "junk",
          { type: "no_time" },
        ],
      },
    };
    const result = d.import(imported);
    assert.equal(result.events, 3);
    assert.equal(result.dropped, 7);
    assert.equal(d.isEnabled(), true);
    const afterImport = d.count();
    assert.equal(afterImport.events, 3);
    assert.equal(afterImport.dropped, 7);
    const savedState = JSON.parse(store.get("retrotoys.diag.v1"));
    assert.equal(savedState.enabled, true);
    assert.equal(savedState.dropped, 7);
    assert.deepEqual(savedState.versions, { g1: "v1", g2: "v2" });
    assert.equal(savedState.events.length, 3);
    assert.equal(savedState.events[0].hit, true);
    assert.equal(savedState.events[0].url, undefined);
    assert.equal(savedState.events[0].token, undefined);
    assert.equal(savedState.events[0].cookie, undefined);
    assert.deepEqual(savedState.events[0].deleted, [{ key: "k", size: 1, reason: "evict" }]);
    assert.equal(savedState.events[2].type, "no_time");
    assert.ok(savedState.events[2].t, "missing t should be stamped");
    console.log("ok 9 - import validates, persists, and filters unknown fields");
  }

  // 4) 导入 250 条只保留最后 200 条。
  {
    const { diag: d, store } = loadDiag(async () => { throw new Error("no fetch expected"); });
    const events = Array.from({ length: 250 }, (_, i) => ({ type: "e", size: i }));
    const result = d.import({ diag: { events } });
    assert.equal(result.events, 200);
    assert.equal(result.dropped, 0);
    const savedState = JSON.parse(store.get("retrotoys.diag.v1"));
    assert.equal(savedState.events.length, 200);
    assert.equal(savedState.events[0].size, 50, "oldest 50 events should be dropped");
    assert.equal(savedState.events[199].size, 249);
    assert.equal(savedState.enabled, false);
    console.log("ok 10 - import caps at 200 events");
  }

  // 5) 前端接线：app.js 两处都必须经过 api()。
  const appSrc = fs.readFileSync(APP_JS, "utf8");
  assert.ok(appSrc.includes('api("/api/diag/export")'), "export must use api()");
  assert.ok(appSrc.includes('api("/api/diag/import?file=" + encodeURIComponent(name))'), "import must use api()");
  console.log("ok 11 - app.js wires both endpoints through api()");

  // 6) index.html 按钮存在，样式类不变。
  const html = fs.readFileSync(INDEX_HTML, "utf8");
  assert.ok(html.includes('<button id="diag-export" class="btn ghost" type="button">保存到 NAS</button>'));
  assert.ok(html.includes('<button id="diag-import" class="btn ghost" type="button">导入</button>'));
  assert.ok(html.includes("导入会覆盖当前诊断"));
  assert.ok(html.includes('id="diag-count"'), "panel should show event count");
  assert.ok(appSrc.includes("renderCount"), "import/clear should refresh the count");
  console.log("ok 12 - index.html has 保存到 NAS / 导入 / event count without style changes");
}

async function main() {
  await testServer();
  await testClient();
  console.log("\nall diag NAS probes passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
