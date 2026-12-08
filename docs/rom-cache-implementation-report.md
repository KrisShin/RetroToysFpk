# RetroToys 1.1.4 本地 ROM 缓存优化交付报告

- 交付日期：2026-12-08
- 分支：`feat/rom-cache-1.1.4`
- 依据：`docs/rom-precache-plan.md`（方案）、`.claude-precache-v3-plan.log`（详细步骤）
- 交付边界：只实现代码与文档；未打包，未修改 `manifest` / `app/ui/config`，未改版本号 `1.1.3-2`，未推送、未打 tag。

## 1. 总览

| 阶段 | 提交 | 内容 | 状态 |
| --- | --- | --- | --- |
| 一 | `5c81710`、`2ebea57` | ROM gzip 传输、LRU 命中刷新、本地诊断 | 已完成 |
| 二 | `785d56f`、`1ee42ec` | 共享 `rom-cache.js`、后台预取、版本查询接口 | 已完成 |
| 三 | `afd0f53` | 最近游玩 `plays`、删除墓碑、分桶预取、服务端按 id 合并 | 已完成 |

`2ebea57`、`1ee42ec` 为文件权限统一提交，不改变行为。三个阶段的实现口径以老大拍板的 18 项冲突裁决为准；其中单文件预取上限统一按 **32MB** 执行，未采用方案 §7 中的 64MB 分档。

## 2. 阶段一：ROM gzip、LRU 修复与本地诊断

### 2.1 改动文件

- `app/server/server.js`：gzip 表示选择、ETag、`Vary`、预压缩缓存、版本接口所需基础。
- `app/www/js/diag.js`（新增）：完全离线的本地诊断模块。
- `app/www/js/play.js`：真实游玩命中缓存时刷新 LRU `at`；接入诊断。
- `app/www/js/app.js`：首页诊断入口与导出/清空操作。
- `app/www/index.html`、`app/www/play.html`、`app/www/css/style.css`：诊断入口与样式。

### 2.2 关键实现

1. **gzip 协商**：仅对未压缩格式、64KB–64MB、且未携带 `Range` 的 ROM 启用；`zip/7z/chd/cso/gz/adz/lha/rar/dms` 直接跳过。
2. **Accept-Encoding 解析**：完整处理 `gzip;q=0`、`*;q=0`、大小写与空格，不采用简单的 `includes("gzip")`。
3. **HEAD/GET 同口径**：两者都调用 `resolveRomRepresentation()`，HEAD 触发压缩后 GET 可直接命中，保证 EJS 回退路径的 `content-length` 比较不会因方法不同而错位。
4. **ETag 变体**：identity 为 `"size-mtime"`，gzip 为 `"size-mtime-gz"`；`?v=<gameId>-<baseVersion>` 的 immutable 判断始终用不带 `-gz` 的 baseVersion。
5. **缓存头**：所有 ROM 响应（含 304/416）带 `Vary: Accept-Encoding`；immutable 命中返回 `private, max-age=31536000, immutable`，版本不匹配则 `must-revalidate`。
6. **Range**：带 `Range` 的请求强制 identity，避免 gzip + 206 的复杂语义；实测返回 206 且无 `Content-Encoding`。
7. **预压缩缓存**：目录默认 `DATA_DIR/cache/rom-gzip`，文件名用「绝对路径 + baseVersion」的 MD5，避免不同 ROM 的 size-mtime 撞车；临时文件原子 rename。
8. **并发控制**：`romGzipJobs` single-flight + `romGzipChain` 串行压缩，保护 NAS CPU；失败 30 秒负缓存，之后自动重试。
9. **缓存清理**：服务启动后 best-effort 执行一次 `sweepRomGzipCache()`；删除 30 天未访问文件，总量超过 2GB 时按 mtime 从旧到新删除。
10. **回滚开关**：`RETROTOYS_ROM_GZIP=0` 时完全不启用 gzip，响应回到 identity。
11. **前端进度**：gzip 响应的 `Content-Length` 是压缩长度，前端进度与上限优先使用 `X-Retro-Rom-Size`（原始大小）。
12. **LRU 修复**：`readInternal(db, key, touch)` 增加 touch 参数；真实游玩命中时写回 `at`，预取命中只 peek，不刷新真实记录的 LRU。
13. **本地诊断**：默认关闭，关闭时 `log()` 直接返回；只写 localStorage 环形缓冲（200 条），白名单字段，绝不发网络请求；导出使用 Blob + `<a download>`；写入失败不影响游戏。

