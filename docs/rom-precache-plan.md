# RetroToys ROM 缓存优化最终方案（唯一权威版）

> 定稿：2026-12-08。本文件是本主题**唯一**最终方案；此前所有草稿/评审稿见 `docs/archive/`，不再作为执行依据。
> 状态：方案已定，待 Claude 出详细步骤后按步骤依次实现。源码尚未改动。

## 0. 目标与约束

解决「ROM 本地缓存隔一段时间丢失、2Mbps 下重下 32MB 要 2 分钟」的痛点，同时满足：

- **完全离线无遥测**：诊断日志本地保存、默认关闭，不上传任何 URL/token。
- **零 npm 依赖**：纯 Node 内置模块 + 原生前端。
- **NAS 才是 ROM 的家**：不把几十 GB ROM 全量塞进浏览器缓存（不做一键全量预缓存）。
- **开源可审计**：不引入不透明二进制存储（SQLite 暂缓，见 §5）。
- **版本铁律**：主版本升到 `1.1.4`（老大已明确授权）；后缀 `-1`/`-2`/… 是**内部识别打包/调试版本的批次号，不是实施步骤编号**——每实际打包发版一次才递增一次批次号，具体批次包含哪些改动由当时打包内容决定，不按步骤刷号。绝不擅自再升主版本。

## 1. 已核实的源码事实（执行时必须以此为准）

| 事实 | 位置 |
|---|---|
| 最近游玩/收藏/prefs 权威在 NAS 共享目录 `SAVE_DIR/.retrotoys/config/{uid}/`，localStorage 只是缓存；重装 fpk 不丢 | `app/server/server.js:307-310`、`:321`、`:337`；`app/www/js/prefs.js` |
| 真正会丢的是 ROM Blob（IndexedDB `retrotoys-roms`），SQLite 救不了 | `app/www/js/play.js:545-549` |
| 切 tab 不导航（只改 `state.filter` 重渲染）；点卡片才 `location.href` 跳转并中断预取 | `app/www/js/app.js:127-131`、`:242-244` |
| 首页默认 tab 是 `all` | `app/www/js/app.js:28` |
| `recordRecentGame()` 条目只有 `{id,name,systemLabel,at}`，`RECENT_MAX=20`，无 plays/时长 | `app/www/js/play.js:503-535`；`app/www/js/app.js:76-77` |
| `sanitizePrefs` 白名单只有 `{id,name,systemLabel,at}`，新字段会被剥掉 | `app/server/server.js:905-925` |
| `GET /api/favorites` **已存在**；`/api/games` 每条已带 `favorite` 标志，无需新增服务端接口 | `app/server/server.js:814-820`、`:610` |
| 缓存 24 条 / 512MB / 单文件 64MB；`romCacheRead` 命中不刷新 `at`（实为 FIFO）；淘汰按 `at` 升序 | `app/www/js/play.js:545-549`、`:605-610`、`:621-655` |
| `fetchRomBlob` 只在**完整下载后**写 IDB，导航中断则进度全丢 | `app/www/js/play.js:668-699`、`:739-745` |
| 缓存代码只在 `play.js`；首页 `index.html` 只加载 `prefs.js`+`app.js` | `app/www/index.html:66-67`、`app/www/play.html:60-61` |
| `/api/games` 列表不带 `romVersion`；只有 `/api/games/:id` 实时 stat 后补充 | `app/server/server.js:289-302`、`:630-634` |
| 运行时是 `nodejs_v24`，但 `docs/03-build.md:14` 写的是 Node ≥18（口径冲突，`node:sqlite` 在 18/20 不可用） | `manifest:14`、`docs/03-build.md:14` |
| gzip 版本判定依赖 ETag 的 base size-mtime 与 `?v=` 匹配，加 `-gz` 后缀会破坏 immutable 判断 | `app/server/server.js:640-671` |
| EJS 自己 core/bios/rom DB 与我们的 IDB 共用同一 origin 配额；`EJS_disableDatabases = !wantRomCache` | `app/www/js/play.js:2760` |

## 2. 部署拓扑（老大已确认）

- 手机全程经 `app.5ddd.com` 反代访问，`location.origin` 不变；**「LAN/中继切换导致 IndexedDB 置空」不成立**，降级为诊断字段（保留一行日志，成本为零），不作为主因。
- 该全屏提示「app.5ddd.com处于全屏模式 向下轻扫退出」即证据。

