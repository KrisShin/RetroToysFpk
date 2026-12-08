# ROM 预缓存方案独立评审

> **评审对象**：本仓库 `HEAD 92ec605`（版本 `1.1.3-2`，分支 `main`）
> **评估日期**：2026-12-08
> **文档性质**：方案评审（未改源码、未打包、未提交）
> **核实声明**：本人已独立用 Read/Glob/Grep 阅读 `app/www/js/app.js`、`app/www/js/play.js`、`app/www/js/prefs.js`、`app/server/server.js`、`app/www/emulatorjs/src/emulator.js`、`app/www/emulatorjs/src/storage.js`、`app/www/index.html`、`app/www/play.html`。下文所有“代码实际”均可按行号复核；线索与代码不一致处，以代码为准，并在第 2 节点名。

---

## 0. 结论先行

**一句话：这个需求里真正有价值的是“玩的时候顺手把下一批 ROM 拉下来”，不是“进首页就开始预取、进游戏就已经好了”。后者在现有页面模型下会被一次点击导航打断，已下载但没写完的部分全部作废。**

三条硬结论：

1. **可实现，且不与“浏览器 HTTP 缓存不可靠”的旧结论矛盾。** 预取写的是应用自己的 IndexedDB Blob 缓存（`retrotoys-roms`），不是 HTTP 缓存，也不是 EJS 自己的缓存；它只是把“下载”提前到有闲带宽的时候，不改变“缓存可能被系统驱逐”的事实。
2. **首页预取会丢进度。** 从首页点游戏卡片是 `location.href` 跳转（`app/www/js/app.js:242-244`），导航会中止进行中的 `fetch`；而 `fetchRomBlob` 只在**完整下载后**才写 IndexedDB（`app/www/js/play.js:668-699`）。所谓“已经拉取了一部分”在跨页面时不存在，只有“已经完整落库”的预取才有效。gzip 上线后，断点续传还会更麻烦（见 §6）。
3. **先决条件还没落地。** HEAD 没有 gzip、没有真正的 LRU（命中不刷新时间）、没有 `navigator.storage.persist()`；缓存键仍含 `mtime`。直接上预取，收益会被“重下慢”和“FIFO 误淘汰”吃掉，甚至放大无效下载。

**独立表态：思路 7/10，按原文原样落地 5/10，改成“玩时预取 + 硬预算 + 可关”可以到 8/10。它不是缓存丢失的解药，是一个“第二个游戏秒开”的体验优化。**

---

## 1. 先把需求定义清楚：其实是两个方案

需求原文把“进入模拟器/首页”和“进入游戏”混在一起。这个仓库里它们是两个独立页面：

- `index.html` + `js/app.js`：游戏库首页。
- `play.html` + `js/play.js`：模拟器页，EJS 在这里启动。

两者都加载 `js/prefs.js`，但**不共享 ROM 缓存代码**；缓存函数只存在于 `play.js`。因此必须拆成两个方案：

### 方案 A：首页预取

- 触发：首页 `loadGames()` 完成后，空闲一段时间（例如 15 秒）。
- 候选：最近游玩 + 收藏。
- 存储：应用 IDB `retrotoys-roms`。
- 生命周期：用户点击任意游戏卡片 → 页面导航 → 所有未完成的 fetch 被浏览器中止。
- 结果：只有“在点击前已经完整下载并写完 IDB”的 ROM 才算预取成功；部分下载全部丢弃。

### 方案 B：玩时预取

- 触发：`EJS_onGameStart` 之后（`play.js:2558-2570`），再延迟 10 秒，避开核心/BIOS/首帧。
- 候选：最近游玩 + 收藏中，排除当前游戏、已缓存、超大文件。
- 生命周期：`play.html` 一直活着，直到用户退出/切游戏；预取可以持续完成。
- 结果：这是真正能兑现“玩游戏时把别的 ROM 拉好”的部分。

### 非目标（必须写死）

- 不预取全库 3.2 GB，不预取“几十 GB 爱好者”的全部收藏。
- 不预取 PS1/DC 等大镜像（默认跳过 >32 MB 的后台文件）。
- 不把预取当作“缓存永不丢”的保证。
- 不在蜂窝网络/省流量模式下默认预取。
- 不做服务端“猜你喜欢”式排序；候选只来自用户真实行为。

### 成功标准（否则无法判断值不值）

1. 下一次进入预取过的游戏，ROM 缓存命中率是否显著上升。
2. 命中时“点击到首帧”的 ROM 等待是否接近 0；未命中时是否至少不比现在差。
3. 预取但最终没玩的字节占比（浪费率）是否可接受。
4. 预取期间存档上传 RTT、游戏帧率、发热是否明显恶化。
5. 配额错误/驱逐后的重试是否可控，不形成循环。

---

## 2. 源码核查纪要

### 2.1 线索与代码逐条对照

