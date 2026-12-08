# ROM 本地持久化方案（Claude 独立分析）

- 日期：2026-12-08
- 仓库：`/vol1/@appshare/fn-deepseek-harness/FN`，HEAD `92ec605`（1.1.3-2），分支 `main`
- 文档性质：**方案评审，只出文档**；本次不改源码、不打包、不安装、不 commit
- 独立声明：按要求独立分析，未读取 `docs/rom-local-storage-plan.md`，结论只基于本仓库代码、实测数据和公开的浏览器/Android 文档

---

## 0. 结论先行

### 0.1 一句话结论

**“让用户同意后把 ROM 存到手机本地、以后永远读本地”在飞牛内置浏览器（Android WebView）里不能做成无条件保证；但可以做成“尽量本地 + 可诊断 + 可导出 + 重下更快”。**

推荐顺序是：

1. **先诊断（P0，半天到一天）**：必须先用一条日志分清“整库消失”到底是 WebView 回收、访问 origin 变化、24 条淘汰，还是 mtime 换键。不同根因的修法完全不同。
2. **无论诊断结果，先做 P2 服务端 gzip**：它不依赖客户端缓存是否持久，2 Mbps 下 32 MB ROM 从约 128 秒降到约 30 秒，是投入产出比最高的一项。
3. **做 P1 的开关与缓存加固**：这是用户要的“开关”，也是把现有缓存从“能用”提升到“尽量稳”的部分。
4. **P4 的“导出到手机 / 从手机导入”作为兜底和实验**：只有 WebView 132+ 才可能用 File System Access API 做到“选一次文件、以后读同一个文件”，而且仍要用户授权；不能当作默认路径。
5. **OPFS、Service Worker、内容 hash 不作为第一版主方案**：它们不解决“WebView 可能清库”这个根本问题，先不引入复杂度。

### 0.2 三条硬结论