## 3. 方案决策（最终，不再摇摆）

### 3.1 优先级与实施阶段

**gzip 不阻塞诊断，必须最先上**（唯一「缓存全丢也立刻见效」的改动）。LRU 修复是确定性 bug，与 gzip 同阶段。诊断默认关闭，同阶段带开关。

> 下面是**实施阶段**，不是打包批次：每阶段完成后是否打包、打包成哪个 `1.1.4-N` 批次，由老大根据实际调试发版决定，不按阶段刷批次号。

| 实施阶段 | 内容 | 可回滚点 |
|---|---|---|
| 阶段一 | 服务端 gzip（HEAD/GET 口径一致、ETag 保 base 版本、Vary: Accept-Encoding、预压缩文件放可再生存放目录）；`romCacheRead` 命中刷新 `at`（LRU）；诊断开关（默认关） | `RETROTOYS_ROM_GZIP=0`；诊断默认关 |
| 阶段二 | 首页 + 玩时后台预取：抽共享 `rom-cache.js`；补候选实时 `romVersion` 接口；先查缓存再下载；单并发、top3≤32MB≤96MB、>64MB 跳过；kill switch；尊重 `romCache=off` | 独立 `retrotoys.romPrefetch=off` |
| 阶段三 | plays 字段 + 排序：存储保留 20–50 条、预取只取前 10；服务端按 id 合并（`plays`/`at` 取 max）；分名额（recent top6 + plays top6）合并去重；favorites 保底 | 纯 JSON 字段，回滚简单 |

### 3.2 预取：定义为 best-effort，不承诺「进游戏前已拉好」

- 点卡片会销毁首页并中断下载（进度全丢），所以只能承诺「尽快开始、命中率可观测」，验收改为按压缩率分档：23% 样本 ≤35s、46% 样本 ≤65s、55% 样本 ≤80s。
- 玩时预取起点用 `EJS_onGameStart`（`app/www/js/play.js:2558`）后延迟 10s，不是 ROM 下载完成点。
- 已缓存游戏必须 `romCacheRead` 命中即跳过；命中不刷新 `at`（避免预取搅乱 LRU）。
- 切 tab 不中断（符合意图）；点卡片中断是预期行为。
- Wi-Fi/蜂窝识别不可靠：仓库无 `navigator.connection`，Chromium 通常只有 `effectiveType`。做成用户可见设置「仅 Wi-Fi 预取」，识别不到就不假装识别。

### 3.3 排序：分名额优于调权重

- 公式 `min(plays,20)/20×4 + recency×6` 可用但 recency 主导（一次新玩压过老高频），与「次数越多越先」直觉有偏差；保留为桶内排序/同分裁决。
- 主方案：**桶 A recent top6 + 桶 B plays top6（从完整 20–50 条历史选）合并去重补足 10 + favorites 保底 1–2 名额**。
- `RECENT_MAX` **不能降到 10**：存储保留 20–50，预取候选才取 10。该常量在 `app/www/js/play.js:504` 与 `app/www/js/app.js:77` 两处，必须同步。
- favorites-only 条目无 `plays/at`：给低基础分，最近新增给一次性加成，需明确规则。
- 时长本期不做（原话「时间越长」，但 WebView 后台/杀进程时不可靠），文档已诚实标注。

### 3.4 诊断（默认关闭、本地保存、可导出）

每次进入游戏 / 每次 prune / 每次写入失败记事件（不是单次快照），字段：时间、origin、UA/WebView 版本、platform、`navigator.storage.persisted()`、`estimate()` usage/quota、DB 名与 key 数/总大小、期望 key vs 实际 key、hit/miss、`romCachePrune` 删了哪些 key 及原因、`writeError`、`romVersion` 历史变化。给 `romCachePrune` 加删除原因日志是性价比最高的改动。

## 4. 「隔一段丢失」主因排序（定稿）