| # | 待核线索 | 代码实际 | 判定 |
|---|---|---|---|
| 1 | 首页“最近游玩”来自 `recentGames`，有 id/name/systemLabel/at，最多 20 条，去重，无次数 | `app.js:79-87` 读取并 `slice(0,20)`；`play.js:507-535` 写入 `{id,name,systemLabel,at}`，同 id 去重后 `unshift`；**没有 plays，没有总时长** | ✅ 基本一致，但“无次数”是事实，不是遗漏 |
| 2 | 首页收藏通过 `fetchJSON("/api/favorites")` 获取 | 首页只在**收藏按钮点击**时 `POST /api/favorites`（`app.js:209-227`）；首页**从不 GET** `/api/favorites`。收藏总数来自 `/api/games` 的 `favoriteTotal`（`app.js:260`，`server.js:607`） | ❌ 线索与代码不符 |
| 3 | `/api/favorites` 在 NAS 上，含 id 和 addedAt | `GET /api/favorites` 返回 `{favorites: favs.filter(f=>library.has(f.id))}`，元素是 `{id, addedAt}`（`server.js:814-820`）；`POST` 追加 `{id, addedAt: Date.now()}`，已存在则不重复追加（`server.js:822-833`） | ✅ 一致；顺序是插入顺序，不是按时间排序 |
| 4 | `/api/prefs` 保存 recentGames，`slice(0,50)` | `sanitizePrefs` 只保留 `id`、`name`（200 字符）、`systemLabel`（40）、`at`（钳制），`slice(0,50)`（`server.js:894-925`）。**任何新增字段（plays/总时长/romVersion）都会被剥掉** | ✅ 一致；这是新增排序字段的硬门槛 |
| 5 | ROM 缓存：DB `retrotoys-roms`、单文件 64 MB、总量 512 MB、24 条 | `play.js:545-549` 常量完全一致；`romCacheWrite` 写入 `{gameId,size,at,blob}` | ✅ 一致 |
| 6 | 缓存键用内容特征/尺寸，不用 mtime | `romCacheKey(id,version)` = `${id}@${version}`（`play.js:601-603`）；`version` 来自服务端 `game.romVersion = size-mtime`（`server.js:630-631`），`play.js:2648-2649` 直接使用 | ❌ 仍含 mtime；“不用 mtime”只是共识，不是现状 |
| 7 | 命中刷新时间戳，LRU 淘汰 | `romCacheRead` 命中后**不更新 `at`**（`play.js:605-610`）；`romCachePrune` 按 `at` 升序删除，`at` 只在写入时设置（`play.js:621-665`）。这是**按写入时间的 FIFO**，不是 LRU | ❌ 共识③未实现 |
| 8 | `prepareRomCache` 在进入游戏前 await，可能阻塞 | `boot()` 中 `await prepareRomCache(...)`（`play.js:2726-2727`），之后才设置 EJS 配置并 append `emulatorjs/loader.js`（`play.js:2745-2761`、`2829-2833`）。**它阻塞的是整个 EJS 加载，不只是开始按钮** | ✅ 确实阻塞；线索说“可能”太轻了 |
| 9 | 命中 blob URL 后 EJS 还会发 ROM 网络请求吗 | 不会。EJS `downloadFile` 对非 http(s)/blob URL 的 HEAD 直接返回空 headers，GET 用 `fetch(blob:)` 读本地，不发网络（`emulator.js:92-131`） | ✅ 一致 |
| 10 | EJS 可能二次存储 ROM | 不会。blob 路径 HEAD/GET 都返回 `headers:{}`，`content-length` 为 `undefined`；`downloadRom` 的存储条件是 `parseFloat(undefined) < limit`，即 `NaN < limit` 为 false（`emulator.js:777-915`，关键判断在 893 附近）。虽然 `saveInBrowserSupported()` 对 blob + gameName 字符串返回 true（`emulator.js:663-665`），但存储分支进不去 | ✅ 不会二次存储；这个嫌疑可以排除 |
| 11 | 服务端已做 gzip | `server.js` 没有 `zlib`/`Content-Encoding`；`sendFile` 是 identity 流（`server.js:441-515`）。全仓库 grep 无 gzip 实现 | ❌ 共识①未实现 |
| 12 | `persist()` 只当加分项 | 全仓库无 `navigator.storage.persist/estimate` | ❌ 未实现；预取不能依赖它 |
| 13 | `/api/games` 能提供预取所需的全部元数据 | `publicGame` 返回 `id/name/file/ext/system/systemLabel/core/size/folder`（`server.js:289-302`），**没有 `romVersion`，也没有 mtime**；`/api/games` 只额外加 `favorite`（`server.js:584-612`）。只有 `/api/games/:id` 实时 stat 后才返回 `romVersion`（`server.js:619-637`） | ❌ 首页或玩时预取都拿不到现成的版本号 |
| 14 | miss 时静默重下并回填 | `prepareRomCache` 失败返回 null，调用方回退直接 URL（`play.js:705-749`、`2726-2743`） | ✅ 共识⑤已实现 |
| 15 | 游戏运行中不再下载 ROM | EJS `downloadFiles` 在启动流程里 `await this.downloadRom()` 一次，然后 `startGame`（`emulator.js:916-931`）；正常游玩不再拉 ROM | ✅ 一致 |
| 16 | 存档流量很小 | 自动存档每 60 秒一次，只在 ready 且 SRAM 有变化时上传（`play.js:2596-2607`、`1379-1394`） | ✅ 一致 |

### 2.2 六个必须写进结论的代码事实

1. **跨页面没有“后台下载”。** 没有 Service Worker，没有 Background Fetch；首页的 fetch 随导航一起死。`pagehide` 只能 `keepalive` 小请求（`prefs.js:145-158`），不能续传几十 MB。
2. **`fetchRomBlob` 是“全有或全无”。** 它把 chunks 攒在内存，`new Blob(chunks)` 后一次性 `put`（`play.js:668-699`）。中途 abort 不会留下可续传的临时记录。
3. **首页与游戏页不共享缓存模块。** `app.js` 不能调用 `play.js` 里的 `prepareRomCache`；首页预取必须先把缓存层抽成共享 `js/rom-cache.js`，或者复制一份。复制会导致两套 prune 逻辑，不建议。
4. **`romCachePrune` 每次写入都 `getAll()` 全表。** `getAllKeys()` + `getAll()` 会把所有 Blob 读进内存再排序（`play.js:621-655`）。目前写入少还能忍；预取会把写入频率放大，这个实现会变成性能问题。
5. **EJS 的缓存是另一套 IDB。** `EmulatorJS-roms` / `EmulatorJS-core` / `EmulatorJS-states`（`emulator.js:282-296`），没有自动总量淘汰，只有菜单里的手动清理（`emulator.js:2336-2388`）。预取**不要**写这套；写应用自己的 `retrotoys-roms`。
6. **服务端版本号有“扫描快照”和“实时 stat”两种。** `/api/games` 的 `size/mtime` 来自扫描结果（`server.js:246-258`）；`/api/games/:id` 是实时 stat。预取若用快照版本，文件被替换但未重扫时会写一个旧键；播放时实时版本不同 → miss → 重下。无害，但会浪费一次预取。

---

## 3. Q1：可实现性，以及是否和“缓存不可靠”冲突

### 3.1 可实现

可以，而且不需要改 EJS：

- 预取直接复用 `prepareRomCache(game, version, url)` 的下载 + 写 IDB 逻辑。
- 播放时命中就 `URL.createObjectURL(blob)`，EJS 读本地 blob，不发网络（已验证）。
- 预取只写 `retrotoys-roms`，不碰 `EmulatorJS-roms`，不会触发 EJS 的二次存储问题。