### 2.3 验证

- `node --check app/server/server.js`、`node --check app/www/js/*.js` 全部通过。
- 实测 identity 响应：`ETag: "10010-1a2405923f3"`、`Vary: Accept-Encoding`、`Content-Length: 65552`。
- 实测 gzip GET：`Content-Encoding: gzip`、`ETag: "10010-1a2405923f3-gz"`、压缩后 32597 字节、`X-Retro-Rom-Size: 65552`。
- 实测 gzip HEAD：与 GET 完全相同的 `Content-Encoding`、`Content-Length`、ETag。
- 实测条件请求：`If-None-Match: "10010-1a2405923f3-gz"` 返回 304，且带 `Vary: Accept-Encoding`。
- 实测 immutable：`?v=f1e5504a5a5c-10010-1a2405923f3` + gzip 返回 `private, max-age=31536000, immutable`；错误版本返回 `must-revalidate`。
- 实测 `Range: bytes=0-15` + `Accept-Encoding: gzip` 返回 206、identity、16 字节。
- 实测 `Accept-Encoding: gzip;q=0` 返回 identity ETag。
- 实测 `RETROTOYS_ROM_GZIP=0` 独立启动：日志 `rom-gzip=off`，响应无 `Content-Encoding`，且不会创建 gzip 缓存文件。
- 诊断默认关闭与零网络请求由代码路径保证：`isEnabled()` 为 false 时 `log()` 不写盘；模块本身不包含任何 `fetch`/`XMLHttpRequest`。

### 2.4 回滚开关

- 服务端：`RETROTOYS_ROM_GZIP=0`。
- 可选缓存目录：`RETROTOYS_ROM_GZIP_DIR`。
- 前端诊断：默认关闭，不需要回滚。

### 2.5 已知限制

- gzip 缓存清理只在服务启动时执行一次，运行期间不持续淘汰；极长运行周期下目录可能增长到下一次启动。总量上限为 best-effort 2GB。
- 服务端 gzip 上限为 64MB（真实游玩路径），预取路径另按老大拍板的 32MB 单文件上限执行。

## 3. 阶段二：共享 ROM 缓存模块与后台预取

### 3.1 改动文件

- `app/www/js/rom-cache.js`（新增）：首页与游戏页共享的 ROM 缓存/预取模块。
- `app/www/js/play.js`：改为调用 `RT_ROM_CACHE.prepare()`，删除重复缓存实现；游戏启动后触发预取。
- `app/www/js/app.js`：首页预取开关、Wi-Fi 限制、进入游戏前 `stopPrefetch()`。
- `app/server/server.js`：新增 `/api/games/rom-versions` 批量版本查询，供预取判断缓存键。
- `app/www/index.html`、`app/www/play.html`、`app/www/css/style.css`：模块引入与预取设置 UI。

### 3.2 关键实现