1. **确定性容量淘汰（最可能）**：24×32MB=768MB > 512MB，约 16 个 32MB 游戏就触发；FIFO 误伤常玩老游戏；不报错，完全符合现象。
2. **配额耗尽/写入失败/WebView 回收**：`romCacheWrite` 失败只 `console.warn`，用户不可见；`persist()` 在 WebView 基本被拒；`app.5ddd.com` 若是共用 origin 还会被其他应用施压。
3. **mtime 换键 + 同游戏旧版本 prune**（`app/www/js/play.js:621-629`）：真实局部缺陷，只影响单个游戏，非整库主因，P1 修。
4. **多设备/多入口**：各自 IDB，不是丢失但体感一致；origin 日志排除。
5. **EJS DB 占同配额**：`app/www/js/play.js:2760` 开启 ROM 缓存时 EJS DB 也开，放大配额压力。

## 5. 明确不做

- SQLite（含 `cache_meta`）：现阶段过度设计，数据量极小、`writeUserJSON` 已用原子写；`cache_meta` 概念错误（ROM 缓存每台设备 IDB 里，服务端看不到，多设备持续漂移）。等真实需求再做。
- 全量预缓存几十 GB ROM。
- OPFS / Service Worker / 原生桥接。
- 未经老大明确许可升主版本。

## 6. gzip 实现红线（否则引入新 bug）

1. 优先 `Content-Encoding: gzip` 让 `fetch` 自动解压，避免 `.gz`+前端 `DecompressionStream` 双路径耦合。
2. **HEAD 与 GET 口径一致**（都 gzip 或都跳过），否则 EJS 回退路径 `content-length` 比较永远失败。
3. ETag 保留 base size-mtime 做版本匹配，变体标识另加 + `Vary: Accept-Encoding`，否则 `?v=` immutable 判断失效（`app/server/server.js:660`）。
4. 下载进度百分比在 gzip 下要 clamp（Content-Length 是压缩长度、body 是解压后）；`declared > 64MB` 判断别被压缩长度绕过。
5. 已压缩格式（zip/7z/chd/cso）跳过或单独策略。
6. `fetchRomBlob` 预取请求用 `cache: "no-store"`，避免 IDB + HTTP cache 双份占用。

## 7. 验收标准

1. 阶段一：gzip 生效且可 `RETROTOYS_ROM_GZIP=0` 回滚；HEAD/GET 一致；immutable 仍命中；LRU 命中刷新 `at`；诊断默认关且无遥测。
2. 阶段二：首页 30s 内 top1 开始并尽量完成（按压缩率分档）；单并发、≤96MB、>64MB 跳过；已缓存不重下；点卡片中断不报错；kill switch 有效。
3. 阶段三：存储保留 20–50 条、预取取 10；新玩游戏能进榜；老高频不被埋没；服务端按 id 合并不丢更新。

## 8. 执行方式

方案定稿后：异步调 Claude 基于本文件规划详细步骤 → 按步骤用目标模式依次实现。打包时主版本 `1.1.4`，后缀 `-N` 是内部批次号，每实际打包一次递增一次，具体批次包含哪些改动由当时打包内容决定。

## 9. 实现状态（2026-12-08）

三个阶段均已在分支 `feat/rom-cache-1.1.4` 完成并提交；本文件原有决策内容未改动。

| 阶段 | 提交 | 状态 | 回滚开关 |
| --- | --- | --- | --- |
| 一：ROM gzip 传输、LRU 修复、本地诊断 | `5c81710`、`2ebea57` | 已完成 | 环境变量 `RETROTOYS_ROM_GZIP=0` 关闭 gzip；诊断默认关闭，在首页 `.sidebar-foot` 手动开启 |
| 二：共享 `rom-cache.js`、后台预取 | `785d56f`、`1ee42ec` | 已完成 | localStorage `retrotoys.romPrefetch=off` 关闭预取；`retrotoys.romCache=off` 关闭 ROM 缓存（预取随之停止） |
| 三：最近游玩 `plays`、分桶预取、服务端合并 | `afd0f53` | 已完成 | 新增字段均为纯 JSON；回滚到旧版会剥掉 `plays`/`recentGamesRemoved`，最近游玩仍可使用 |

实现口径补充：按老大拍板，阶段二单文件预取上限统一为 **32MB**（不以 §7 中 64MB 分档为准），会话总量上限仍为 96MB；已压缩格式跳过，Range 请求强制 identity。

实现细节、验证记录与已知限制见 `docs/rom-cache-implementation-report.md`。本阶段未打包、未改 `manifest` / `app/ui/config` 版本号。