### 3.2 不矛盾，但要把“缓存”分三层说清楚

| 层 | 现状 | 预取是否改变 |
|---|---|---|
| 浏览器 HTTP 缓存 | 受 `Cache-Control`/WebView 策略影响，旧方案已判定不可靠 | 不改变；预取不依赖它 |
| EJS 自己的 IDB | 独立库，手动清理，blob 场景实际不存 | 不改变；预取不写它 |
| 应用 IDB `retrotoys-roms` | 当前实际使用的缓存，受配额/驱逐影响 | 预取只是**提前写入**，不改变驱逐风险 |

所以“预取”不是把不可靠变可靠，而是**把下载时间前移**。如果缓存随后被系统清掉，预取就白做；如果用户没玩被预取的游戏，也白做。它和旧结论不冲突，但也不是旧问题的解药。

### 3.3 首页预取的致命路径

```
首页 loadGames 完成
  → 空闲 15s 开始 fetch 游戏 B（11MB，gzip 后约 5MB，2Mbps 约 20s）
  → 第 10s 用户点了游戏 C
  → location.href 导航，fetch 被 abort
  → fetchRomBlob 从未执行到 romCacheWrite
  → 已下载的 2.5MB 全部丢弃
  → 游戏 C 的 play 页重新开始
```

只有两种情况首页预取有意义：

- 用户停留足够久，ROM 已经**完整落库**；
- 用户点的正好是已完成的那个游戏。

在 2 Mbps 中继下，5 MB 要 20 秒；首页停留 15 秒的默认阈值都不够。把阈值降到 5 秒，只会更早开始、更多浪费。**“进入游戏时已经拉好”在首页方案里是概率事件，不是承诺。**

### 3.4 能不能“点的时候等一下，把当前预取下完”？

不建议。点击后等待未知时长，比现在直接进游戏更差；而且用户可能点的是另一个游戏。可以做的是“只把已完成的算数”，不要拦截点击。

### 3.5 结论

- **方案 B（玩时预取）可实现、可兑现。**
- **方案 A（首页预取）可实现，但收益不稳定，且部分进度必丢。**
- 两者都不解决“缓存被驱逐后重下”；那是 persist/配额/诊断的事。

---

## 4. Q2：排序数据缺口，以及要补什么、改哪里

### 4.1 现有数据够不够

| 信号 | 现在有没有 | 位置 | 问题 |
|---|---|---|---|
| 最近游玩时间 | 有，`at`（`Date.now()` 数字） | `play.js:507-535` | 够用 |
| 游玩次数 | **没有** | — | 无法按“次数”排序 |
| 累计游玩时长 | **没有** | — | 无法按“总时长”排序 |
| 收藏 | 有，`addedAt` | `server.js:814-833` | 首页不 GET；只有总数 |
| 收藏顺序 | 插入顺序 | `server.js:828-831` | 需要按 `addedAt` 倒序自己排 |
| ROM 版本 | 只有详情接口有 | `server.js:619-637` | 列表/预取拿不到 |
| 系统/名称 | 有 | `recentGames`、`/api/games` | 够用 |

**所以按原文“按游玩次数、总时长、最近、收藏综合排序”，目前数据缺一大半。** 现在只能做“最近 + 收藏 + 显式顺序”，做不了真正的次数/时长加权。

### 4.2 要补的最小 schema

**前端记录（`play.js:507-535`）**

在 `recordRecentGame()` 里，去重前先取同 id 的旧记录：

```js
const prev = list.find(x => x.id === game.id);
const entry = {
  id: game.id,
  name: game.name,
  systemLabel: game.systemLabel,
  at: Date.now(),
  plays: (prev?.plays || 0) + 1,   // 新增
  // totalMs 可选，见下
};
```

- `plays` 每次真正启动（`EJS_onGameStart`）加一，语义是“启动次数”，不是“玩到第几关”。
- 如果要总时长：在 `EJS_onGameStart` 记 `startedAt`，在 `pagehide`/退出时累加。但 WebView 被杀、崩溃、直接杀进程都会丢最后一段；**总时长只能当弱信号，不值得为它做复杂补偿**。

**本地归一化（`prefs.js:37-45`）**

`normalize` 目前会保留 `recentGames` 里的完整对象，所以 `plays` 在本地能活；但要加显式钳制，避免脏数据：

```js
p.recentGames = raw.recentGames
  .filter(x => x && typeof x.id === "string" && x.id)
  .map(x => ({
    ...x,
    plays: Math.max(0, Math.min(1000000, Math.floor(Number(x.plays) || 0))),
  }));
```

**服务端白名单（这是关键，不改就白做）**

`server.js:894-925` 的 `sanitizePrefs` 是白名单，只保留 `id/name/systemLabel/at`。如果只在 `play.js` 加 `plays`，下一次 `prefs.js` 从 NAS 拉取时（`prefs.js:160-192`，服务端有数据就以服务端为准），`plays` 会被抹掉。必须在 `sanitizePrefs` 里加：

```js
plays: Math.max(0, Math.min(1000000, Math.floor(Number(item.plays) || 0))),
// totalMs: Math.max(0, Math.min(1e12, Math.floor(Number(item.totalMs) || 0))) // 可选
```

如果将来要存 `romVersion` 到 recent 里，也必须一起加白名单。

### 4.3 排序建议

**P1 先不要做“总时长加权”。** 数据缺失、噪声大、收益低。用这个就够：

```
candidate = union(recent ids, favorite ids)
score = 3 * (isFavorite ? 1 : 0)
      + 2 * min(plays, 20)
      + max(0, 14 - daysSince(lastAt || addedAt))
```

- 收藏给固定加权，避免“刚收藏但没玩”被最近记录完全压掉。
- `plays` 封顶，防止一个游戏刷满权重。
- 最近 14 天线性衰减；超过 14 天只剩收藏/次数。
- 同分按 `at` 倒序，再按 id 稳定排序。
- 预算截断：只取前 3（玩时）或前 1（首页实验）。

如果 `plays` 还没上线，P0 退化为：

```
先 recent（按 at 倒序），再 favorites（按 addedAt 倒序），交错取前 3
```