1. **单一实现**：`window.RT_ROM_CACHE` 同时服务首页和游戏页，避免两套缓存逻辑漂移。
2. **IndexedDB 兼容**：库名 `retrotoys-roms`、store `roms`、版本保持 `1`，不新增 store、不升版本；键为 `${gameId}@${romVersion}`，回滚旧版仍能打开。
3. **真实游玩缓存**：按 `MAX_FILE=64MB`、`MAX_TOTAL=512MB`、`MAX_ENTRIES=24` 管理；命中刷新 `at`，写入按 LRU prune。
4. **预取硬限制**：单文件 **32MB**、单次会话总量 **96MB**、最多 10 个候选；接口返回的 size 和实际 Blob 大小各校验一次，超限跳过。
5. **单并发与可中止**：预取同一时刻只下载一个文件；`stopPrefetch()` 清定时器并 abort 当前请求；页面隐藏、关闭开关、网络类型不允许时直接跳过。
6. **启动时机**：首页静置 5 秒后启动，游戏页 10 秒后启动；首页点击卡片离开时立即中止，避免和游戏页首帧抢带宽。
7. **不淘汰真实记录**：预取写入使用 `prune:false`；缓存条数或总量不足时跳过（`cache_full`），不删除真实游玩记录；若实际 Blob 写入后仍超限，只回滚刚写入的预取键。
8. **不重下已缓存**：预取命中只读元数据，不刷新 `at`；命中即跳过下载。
9. **双份缓存规避**：ROM、收藏、版本查询请求均使用 `cache: "no-store"`，避免 IDB 之外再占一份 HTTP cache。
10. **进度与上限**：优先读取 `X-Retro-Rom-Size` 作为解压后大小；流式读取时以解压后字节数二次卡 64MB 上限。
11. **失败可回退**：IDB 打开超时/失败、缓存读写失败、预取失败都只记诊断，不影响游戏启动；真实游玩未命中时回退直连下载。
12. **开关**：`retrotoys.romPrefetch=off` 关闭预取；`retrotoys.romCache=off` 关闭 ROM 缓存，预取随之停止；`retrotoys.romPrefetchWifiOnly=on` 仅允许 Wi-Fi/以太网。

### 3.3 验证

- `node --check` 全部通过。
- 用 VM 加载 `rom-cache.js`，验证模块导出、候选边界、预算/上限、IDB key、缓存命中与回退路径。
- 首页/游戏页实际加载新脚本；`/api/games/rom-versions?ids=...` 返回 `{items:[{id,romVersion,size,mtime,ext}]}`；非法 id 返回 `{"items":[]}`。
- 实测主服务 gzip 开启时，预取请求 URL 带 `?v=<gameId>-<romVersion>`，可命中 immutable 与 304 逻辑。
- 预取单并发、32MB/96MB、`prune:false`、命中不 touch、`cache:"no-store"` 均有代码级验证。

### 3.4 回滚开关

- `retrotoys.romCache=off`：完全关闭 ROM 缓存，回到直连下载。
- `retrotoys.romPrefetch=off`：只关闭后台预取，保留真实游玩缓存。
- 两个键都是本机 localStorage，不影响服务端数据。

### 3.5 已知限制

- 预取是 best-effort：2Mbps 中继下，大 ROM 即使从第 5 秒开始下载，也未必能在 30 秒内完成；验收口径为「按时启动并尽量完成」。
- 预取不会为了腾空间淘汰真实记录，因此缓存接近上限时会更多跳过候选。
- Safari/WebView 若不支持 `AbortController` 或流式 `Response.body`，会降级为整体 `blob()`，中止粒度和进度粒度变粗，但不会影响正确性。

## 4. 阶段三：最近游玩 `plays`、分桶预取与服务端合并

### 4.1 改动文件

- `app/server/server.js`：`plays`/`recentGamesRemoved` 清洗、按 id 合并、POST `/api/prefs` 合并逻辑。
- `app/www/js/play.js`：记录 `plays`、清除删除墓碑、`RECENT_MAX=50`。
- `app/www/js/app.js`：最近游玩读取/写回墓碑、清理已从库中删除的游戏。
- `app/www/js/prefs.js`：新增字段归一化、墓碑归一化、上传前后诊断。
- `app/www/js/rom-cache.js`：分桶候选、评分、收藏保底、预取诊断。
- `app/www/js/diag.js`：白名单增加 `plays`、`score`、`favorite`。

### 4.2 关键实现