1. **`navigator.storage.persist()` 在 Android WebView 里基本不可用。** Chromium 的 WebView 权限实现里 `DURABLE_STORAGE` 是未实现并直接拒绝的；没有持久化授权的 IndexedDB 在设备空间紧张时会被 WebView 清理。见 [Chromium issue 40431493](https://issues.chromium.org/issues/40431493)。
2. **File System Access API 在 Android WebView 从 132 才开始支持（2025-01-14）**，且要求安全上下文、用户手势、同源 iframe；文件句柄的权限在重启后通常还要重新确认。它不是“静默永久缓存”。见 [Chrome 132 更新](https://developer.chrome.com/blog/new-in-chrome-132)、[MDN showSaveFilePicker](https://developer.mozilla.org/en-US/docs/Web/API/Window/showSaveFilePicker)。
3. **当前代码里的 `romVersion`（mtime）+ `romCachePrune()` 删同游戏旧键，逻辑上成立，但不像是“隔一段时间整库丢失”的主因。** 它只能解释“某个 ROM 被替换/触摸后，这个游戏重下一次”；备份里的 ROM mtime 大多是 2001–2022 的历史时间，不会周期性变化。真正更像主因的是：WebView 回收、访问 origin 变化、24 条上限 + 命中不刷新 LRU。

### 0.3 建议的拍板方式

- **先做 P0 诊断，不要直接上 OPFS/Service Worker 大改。**
- **P0 结果出来前就可以做 P2 gzip**，它没有架构风险。
- **P1 开关和状态展示建议进 1.1.3-3**；如果时间紧，至少做“开关 + 缓存状态 + 清理 + 提高上限 + 命中刷新 LRU”。
- **P4 的“导出/导入”可以作为 1.1.3-3 或 1.1.3-4 的实验功能**，但文案不能承诺“永久保存”。
- 如果老大要的是“绝不重下”的硬保证：**纯 Web 做不到**，需要飞牛宿主提供原生桥接/下载管理，或接受“系统空间不足时仍可能被清”的现实。

---

## 1. 现状核对：代码到底怎么缓存

### 1.1 当前链路

以 `app/www/js/play.js`、`app/server/server.js` 为准：

1. 游戏库接口 `/api/games/:id` 对 ROM 做**实时 stat**，返回：
   ```js
   romVersion = `${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}`
   ```
   见 `app/server/server.js:625-637`。
2. 播放页拼出带版本的 URL：
   ```js
   /api/games/:id/rom?v=<gameId>-<romVersion>
   ```
   见 `app/www/js/play.js:2644-2650`、`:2700-2745`。
3. 前端 IndexedDB：
   - DB：`retrotoys-roms`
   - store：`roms`
   - key：`${gameId}@${romVersion}`
   - value：`{ gameId, size, at: Date.now(), blob }`
   - 单文件上限 64 MB、总量 512 MB、条数上限 24
   见 `app/www/js/play.js:545-549`、`:601-665`。
4. 命中：直接把 Blob 变成 `blob:` URL 交给 EmulatorJS，EJS 不再发 ROM 网络请求。
5. 未命中：`fetchRomBlob()` 流式下载，按实际字节判断 64 MB 上限；成功后 `romCacheWrite()` 写入，再 `romCachePrune()` 清理。
6. 任何缓存失败都回退到直连 URL，不影响“能不能玩”，只影响“下次要不要重下”。见 `app/www/js/play.js:701-749`。

### 1.2 关键策略表

| 项目 | 当前实现 | 影响 |
|---|---|---|
| 开关 | `localStorage["retrotoys.romCache"] !== "off"`，**默认开，全仓无 UI** | 用户无法主动关闭/清理；也无法确认自己是否在用缓存 |
| 版本键 | `size-mtime` 十六进制 | mtime 变则键变；内容不变但 touch 也会失效 |
| 单文件上限 | 64 MB | GBA 最大 32 MB，够用；更大镜像走直连 |
| 总量上限 | 512 MB | 约 24 个中位 8 MB 的游戏，或十几个 32 MB 的游戏 |
| 条数上限 | 24 条 | **287 个游戏时，条数先于总量触发**；玩过 25 个不同游戏就开始淘汰 |
| 淘汰顺序 | 按 `at` 升序（写入时间） | **命中不刷新 `at`**，实际是“最久未下载”，不是“最久未使用” |
| 写入顺序 | 先 `put`，再 `prune` | 配额已满时可能先写失败；失败只 `console.warn`，用户无感 |
| 持久化 | 没有 `persist()`/`estimate()` | 无法知道是否会被系统回收，也无法提示用户 |
| EJS 缓存 | `EJS_disableDatabases = !wantRomCache`，`EJS_CacheLimit = 64 MB` | 主要缓存核心/BIOS；blob URL 的 ROM 不会重复进 EJS 库（见 2.4） |

### 1.3 服务端 HTTP 缓存

`app/server/server.js:640-671`：

- ETag 公式与 `romVersion` 一致：`"${sizeHex}-${mtimeHex}"`。
- 请求的 `?v=` 以 `-${etag}` 结尾时，返回：
  ```
  Cache-Control: private, max-age=31536000, immutable
  ```
- 否则：
  ```
  Cache-Control: private, max-age=0, must-revalidate
  ```
- 支持 `If-None-Match` → 304；`sendFile()` 支持 Range/HEAD/条件请求，见 `app/server/server.js:441-490`。
- **没有 gzip/brotli**。

这套 HTTP 缓存本身是对的，但 HTTP 缓存同样受 WebView 宿主控制，不能替代应用层 IndexedDB。

### 1.4 ROM 规模与 mtime 事实

对备份目录 `.retrotoys-preuninstall-backup/roms/roms` 的统计：

- 287 个文件，合计 3,346,520,000 字节（约 3.12 GiB）
- 最小 512 B，中位数约 8 MB，p90 约 17 MB，最大 32 MB
- mtime 大多落在 2001–2022，属于 ROM 发布/整理时的历史时间；没有看到周期性被 touch 的迹象

这组数据很关键：

- **24 条上限 = 约 192 MB（按中位数）**，远低于 512 MB 总量；条数限制是实际约束。
- **mtime 稳定**，所以“mtime 周期性变化导致整库换键”缺乏数据支持；除非 NAS 文件系统/备份恢复/同步软件会改 mtime。

### 1.5 平台事实（与方案直接相关）

- Android WebView 的 `navigator.storage.persist()` 请求 `DURABLE_STORAGE` 权限时，Chromium 实现是 `NOTIMPLEMENTED` + `DENIED`；有报告即使原生硬授权，`persisted()` 仍为 false、`persist()` 甚至不 resolve。见 [issue 40431493](https://issues.chromium.org/issues/40431493)。
- 没有持久化授权的 WebView IndexedDB 是 best-effort；设备空间紧张时会被清理。上述 issue 里明确提到 WebView 在低存储时会清 IndexedDB。
- 社区有 Chrome 118+ 在剩余空间低于约 5% 时严重限制/清理 WebView IndexedDB 配额的报告；**这不是官方规范条文，只能作为“需要真机验证”的线索**，不能当承诺。
- Chrome 的普通网页/独立浏览器里，`persist()` 可以基于站点参与度授予；但**内置 WebView 不是普通 Chrome**，不能把普通 Chrome 的行为套过来。见 [web.dev Storage for the web](https://web.dev/articles/storage-for-the-web)。

---

## 2. Q1：缓存丢失的最可能根因（按可能性排序）

### 2.1 先看“丢失的模式”，比猜根因更快

不同现象对应不同根因，建议 P0 日志直接记录“每次启动时 DB 里还有多少条、总大小、origin、romVersion”：

| 现象 | 更像的根因 | 第一件事 |
|---|---|---|
| **整库消失**：DB 还在但 0 条，origin 没变 | WebView 回收/宿主清数据/配额裁剪 | 看 `navigator.storage.estimate()`、手机剩余空间、是否刚升级/清缓存 |
| **整库“消失”**：origin 变了 | 访问地址不同（LAN/中继/端口/协议） | 记录 `location.origin`，对比家里 Wi-Fi 与外面中继 |
| **只丢老游戏**：条数稳定在 24 左右 | 24 条上限 + LRU 不刷新 | 看 key 数量、`at` 时间；连续玩 25 个不同游戏复现 |
| **只丢某个游戏**：key 的版本后缀变了 | mtime 变化 + 同游戏旧键被删 | 记录该游戏 `romVersion` 与 NAS `stat` mtime |
| **大面积 gameId 变化** | ROM 根目录/扫描顺序变化，`gameId` 重算 | 对比扫描前后 `gameId` 与 `file` 路径 |
| **大文件从来没缓存成功** | 写入配额失败/先写后清理 | 看 console 的 `写入缓存失败`、`estimate()` |
| **只有某台设备/某个账号丢** | 宿主清数据、WebView 数据目录隔离、隐私模式 | 记录 UA、WebView 版本、是否 `; wv)` |

### 2.2 候选排序

> “可能性”是机制层面的判断，不是已经拿到用户日志的结论。P0 的目的就是把“可能”变成“确定”。

#### 第 1 名：WebView 的 best-effort 存储被回收/裁剪（可能性最高，且最符合“隔一段时间”）

**机制**

- IndexedDB 不是永久存储；没有 `persist()` 授权时，浏览器/WebView 在空间压力下可以按 origin 整体清理。
- Android WebView 的 `persist()` 被拒绝，用户无法通过网页 API 获得保护。
- 低存储、系统清理、WebView 数据目录被宿主清理，都会表现为“过一段时间缓存没了”。

**支持证据**

- Chromium issue 40431493 明确说 WebView 低存储会清 IndexedDB，且 durable storage 未实现。
- 当前代码没有调用 `persist()`，也没有 `estimate()` 监控；用户完全看不到风险。
- 现象“隔一段时间”而不是“每次”符合空间压力触发，而不是代码每次主动删。

**反证/边界**

- 如果用户手机空间一直充足，这个原因概率下降。
- 如果日志显示 origin 变了，那“整库消失”可能只是看到了另一个 origin 的空库，不是真的被清。

**验证方法**

1. 每次启动记录 `origin`、`navigator.storage.persisted()`、`navigator.storage.estimate()` 的 `usage/quota`、DB key 数与总大小。
2. 记录手机剩余空间（网页拿不到精确值，只能让用户看系统设置；或用 `estimate().quota` 近似）。
3. 在“缓存消失”前后对比：如果 origin 相同、DB 存在但 key 为 0、`usage` 明显下降，基本可判定为宿主/平台清理。
4. 做一次“强制停止飞牛 App → 重启手机 → 隔 24 小时 → 再打开”的观察；再对比“升级飞牛 App/清理缓存”前后。

**影响**

- 无法用纯 Web 彻底修复；只能降低损失（gzip 加速重下、导出兜底、提示用户）。

#### 第 2 名：访问 origin 不同，IndexedDB 本来就是两套（很容易被误认为“缓存丢了”）

**机制**

- IndexedDB 按 origin（scheme + host + port）隔离。
- 手机在 LAN 下可能访问 `http://192.168.x.x:5666/...`，在外面走飞牛中继可能是 `https://xxxx.fnos.net/...`；这是两个 origin，两个 DB。
- 飞牛 App 内置 WebView 与系统浏览器/不同入口也可能不同 origin。
- 即使页面代码、账号、游戏库完全一样，缓存也不会共享。

**支持证据**

- 代码里没有任何跨 origin 同步；`indexedDB` 是浏览器按 origin 管理的。
- 用户“主要在手机上玩”，手机在家庭 Wi-Fi/蜂窝网络之间切换时，访问入口很容易变化。
- 当前没有任何地方显示 `origin`，所以用户无法察觉。

**验证方法**

1. P0 日志记录 `location.origin`、`location.host`、`location.protocol`、是否 iframe（`window.top !== window.self`）。
2. 让用户分别在家里 Wi-Fi、外面中继各打开一次同一游戏，对比日志里的 origin 与 DB key 数。
3. 如果两个 origin 下各自有缓存，问题不是“丢”，而是“分裂”；修法应是统一入口或接受两套缓存，而不是改缓存算法。

**影响**

- 如果这是主因，**改 `play.js` 的缓存策略完全无效**；应先统一访问入口（例如始终走同一个中继域名），或在 UI 明示“当前网络下本机缓存独立”。

#### 第 3 名：24 条上限 + 命中不刷新 LRU（代码层最确定的问题）

**机制**

- `ROM_CACHE_MAX_ENTRIES = 24`；287 个游戏、中位 8 MB，24 条约 192 MB，条数先触发。
- `romCacheRead()` 命中后**不更新** `at`；`romCachePrune()` 按 `at` 升序淘汰。
- 所以它是“最久未下载”，不是“最久未使用”：一个游戏即使天天玩，只要它是很早下载的，也会在玩到第 25 个不同游戏时被淘汰。
- 这会让用户感觉“我明明常玩，怎么还要重下”。

**支持证据**

- `app/www/js/play.js:605-610` 读取后直接返回，没有 touch。
- `app/www/js/play.js:637-653` 按 `at` 排序淘汰。
- `app/www/js/play.js:545-549` 条数上限 24。
- 用户库有 287 个文件，浏览/试玩多个游戏很常见。

**验证方法**

1. P0 里输出当前所有 key 的 `{key, size, at}`。
2. 连续打开 25 个不同游戏，再回到第 1 个；如果第 1 个已不在，且 key 数稳定在 24，基本确认。
3. 反复玩第 1 个游戏后再打开 24 个新游戏；如果第 1 个仍被淘汰，确认“命中不刷新”。

**影响**

- 这是可以立即修的：提高上限、命中 touch、pin 常用游戏、按 quota 动态设上限。
- 它不能解释“所有游戏同时消失”，但能解释“玩着玩着老游戏要重下”。

#### 第 4 名：`romVersion` 的 mtime 变化 + `romCachePrune()` 删同游戏旧键

**机制**

1. 服务端 `romVersion = sizeHex-mtimeHex`。
2. 前端 key = `gameId@romVersion`。
3. 如果 ROM 文件的 mtime 变了（替换、恢复备份、touch、同步软件改写），`romVersion` 变，key 变，旧 key 不再命中。
4. 新版本下载成功后，`romCachePrune(db, keepKey, keepGameId)` 会删除所有 `${gameId}@` 前缀下、除 `keepKey` 外的旧键。
5. 结果：这个游戏必须重新下载一次；旧缓存被清掉。

**这条链是否成立？**

- **逻辑成立**，代码确实是这样写的，见 `app/www/js/play.js:621-629`、`:657-664`。
- **但它不是“整库丢失”的原因**：它只影响单个游戏；其他游戏 key 不受影响。
- **触发条件不充分**：备份里 287 个 ROM 的 mtime 大多是历史时间，没有周期性变化。除非：
  - 用户替换/补丁了 ROM；
  - 从备份恢复导致 mtime 变为恢复时间；
  - NAS 文件系统/同步/杀毒/索引软件会 touch；
  - 共享目录重新挂载导致 mtime 表现变化。
- **不会在下载失败时提前删旧缓存**：`fetchRomBlob()` 成功后才 `romCacheWrite()`，写入成功后才 `prune()`；如果下载失败，旧 key 还在。所以它不会造成“下载一半旧缓存没了”。
- **影响**：每次 mtime 变化 = 该游戏重下一次。2 Mbps 下 32 MB 约 128 秒；如果 gzip，约 30 秒。对用户体验有影响，但不是“全部缓存消失”的主因。

**验证方法**

1. P0 记录每个游戏的 `gameId`、`romVersion`、`size`、`mtime`（服务端可加日志，或前端记录 `/api/games/:id` 返回值）。
2. 对同一个 ROM 执行 `touch`，再进游戏：观察 `romVersion` 是否变、旧 key 是否在新下载成功后消失。
3. 观察多天内 `romVersion` 是否自己变化；如果不变，这条链可以降级。
4. 如果确实频繁变化，再考虑 P3 的内容 hash 或“同尺寸旧缓存复用”。

**结论**

- **成立，但局部、可恢复、非主因。**
- 不建议一上来就做全量内容 hash；先做“同尺寸旧缓存复用”（P1.2），成本低、覆盖大多数 mtime 空变。
- 如果日志证明 mtime 周期性变化，再做 P3 的服务端内容 hash。

#### 第 5 名：飞牛 App 升级/清除数据/换 WebView 数据目录

**机制**

- 卸载重装、系统“清除数据”、宿主主动清理 WebView 存储，会整库消失。
- 某些宿主会按用户/版本设置 WebView data directory suffix；升级后如果 suffix 变了，旧数据目录不再被使用，表现也是整库消失。
- 普通“清除缓存”不一定清 IndexedDB（`WebView.clearCache(true)` 主要清 HTTP 缓存），但宿主如果调用 `WebStorage.deleteAllData()` 或直接删 `app_webview` 目录，就会清。

**验证方法**

- P0 记录飞牛 App 版本、`navigator.userAgent`、WebView Chrome 版本、`origin`。
- 让用户回忆“缓存丢失”是否经常发生在飞牛 App 更新、系统清理、重装之后。
- 对比升级前后的 `usage` 与 key 数；如果升级后 DB 直接为空，且 origin 没变，重点查宿主。

**影响**

- 网页层无法阻止；只能提示“升级/清理后可能需要重新缓存”，并用 gzip/导出降低损失。

#### 第 6 名：配额写入失败（大文件“从来没缓存上”）

**机制**

- 当前是“先 `put` 32 MB，再 `prune`”。如果 origin 配额已接近上限，`put` 直接 `QuotaExceededError`，`romCacheWrite` 抛错，`prepareRomCache` 只 `console.warn`，用户看不到。
- 512 MB 总量 + 24 条上限看起来不大，但 WebView 的实际 quota 可能远小于 `estimate()` 的乐观值，尤其低存储时。
- 用户感知是“这个游戏每次都要重下”，不一定是“以前有后来丢了”。

**验证方法**

- P0 记录每次写入的 `blob.size`、写入耗时、成功/失败、错误名。
- 在状态面板显示 `estimate().usage/quota`；如果 `usage` 接近 `quota`，先清理再写。
- 手动构造 32 MB Blob 写入测试，捕获 `QuotaExceededError`。

**影响**

- 可修：写入前按 `quota` 预清理、失败提示、动态上限、pin 保护。

#### 第 7 名：`gameId` 变化导致 key 全部对不上

**机制**

- `gameId = md5(rootIndex:relPath).slice(0,12)`，见 `app/server/server.js` 扫描逻辑。
- 如果 ROM 根目录顺序变化、增删共享目录、修改扫描根，`rootIndex` 变，所有 `gameId` 可能变；旧 key 全部变成孤儿，新 key 全部未命中。
- 孤儿 key 仍占 24 条/512 MB，会加速淘汰。

**验证方法**

- P0 记录 `gameId` + `file` 相对路径；在“重新扫描”、增删 ROM 目录前后对比。
- 如果大量 `gameId` 同时变化，检查扫描根配置/共享目录顺序。

**影响**

- 可通过稳定 `gameId` 生成规则（用规范化相对路径，不用 rootIndex）修复；但这是另一个改动，需单独评估兼容性。

#### 第 8 名：开关被设成 off / `romVersion` 为空（低概率）

- `localStorage["retrotoys.romCache"] === "off"` 会完全绕过缓存；全仓无 UI，但可能被旧版本/手工设置/其他脚本写入。
- `/api/games/:id` 的 `romVersion` 为空（stat 失败/文件暂时不可读）时，`wantRomCache=false`，本次不读不写；这不是删除，但会表现为“这次没缓存”。
- 验证：P0 记录开关值、`romVersion` 是否为空、`/api/games/:id` 的状态码。

### 2.3 重点评估：mtime + prune 链的因果细节

把这条链拆开看：

```
ROM 文件 mtime 变化
  -> /api/games/:id 的 romVersion 变
  -> play.js 的 key = gameId@newVersion
  -> 旧 key 读不到（miss）
  -> fetchRomBlob 重新下载
  -> 下载成功 -> romCacheWrite(newKey)
  -> romCachePrune 删除 gameId@oldVersion
```

关键点：

1. **旧缓存不是“先被删”，而是“先读不到”**。读不到的原因是 key 变了，不是 prune。
2. **prune 只删同游戏旧键**，不会碰其他游戏；所以它不能解释整库丢失。
3. **prune 在写入成功之后**；如果新下载失败，旧键保留，用户下次仍可能命中旧版本（虽然版本已变，但 key 是旧的，只有旧 URL 才会用；当前会用新 key，所以不会命中旧键——旧键只是占空间）。
4. **如果 mtime 不变，这条链完全不触发**。备份数据支持“基本不变”。
5. **影响是“单游戏一次重下”**，不是“所有游戏反复重下”。如果用户说“所有游戏都要重下”，优先查第 1/2/3/5 名。

**建议**

- 不要为了这条链直接上全量内容 hash；先做 P1.2 的“同尺寸旧缓存复用”：
  - 精确 key miss 时，用 `romVersion` 第一段解析出实时 size；
  - 扫描同 `gameId@` 前缀的旧记录，若 `rec.size === 实时 size`，直接复用并异步改键；
  - ROM 是老游戏、基本不更新，同尺寸复用风险可接受；
  - 如果未来要更严谨，再上 P3 内容 hash。
- 保留“下载成功后再删旧键”的顺序，不要反过来。
- 如果要保留一个旧版本作为回退，可把 prune 改成“同游戏最多保留 2 个版本，按需淘汰”，但会增加占用；当前不建议。

### 2.4 排除项：EJS 自己有没有重复存 ROM？

代码走查结论：**当前 blob URL 路径不会让 EJS 再存一份 ROM。**

- `app/www/emulatorjs/src/emulator.js:112-131`：对 `blob:` 等非 http(s) URL，`HEAD` 直接返回 `{headers:{}}`；`GET` 返回 `{data, headers:{}}`。
- `downloadRom()` 的缓存条件是：
  ```js
  parseFloat(res.headers["content-length"]) < limit
  ```
  这里 `content-length` 是 `undefined`，`parseFloat(undefined)` 是 `NaN`，比较为 false，所以不会 `storage.rom.put()`。
- EJS 仍会缓存核心/BIOS（`storage.core`），体积约 1–8 MB，和 32 MB ROM 不是同一量级。

所以，“EJS 又存了一份导致配额爆掉”这个假设可以排除；除非未来改动 EJS 或改走直连 URL。

### 2.5 最小诊断闭环（P0 要回答的问题）

P0 不需要大 UI，只需要能回答：

1. 缓存消失时，`origin` 是否变了？
2. 同一个 origin 下，DB 是否还在？key 数是 0、24，还是其他？
3. `persisted()` 是否 false？`estimate().usage/quota` 是多少？
4. 消失前最后写入的是哪些游戏？`at` 是什么时候？
5. `romVersion` 在几天内是否自己变化？
6. 用户是否在 LAN/中继之间切换？是否升级/清理过飞牛 App？
7. 写入失败有没有发生？错误名是什么？

这些数据拿到后，第 1/2/3/4 名基本可以一刀切开。

---

## 3. Q2：“走飞牛下载到手机本地、以后一直读本地”能不能做？

### 3.1 先区分四种“本地”

| “本地”含义 | 存储位置 | App 清数据后 | 网页能否自动读 | 适合做什么 |
|---|---|---|---|---|
| HTTP 缓存 | WebView HTTP cache | 可能被清 | 浏览器自动，页面不可控 | 加速重复请求，不可靠 |
| IndexedDB / OPFS | WebView origin 私有存储 | 会被清 | 能 | 当前方案；best-effort |
| 手机“下载”目录的文件 | 公共 Downloads/文件系统 | 通常保留 | **不能按路径自动读** | 导出备份、手动导入 |
| File System Access 句柄 | 用户选中的文件（可在 Downloads） | 文件在就还在 | 需权限，通常要用户手势 | 最接近“选一次、以后读同一个文件” |

关键结论：**“下载到手机”与“网页自动读本地”是两件事。** 网页没有任意文件系统路径读取权限；文件在 Downloads 里，页面不能靠路径直接打开，必须经过用户选择（`<input type=file>` / `showOpenFilePicker`）或持有之前授权的句柄。

### 3.2 File System Access API 的真实支持情况

- **Android Chrome / Android WebView 从 132 开始支持**（2025-01-14）。Chrome 132 的更新说明明确写：File System Access API 现在在 Android 和 WebView 可用。见 [Chrome for Developers: New in Chrome 132](https://developer.chrome.com/blog/new-in-chrome-132)。
- `showSaveFilePicker()` / `showOpenFilePicker()`：
  - 需要安全上下文（HTTPS 或 localhost）；
  - 需要**瞬时用户激活**（按钮点击等）；
  - 同源策略不满足时可能抛 `SecurityError`；
  - 文件句柄可以存到 IndexedDB，但重启后权限可能变回 `prompt`，需要用户再次确认。见 [MDN showSaveFilePicker](https://developer.mozilla.org/en-US/docs/Web/API/Window/showSaveFilePicker)、[MDN File System Access API](https://developer.mozilla.org/en-US/docs/Web/API/File_System_Access_API)。
- 飞牛内置浏览器可能是：
  - Android WebView（UA 含 `; wv)`）：132 以下完全没有 FSA；
  - Chrome Custom Tab（UA 不含 `wv`）：可能支持，但仍受 Chrome 版本/权限影响；
  - 其他定制 WebView：以实际 `typeof showSaveFilePicker` 为准。
- 如果页面在 iframe 里，还要确认 iframe 与顶层是否同源；跨源 iframe 调 picker 可能被拒绝。飞牛 App 的 `app/ui/config` 用的是 gateway iframe，理论上同源，但必须真机验证。

**所以：FSA 能做一个“实验性”的本地文件路径，但不能做成所有设备默认可用，更不能静默自动保存。**

### 3.3 `navigator.storage.persist()` 的真实约束力

- 在 Android WebView 里，`DURABLE_STORAGE` 权限没有实现，`persist()` 被拒绝；`persisted()` 返回 false。见 [Chromium issue 40431493](https://issues.chromium.org/issues/40431493)。
- 有报告即使原生代码硬编码授权，`persist()` 仍可能不 resolve；实现时要加超时，不能阻塞启动。
- 没有持久化授权，IndexedDB 在低存储时可能被整体清理；`persist()` 不是“写一次就永久”的魔法。
- 在普通 Chrome Android（不是 WebView）里，`persist()` 可能根据站点参与度授予；但用户主要用飞牛 App，不能假设。

**结论：`persist()` 可以调用、可以展示结果，但不能作为“永不丢失”的保证；在 WebView 里它大概率直接 false。**

### 3.4 “下载按钮 / 文件选择”在 WebView 里的宿主依赖

- Android WebView **默认不处理下载**；需要宿主设置 `DownloadListener`。见 [WebView.setDownloadListener](<https://developer.android.com/reference/android/webkit/WebView#setDownloadListener(android.webkit.DownloadListener)>)。
- `<a download>`、`Content-Disposition: attachment` 最终都依赖宿主下载器；如果飞牛没实现，点击可能无反应。
- `<input type="file">` 依赖宿主 `WebChromeClient.onShowFileChooser()`；默认实现可能不弹选择器。见 [WebChromeClient.onShowFileChooser](<https://developer.android.com/reference/android/webkit/WebChromeClient#onShowFileChooser(android.webkit.WebView,%20android.webkit.ValueCallback%3Cjava.lang.String%3E,%20android.webkit.WebChromeClient.FileChooserParams)>)。
- 因此“下载到手机”必须真机验证，不能只看代码。

### 3.5 可行性结论

**不能做：**

- 纯 Web 在任意飞牛 WebView 里“静默下载到手机 Downloads，并在以后按路径自动读取”；
- 依赖 `persist()` 保证 IndexedDB 永不被清；
- 依赖 `<a download>` 在所有飞牛版本都能下载。

**能做：**

1. **FSA 实验路径（WebView 132+）**：
   - 用户点“保存到手机”，`showSaveFilePicker()` 选位置；
   - 把 `FileSystemFileHandle` 存 IndexedDB；
   - 下次启动若权限仍 granted，`getFile()` 直接读；若 prompt，显示“重新授权”按钮；
   - 文件在 Downloads 里，App 清数据也还在（只要用户不删）。
   - 限制：不是所有设备支持；首次和权限恢复需要用户手势；文件被移动/删除会失败。
2. **导出/导入兜底（所有版本）**：
   - “导出 ROM 到手机”：能下载就下载，不能下载就提示“当前浏览器不支持，请用系统浏览器”；
   - “从手机选择 ROM”：`showOpenFilePicker()` 或 `<input type=file>`，选一次后本次播放；如果支持句柄，则记住；
   - 这不是“自动本地”，但能给用户一个明确的备份/恢复路径。
3. **系统 Chrome / PWA（可选）**：
   - 在系统 Chrome 打开同一地址、添加到主屏幕；普通 Chrome 的 `persist()` 可能可授予，FSA 也更可能可用；
   - 但登录/网关/入口体验不如飞牛 App，只能作为高级选项。
4. **原生桥接（超出本仓库）**：
   - 如果飞牛宿主提供 JS bridge 或下载管理 API，才能做到“App 私有目录保存 + 自动读取”；
   - 本仓库代码里没有发现现成 bridge（`parent.`/`postMessage`/`webkit.messageHandlers` 均无业务实现），不能假设。

**给用户的诚实文案：**

> ROM 会尽量保存在本机，减少重复下载；但手机系统在空间不足或清理数据时仍可能删除。重要游戏可以“导出到手机”备份，换设备/清缓存后可从手机导入。

---

## 4. Q3：推荐方案（分优先级）

### 4.0 优先级总表

| 优先级 | 动作 | 解决什么 | 工作量 | 风险 | 建议 |
|---|---|---|---|---|---|
| P0 | 诊断日志 + 状态面板 | 先确定根因 | 0.5–1 天 | 低 | **先做** |
| P2 | 服务端 gzip | 重下慢；不依赖客户端持久化 | 0.5–1 天 | 中低 | **尽早做** |
| P1 | 开关 + 缓存加固 | 用户同意、减少淘汰、失败可见 | 1–2 天 | 中 | **1.1.3-3** |
| P3 | 内容 hash / 稳定版本键 | mtime 空变（若诊断证明） | 1 天 | 中 | 视 P0 结果 |
| P4 | 导出/导入 + FSA 实验 | “下载到手机”诉求 | 1–2 天 | 中高 | 实验，不承诺 |
| P5 | OPFS / Service Worker / 全量预载 | 性能/离线 | 2 天+ | 高 | **现在不做** |

### 4.1 P0：先诊断（建议第一步）

**改哪里**

- `app/www/js/play.js`：启动时采集诊断信息，缓存命中/写入结果。
- `app/www/js/app.js`：游戏库页显示“本机缓存”概要（可选）。
- `app/www/play.html` / `app/www/index.html`：一个可折叠的“存储诊断”区域，或 `?diag=1` 才显示。
- `app/server/server.js`：新增 `POST /api/client-log`（或临时复用 `/api/prefs` 的一个 `romCacheDiag` 字段），把诊断写到 `SAVE_DIR/.retrotoys/logs/rom-cache.jsonl`，按大小轮转。
- `app/www/css/play.css` / `style.css`：状态面板样式。

**怎么改（字段）**

```json
{
  "ts": 0,
  "origin": "https://example",
  "path": "/app/com-kris-retrotoys/",
  "isIframe": true,
  "ua": "...",
  "webviewChrome": 132,
  "appVersion": "1.1.3-2",
  "gameId": "abc123",
  "romVersion": "2000000-...",
  "cacheEnabled": true,
  "persisted": false,
  "usage": 0,
  "quota": 0,
  "dbNames": ["retrotoys-roms"],
  "keys": [{ "key": "abc123@...", "size": 0, "at": 0 }],
  "hit": false,
  "writeOk": true,
  "writeError": "",
  "idbOpenMs": 12
}
```

注意：

- **不要记录完整 URL/query/token**，只记 origin + path；这是用户自己的 NAS 日志，但仍应最小化。
- 诊断默认只在 `?diag=1` 或“复制诊断信息”按钮触发时上报；不要破坏“完全离线无遥测”的产品承诺。P0 测试期可让用户手动开启，诊断完关闭。
- `persisted()` 用 `Promise.race` 加 1 秒超时，避免 WebView 不 resolve 卡住。
- `estimate()`、`indexedDB.databases()` 都要 feature detect。

**效果**

- 能区分“origin 变了 / DB 为空 / 24 条淘汰 / 单游戏换键 / 写入失败”。
- 能拿到 WebView 版本，决定 FSA 是否值得做。

**风险**

- 诊断代码本身增加复杂度；用 `?diag=1` 隔离，避免影响正常用户。
- 日志写 NAS 要注意权限/轮转/大小；不要写进 ROM 共享目录，放 `SAVE_DIR/.retrotoys/logs`。
- 不要让诊断阻塞启动；所有采集异步、超时降级。

**真机验证**

- 家里 Wi-Fi、外面中继各打开 3 个游戏，记录 origin。
- 强制停止 App、重启手机、隔 24 小时再开，记录 key 数变化。
- 连续打开 25 个不同游戏，验证 24 条淘汰。
- 对一个 ROM `touch` 后打开，验证 `romVersion` 与旧 key。
- 手机存储接近满时（谨慎）观察 `estimate` 与写入失败。

### 4.2 P1：用户开关 + 缓存加固（建议 1.1.3-3）

#### P1.1 开关与状态 UI

**改哪里**

- `app/www/index.html`：侧栏底部或顶栏加“本机缓存”入口。
- `app/www/play.html`：右侧“说明”上方加“本机 ROM 缓存”区块。
- `app/www/js/app.js`：读写 `localStorage["retrotoys.romCache"]`，展示缓存条数/大小，提供“清理”。
- `app/www/js/play.js`：复用现有 `romCacheEnabled()`；启动时读取设置；提供“保留在本机”（pin）。
- `app/www/css/style.css` / `play.css`：样式。
- 不需要改 `/api/settings` 或 `/api/prefs`：**缓存是设备/浏览器本地的，不应按账号同步**；用 `localStorage` 更符合语义。

**怎么改**

- 开关值：`"on"` / `"off"`；现有代码把非 `"off"` 都当开，兼容旧值。
- 首次说明：`localStorage["retrotoys.romCacheNotice"]` 未设置时，在库页显示一条可关闭提示：
  > ROM 会保存在本机，减少重复下载；可在侧栏关闭。手机空间不足时系统可能清理。
- 状态：异步打开 DB，统计 key 数/总大小；不要阻塞游戏库渲染。
- 清理：确认后关闭 DB，`indexedDB.deleteDatabase("retrotoys-roms")`；如果被其他页面占用，提示“请关闭其他游戏页面后重试”。
- 清理入口只放在库页/侧栏，不在游戏进行中清理，避免 blob URL 失效。
- `navigator.storage.persist()`：在用户点“开启”或第一次“开始游戏”时调用一次，带超时；把结果展示为“系统未授予持久化（可能被清理）”，不要承诺。
- `navigator.storage.estimate()`：显示“已用 X MB / 配额 Y MB”；拿不到就显示“未知”。

**效果**

- 用户真正拥有“同意/关闭/清理”的控制权。
- 用户能看到缓存是否在工作，减少“怎么又重下”的困惑。
- 清理后能主动释放空间，而不是等系统清。

**风险**

- 默认值：当前是默认开。改成默认关会让现有用户立刻退化；建议**默认保持开**，用首次提示告知，开关可关。若老大坚持“明确同意才缓存”，则默认关 + 首次进游戏前询问，但这是产品取舍。
- `localStorage` 本身也可能被清；设置丢失后回到默认开，不会造成数据损失。
- 多账号共用设备时，缓存是 origin 级共享，不按飞牛账号隔离；ROM 本身不敏感，但要在文案上避免暗示“这是你的私有缓存”。

**真机验证**

- 开关 off 后进游戏：Network 面板/服务端日志应看到完整 ROM 请求，不再读 IDB。
- 开关 on 后第二次进同一游戏：应看到 `[rom-cache] 命中本地缓存`，无 ROM 网络请求。
- 清理后：状态归零，再进游戏重新下载。
- 低端手机打开 DB/统计不应卡顿；4 秒超时是否够，实测后调整。

#### P1.2 缓存策略加固

**改哪里**

- `app/www/js/play.js`：`ROM_CACHE_*`、`romCacheRead`、`romCacheWrite`、`romCachePrune`、`prepareRomCache`。

**怎么改**

1. **提高/动态化上限**
   - `ROM_CACHE_MAX_ENTRIES`：24 → 80～100（条数不再是主要瓶颈）。
   - `ROM_CACHE_MAX_TOTAL`：512 MB → 1–2 GB，或：
     ```js
     const quota = (await navigator.storage.estimate()).quota;
     const maxTotal = Math.min(2 * 1024 ** 3, Math.max(512 * 1024 ** 2, quota * 0.5));
     ```
   - 不要默认 3.2 GB 全量；手机空间承受不了，也会加速系统清理。
2. **命中刷新 LRU**
   - `romCacheRead()` 命中后，异步更新 `at`（只更新元数据，不重写 Blob）。
   - 如果担心 Blob 被重新克隆，增加独立的 `meta` store（见下）只存 `{key, gameId, size, at, pinned}`；`roms` 只存 Blob。
3. **写入前预清理**
   - 先算 `need = blob.size`，按 `at` 淘汰到 `total + need <= maxTotal`，再 `put`。
   - 避免“先写失败，旧缓存也没清”的死局。
4. **同尺寸旧缓存复用（低成本替代内容 hash）**
   - 精确 key miss 时，从 `romVersion` 第一段解析实时 size：
     ```js
     const liveSize = parseInt(String(version).split("-")[0], 16);
     ```
   - 扫描 `${gameId}@` 前缀的旧记录，若 `rec.size === liveSize`，直接使用并异步改键。
   - 这能覆盖“mtime 变了但内容没变”的绝大多数情况；ROM 老游戏不更新，同尺寸复用风险可接受。
   - 如果未来发现同尺寸内容真的会变，再上 P3 内容 hash。
5. **校验缓存完整性**
   - `romCacheRead()` 除了 `blob.size > 0`，还应校验 `rec.size === liveSize`；不一致就删掉重下。
   - 避免损坏/截断的 Blob 让 EJS 启动失败。
6. **pin 常用游戏**
   - 记录里加 `pinned: true`；`romCachePrune()` 跳过 pinned。
   - UI 在播放页提供“保留在本机”；库页可显示“已保留”标记。
   - 限制 pin 数量/总大小（例如最多 20 个），超过时提示。
7. **独立 meta store（推荐，但可后置）**
   - 当前 `romCachePrune()` 用 `getAll()` 会把所有记录（含 Blob）读出来，只为拿 `size/at`；条数提高后这可能造成内存/耗时尖峰。
   - 建议 DB 升到 v2，新增 `meta` store：`{key, gameId, size, at, pinned}`；`roms` 只存 `{blob}`。
   - `prune`/状态统计只读 `meta`；命中 touch 只写 `meta`；`get(key)` 才取 Blob。
   - 迁移：`onupgradeneeded` 创建 `meta`；首次打开时如果 `meta` 为空，用 cursor 遍历 `roms` 补元数据（一次性，可能慢，放后台/显示提示）。
   - 如果不想改 schema，至少把 `prune` 改成“先 `getAllKeys()`，再逐个 `get(key)`”，避免一次性把所有 Blob 放进数组；但仍是 O(n) 读。
8. **失败可见**
   - `romCacheWrite` 失败时，除了 `console.warn`，在开始提示/状态区显示“本机空间不足，本次未缓存”；不要静默。
   - `prepareRomCache` 返回 `{ error }` 或 `{ oversize, reason }`，调用方区分文案。
9. **IDB 打开超时**
   - 4 秒在低端机可能偏短；改成 8–10 秒，失败重试一次；仍失败则回退直连，并显示“本机缓存不可用”。
   - 加 `db.onversionchange = () => db.close()`，避免未来升级被旧页面阻塞。

**效果**

- 24 条淘汰导致的“老游戏重下”显著减少。
- 常玩游戏不会被“下载得早”误伤。
- mtime 空变不再触发重下。
- 配额失败可见、可恢复。
- 提高上限后，缓存命中率提升；但也要接受“占用更多手机空间”。

**风险**

- 提高上限会占用更多手机空间，可能反而加速系统清理；用 quota 动态上限 + pin + 清理入口控制。
- `meta` store 是 schema 变更，迁移要小心；先做小范围，保留回退。
- 同尺寸复用可能掩盖内容变化；ROM 场景可接受，但要在文档/注释里写清楚。
- touch 如果导致 Blob 重写，会变慢；用 meta store 避免。

**真机验证**

- 连续打开 30 个不同游戏，再回到第 1 个：应命中（或至少 pin 的命中）。
- 常玩游戏 + 打开 24 个新游戏：常玩游戏仍在。
- `touch` 一个 ROM 后进入：不应重新下载（同尺寸复用）。
- 把手机空间压到较低（谨慎）：写入失败应可见，游戏仍能直连玩。
- 缓存状态数字与实际 `estimate().usage` 趋势一致。

### 4.3 P2：服务端 gzip（建议尽早做，独立于缓存）

**为什么**

- 中继约 2 Mbps；32 MB 原始 ROM 理想下载时间约 128 秒；gzip 后 7.38 MB 约 30 秒（理想值，实际有协议/网关开销）。
- 即使缓存仍然会丢，重下也从“两分钟”变成“半分钟”，体验立刻改善。
- 不依赖客户端持久化，不改变游戏兼容性；浏览器自动解压。

**改哪里**

- `app/server/server.js`：`/api/games/:id/rom` 路由，在 `sendFile()` 之前加 gzip 分支。
- 可选：`app/www/js/play.js` 的进度显示适配 `Content-Encoding`。
- 可选：`docs/03-build.md` 记录开关/回滚方式。

**怎么改**

```js
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const fs = require("node:fs");

const GZIP_SKIP_EXT = new Set([".zip", ".7z", ".rar", ".gz", ".xz", ".zst"]);

function acceptsGzip(req) {
  const ae = String(req.headers["accept-encoding"] || "");
  if (!/\bgzip\b/.test(ae)) return false;
  // 处理 gzip;q=0
  const m = ae.match(/gzip\s*;\s*q=([0-9.]+)/i);
  return !m || parseFloat(m[1]) > 0;
}

// 在 ROM 路由里：
if (
  process.env.RETROTOYS_ROM_GZIP !== "0" &&
  req.method !== "HEAD" &&
  !req.headers.range &&
  acceptsGzip(req) &&
  stat.size >= 1024 * 1024 &&
  !GZIP_SKIP_EXT.has(path.extname(abs).toLowerCase())
) {
  const gzEtag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}-gz"`;
  // If-None-Match 命中 gzEtag -> 304
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Encoding": "gzip",
    "Vary": "Accept-Encoding",
    ETag: gzEtag,
    "Cache-Control": cacheControl,
  });
  await pipeline(
    fs.createReadStream(abs),
    zlib.createGzip({ level: 6 }),
    res
  );
  return;
}
// 否则走原 sendFile（identity / Range / HEAD）
```

**关键细节**

- **ETag 必须区分 gzip/identity**：同一 ETag 配 `Vary` 理论上可行，但实现容易出错；用 `-gz` 后缀更稳。
- **`?v=` 的 immutable 判断仍按原始 size-mtime**；gzip 版本也返回 immutable，但 ETag 用 gz 变体。
- **`Range` 请求跳过 gzip**，保持 identity 206；避免 range + content-encoding 的复杂语义。
- **HEAD 跳过 gzip**（或返回 gzip 头但不带 body）；当前客户端用 GET，问题不大。
- **`Vary: Accept-Encoding` 必须加**，否则中间缓存可能把 gzip 响应发给不支持 gzip 的客户端。
- **跳过已压缩格式**：zip/7z/rar/gz/xz/zst；GBA/FC/SFC 等原始 ROM 才压。
- **大文件阈值**：>=1 MB 才压；小文件压缩收益低，反而增加 CPU/TTFB。
- **并发限制**：gzip 32 MB 约 1.7 秒 CPU；多人同时下载会占 NAS CPU。加简单信号量（例如最多 2 个并发 gzip），超过就排队或回退 identity。
- **错误处理**：客户端中断时销毁 stream；`pipeline` 会处理；不要让异常冒泡成未捕获。
- **回滚开关**：`RETROTOYS_ROM_GZIP=0` 可一键关闭，不需要改代码。
- **可选预压缩缓存**：如果网关对 chunked 不友好，或希望有 `Content-Length`，把 gzip 结果缓存到 `SAVE_DIR/.retrotoys/cache/rom-gz/<etag>.gz`，上限 2 GB，LRU；后续直接 `sendFile`。不要写进 ROM 共享目录，避免扫描器把 `.gz` 当 ROM。

**客户端适配**

- 浏览器会自动解压；`fetchRomBlob()` 里 `Content-Length` 是压缩后大小，`loaded` 是解压后字节，百分比可能超过 100%；当前 `Math.min(100, ...)` 会显示 100%，可接受。
- 更准确的做法：如果 `res.headers.get("content-encoding") === "gzip"`，进度显示“已下载 X MB（压缩传输）”，不显示百分比。
- 64 MB 上限仍按解压后 Blob 判断；`fetchRomBlob()` 的流式检查已经会在超过时 cancel。

**效果**

- 32 MB：约 128 秒 → 约 30 秒（理想）；8 MB：约 32 秒 → 约 12.5 秒。
- 280 个 GBA 样本总计 3189 MB → 1472 MB（46%）；不同游戏压缩率差异很大（16 MB 的样本只到 12.84 MB），不要承诺固定比例。
- 对“缓存丢了要重下”是最直接的止损。

**风险**

- 网关可能缓冲、改写 `Content-Encoding`、或对 chunked 支持不好；必须真机/网关实测。
- 压缩增加 NAS CPU，尤其多人同时；加并发限制/回滚开关。
- ETag/304/Range 处理错误会导致重复下载或播放失败；按上面的变体 ETag + Range 跳过处理。
- 已经压缩的 ROM 再压几乎无收益，跳过。

**真机验证**

- 用 `curl -I -H 'Accept-Encoding: gzip'` 直接访问服务端和经过网关的 URL，确认：
  - `Content-Encoding: gzip`
  - `Vary: Accept-Encoding`
  - ETag 带 `-gz`
  - 没有错误的 `Content-Length`（chunked 时可能没有）
- 下载同一 ROM，比较 `curl --compressed` 解压后的字节数与原始文件一致。
- 手机飞牛 App 内首次进 32 MB 游戏，计时；对比关闭 gzip 的耗时。
- 游戏能正常启动、存档/读档不受影响。
- 并发 2 个下载时 NAS CPU/内存可接受。
- 网关如果不支持，`RETROTOYS_ROM_GZIP=0` 回滚后行为恢复。

### 4.4 P3：内容 hash / 稳定版本键（只在 P0 证明 mtime 会空变时做）

**什么时候做**

- P0 日志显示同一 ROM 的 `romVersion` 在内容未变的情况下多天内变化；
- 或者用户经常从备份恢复 ROM，mtime 不可信；
- 同尺寸复用仍不够（例如同尺寸内容真的会变）。

**怎么做**

- 服务端 `crypto.createHash("sha256")` 流式计算 ROM 内容 hash。
- 缓存 sidecar：`SAVE_DIR/.retrotoys/cache/rom-hash.json`，按 `relPath` 存 `{size, mtimeMs, hash}`；只有 size/mtime 变化才重算。
- `/api/games/:id` 返回 `romVersion = hash`（或额外 `romHash`）；`?v=gameId-hash`；ETag 用 hash。
- 客户端 key 仍是 `gameId@hash`，天然稳定。
- **不要启动时扫 3.2 GB**；按游戏懒计算，后台算，先返回 mtime 版本，hash 就绪后下次请求切换。
- 风险：首次某游戏进入多等一次 hash（32 MB 很快；大文件慢）；sidecar 损坏要能重建；hash 算法变更要版本化。

**判断**

- 这是“正确但偏重”的方案。当前证据不支持它是主因；**先做同尺寸复用，P3 后置**。

### 4.5 P4：导出/导入 + FSA 实验（满足“下载到手机”的诉求，但不承诺）

**改哪里**

- `app/www/js/play.js`：导出/导入逻辑、句柄存取、权限检查。
- `app/www/play.html`：播放页“本机”区块加“导出到手机 / 从手机打开”。
- `app/www/index.html` / `app.js`：库页可选“导入 ROM”入口。
- `app/server/server.js`：可选 `?download=1` 返回 `Content-Disposition: attachment`；是否生效取决于宿主下载器。
- `app/www/css`：按钮/提示样式。

**怎么做**

1. **能力检测**
   ```js
   const hasFsa = typeof window.showSaveFilePicker === "function";
   const hasOpenFsa = typeof window.showOpenFilePicker === "function";
   const secure = window.isSecureContext;
   ```
   不要只判断 UA；UA 只用于诊断。
2. **导出**
   - 有 FSA：`showSaveFilePicker({ suggestedName })` → `createWritable()` → `blob.stream().pipeTo(writable)`。
   - 无 FSA：`<a download>` + `URL.createObjectURL(blob)`；点击后如果没反应，提示“当前浏览器不支持下载，请用系统浏览器打开”。
   - 可选：服务端 `Content-Disposition: attachment` 的直链，交给宿主下载器。
3. **导入**
   - 有 FSA：`showOpenFilePicker()`，拿 `FileSystemFileHandle`；`getFile()` 得到 `File`；可存入 IDB `retrotoys-rom-handles`（key `gameId`）。
   - 无 FSA：`<input type="file">`，本次播放；不保证下次还能读。
   - 导入的 `File` 可以直接作为 EJS 的 `EJS_gameUrl`（EJS 支持 `File`/Blob）；也可以写入现有 IDB 缓存，后续走缓存。
4. **下次启动**
   - 缓存 miss 时查 handle；`queryPermission({mode:"read"})`：
     - `granted` → `getFile()` 直接玩；
     - `prompt` → 显示“重新授权本机 ROM”按钮，用户点击后 `requestPermission()`；
     - `denied` → 清除 handle，回退网络。
   - 文件被移动/删除：`getFile()` 抛错，提示“文件已移动，请重新选择”，回退网络。
5. **文案**
   - “导出到手机（备份）”而不是“永久缓存”；
   - “从手机打开”而不是“自动读取 Downloads”；
   - 明确“文件删了/移动了就需要重新选择”。

**效果**

- 在支持 FSA 的设备上，用户可以把 ROM 放到 Downloads，之后选一次/授权后直接读，App 清数据也不影响文件。
- 在不支持 FSA 的设备上，至少能导出备份、手动导入，不会出现“点了没反应”却没有提示。

**风险**

- WebView <132 完全不支持；不要默认显示为可用。
- iframe 跨源、用户手势、权限恢复都可能失败；必须真机验证。
- 文件在公共 Downloads，用户可能删除/移动；不能当作可靠缓存。
- `<a download>`/file input 依赖宿主；不实现就无反应。
- 隐私：用户选中的文件可能包含其他内容；只读用户明确选择的文件，不要枚举目录。

**真机验证**

- 在用户手机上打印 `typeof showSaveFilePicker`、`isSecureContext`、`window.top !== window.self`。
- 保存一个 8 MB ROM 到 Downloads，确认文件存在、大小正确；重启 App 后 `getFile()` 能否读；权限是 granted 还是 prompt。
- 删除/移动文件后，错误提示是否正确，是否回退网络。
- 不支持 FSA 的设备：`<a download>` 是否有宿主下载提示；`<input type=file>` 是否弹选择器；没有则隐藏/提示。
- 通过网关时，`Content-Disposition` 是否被保留。

### 4.6 P5：现在不建议做的

- **OPFS**：WebView 109+ 可用，但仍是 origin 私有、受配额/清理影响；不解决“WebView 清库”。当前 32 MB Blob 在 IDB 里没有明显瓶颈，迁移收益低。见 [MDN OPFS](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system)。
- **Service Worker / Cache Storage**：同样受配额/清理；增加版本、更新、调试复杂度；对“持久化”没有本质帮助。
- **全量预载 3.2 GB**：手机空间和系统清理都会反对；按需 + pin 更合理。
- **把 ROM 写进 NAS 共享目录做“服务端缓存”**：不解决手机本地诉求，还会让扫描器看到重复文件。
- **依赖原生 bridge**：本仓库没有现成 bridge；需要飞牛宿主配合，超出本次范围。

---

## 5. Q4：对备选思路的独立判断

| 思路 | 我的判断 | 理由 |
|---|---|---|
| **OPFS** | 现在不做 | 不解决 WebView 清理；IDB Blob 对 32 MB 够用；迁移/兼容成本 > 收益 |
| **Service Worker** | 现在不做 | Cache Storage 同样会被清；增加更新/缓存版本风险；没有持久化优势 |
| **内容 hash 替代 mtime** | 后置，不先做 | 正确但偏重；当前 mtime 稳定；同尺寸复用成本更低；只有 P0 证明 mtime 空变才值得 |
| **服务端 gzip** | **优先做** | 不依赖客户端持久化；2 Mbps 下收益直接；Node 内置 zlib；可回滚 |
| **下载按钮兜底** | 做，但只作兜底 | 依赖宿主 DownloadListener；不能自动读回；适合导出备份/手动导入 |
| **FSA 文件句柄** | 实验性做 | WebView 132+ 才支持；需用户手势/权限；是唯一接近“选一次、以后读本地”的 Web 方案 |
| **PWA/系统 Chrome** | 可选 | `persist()` 在普通 Chrome 更可能授予；但入口/登录体验不如飞牛 App |
| **pin 常用游戏** | **值得做** | 直接解决“常玩游戏被 24 条淘汰”；比单纯提高上限更可控 |
| **命中刷新 LRU** | **必须做** | 当前是“最久未下载”，不是“最久未使用”；这是代码缺陷 |
| **写入前预清理** | **值得做** | 避免配额满时新缓存永远写不进；比失败后重试更可靠 |
| **断点续传** | 以后再说 | 2 Mbps 下失败重下成本高；但实现复杂（Range + 分片/OPFS）；先 gzip + 重试 |
| **原生下载管理** | 超出范围 | 需要飞牛宿主支持；本仓库无 bridge |

### 5.1 我认为比“直接换 OPFS/Service Worker”更值得的两件事

1. **把“缓存淘汰”从 FIFO 改成真正的 LRU + pin。**
   - 这是当前代码里最确定、最可复现的用户痛点；不需要平台支持，改几十行就能见效。
2. **服务端 gzip。**
   - 它不赌“缓存一定在”，而是让“缓存不在”的代价从两分钟降到半分钟；这是最稳的体验兜底。

### 5.2 关于“ROM 不会更新”的前提

用户说 ROM 都是老游戏、不会更新，这个前提可以支持：

- 版本键可以更宽松（同尺寸复用）；
- HTTP 缓存可以长期 immutable（已经是）；
- 不需要复杂的增量更新/内容比对。

但不能据此认为“缓存不会被系统清理”；**“内容不变”与“存储被回收”是两件事**。

---

## 6. 风险、边界与产品文案

### 6.1 不能承诺的事

- 不能承诺“缓存永不丢失”；
- 不能承诺“所有飞牛 WebView 都支持 FSA/下载”；
- 不能承诺“`persist()` 一定成功”；
- 不能承诺“gzip 在所有网关/所有 ROM 上都能省 50%”；
- 不能承诺“导出到手机后 App 一定能自动读回”。

### 6.2 建议的产品文案

- 开关：
  > 在本机保存 ROM，减少重复下载（会占用手机空间）
- 状态：
  > 已保存 12 个游戏，约 186 MB；系统空间不足时可能清理
- 不支持持久化：
  > 当前浏览器未授予持久化存储，系统可能在空间不足时清理缓存
- 导出：
  > 导出到手机（备份）；清除缓存/换设备后可从手机导入
- 失败：
  > 本机空间不足，本次未缓存；游戏仍可直接游玩

### 6.3 安全/隐私

- ROM 缓存是 origin 级，不按飞牛账号隔离；多账号共用设备时，缓存对同 origin 可见。ROM 本身通常不敏感，但文案不要暗示“私有加密”。
- 诊断日志只记录 origin/path/UA/版本/缓存元数据，不记录完整 URL/query/token；默认关闭，用户主动开启。
- FSA 只读用户明确选择的文件，不枚举目录；不把文件内容上传到任何第三方。
- 服务端 gzip 只压缩本地受信任 ROM；没有用户输入拼接路径；保持现有鉴权。

### 6.4 版本铁律

如果后续实施并发布：

- 只改后缀，例如 `1.1.3-2` → `1.1.3-3`；未经老大明确同意，不升 `1.1.4`/`1.2.0`。
- `manifest` 的 changelog 必须保留“完全开源免费（GPLv3）”和仓库链接 `https://github.com/KrisShin/RetroToysFpk`。
- 本次文档不改 `manifest`、不改源码、不打包、不 commit。

---

## 7. 验收清单与拍板建议

### 7.1 验收清单

**P0**

- [ ] 能输出 origin、UA、WebView 版本、`persisted()`、`estimate()`、DB key 数/大小/`at`
- [ ] 能区分“整库空 / origin 变 / 24 条淘汰 / 单游戏换键 / 写入失败”
- [ ] 用户能在 3 天内复现一次“缓存丢失”并留下日志
- [ ] 诊断不阻塞启动、不上传第三方、可关闭

**P1**

- [ ] 开关 on/off 生效；off 时不再读/写缓存
- [ ] 状态显示条数/大小/配额；清理可用
- [ ] 连续 30 个游戏后，pin 的游戏仍命中
- [ ] 命中刷新 `at`，常玩游戏不被“下载得早”误伤
- [ ] `touch` ROM 后同尺寸复用，不重下
- [ ] 配额失败有可见提示，游戏仍能直连玩
- [ ] 低端手机打开 DB 不超时/不卡顿

**P2**

- [ ] 经网关返回 `Content-Encoding: gzip`、`Vary: Accept-Encoding`
- [ ] gzip/identity ETag 区分；304/Range/HEAD 不回归
- [ ] 32 MB ROM 下载时间明显下降；解压后字节与原始文件一致
- [ ] 游戏启动、存档/读档正常
- [ ] `RETROTOYS_ROM_GZIP=0` 可回滚
- [ ] 并发下载时 NAS CPU/内存可接受

**P3**

- [ ] mtime 变化但内容不变时，版本键不变
- [ ] 内容变化时，版本键变化并重下
- [ ] hash 计算不阻塞启动；sidecar 可重建

**P4**

- [ ] WebView 132+：保存/读取句柄成功；权限恢复有提示
- [ ] 文件删除/移动有错误提示并回退网络
- [ ] WebView <132：隐藏或提示不支持；`<a download>`/file input 行为符合宿主
- [ ] 不枚举目录、不上传第三方

### 7.2 拍板建议

- **如果只能做一件事**：做 **P2 gzip**。它不依赖缓存是否持久，立刻改善 2 Mbps 下最痛的“重下很久”。
- **如果要做用户要的“开关”**：做 **P1.1 + P1.2**，进 `1.1.3-3`。
- **如果要回答“能不能下载到手机本地”**：先做 **P0** 拿到 WebView 版本/宿主能力，再做 **P4 实验**；不要把它作为默认路径，也不要在文案里承诺永久。
- **如果追求“绝不重下”**：纯 Web 做不到；需要原生桥接/宿主下载管理，或接受 FSA/系统清理的限制。
- **不建议现在做**：OPFS 迁移、Service Worker 重写、全量内容 hash、3.2 GB 预载。

**一句话给老大：先诊断（P0），同时上 gzip（P2）；开关和缓存加固（P1）进 1.1.3-3；“下载到手机”做实验（P4），不承诺永久。**

---

## 8. 外部资料

- Chromium issue 40431493 — Implement durable storage for webview：  
  https://issues.chromium.org/issues/40431493
- Chrome for Developers — New in Chrome 132（File System Access API 在 Android/WebView 可用）：  
  https://developer.chrome.com/blog/new-in-chrome-132
- MDN — `Window.showSaveFilePicker()`：  
  https://developer.mozilla.org/en-US/docs/Web/API/Window/showSaveFilePicker
- MDN — File System Access API：  
  https://developer.mozilla.org/en-US/docs/Web/API/File_System_Access_API
- MDN — `StorageManager.persist()`：  
  https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/persist
- MDN — `StorageManager.estimate()`：  
  https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/estimate
- MDN — Origin private file system（OPFS）：  
  https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system
- web.dev — Storage for the web（配额/清理机制）：  
  https://web.dev/articles/storage-for-the-web
- Android Developers — `WebView.setDownloadListener()`：  
  <https://developer.android.com/reference/android/webkit/WebView#setDownloadListener(android.webkit.DownloadListener)>
- Android Developers — `WebChromeClient.onShowFileChooser()`：  
  <https://developer.android.com/reference/android/webkit/WebChromeClient#onShowFileChooser(android.webkit.WebView,%20android.webkit.ValueCallback%3Cjava.lang.String%3E,%20android.webkit.WebChromeClient.FileChooserParams)>

> 外部 API 的支持度会随 Chrome/WebView 版本变化；上面的结论以 2026-12 的公开资料为准，落地前请在目标手机的真机 WebView 里用 `typeof`/UA 再确认一次。