这已经能覆盖“最近常玩 + 收藏”的大部分价值。

### 4.4 收藏数据怎么拿

- 首页现在没有收藏 id 列表，只有 `favoriteTotal`。要在预取里用收藏，必须：
  - 玩时预取：`GET /api/favorites`（返回 `{id,addedAt}`），再和 `/api/games` 的 `favorite`/元数据合并；或
  - 直接 `GET /api/games?favorite=1`，但这样拿不到 `addedAt`，只能按列表顺序。
- 建议用 `GET /api/favorites` 拿 `addedAt` 排序，再用 `/api/games` 补 `name/systemLabel/size/romVersion`。两个请求都小，2 Mbps 下可忽略。

### 4.5 服务端要不要做排序接口

不建议 P1 就做。候选最多 20 条，客户端排足够；服务端排序会引入“服务端要知道本机最近记录”的耦合，而 `recentGames` 目前在 prefs 里，服务端已有但排序规则一变就要发版。**客户端排序，服务端只提供字段。**

例外：如果要做多设备一致的“次数”，服务端可以在 `POST /api/prefs` 时对同一 id 取 `max(旧 plays, 新 plays)`，避免旧设备把次数覆盖回去。这是可选的加固，不是 P1 必需。

### 4.6 数据缺口结论

- **不做 schema 改造，就只能按“最近 + 收藏”排；原文的“次数/总时长”是空头支票。**
- 最小改动是 `plays` 三处：`play.js` 写入、`prefs.js` 归一化、`server.js` 白名单。
- 总时长建议不做，或只做“弱记录”，不要为它设计复杂的上报。

---

## 5. Q3：带宽、并发、暂停策略

### 5.1 “游玩时游戏不占带宽”是否成立

**基本成立，但要加限定：**

- 启动阶段：EJS 要下载核心（core）、可能的 BIOS、以及 ROM；这些是串行/并行的一部分，不是“零带宽”。
- 启动完成后：正常游玩不拉 ROM；只有自动 SRAM 存档每 60 秒一次，且只在有变化时上传（`play.js:2596-2607`、`1379-1394`），包很小。
- 所以“玩的时候可以拿闲带宽下别的 ROM”这个判断是对的；但**第一次进一个新核心**仍然要下核心，预取只省 ROM 那一段。

### 5.2 量化

按仓库背景：287 个 GBA、3.2 GB，平均约 11 MB/个；gzip 约 46%，平均约 5 MB/个；中继 2 Mbps ≈ 250 KB/s。

| 场景 | 原始 | gzip 后 | 2 Mbps 耗时 |
|---|---:|---:|---:|
| 1 个平均 GBA | 11 MB | ~5 MB | ~20 s |
| 玩时预取 top 3 | 33 MB | ~15 MB | ~60 s |
| 首页预取 top 1 | 11 MB | ~5 MB | ~20 s |
| 20 个最近全下 | 220 MB | ~100 MB | ~7 min |
| 512 MB 缓存全满 | 512 MB | — | ~34 min |

结论：**top 3 是几十秒级，可以接受；top 20 是分钟级，必须禁止默认全下。**

### 5.3 并发数

**并发 1，串行。** 理由：

- 2 Mbps 下并行只会把每个流变慢，总吞吐不增；还会让存档 POST 的排队时间变长。
- IDB 写入和 `new Blob` 的内存峰值需要控制；同时下 3 个 32 MB 会明显增加内存压力。
- 预取是后台任务，不需要抢时间。

### 5.4 启动时机

- 只在 `EJS_onGameStart` 之后启动（`play.js:2558-2570`），再延迟 **10 秒**。
- 不要和 `downloadFiles` 的 core/BIOS/ROM 下载重叠；也不要和首帧渲染重叠。
- 如果启动后 10 秒内用户还在看菜单/读档，延后到第一次 `emulatorReady` 且页面可见。

### 5.5 暂停策略（必须具体到钩子）

| 事件 | 动作 | 代码位置 |
|---|---|---|
| 自动 SRAM 上传开始 | 暂停队列，上传结束后恢复 | `play.js:2596-2607`、`1379-1394` |
| 手动存档/读档 | 暂停，完成或失败后恢复 | 存档相关 handler |
| `document.hidden` | 暂停；可见后延迟 5 秒恢复 | `visibilitychange` |
| `pagehide`/`beforeunload` | abort 当前 fetch，清定时器 | 新增 `AbortController` |
| 离线/`saveData` | 不启动；已启动的 abort | `navigator.onLine`、`navigator.connection` |
| 配额错误 | 停止队列，24 小时内不重试 | `QuotaExceededError` |
| 连续 2 次网络失败 | 停止队列，本次会话不再试 | 队列状态机 |

### 5.6 要不要限速

**默认不做全局硬限速；用“暂停 + 单并发 + 预算”控制。** 理由：

- 游戏本身不依赖网络，网络慢不会直接导致掉帧；真正敏感的是存档上传的确认延迟。
- 2 Mbps 下单流大下载可能造成缓冲区膨胀，影响存档 POST 的 RTT；这时“存档时暂停”比“全局限速”更精准。
- 如果实测存档 RTT > 2 秒，或用户反馈卡顿，再加令牌桶：限制到 **60% 带宽（约 1.2 Mbps）**，或在 chunk 之间加 100–200 ms 延迟。

### 5.7 硬预算（建议直接写进实现）

- 每次会话最多 **3 个**后台 ROM。
- 单文件后台预取上限 **32 MB**（超过跳过；PS1/DC 大镜像默认不预取）。
- 单次会话预取总字节上限 **96 MB（解压后）**。
- 只预取最近 20 + 收藏前 10 的并集，取前 3；不扫全库。
- 跳过当前游戏、已缓存、最近 24 小时失败过的 key。
- 失败重试 1 次，间隔 5 秒；再失败停止。
- 缓存总量仍受现有 512 MB/24 条约束；写入前检查，超过 80% 不再预取。

### 5.8 一个容易被忽略的代价：IDB 写入卡顿

`fetchRomBlob` 把整个 ROM 攒在内存后 `new Blob(chunks)` + `put`（`play.js:668-699`）。32 MB 的 Blob 结构化克隆在低端 WebView 上可能造成几百毫秒主线程卡顿。预取发生在游戏运行中，用户可能感知为一次掉帧。