1. **字段契约**：最近游玩条目为 `{id,name,systemLabel,at,plays}`；`plays` 为非负整数，服务端上限 1,000,000；`at` 为非负毫秒时间戳。
2. **记录规则**：`play.js` 在游戏真正启动时把当前游戏移到列表首位，`plays = 旧值 + 1`；同时从 `recentGamesRemoved` 中清除该 id；列表最多 50 条。
3. **删除墓碑**：首页发现最近记录对应的游戏已不在库中时，写入 `recentGamesRemoved`；墓碑与最近列表分键保存，最多 50 条，服务端与前端都做合法 id 校验、去重和截断。
4. **服务端合并**：POST `/api/prefs` 先读取已存 prefs 作为 base，再清洗 incoming；对 `recentGames` 按 id 合并：
   - 同 id 的 `plays`、`at` 取 `max`；
   - `name`/`systemLabel` 取 `at` 更大的一方；
   - incoming 中重新出现的 id 会清除对应墓碑；
   - 输出按 `at` 降序、`plays` 降序，最多 50 条；
   - 墓碑过滤 base 与 incoming 中已删除的 id，最多 50 条。
5. **兼容旧客户端**：旧客户端上传的列表没有 `plays`/墓碑字段时，服务端按 0/空处理，不会报错；旧版回滚后仍可继续使用最近游玩。
6. **分桶候选**：最近桶取 `at` 最新 6 个；高频桶取 `plays > 0` 按 `plays` 降序、`at` 降序 6 个；两桶去重合并。
7. **评分**：`min(plays,20)/20*4 + recency*6`，其中 recency 为 30 天线性衰减；仅收藏未游玩的条目基础分 0.5，7 天内收藏再加 1.0。
8. **收藏保底**：收藏数 ≥4 时保底 2 个，否则保底 1 个；名额不足时替换当前最低分的非收藏候选；不足 10 个时按分数从剩余最近/收藏中补足。
9. **诊断**：`prefetch_candidate` 记录 `gameId/reason/score/plays/at/favorite/size/romVersion`；`prefs_merge` 记录上传前后本地 `plays` 总和，便于确认 max 合并效果；仍只写本地 localStorage。
10. **构建指纹**：`computeBuildId()` 已包含 `diag.js`、`rom-cache.js` 及全部前后端静态资源，代码更新必然改变 `?v=`。

### 4.3 验证

服务端合并实测（真实 HTTP POST/GET）：

- POST `a`（`plays=5, at=100`），再 POST `a`（`plays=6, at=200, name=A2`）+ `b`：GET 得到 `a.plays=6`、`a.name=A2`，`b` 保留。
- POST `{recentGamesRemoved:["a"]}`：`a` 从列表移除，墓碑为 `["a"]`。
- POST `{recentGames:[a ... at=300]}`：`a` 重新出现，墓碑被清除。
- 提交 60 条最近记录 + 60 条墓碑：返回各 50 条。
- 非法 id 被忽略；非数组墓碑被忽略；`plays=1000001` 被夹到 `1000000`；接口无 500。

候选算法 VM 实测：

- T1：50 条新记录 + 30 天前 `plays=50` 的老游戏，两者都入选；共 10 个候选，reason 覆盖 `recent`、`plays`、`fill`。
- T2：4 个收藏且都不在最近列表，保底入选 2 个收藏。
- T3：只有 1 条最近 + 4 个收藏，候选池耗尽时返回 5 个唯一候选。
- T4：`excludeIds` 能排除当前游戏。
- T5：旧的 positional 调用方式仍兼容。
- T6：同样输入多次调用结果稳定。

其他实测：

- `prefs.js` 重新加载归一化：非法 id 被过滤；`name` 非字符串归空；`at:"x"` 归 0；`plays:"3.9"` 归 3；墓碑去重、过滤、截断。
- `play.js` 最近记录：`plays` 递增、墓碑清除、50 条上限丢弃最旧、旧数据 `plays` 从 1 开始、localStorage 回退分支可用。
- `node --check` 全部通过。

### 4.4 回滚开关