对策：

- 单文件上限先压到 **16–32 MB**；
- 一次只写一个；
- 实测有掉帧就改成“暂停游戏/进菜单时写”，或把预取延后到用户主动暂停；
- 不要用 `getAll()` 全表 prune（见 §8 的 LRU 改造）。

---

## 6. Q4：与 1–5 共识如何衔接；gzip 怎么解压

### 6.1 先对齐“共识 ≠ 现状”

| 共识 | HEAD 状态 | 对预取的影响 |
|---|---|---|
| ① 服务端 gzip | **未实现** | 不做 gzip，预取 3 个 GBA 要 2 分钟，体验收益大打折扣 |
| ② 键用内容特征/尺寸，不用 mtime | **未实现**，仍是 `size-mtime` | 预取和播放必须共用同一版本源；键改造前后会全量失效一次 |
| ③ LRU 替代 FIFO + 命中刷新 | **未实现**，仍是写时 FIFO | 预取会增加写入，FIFO 更容易误淘汰常玩的老游戏 |
| ④ `persist()` 只当加分项 | **未实现** | 预取不能假设“写进去就一直在” |
| ⑤ miss 静默重下/回填 | **已实现** | 预取失败可静默回退，这是安全网 |

**排序建议：① 和 ③ 是预取的“前置收益条件”，不是硬依赖，但不做就事倍功半。② 可以后做，但要做就一次做完，避免预取上线后再全量失效。④ 不影响预取正确性。⑤ 已经能兜底。**

### 6.2 预取与缓存键

- 预取和播放必须使用**完全相同的 `id@version`**，否则预取写完播放也 miss。
- 当前版本来自服务端 `size-mtime`（`server.js:630-631`）。预取如果从 `/api/games` 拿不到 `romVersion`，就必须加字段或调详情接口。
- 若未来改成“尺寸复用/内容采样哈希”，预取要跟着改；**同尺寸但内容不同的 ROM 会命中错文件，这是正确性红线**，不能只比 size。
- 预取用扫描快照版本、播放用实时版本时，文件被替换会多一次 miss；无害，但要在诊断里能看见。

### 6.3 gzip 的完整链路（重点）

**结论：服务端用 `Content-Encoding: gzip`，浏览器会自动解压；前端不需要手写 `DecompressionStream`。**

链路：

1. 服务端对 ROM 200 响应设置 `Content-Encoding: gzip`，body 是 gzip 字节。
2. 浏览器 `fetch`/XHR 在 HTTP-network-or-cache 层按 `Content-Encoding` 解码；`response.arrayBuffer()`/`response.body` 拿到的是**原始 ROM 字节**。
3. `fetchRomBlob` 把解码后的字节写入 IDB；EJS 拿到的是原始 ROM，完全无感。
4. 因此不需要在 `play.js` 里解压，也不需要在 EJS 里解压。

这是浏览器行为，不是仓库代码能证明的；按 Fetch 规范和 Chromium/WebView 的常规实现成立，但**必须在飞牛内置 WebView 真机用 DevTools/日志确认一次**（见 §8.5）。

**坑 1：`Content-Length` 是压缩后长度。**

- 服务端 `Content-Length` 仍然是 gzip 后的字节数；`fetchRomBlob` 现在用 `declared = content-length` 做进度和 64 MB 上限判断（`play.js:668-699`）。
- 解压后 `loaded` 会超过 `declared`，进度显示会超 100%，`loaded > 64MB` 的判断也会误伤/误放。
- 解决：服务端加 `X-Uncompressed-Length: <原始 size>`；前端优先用它做进度和上限。没有这个头时，gzip 响应不要用 `content-length` 做上限，改为流式累计解压后字节并在超限时 abort。

**坑 2：Range/HEAD 不能和 gzip 混。**

- `Range` 请求必须跳过 gzip，返回 identity；否则字节范围是压缩流的，前端无法从中间解压。
- `HEAD` 也应返回 identity 的元数据，或至少保证 `Content-Length`/`X-Uncompressed-Length` 语义清晰，避免 EJS 的 HEAD 判断错乱。
- 200/304 加 `Vary: Accept-Encoding`，避免代理/缓存把 gzip 和 identity 混用。
- ETag 仍按文件 `size-mtime` 生成；gzip 不改变 ETag。`?v=` 命中时仍可 `immutable`。

**坑 3：预取的部分下载更不可能续传。**

- 如果 Range 跳过 gzip（identity），已下载的 gzip 前缀和 identity 续传不兼容；如果 Range 按 gzip 字节切，又需要保存解压器状态。两条都不是现有 `fetchRomBlob` 能处理的。
- 所以预取**不要做断点续传**；要么完整下完，要么丢弃。首页预取的“部分进度”尤其不要幻想能捡回来。

**坑 4：EJS 直接下载（缓存未命中）也会自动解压。**

- EJS 的 XHR 拿到的是解压后数据；它用 `content-length`（压缩后）做缓存上限判断，可能把“压缩后 <64MB、解压后 >64MB”的 ROM 存进 EJS 库。当前 64 MB 上限和 GBA 场景问题不大，但大文件要留意。
- 预取命中 blob 时 EJS 不下载，这个问题不出现；预取 miss 时才走 EJS 直连。

**坑 5：不要手动解压。**

- 只有“服务端返回 gzip 字节但不带 `Content-Encoding`”才需要前端 `DecompressionStream('gzip')`。那是错误实现方式，会绕过浏览器缓存/进度/错误处理。
- 之前文档里“前端手动解压”的建议，在 `Content-Encoding` 方案下是多余的；不要把它带进实现。

**坑 6：压缩级别与 CPU。**

- 之前实测 32 MB 在 level 6 约 1.7 秒；按需压缩可接受。
- 如果要省 CPU，用 level 4–5；如果要省带宽，level 6。
- 预取单并发，服务端同时最多一个压缩流；不要并行压缩多个大文件。
- 可选 P2：预压缩磁盘缓存，解决“每次现压”和“chunked 无 Content-Length”的问题；P1 先流式 gzip 即可。

### 6.4 与共识的衔接结论

- **预取应排在 gzip 和 LRU 之后**；至少 gzip 要先上，否则预取在 2 Mbps 下就是“慢慢下、还可能白下”。
- 预取复用 ⑤ 的静默回退；预取失败不影响正常播放。
- 预取不依赖 ④；persist 成功是惊喜，失败是常态。
- ② 如果要做，先做键改造，再上预取；否则预取上线后还要再失效一次。

---

## 7. Q5：风险、边界、护栏

| 风险 | 机制 | 护栏 |
|---|---|---|
| 用户不知道在下载，流量/电量被吃 | 后台 fetch + IDB 写 | 首次提示；设置开关；状态条“后台准备 1/3”；`saveData`/蜂窝默认关；单次 96 MB 上限 |
| 低端机发热/掉帧 | 32 MB Blob 写入 + 网络 | 单并发；单文件 16–32 MB；实测掉帧则延后到暂停/菜单；可降级为仅 Wi-Fi 充电时 |
| 缓存被驱逐后反复预取，形成循环 | 预取完成 → 系统清库 → 下次再预取 | 记录“已交付”集合；下次会话检查存活率；若 <50% 存活，7 天内不再预取；配额错误 24 小时不回试 |
| IDB 写入压力 / prune 全表读 | `romCachePrune` 的 `getAll()` | 先改元数据存储 + 按 `lastUsed` 排序，避免读 Blob；预取单并发；写前检查配额 |
| 预取错游戏，纯浪费 | 排序猜错/用户改主意 | 只取 top 3；浪费率纳入诊断；用户可关；首页只 top 1 实验 |
| FIFO 把常玩的老游戏淘汰 | 预取写入新 `at`，老条目更早 | 先上 LRU；预取不能替代 LRU |
| LAN/中继 origin 分裂 | 两个 origin 两套 IDB | 预取只对当前 origin 有效；诊断里记录 origin；不要承诺跨入口命中 |
| HTTP 缓存与 IDB 双份存储 | `?v=` immutable 可能被 HTTP 缓存 | 预取 fetch 可选 `cache:"no-store"`，只信 IDB；或接受双份但纳入配额 |
| 多设备 prefs 覆盖 | NAS last-write-wins | `plays` 服务端取 max（可选）；不要依赖精确次数 |
| 多标签页同时预取 | 两个 play 页 | 用 localStorage 租约/时间戳，只有一个队列跑；或检测到多标签就跳过 |
| 隐私/遥测承诺 | 本地统计 | 只写 localStorage 环形缓冲；默认关闭；`?diag=1` 才展示；不上传 |

### 7.1 “几十 GB 爱好者”场景

必须写死的边界：

- **永不枚举全库预取。** 候选只来自最近 20 + 收藏，且收藏只取前 10（按 `addedAt`）。
- **单文件 >32 MB 默认跳过。** 几十 GB 库里通常是大镜像；后台预取一个 700 MB 的 PS1 镜像在 2 Mbps 下是 40 分钟，绝对不可接受。
- **收藏 200 个也只取前 N。** UI 上说明“仅预取最近/收藏的前 N 个”，不要给“全部预取”的暗示。
- **总预算 96 MB/会话，缓存总量仍受 512 MB/24 条约束。**
- 如果用户确实想“全部下载”，那是另一个功能（显式导出/离线包），不应混在自动预取里；老大已经否过“全量预取”，这条边界要守住。

### 7.2 缓存被驱逐后的重试

建议状态机：

```
prefetchState = {
  lastRunAt, delivered: [{id, version, at}], backoffUntil, consecutiveFailures
}
```

- 下次会话开始时，检查 `delivered` 里的 key 是否还在 IDB。
- 若交付数 ≥2 且存活率 <50%，判定“预取无意义”，设 `backoffUntil = now + 7d`，首页/玩时都不再预取。
- 若只是单个 key 丢失，正常重试一次，不进入全局退避。
- `QuotaExceededError`：立即停止，设 24 小时退避，不重试。
- 连续 2 次网络错误：本次会话停止，下次再试。

### 7.3 默认开关

建议：

- Wi-Fi 且非 `saveData`：默认开启，但只 top 3。
- 蜂窝或 `saveData`：默认关闭；用户可在设置里显式开。
- `navigator.connection` 不可用（WebView 常见）：按“未知网络”处理，默认开启但只 top 1，且首次提示“会在后台准备常用游戏，可在设置关闭”。
- 任何时候都有可见开关和“本次不预取”入口。

这个默认值需要老大拍板；技术上没有唯一正确答案。

---

## 8. Q6：落地建议（P0/P1/P2），以及先诊断什么

### 8.1 总体顺序

**先诊断 → gzip → LRU → 玩时预取 beta → 用数据决定首页预取 → 再考虑次数/时长。**

不要反过来。原因：

- 如果诊断显示缓存很少被驱逐，预取的收益主要是“首次进入快”，不是“反复丢后恢复”；优先级会下降。
- 如果诊断显示驱逐频繁，预取会反复白下；这时该先修 persist/配额/键，而不是加预取。
- gzip 是独立收益，不依赖预取，应该先上。
- LRU 是预取不帮倒忙的前提。

### 8.2 P0：预取之前必须做

| 编号 | 动作 | 文件/位置 | 验收 |
|---|---|---|---|
| P0-1 | 服务端 gzip（ROM 200；Range/HEAD 跳过；`Vary`；`X-Uncompressed-Length`；回滚开关） | `app/server/server.js:441-515`、`640-671` | 32 MB ROM 传输从 ~2 分钟降到 ~30 秒；EJS 直连和 `fetchRomBlob` 都能正常启动；Range/HEAD 不坏 |
| P0-2 | 前端适配 gzip 元数据：进度/64 MB 上限用解压后长度；gzip 响应不拿压缩 `content-length` 当上限 | `app/www/js/play.js:668-699` | 进度不超 100%；超限能中止；IDB 里是原始 ROM 字节 |
| P0-3 | 真 LRU：命中刷新 `lastUsed`；prune 按 `lastUsed`；元数据与 Blob 分离，避免 `getAll()` 读全表 | `app/www/js/play.js:605-665` | 反复玩的老游戏不被新写入挤掉；prune 不随缓存增大而明显变慢 |
| P0-4 | 诊断（本地、默认关）：hit/miss、字节、ROM/core 耗时、origin、persisted、quota、驱逐迹象、首页停留 | `play.js`、`app.js`、`prefs.js` 或独立 `js/diag.js` | `?diag=1` 能看到一次完整会话；不上传、不记 token/完整 URL |
| P0-5 | 首页停留/点击行为埋点（本地） | `app.js:242-244`、`343-359` | 知道“用户从进入到点游戏”的中位停留时间；决定首页预取是否值得 |