- 本阶段只新增纯 JSON 字段，无数据库迁移；回滚旧版会忽略 `plays` 和 `recentGamesRemoved`，最近游玩列表本身仍可用。
- 分桶预取可单独用 `retrotoys.romPrefetch=off` 关闭，不影响最近游玩记录。

### 4.5 已知限制

- **并发合并是近似值**：服务端对同一 id 的 `plays`/`at` 取 `max`，没有增量计数 API。两台设备同时从 5 次各玩 1 次时，合并结果为 6 而不是 7。老大已拍板接受该近似，诊断中的 `prefs_merge` 只用于观察前后总和。
- **旧客户端可能复活墓碑记录**：incoming 最近列表中的 id 会清除墓碑以满足「重新游玩后恢复」的验收；如果另一台设备持有旧列表并在删除后上传，已删除条目可能再次出现。当前版本不引入增量 API，属于已知边界。
- **墓碑上限 50 条**：极端情况下短时间内删除超过 50 个最近条目，最早墓碑会被截断，旧记录可能重新出现；正常使用规模远低于此。
- **收藏保底是尽力而为**：候选池不足 10 个或全部收藏都已被排除时，实际数量会少于保底值。

## 5. 验收标准对照

1. **阶段一**：gzip 生效，`RETROTOYS_ROM_GZIP=0` 可回滚；HEAD/GET 同口径实测一致；immutable 与 304 实测命中；LRU 命中刷新 `at`；诊断默认关闭且零网络请求。全部满足。
2. **阶段二**：预取 5 秒后启动、单并发、单文件 32MB、会话 96MB、已缓存不重下、点卡片中止、kill switch 有效。代码与 VM/HTTP 验证满足；下载完成时间受实际带宽影响。
3. **阶段三**：最近游玩保留 50 条、预取取 10 个；新玩游戏进榜；老高频通过高频桶保留；服务端按 id 合并不丢更新。全部满足。
4. **工程约束**：`node --check app/server/server.js` 与 `node --check app/www/js/*.js` 全部通过；`git diff main...HEAD -- manifest app/ui/config` 为空；未打包、未推送、未打 tag、未修改 `docs/archive/`。

## 6. 待实机确认项

- **EJS 回退路径的 `content-length` 比较**：本版按老大拍板保持方案默认行为，ROM 缓存关闭或旧服务器路径不受影响，也未改 EJS 的 ETag 逻辑。服务端 HEAD/GET 已保证同一 representation；仍需在真实 WebView/EJS 环境确认回退路径的 `content-length` 比较结果。
- **多设备并发 `plays` 合并**：按上节所述为 `max` 近似，需在真机双设备场景观察 `prefs_merge` 诊断值。

## 7. 工作区与交付边界

- 三阶段代码提交：`5c81710`、`2ebea57`、`785d56f`、`1ee42ec`、`afd0f53`。
- 本文档与 `docs/rom-precache-plan.md` 的「实现状态」章节为本次追加记录。
- 未提交 `.claude-implement-prompt.md`（任务输入文件）。
- 未打包；仓库内已有 `.fpk` 文件未被修改或重新生成。
- `manifest` 版本仍为 `1.1.3-2`，`app/ui/config` 的 `?v=1.1.3-2` 未改。

## 8. 结论

三个阶段全部落地，验证与回滚开关齐备；除报告第 6 节列出的实机确认项外，完成条件均已满足。

STATUS: COMPLETE

## 9. 审查修复

本节记录独立审查发现的四项修复。改动只涉及前端预取/诊断行为与窄屏样式，不动服务端、版本号与打包产物。

### 9.1 关闭预取开关时立即中止在途下载

- `app/www/js/app.js`：预取开关关闭时立即调用 `RT_ROM_CACHE.stopPrefetch()`；重新开启时调用 `RT_ROM_CACHE.startPrefetch({ reason: "home", apiBase: API })`，让本页可以再次启动预取。
- `app/www/js/rom-cache.js`：`stopPrefetch()` 在清除定时器、abort 当前请求后复位 `prefetchStarted = false`。`pagehide` / `beforeunload` 仍调用同一个函数，原有中断行为不变。