**P0 的决策门：**

- 如果缓存命中率已经很高、miss 主要是首次进入 → 预取只做玩时 top 1–2，首页不做。
- 如果驱逐率很高 → 先修持久化/配额，预取暂缓。
- 如果首页停留中位数 <20 秒 → 首页预取直接砍掉，因为 5 MB 都下不完。

### 8.3 P1：玩时预取（推荐的第一版预取）

| 编号 | 动作 | 文件/位置 | 说明 |
|---|---|---|---|
| P1-1 | 候选数据：`/api/games` 增加 `romVersion`（用扫描的 size/mtime 生成），或新增 `/api/prefetch-candidates` | `server.js:289-302`、`584-612`；或新路由 | 推荐先加 `romVersion` 到列表，改动小；文件被替换未重扫时最多多一次 miss |
| P1-2 | 抽取共享缓存模块 `js/rom-cache.js` | 从 `play.js:545-749` 抽出；`play.html` 先引 | 玩时预取可先用 play 页内部函数；首页预取（P2）才必须抽 |
| P1-3 | 预取队列：`EJS_onGameStart` 后 10 秒启动；单并发；top 3；96 MB/32 MB 上限 | `play.js:2558-2570` 后 | 只写 `retrotoys-roms`；不碰 EJS 库 |
| P1-4 | 暂停钩子：存档上传、`visibilitychange`、`pagehide`、离线、配额 | `play.js:2596-2607`、`1379-1394` | `fetchRomBlob` 增加 `AbortSignal` 参数 |
| P1-5 | `plays` schema：`play.js` 写入、`prefs.js` 归一化、`server.js:894-925` 白名单 | 三处 | 不加白名单 = 下次从 NAS 拉取即丢 |
| P1-6 | UI：设置开关、轻量状态（“后台准备 2/3”）、失败静默 | `play.html`、`index.html`、`css/style.css` | 不打断游戏；不弹 toast |
| P1-7 | 退避/存活率检查 | 新 `js/prefetch-state.js` 或 localStorage | 防止驱逐后循环 |

**P1 默认预算：**

- top 3；单文件 ≤32 MB；单会话 ≤96 MB；只 Wi-Fi/未知网络 top 1；蜂窝默认关。
- 预取失败不提示；只有连续失败/配额问题在设置里显示一行状态。

### 8.4 P2：首页预取与后续

| 编号 | 动作 | 前提 |
|---|---|---|
| P2-1 | 首页预取 top 1：停留 15 秒、无搜索、页面可见时启动；点击即 abort；只认已完成 | P0-5 数据显示停留中位数 ≥20 秒，且 P1 玩时预取命中率有提升 |
| P2-2 | 点击拦截“等一下当前 ROM” | 不建议；除非数据显示用户愿意等，且只等 ≤3 秒 |
| P2-3 | gzip 断点续传 / Service Worker Background Fetch | 只有首页预取被证明有价值才做；当前不做 |
| P2-4 | 预压缩磁盘缓存、内容采样哈希键 | 视 gzip CPU 和 mtime 诊断结果 |
| P2-5 | 总时长/更复杂排序 | 数据证明 `plays` 不够时再做 |

### 8.5 真机验证清单

1. **gzip 自动解压**：在飞牛 WebView 里 `fetch` ROM，打印 `content-encoding`、`content-length`、`arrayBuffer().byteLength`；确认 byteLength 等于原始 ROM 大小，不是压缩后大小。
2. **gzip + Range/HEAD**：`curl -H "Range: bytes=0-1023"` 确认返回 identity；HEAD 的 `Content-Length`/`X-Uncompressed-Length` 语义正确；304 带 `Vary`。
3. **缓存命中链路**：预取完成后进游戏，DevTools Network 里 ROM 请求应为 0；EJS 正常启动；存档正常。
4. **导航中止**：首页预取中点击游戏，确认 fetch 被 cancel，IDB 没有半截记录；再进游戏是重新下载。
5. **驱逐检测**：预取 3 个，杀 App/重启/切 LAN↔中继，检查 IDB 存活；记录 origin 和 `persisted`。
6. **存档 RTT**：预取开启/关闭各测 10 次自动存档，比较 POST 延迟和失败率。
7. **掉帧/发热**：低端机玩 30 分钟，开启预取 vs 关闭，记录帧率/温度/电量；如果 32 MB 写入造成卡顿，降到 16 MB 或改到暂停时写。
8. **配额**：填满缓存到 80%/100%，确认预取停止、不循环重试、正常游戏不受影响。
9. **多标签/多设备**：两个 play 页同时开，确认只有一个预取队列；两台设备改 prefs，确认 `plays` 不被旧设备覆盖（如果做了 max 合并）。
10. **回滚**：`RETROTOYS_ROM_GZIP=0` 后一切回到 identity；预取开关关闭后无后台请求。

### 8.6 工作量粗估

- P0-1 gzip + 测试：1–2 天。
- P0-2 前端适配：0.5 天。
- P0-3 LRU/元数据：0.5–1 天。
- P0-4/P0-5 诊断：0.5–1 天。
- P1 玩时预取 + schema + UI + 退避：2–3 天。
- 真机验证/调参：2–3 天。
- P2 首页预取 + 共享模块：1–2 天，且只在数据支持时做。

总：**P0 约 3–5 天，P1 约 4–6 天（含验证）**。比“直接写预取”多花 2–3 天，但避免按错误假设改缓存。

---

## 9. Q7：独立判断——到底屌不屌

### 9.1 真有东西的地方

1. **“玩的时候带宽闲着”这个观察是对的。** 游戏运行中不拉 ROM，存档流量很小；把下载挪到这段时间，是真正的 work conservation，不是拍脑袋。
2. **候选来自真实行为，不是全库。** 最近 + 收藏 + 次数，比“按字母预取”聪明；而且有边界，不会变成老大否掉的“全量预取 3.2 GB”。
3. **复用应用自己的 IDB，而不是复活 HTTP/EJS 缓存。** 这是对的工程判断；EJS 的 blob 路径不会二次存储，已经核实，没有隐藏的重复下载。

### 9.2 想当然的地方

1. **“进入首页就开始预取，进游戏时已经好了”——在现有页面模型下不成立。** 导航中止 fetch，`fetchRomBlob` 只完整落库；部分进度全丢。首页停留 15 秒在 2 Mbps 下连一个 5 MB 的 gzip GBA 都下不完。这个承诺兑现不了。
2. **“按游玩次数、总时长排序”——数据不存在。** `recentGames` 只有 `at`；`plays` 没写、服务端还会剥掉；总时长更容易丢。现在只能做“最近 + 收藏”。
3. **“预取能弥补缓存丢失”——不能。** 预取写的是同一个会被驱逐的 IDB；驱逐后预取白做。它降低的是“命中时的等待”，不是“丢失后的恢复”。
4. **“反正玩的时候带宽闲着，下多少都行”——不对。** 2 Mbps 下 96 MB 是 6 分钟，20 个 recent 是 7 分钟；低端机还要付 IDB 写入/发热/掉帧的代价。必须有硬预算。
5. **“排序会猜得很准”——未必。** 用户点开首页不一定玩最近/收藏；预取 top 3 里可能有 1–2 个当天不玩。按 30–50% 浪费率做预算，不要假设 90% 命中。
6. **“游戏不占带宽”只对启动后的稳态成立。** 第一次进新核心仍要下 core/BIOS；预取只省 ROM，不省核心。别把“进游戏秒开”全算在预取头上。

### 9.3 值不值得做

**值得做，但不是现在这个形态，也不是第一优先。**

- 作为“1.1.3-3 的第一件事”：不值得。先做 gzip，收益更大、风险更低、不依赖任何新数据。
- 作为“gzip + LRU 之后的 1.1.3-4”：值得。玩时预取 top 3 是低风险、可开关、可测量的体验优化。
- 作为“首页预取 + 次数/时长 + 全自动”的完整原案：投入大、承诺兑现不了、浪费率不可控，容易做出“看起来很聪明，实际经常白下，进游戏还是等”的结果。

**打分（主观，10 分制）：思路 7；原样落地 5；改成“玩时预取 + 硬预算 + 可关” 8。**

### 9.4 与老大否掉的“全量预取”的关系

这个需求**原则上不违反**老大“几十 GB 的 ROM 不该都塞浏览器缓存”的判断，因为它只取最近/收藏的少量。但要守住两条，否则会滑回全量：

- 永不枚举全库；收藏也只取前 N。
- 单文件 32 MB 上限、单会话 96 MB 上限、缓存总量 512 MB 不变。

如果做成“首页一打开就把最近 20 个都下”，那在精神上就接近老大否掉的东西了；不要这么做。

---

## 10. 拍板清单

### 10.1 四个选项

| 选项 | 内容 | 成本 | 风险 | 建议 |
|---|---|---|---|---|
| **A. 只做 gzip + LRU + 诊断** | 不预取；先解决重下慢和 FIFO 误淘汰 | 3–5 天 | 低 | **现在做，1.1.3-3** |
| **B. A + 玩时预取 top 3** | 只在本局游戏运行中预取；可关；硬预算 | +4–6 天 | 中低 | **推荐下一步，1.1.3-4** |
| **C. B + 首页预取 top 1** | 停留 15 秒、只认已完成、点击 abort | +1–2 天 | 中 | 仅当 P0-5 数据显示停留够长、B 的命中率有提升 |
| **D. 原案全量** | 首页 + 玩时 + 次数/总时长 + 更复杂排序 | 最大 | 高 | **不建议**；数据不支持，承诺兑现不了 |

### 10.2 如果只批一件事

**gzip。** 它不依赖预取、不依赖 schema、不依赖诊断，直接把 32 MB 的 2 分钟变 30 秒；是当前所有方案里投入产出比最高的一项。

### 10.3 如果批两件事

**gzip + LRU。** 前者解决“下得慢”，后者解决“常玩的被误删”；这两件做完，再谈预取才有意义。

### 10.4 如果一定要做预取

只做 **B**，并写死：

- 仅 `play.html` 游戏启动后 10 秒开始；
- 单并发，top 3，单文件 ≤32 MB，单会话 ≤96 MB；
- 跳过当前游戏、已缓存、超大、最近失败；
- 存档上传/页面隐藏/离线/配额错误时暂停；
- 默认 Wi-Fi 开、蜂窝关；有可见开关；
- 预取失败静默，不影响正常播放；
- 上线后跑两周诊断，再决定首页预取和 `plays`。

### 10.5 明确不做

- 不做全库预取，不做“最近 20 个全下”。
- 不做首页预取 + 点击等待。
- 不在 gzip 之前做预取。
- 不在 LRU 之前做预取。
- 不为“总时长”设计复杂上报。
- 不把预取当缓存持久化的替代。
- 不做服务端“猜你喜欢”排序。

### 10.6 需要老大拍板的具体项

1. **预取默认开关**：Wi-Fi 默认开、蜂窝默认关（建议）；还是默认全关，用户手动开？
2. **预算**：top 3 / 96 MB / 单文件 32 MB 是否接受？还是更保守 top 1 / 32 MB？
3. **是否加 `plays` schema**：不加就只能按“最近 + 收藏”排；加则三处改动，收益是排序更准。
4. **首页预取是否做实验**：建议先不做，等 P0-5 的停留数据和 B 的命中率。
5. **是否接受预取浪费率**：30–50% 的“预取但没玩”是否可接受？如果不能接受，只做 top 1 或不做。
6. **是否需要 `persist()` 申请**：它不保证成功，但成本低；建议作为 P0 诊断的一部分顺手加，不把它当承诺。

**一句话给老大：这不是“屌爆”的功能，是一个有真价值但被原描述夸大了的中等优化。先把 gzip 和 LRU 做了；预取只做“玩时 top 3”，首页预取等数据。这样既能拿到“第二个游戏秒开”的体验，又不会变成偷偷下几十 GB。**