验证：

- 从 `app.js` 提取 `bindPrefetch()` 做定向 VM 测试：模拟关闭开关，`stopPrefetch` 调用 1 次、`startPrefetch` 0 次，localStorage 写入 `off`；再模拟开启，`startPrefetch` 调用 1 次且参数为 `{ reason: "home", apiBase: API }`，localStorage 写入 `on`。
- `rom-cache.js` VM 测试：开始预取后 `stopPrefetch()` 会 abort 当前请求，`prefetchStarted` 复位为 false；随后再次 `startPrefetch()` 能实际发起新一轮请求。

### 9.2 预取 32MB 上限下沉到下载阶段

- `app/www/js/rom-cache.js`：`fetchBlob(url, opts)` 新增 `opts.maxBytes`，header 的 `X-Retro-Rom-Size`/`Content-Length` 判断、无流式 body 的整体 Blob 判断、流式累计字节判断统一使用 `opts.maxBytes || MAX_FILE`。
- 预取调用改为 `fetchBlob(romUrl, { signal, maxBytes: PREFETCH_MAX_FILE })`；真实游玩仍不传 `maxBytes`，保持默认 64MB。
- 流式读取一旦超过上限立即 `reader.cancel()` 并返回 `oversize`，不再先下载到 64MB 才丢弃。

验证：`fetchBlob` VM 测试覆盖三种情况——header 报 5 字节、`maxBytes: 4` 直接判超限；流式分块 3+3 字节、`maxBytes: 4` 在累计 6 字节时判超限并调用 `cancel()`；不传 `maxBytes` 时 5 字节正常通过，确认真实游玩默认 64MB 未受影响。

### 9.3 移动端可操作诊断/预取开关

- `app/www/css/style.css`：窄屏 `@media (max-width: 860px)` 中把 `.sidebar-foot` 从 `display: none` 改为 `display: flex`，并单独隐藏 `.userbox`。`#prefetch-box`、`#diag-box` 仍在原位置，由 `bindPrefetch()` / `bindDiagnostics()` 取消 `hidden` 后即可显示。
- 桌面布局不变：`.sidebar-foot` 的桌面规则与 `.userbox` 均未修改，只在窄屏媒体查询内覆盖。

验证：

- 390×844 Chromium headless 截图确认：「后台预取最近 ROM」「仅 Wi-Fi 时预取」「本地诊断」及「导出」「清空」按钮完整可见。
- 1280×900 截图确认桌面侧栏仍显示用户信息，预取/诊断控件位置不变。

### 9.4 诊断 `write_error` 附带 usage/quota

- `app/www/js/rom-cache.js`：新增 `storageEstimate()`，通过 `navigator.storage.estimate()` 异步读取 `usage`/`quota`，1.5 秒超时；失败或浏览器不支持时返回空对象。
- 新增 `logWriteError(data)`，异步调用 `diag("write_error", Object.assign({}, data, info))`，调用方不等待，不阻塞缓存/游戏流程。
- LRU touch 写失败与真实游玩缓存写失败两处 `write_error` 都已改用该函数。`diag.js` 的字段白名单原本已包含 `usage`/`quota`，无需修改；全程不新增网络请求。

验证：VM 模拟 `navigator.storage.estimate()` 返回 `{ usage: 123, quota: 456 }`，`write_error` 事件携带这两个字段；模拟 estimate 抛错时仍会记录 `write_error`，只是不带 usage/quota。

### 9.5 验证与边界

- `node --check app/server/server.js` 与 `node --check app/www/js/*.js` 全部通过。
- 新增/修改仅限 `app/www/js/app.js`、`app/www/js/rom-cache.js`、`app/www/css/style.css`，以及本报告。
- `manifest` 与 `app/ui/config` 未改；未打包、未打 tag、未 push。
- `.claude-fix-prompt.md`、`.claude-implement-prompt.md` 为任务输入，未提交。

STATUS: FIX_COMPLETE
