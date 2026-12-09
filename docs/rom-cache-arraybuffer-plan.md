# ROM 缓存 ArrayBuffer 化方案（规划稿）

- 仓库：`/vol1/@appshare/fn-deepseek-harness/FN`
- 基线：`main` @ `bf1a794`（1.1.5-2）
- 状态：**仅规划**。本文不修改任何源码，不 commit、不 push，不改版本号/changelog/url。
- 目标：解决 iOS WKWebView 下“IndexedDB 记录还在、首尾指纹可读，但 `blob.arrayBuffer()` 全量读取失败，导致每次进入游戏都重新下载 ROM”的问题；并给出可回滚、可验证的落地方案。

## 结论先行（5 条）

1. **12:33 日志能证明的是“全量读取失败”，不是“跨会话失效”本身。** 记录存在（`keys:1 / bytes:33554432`）、首尾 32 字节可读且指纹匹配、同源同 key 同 size，2–3ms 后 `blob.arrayBuffer()` 报 `The object can not be found here.`。配额（10.3GB）和并发都解释不了；但日志无法区分“Blob backing file 跨页面/进程失效”与“命中时 touch 重新 put 同一个 Blob 导致原 Blob 失效”这两种机制，二者都与证据相容。
2. **ArrayBuffer 化是对的方向，但只改存储格式不够。** ArrayBuffer 走 structured clone，字节随记录写入 IDB，不再依赖 Blob backing file；但一旦记录里是 33MB ArrayBuffer，现有的 `statsInternal`、预取命中、touch 都会通过 `get()` 把 33MB 反序列化进内存。24 条就是 792MB 的瞬时分配，必须同时引入一个“小元数据记录”来避免这种读放大。
3. **“命中前全量读探针”只能治标。** 它能把“交给 EJS 时才失败”提前成“缓存层判定 miss”，但读不出来仍然要重新下载；它不能阻止每次进入重下。它应该作为迁移/校验的一部分，而不是主方案。
4. **旧 Blob 记录：能全量读就原地迁移，读不出就删除并重下一次。** 读不出的字节在 WebView 侧已经不可恢复，网页层没有零下载的魔法；预取不应在后台批量迁移，否则会在中继带宽上制造一次“升级风暴”。新下载从第一天起直接写 ArrayBuffer，不再产生新的坏记录。
5. **这不是全部问题。** 09:34 日志是另一种失败：origin 从 `:60124` 变成 `:60354` 后 `keys:0`。origin 含端口，端口一变就是另一个存储分区，任何前端格式都救不了。若 App 每次启动端口都变，必须单独解决“稳定 origin / 宿主持久化 / 服务端或中继侧缓存”，否则 ArrayBuffer 化只能解决“同一 origin 内、页面重载后”的这一类重下。

---

## 1. 日志证据核验

### 1.1 关键事件时间线

日志：`/vol1/1000/Downloads/retrotoys-diag-1000-2026-12-08T12-33-43.550Z.json`

| 时间 (Z) | 事件 | 关键字段 | 说明 |
|---|---|---|---|
| 12:32:44.242 | `game_enter` | `origin=https://office.app.5ddd.com:51063`，`expectedKey=557e13e575cf@2000000-13648b43780`，`persisted:false`，`usage:1057053`，`quota:10307921511` | 同源、同 key；配额约 10.3GB |
| 12:32:44.243 | `db_stats` | `keys:1`，`bytes:33554432` | 记录确实还在，33,554,432 字节 |
| 12:32:44.286 | `cache_read` | `hit:true`，`size:33554432`，`expectedSize:33554432`，`head:7f0000ea…be19`，`at:1796733151336`，`touched:true`，`elapsedMs:21` | 首尾小切片读取成功、指纹匹配；`at` 换算为 12:32:31.336Z，即记录约 13 秒前写入 |
| 12:32:44.289 | `rom_handoff` | `phase:"arraybuffer"`，`result:"failed"`，`reason:"blob_unreadable"`，`detail:"The object can not be found here."` | 距 `cache_read` 仅 3ms，全量读取失败 |
| 12:32:44.321 | `rom_fetch` | `wireBytes:7315894`，`decodedBytes:33554432` | 失败后 32ms 开始重新下载 |
| 12:33:03.477 | `rom_download` | `size:33554432` | 下载完成 |
| 12:33:03.494 | `cache_write` | 同 key、同 size、同 `head`，`hit:false` | 重新写入 Blob 记录 |
| 12:33:03.509 | `rom_handoff` | `phase:"retry"`，`result:"ok"`，`size:33554432` | 本次会话内、刚写入的 Blob 能读 |
| 12:33:15.125 / 12:33:20.424 | `persist_result` | `source:"startup"`，`status:"rejected"`，`persisted:false` | 页面/应用重启迹象 |
| 12:33:20.486 | `game_enter` | 仍为 `:51063`，同 key | 重启后同源 |
| 12:33:20.488 | `db_stats` | `keys:1`，`bytes:33554432` | 记录仍在 |
| 12:33:20.532 | `cache_read` | `hit:true`，`at:1796733183484`（=12:33:03.484Z），`touched:true`，`elapsedMs:20` | 正好是 17 秒前写入的 Blob |
| 12:33:20.534 | `rom_handoff` | 同样的 `blob_unreadable` / `The object can not be found here.` | 刚写 17 秒的 Blob 也失败 |
| 12:33:20.571 | `rom_fetch` | 同前 | 再次重下 |
| 12:33:34.019 | `rom_handoff` | `phase:"retry"`，`result:"ok"` | 重下后本次可玩 |

### 1.2 日志能证明什么（已验证事实）

- **记录元数据与容量都还在**：两次 `db_stats` 都是 `keys:1 / bytes:33554432`，不是被整库清空。
- **小切片读取成功**：`cache_read` 能算出 `head` 并与 `expectedHead` 一致，`elapsedMs` 20–21ms，不是 2s 超时；说明 `blob.slice(0,32).arrayBuffer()` 这类小读可用。
- **全量读取失败**：`blob.arrayBuffer()` 在 `cache_read` 之后 2–3ms 抛出 `The object can not be found here.`；错误是“对象找不到”，不是超时、不是 `QuotaExceededError`、不是 `DataCloneError`。
- **同源、同 key、同 size**：`origin` 两次都是 `:51063`；`expectedKey`、`size`、`expectedSize`、`head` 全部一致；排除了“端口变化/版本变化导致 miss”。
- **记录很新也会坏**：第一次读的记录 `at` 为 12:32:31.336Z（约 13 秒前），第二次为 12:33:03.484Z（约 17 秒前）；不是几天前的陈旧记录。两次都在页面/应用重启后首次命中时失败。
- **配额不是原因**：`quota=10,307,921,511`（约 10.3GB），`usage` 约 1MB；失败后 32ms 就能重新 `fetch` 并在约 19 秒内下载 33MB，说明不是“没空间写/读”。
- **内存不是唯一原因**：全量读失败后 32ms 就能开始下载，并最终把 33MB 交给 EJS 成功（`retry ok`）；同一进程随后可以分配/持有 33MB，简单“内存不够分配 33MB”解释不了为什么小切片能读、全量读却报“对象找不到”。
- **并发不是证据中的原因**：日志里 `cache_read` 与 `rom_handoff` 在同一页面串行发生；没有第二个页面/写入者；记录是 13–17 秒前写的。没有并发写入迹象。

### 1.3 日志不能证明什么 / 其他解释

#### 1.3.1 “跨会话 Blob backing file 失效”是推断，不是日志直接字段

日志能证明“全量读失败”，但**没有**记录 WebContent 进程 ID、blob 注册表、backing file 路径、`DOMException.name`。`The object can not be found here.` 是 WebKit Blob 资源读取失败的典型文案，结合“元数据在、小切片在、全量读不在”，最自然的解释是 Blob 数据以“引用 + 独立 backing store”保存，引用还在但 backing file 已不可用。但这属于【外部资料/推断】，不是日志直接证明。

#### 1.3.2 一个未排除的竞争解释：命中时的 touch 重新 put

`rom-cache.js:312-335` 在 `touch=true` 时会：

1. `get(cacheKey)` 拿到 `cur`；
2. `Object.assign({}, cur, { at: Date.now() })`；
3. `store.put(next, cacheKey)` 把**同一个 Blob** 重新写回。

日志里两次失败都紧跟 `cache_read`（`touched:true`）之后 2–3ms。因此存在另一种同样符合证据的机制：**重新 put 一个从 IDB 取出的 Blob，可能移动/释放原 Blob 的 backing file，导致紧接着对原 `rec.blob` 的 `arrayBuffer()` 找不到对象**。这不是“跨会话”问题，而是“命中路径自己把 Blob 弄坏”的竞争。

已有的 09:32 日志（`.diag-inbox/retrotoys-diag-1000-2026-12-08T09-33-27.379Z.json`）里，`cache_read touched:true` 之后 `rom_handoff arraybuffer ok` 成功过一次，2ms 后又出现一个 `fallback_url` 的 `The object can not be found here.`（旧代码的异常事件）。这说明 touch 后全量读**并非每次必坏**，更像竞态/注册表状态问题，而不是一条确定性的“put 必坏”规则。该日志是旧代码，不能作为最终结论，但足以说明 touch 重写是一个**必须排除的混淆因素**。

**结论：** 日志支持“Blob 全量读失败”这一事实；对“跨会话 backing file 失效”只能标为“最可能/待验证”；touch 重新 put 是未排除的替代/叠加机制。**好消息是：推荐方案同时消除这两个机制**——不再存 Blob（消除跨会话引用问题），touch 只写小元数据（消除重新 put Blob 的竞态）。因此方案不依赖先分辨二者。

#### 1.3.3 低成本区分实验（建议在正式改版前做一次）

不改最终架构，只做一个临时诊断构建（不合并）：

- **实验 A（读前/读后）**：命中后先 `await rec.blob.arrayBuffer()`（读前），记录成功/失败；再做原来的 touch `put`；再读一次（读后）。若“读前成功、读后失败”，touch 重写是触发器；若“读前就失败”，跨会话/backing file 问题更可信。
- **实验 B（禁用 touch 重写）**：touch 只写 localStorage 时间戳，不 put Blob；重启后首次进入直接全量读。若仍失败，说明 Blob 本身已不可用；若成功，说明此前的失败主要由 touch 重写引起。

这两个实验只需要几十行临时代码和一次真机日志，能显著提高根因置信度；但**无论结果如何，推荐方案不变**（见第 3、4 章）。

#### 1.3.4 另一类失败：origin/port 变化导致整库为空（已验证日志）

`.diag-inbox/retrotoys-diag-1000-2026-12-08T09-33-27.379Z.json` 的 origin 是 `:60124`；`.diag-inbox/retrotoys-diag-1000-2026-12-08T09-34-51.544Z.json` 的 origin 是 `:60354`，后者：

- `prefetch_start` 后立刻 `cache_bad reason:"invalid_record"`；
- `game_enter` 后 `db_stats keys:0 / bytes:0`；
- 随后重新下载并写入。

这证明：**端口一变，origin 就变，IDB 是另一套**。这不是 Blob 读取失败，而是“根本查不到记录”。12:33 日志之所以能暴露 Blob 问题，是因为那两次进入都还在 `:51063`。如果 App 启动端口不稳定，用户感知到的“每次都要重下”可能是 A（Blob 坏）与 B（origin 变）的混合；只做 ArrayBuffer 化不能解决 B。

### 1.4 本章结论

- 12:33 日志**足以支持**“IndexedDB 里的 Blob 全量读失败，导致命中后退化为重新下载”这一事实链。
- 它**不足以唯一证明**“跨会话 backing file 失效”；touch 重写 Blob 是同样符合证据的竞争解释，需要实验区分。
- 配额、内存、并发、版本/端口变化在本例中均被日志排除或缺乏证据。
- 09:34 日志揭示了独立的 origin/port 失败模式，必须与 Blob 问题分开处理。

---

## 2. 根因分析

### 2.1 WebKit 的 IDB Blob 存储模型（外部资料/推断）

【外部资料/推断】WebKit 的 IndexedDB 对 Blob 通常不是把字节直接写进记录，而是：

- 记录里保存 Blob 的元数据（size/type）和一个指向 blob registry/backing store 的引用；
- 真正的字节放在 WebContent 进程可访问的 blob backing file（或等价的独立存储）里；
- `blob.slice(...).arrayBuffer()` 只需要按范围读取少量字节，走的是范围读取路径；
- `blob.arrayBuffer()` 需要把整个 Blob 重新物化，走的是“按引用找完整 backing file”的路径。

这解释了为什么“元数据在、小切片能读、全量读报对象找不到”可以同时发生：**小读和大读走的不是同一条资源查找路径**；backing file 的生命周期与 IDB 记录的生命周期并不绑定。

【外部资料】WebKit/Safari 长期存在 Blob 在 IDB 中跨会话/进程后失效、`WebKitBlobResource:1`、`NotFoundError: The object can not be found here`、以及“stale Blob”类问题（如 WebKit Bug 216298、198278、160089、188438 等方向）。这些资料只能作为旁证；本次没有直接抓取到可引用的原始 bug 页面，因此标为外部资料而非已验证事实。

### 2.2 为什么指纹能过、全量读却失败

当前 `inspectRecord()`（`app/www/js/rom-cache.js:164-190`）只做：

- `rec.blob` 存在、`blob.size > 0`；
- `blobSig()`（`:142-154`）读 `slice(0,32)` 和 `slice(size-32,size)`；
- 与记录里的 `size/head/tail` 比对。

所以它验证的是“**记录元数据 + 小范围可读性**”，不是“**全量字节可物化**”。当 backing file 已丢失但 registry 仍能响应小范围读取时，`inspectRecord` 会返回 `ok`；`readInternal` 会打印 `cache_read hit:true`；直到 `play.js:2775-2780` 的 `toArrayBuffer()` 调 `blob.arrayBuffer()` 才失败。失败发生在缓存层之外，所以缓存层不会删除坏记录；`play.js` 只能走 `skipRead` 重下，重下后本次可玩，但下次页面重载又重复。

**这是当前设计的一个结构性缺口：校验强度与使用强度不一致。** 指纹是“廉价哨兵”，不是“全量可用性证明”。

### 2.3 为什么 ArrayBuffer/Uint8Array 不走这条路径

【外部资料/推断】ArrayBuffer 在 IndexedDB 中通过结构化克隆（structured clone）序列化：字节被复制进 IDB 的值里（WebKit 通常落在 SQLite 记录/溢出页中），不产生“Blob 引用 + 独立 backing file”的分离生命周期。读取时反序列化出一个新的 ArrayBuffer，字节随记录一起返回。

因此：

- 不会出现“记录在、backing file 不在”的引用失效；
- 不需要 `blob.arrayBuffer()` 的二次物化；
- 小切片校验可以直接对内存字节做（`new Uint8Array(data).subarray(...)`），不再有“小读可用/大读不可用”的分裂；
- 交给 EJS 时可以直接传 ArrayBuffer，EJS 的 `toData()`（`app/www/emulatorjs/src/emulator.js:162-175`）会走 `new Uint8Array(data)` 的快路径，不经过 blob URL / EJS 自己的 IDB 缓存。

代价是：字节真正进了 IDB，写入/读取有 33MB 级的复制和序列化成本；这引出 2.4 和 4.7 的元数据/内存设计。

### 2.4 一个必须正视的副作用：ArrayBuffer 会放大 `stats/prune/prefetch/touch` 的成本

当前代码里很多地方“拿记录”其实只想拿元数据：

- `statsInternal()`（`rom-cache.js:350-368`）对每个 key 做 `get()`，只读 `rec.size` / `rec.blob.size` / `rec.at`；
- `pruneInternal()`（`:379-426`）每次真实游玩写入后都会调用 `statsInternal()`；
- 预取命中 `readInternal(db, cacheKey, false)`（`:998-1003`）只为判断“在不在”，却会 `get()` 整条记录；
- `readInternal(touch=true)`（`:312-335`）会把整条记录重新 `put()`。

Blob 时代，`get()` 拿到的是“引用”，这些操作很便宜；换成 ArrayBuffer 后，每次 `get()` 都会反序列化 33MB。24 条记录就是 792MB 的瞬时分配，足以在 iPhone 的 WebContent 进程里造成卡顿甚至被杀。`play.js:563` 的注释“只读取缓存元数据，不把 Blob 拉进内存”在 ArrayBuffer 化后会变成反讽——如果不同时改元数据策略，`stats()` 本身就会把每条 ROM 拉进内存。

**所以推荐方案不是“把 blob 字段换成 data 字段”这么简单，而是三件套：**

1. 新记录存 ArrayBuffer（解决根因）；
2. 同 store 增加一个**小元数据记录**（解决 stats/prune/prefetch 的读放大）；
3. touch 只写元数据（解决每次命中重写 33MB + 消除 Blob 重新 put 竞态）。

### 2.5 根因结论的置信度

| 命题 | 置信度 | 依据 |
|---|---|---|
| 命中后 `blob.arrayBuffer()` 全量读失败，导致重下 | 高（已验证） | 12:33 日志两次失败 + 重下后 retry ok |
| 失败不是配额/版本/端口/并发导致 | 高（日志排除） | quota 10.3GB、同 origin/key、串行、无并发写 |
| Blob backing file 跨页面/进程失效是主因 | 中（推断） | 小切片可读、全量不可读、记录很新；但缺少进程/backing file 直接证据 |
| touch 重新 put Blob 是触发器/叠加因素 | 中（未排除） | 失败紧跟 `touched:true`；09:32 旧日志有 touch 后成功案例，说明可能是竞态 |
| ArrayBuffer 能消除这类失败 | 中高（外部资料+机制推断） | structured clone 不依赖 Blob registry；仍需真机跨会话验证 |
| origin/port 变化导致整库 miss | 高（已验证另一日志） | `:60124` → `:60354` 后 `keys:0` |

---

## 3. 方案比较

### 3.1 方案 A：Blob → ArrayBuffer（推荐主方案）

**做法**：新记录写 `data: ArrayBuffer`；读命中直接拿 `data`；旧 Blob 记录按需迁移；同时加小元数据记录和元数据 touch。

**改动范围**：`app/www/js/rom-cache.js` 为主，`play.js` 交接小改，`diag.js` 白名单补字段，测试探针更新；不改 server、不改 DB version、不新增 store、不改 URL/版本号。

**收益**：

- 从机制上移除 Blob backing file 依赖；
- 命中路径不再有“小读通过、全量读失败”的分裂；
- 不再需要 `play.js` 的 `toArrayBuffer()` 失败重试路径，失败在缓存层内闭环；
- touch 不再重写 33MB，也不再重新 put Blob；
- 新记录从下载当次就是 ArrayBuffer，不会产生新的坏 Blob。

**风险**：

- 33MB 进 IDB 的写入/读取成本、内存峰值；
- 需要元数据记录，否则 stats/prune 读放大；
- 旧记录迁移可能一次性占用内存；读不出的只能重下一次；
- 回滚到旧版时，旧版会把 `data` 记录当坏记录删除并重下（安全但不保留缓存）；
- 不解决 origin/port 变化。

**跨会话**：**是**（在同一 origin、IDB 未被整体驱逐的前提下）。这是它相对 Blob 的核心优势，但必须真机验证。

### 3.2 方案 B：命中前全量读探针 / 失败即删（只治标）

**做法**：把 `play.js` 里的 `blob.arrayBuffer()` 提前到 `readInternal`/`inspectRecord`；读失败就 `deleteCacheKey()` 并返回 null，让 `prepare()` 当 miss 重下；或者保留当前 `skipRead` 重试，但把判定移进缓存层。

**改动范围**：小，集中在 `rom-cache.js` 的 `readInternal`/`inspectRecord`。

**收益**：

- 失败点前移，诊断准确（`cache_bad` 能记录 `unreadable`）；
- 不会把坏 Blob 交给 EJS；
- 坏记录被删除，下一次不会在同一会话反复失败。

**风险/局限**：

- **不能阻止重下**：读不出来还是得下载；用户感知仍是“每次进入都下载”；
- 每次命中都全量读 33MB，即使 Blob 正常也增加 I/O 和内存；
- 如果失败是 backing file 跨会话失效，删了重下写回的仍是 Blob，下次页面重载继续坏；
- 在 Android/桌面 Chrome 上本来正常的 Blob 也要多付一次全量读成本。

**跨会话**：**否**。它只是把失败暴露得更早、更干净。

**结论**：B 适合作为 A 的迁移/校验子步骤（`migrateLegacy` 里本来就要全量读一次），**不适合单独作为主方案**。

### 3.3 方案 C：其他选项

#### C1. HTTP 缓存 / 直连 URL

**做法**：依赖 WebKit 的 HTTP disk cache。服务端已经对带 `?v=` 的 ROM URL 返回 `private, max-age=31536000, immutable`（`app/server/server.js:974-976`），并对 gzip 响应带 `X-Retro-Rom-Size`（`:312-345`）。如果 EJS 直接 `fetch`/XHR 这个 URL（而不是走我们 `cache:"no-store"` 的 `fetchBlob`），浏览器可能把 33MB 响应缓存到 HTTP 缓存，跨会话命中。

**收益**：不写 IDB、不占 JS 堆、由系统管理；对大文件友好；可能跨 App 重启（同一 origin）。

**风险**：

- WebView 宿主可能清 HTTP 缓存，或对 `private`/大响应不落盘；无法保证；
- 当前 `fetchBlob` 明确 `cache:"no-store"`（`rom-cache.js:492-496`），要改就得放弃“每次拿最新字节”的控制；
- 中继/网关可能改写 `Cache-Control`；不同端口 origin 变化仍失效；
- 诊断困难：命中/未命中只能靠时序猜。

**跨会话**：**可能，但不保证**。适合作兜底/补充，不适合作唯一主方案。

#### C2. Cache API

**做法**：`caches.open("retrotoys-roms-v1")`，`cache.put(versionedUrl, response.clone())`；命中 `cache.match(url)` 后 `arrayBuffer()`。Cache API 的 body 存储通常不经过 IDB 的 Blob registry。

**收益**：为“大响应缓存”设计；不需要 DB version/store 变更；可跨会话；比 IDB Blob 更接近 HTTP 缓存语义。

**风险**：

- iOS WKWebView 对 Cache API 的支持/配额/驱逐策略需要真机验证；宿主清理仍可能；
- `cache.put` 可能因为响应体过大、`Vary`、opaque 响应等失败；
- 仍要 `arrayBuffer()` 进内存交给 EJS，内存峰值不变；
- 需要新增一套缓存管理（版本 key、容量、清理），代码量不小于 A；
- 与现有 IDB 缓存并存会增加“两套缓存谁生效”的复杂度。

**跨会话**：**可能**，但【待真机验证】。建议作为 A 真机失败后的 Plan B，而不是先做。

#### C3. OPFS（Origin Private File System）

**做法**：`navigator.storage.getDirectory()` 写文件；命中时读成 ArrayBuffer 交给 EJS。

**收益**：文件语义，适合大文件；不依赖 Blob registry；可流式写；跨会话潜力好；没有 IDB 大值序列化问题。

**风险**：

- iOS WKWebView 的 OPFS 支持/行为需验证；`createSyncAccessHandle` 通常只在 Worker；
- 仍要读 33MB 进内存给 EJS；
- 需要新模块、错误处理、配额管理；改动比 A 大；
- 若宿主清理 storage，同样失效。

**跨会话**：**可能**，【待真机验证】。适合作为长期存储层，但当前问题用 A 的性价比更高。

#### C4. 服务端 / NAS / 中继侧缓存

**做法**：ROM 本来就在 NAS；可在中继侧做缓存、或让宿主提供稳定的直连 URL/本地代理；也可由 iOS 宿主用原生容器缓存 ROM。

**收益**：能解决 origin/port 变化、WebView 存储被清、跨 App 重启等前端无解的问题；对多设备也有效。

**风险**：需要服务端/宿主改动，超出本仓库前端范围；部署/权限/带宽策略复杂；不能只靠网页层完成。

**跨会话**：**是**（如果实现），但这是另一个工程。

#### C5. 分块记录 / base64 字符串 / 存两份

- 分块 ArrayBuffer：能降低单值大小，但 EJS 仍需要连续 buffer；会引入多 key、统计/淘汰/回滚复杂化，旧客户端会把分块当多条记录误淘汰。不推荐。
- base64 字符串：体积 +33%，编解码 CPU/内存更差。不推荐。
- 同时存 Blob + ArrayBuffer：双倍占用，且 Blob 仍可能坏。不推荐。

### 3.4 对比表

| 方案 | 改动范围 | 解决 12:33 的全量读失败 | 避免每次进入重下 | 跨会话/跨启动 | 主要风险 | 结论 |
|---|---|---|---|---|---|---|
| A. ArrayBuffer + 元数据 | 中（rom-cache/play/diag/测试） | 是 | 是（同一 origin 且 IDB 未被驱逐） | 是（待真机） | 33MB 写读成本、内存峰值、旧记录迁移 | **推荐** |
| B. 全量读探针/失败即删 | 小 | 只把失败前移 | 否 | 否 | 仍重下；每次多读 33MB | 作为 A 的子步骤 |
| C1. HTTP 缓存/直连 | 小–中 | 可能（若缓存生效） | 可能 | 可能，不保证 | 宿主清缓存、headers 不可控 | 兜底/补充 |
| C2. Cache API | 中 | 可能 | 可能 | 可能，待验证 | iOS 支持/配额/驱逐；两套缓存 | Plan B |
| C3. OPFS | 中大 | 可能 | 可能 | 可能，待验证 | iOS 支持/Worker/读回内存 | 长期备选 |
| C4. 服务端/宿主缓存 | 大（跨仓库） | 是 | 是 | 是 | 需服务端/宿主改动 | 解决 origin 问题的正路 |
| C5. 分块/base64/双份 | 中 | 否/部分 | 否 | 否 | 复杂度/体积/回滚 | 不推荐 |

### 3.5 为什么推荐 A，而不是只做 B 或只做 C1/C2

- **B 不解决“重下”**：它只是让失败更早被看见；用户目标是不再每次重下，B 达不到。
- **C1 不可控**：HTTP 缓存是否落盘、是否被宿主清理、headers 是否被中继改写，都不由前端决定；把它当主方案会把可诊断性问题变成玄学。
- **C2/C3 是合理的 Plan B**，但在当前证据下，A 的改动更贴近现有代码、能直接复用 `prepare/fetchBlob/prepare` 流程，且不需要新增一套缓存管理层。先用 A 拿到真机跨会话数据；如果 A 仍失败，再上 C2/C3 的 spike，避免一次性引入两个不确定因素。
- **A 同时消除 touch 重写 Blob 的竞态**：即使最终证明 12:33 的失败主要由 touch 重写引起，A 的“touch 只写元数据”也把这个问题一起解决了；而 B 不改变 touch 重写。
- **A 的代价是可控的**：33MB 写读一次，换来不再走 7.3MB gzip 中继下载（约 19 秒）；对用户是明显收益。

---

## 4. 推荐详细设计

### 4.1 数据流总览

```
真实游玩 prepare(game, version, url)
  └─ idbOpen()  (version 1, store "roms")
      └─ readInternal(db, cacheKey, touch=true)
          ├─ get(cacheKey)
          ├─ inspectRecord(rec)
          │   ├─ rec.data 是 ArrayBuffer → 校验 size/head/tail → 命中
          │   └─ rec.blob 是旧记录 → 小切片指纹 → migrateLegacy()
          │        ├─ blob.arrayBuffer() 成功 → 校验 → 原地写 data 记录 → 命中
          │        └─ 失败/超时/校验不符 → 删除 key → miss
          ├─ touchMeta(cacheKey, now)  // 只写小元数据，不重写 33MB
          └─ 返回 { data, size, at, format, migrated }
      ├─ 命中 → 关闭 db → 返回 { data, hit:true }
      └─ miss → fetchRomData() → 校验 decodedMismatch/oversize
                → writeInternal(data) → pruneInternal() → 返回 { data }
  └─ play.js: window.EJS_gameUrl = data
```

### 4.2 数据结构：旧 vs 新

**旧记录（1.1.5-2 及以前）**

```js
{
  gameId: "557e13e575cf",
  size: 33554432,
  at: 1796733183484,          // 写入/最后 touch 时间
  source: "play" | "prefetch",
  blob: Blob,                 // 问题根源：引用 + backing file
  head: "7f0000ea…",          // 可选，首 32 字节 hex
  tail: "…"                   // 可选，尾 32 字节 hex
}
```

**新记录（本方案）**

```js
{
  gameId: "557e13e575cf",
  size: 33554432,
  at: 1796733183484,          // 写入时间；touch 时间以元数据记录为准
  source: "play" | "prefetch",
  data: ArrayBuffer,          // 字节随记录走 structured clone
  head: "7f0000ea…",
  tail: "…"
}
```

- 新记录**不再有 `blob` 字段**；不要为了“兼容”同时存 Blob，否则问题仍在且占用翻倍。
- `size` 仍保留，便于旧版/诊断；`at` 保留为“写入时间兜底”，LRU 的实时 `at` 放元数据。
- 可选加 `cacheFormat: 2` 便于诊断；判定时以 `data` 是否存在为准，不依赖该字段。

**元数据记录（同一 store，保留 key）**

```js
// key: "__retrotoys_rom_meta__"
{
  metaVersion: 1,
  entries: {
    "557e13e575cf@2000000-13648b43780": {
      size: 33554432,
      at: 1796733183484,   // 最近一次真实游玩命中/写入时间（LRU 用）
      source: "play"
    }
  }
}
```

- 不新增 store，`indexedDB.open(DB_NAME, 1)` 不变（`rom-cache.js:242`）。
- 旧客户端会把这条记录当成一条普通记录：`size` 读不到（0）、`blob` 不存在；`statsInternal` 会计入 1 条 0 字节；`pruneInternal` 排序时 `at:0` 会**最先**被淘汰，不会挤掉真实 ROM。详见 4.8.3。
- 若评审认为“连保留 key 也不能接受”，退化方案见 4.8.4（localStorage-only 元数据），但会牺牲元数据丢失后的重建性能。

**元数据镜像（建议同时做，低成本）**

```js
// localStorage key: "retrotoys.romCacheMeta.v1"
// 与上面 entries 同构，最多 64 条；只存 size/at/source，不存字节
```

用途：元数据记录被旧客户端 prune 掉、或 IDB 元数据写失败时，避免对新格式记录逐条 `get()` 重建（那会重新引入 33MB×N 的读放大）。镜像丢失时仍能工作，只是重建变慢。

### 4.3 为什么必须要有元数据（不然后果很具体）

- `statsInternal()` 被 `pruneInternal()` 在**每次真实游玩写入后**调用（`rom-cache.js:449` → `:379-382`）。若每条 `get()` 都反序列化 33MB，一次写入后的 prune 就可能分配数百 MB。
- 预取启动时 `statsInternal()` 也会跑（`:962`）；预取循环里还会对每个候选 `readInternal(touch=false)`（`:998`），若命中就 `get()` 33MB。
- `play.js:566` 的 `stats()` 在诊断开启时也会跑；注释明确说“不把 Blob 拉进内存”，ArrayBuffer 化后必须靠元数据守住这个承诺。
- touch 若继续 `put` 整条记录，每次真实游玩命中都会重写 33MB；不仅慢，还会重新引入“重新 put 导致 Blob 失效”的同类风险（对 ArrayBuffer 来说是写放大，不是失效，但没必要）。

**结论：元数据不是可选优化，是 ArrayBuffer 方案的一部分。**

### 4.4 `rom-cache.js` 逐函数改造

#### 4.4.1 常量与工具（文件顶部，`:17-33` 附近）

新增：

```js
var META_KEY = "__retrotoys_rom_meta__";
var META_MIRROR_KEY = "retrotoys.romCacheMeta.v1";
var META_MAX = 64;
var MIGRATE_TIMEOUT_MS = 15000; // 旧 Blob 全量读上限；不要沿用 2s 的小切片超时
```

保留：

- `SIG_BYTES = 32`、`SIG_TIMEOUT_MS = 2000`（只用于旧 Blob 小切片）；
- `MAX_FILE/MAX_TOTAL/MAX_ENTRIES`、预取上限全部不变。

新增工具：

```js
function isArrayBuffer(v) {
  return !!v && (v instanceof ArrayBuffer ||
    Object.prototype.toString.call(v) === "[object ArrayBuffer]");
}

function dataSig(data) {
  var n = Math.min(SIG_BYTES, data.byteLength);
  if (n <= 0) return { head: "", tail: "" };
  var u8 = new Uint8Array(data);
  var head = bytesToHex(u8.subarray(0, n));
  if (data.byteLength <= n) return { head: head, tail: head };
  return { head: head, tail: bytesToHex(u8.subarray(data.byteLength - n)) };
}

function recordSize(rec) {
  if (isArrayBuffer(rec && rec.data)) return rec.data.byteLength;
  if (rec && Number.isFinite(Number(rec.size)) && Number(rec.size) > 0) return Number(rec.size);
  if (rec && rec.blob && Number(rec.blob.size) > 0) return Number(rec.blob.size);
  return 0;
}
```

元数据工具（读/写/归一化/镜像）：

```js
function normalizeMeta(raw) {
  var out = { metaVersion: 1, entries: {} };
  if (!raw || typeof raw !== "object" || !raw.entries || typeof raw.entries !== "object") return out;
  for (var k in raw.entries) {
    if (!Object.prototype.hasOwnProperty.call(raw.entries, k)) continue;
    var e = raw.entries[k];
    if (!e || typeof e !== "object") continue;
    var size = Number(e.size);
    var at = Number(e.at);
    if (!Number.isFinite(size) || size < 0) continue;
    out.entries[k] = {
      size: size,
      at: Number.isFinite(at) ? at : 0,
      source: e.source === "prefetch" ? "prefetch" : "play",
    };
  }
  return out;
}

function readMetaMirror() {
  try {
    return normalizeMeta(JSON.parse(localStorage.getItem(META_MIRROR_KEY) || "null"));
  } catch (e) {
    return normalizeMeta(null);
  }
}

function writeMetaMirror(meta) {
  try {
    var keys = Object.keys(meta.entries);
    if (keys.length > META_MAX) {
      keys.sort(function (a, b) { return meta.entries[a].at - meta.entries[b].at; });
      for (var i = 0; i < keys.length - META_MAX; i++) delete meta.entries[keys[i]];
    }
    localStorage.setItem(META_MIRROR_KEY, JSON.stringify(meta));
  } catch (e) {}
}

async function readMeta(db) {
  var meta = normalizeMeta(null);
  try {
    var raw = await idbRequest(
      db.transaction(STORE, "readonly").objectStore(STORE).get(META_KEY)
    );
    meta = normalizeMeta(raw);
  } catch (e) {}
  // IDB 元数据缺失/写失败时，用 localStorage 镜像兜底；按 at 取较新者。
  var mirror = readMetaMirror();
  var changed = false;
  for (var k in mirror.entries) {
    if (!Object.prototype.hasOwnProperty.call(mirror.entries, k)) continue;
    var m = mirror.entries[k];
    var cur = meta.entries[k];
    if (!cur || m.at > cur.at) {
      meta.entries[k] = m;
      changed = true;
    }
  }
  return { meta: meta, changed: changed };
}

async function writeMeta(db, meta) {
  try {
    var tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(meta, META_KEY);
    await idbTxDone(tx);
  } catch (e) {
    // 元数据写失败不影响字节缓存；下次 stats 可重建。
  }
  writeMetaMirror(meta);
}

async function updateMetaEntry(db, cacheKey, entry) {
  try {
    var got = await readMeta(db);
    got.meta.entries[cacheKey] = entry;
    await writeMeta(db, got.meta);
    return true;
  } catch (e) {
    // 只写镜像也保留 LRU 信息。
    try {
      var mirror = readMetaMirror();
      mirror.entries[cacheKey] = entry;
      writeMetaMirror(mirror);
      return true;
    } catch (e2) {
      return false;
    }
  }
}

async function touchMeta(db, cacheKey, at, rec) {
  var size = recordSize(rec);
  return updateMetaEntry(db, cacheKey, {
    size: size,
    at: at,
    source: (rec && rec.source === "prefetch") ? "prefetch" : "play",
  });
}
```

注意：

- `readMeta` 每次会多一次小 `get()` + localStorage 解析；可以接受。
- `writeMeta`/`updateMetaEntry` 失败只降级，不阻塞。
- `META_KEY` 不参与 `key()`，也不参与游戏 key 的匹配。

#### 4.4.2 `inspectRecord()`（`:164-190`）

改为双格式，先 data 后 blob：

```js
async function inspectRecord(rec) {
  var expected = {
    size: rec && Number.isFinite(Number(rec.size)) ? Number(rec.size) : 0,
    head: (rec && typeof rec.head === "string") ? rec.head : "",
    tail: (rec && typeof rec.tail === "string") ? rec.tail : "",
  };

  // 新格式：ArrayBuffer 随记录走，不需要二次物化。
  if (rec && isArrayBuffer(rec.data)) {
    var data = rec.data;
    var size = data.byteLength;
    if (size <= 0) {
      return { ok: false, kind: "data", reason: "invalid_record", size: 0, sig: null, expected: expected };
    }
    var sig = dataSig(data);
    if (expected.size > 0 && expected.size !== size) {
      return { ok: false, kind: "data", reason: "size_mismatch", size: size, sig: sig, expected: expected };
    }
    if (expected.head && expected.head !== sig.head) {
      return { ok: false, kind: "data", reason: "head_mismatch", size: size, sig: sig, expected: expected };
    }
    if (expected.tail && expected.tail !== sig.tail) {
      return { ok: false, kind: "data", reason: "tail_mismatch", size: size, sig: sig, expected: expected };
    }
    return { ok: true, kind: "data", reason: "", size: size, data: data, sig: sig, expected: expected };
  }

  // 旧格式：沿用原逻辑；注意这里只能证明“小切片可读”，全量可用性由 migrateLegacy 验证。
  if (!rec || !rec.blob || typeof rec.blob.size !== "number" || rec.blob.size <= 0) {
    return { ok: false, kind: "blob", reason: "invalid_record", size: 0, sig: null, expected: expected };
  }
  var actualSize = rec.blob.size;
  var sig2 = null;
  try {
    sig2 = await blobSig(rec.blob);
  } catch (err) {
    return { ok: false, kind: "blob", reason: "unreadable", size: actualSize, sig: null, expected: expected };
  }
  if (expected.size > 0 && expected.size !== actualSize) {
    return { ok: false, kind: "blob", reason: "size_mismatch", size: actualSize, sig: sig2, expected: expected };
  }
  if (expected.head && expected.head !== sig2.head) {
    return { ok: false, kind: "blob", reason: "head_mismatch", size: actualSize, sig: sig2, expected: expected };
  }
  if (expected.tail && expected.tail !== sig2.tail) {
    return { ok: false, kind: "blob", reason: "tail_mismatch", size: actualSize, sig: sig2, expected: expected };
  }
  return { ok: true, kind: "blob", reason: "", size: actualSize, blob: rec.blob, sig: sig2, expected: expected };
}
```

要点：

- 新格式的 `head/tail` 校验直接用内存字节，成本 64 字节；
- 旧格式仍可能“指纹过、全量坏”，所以 `ok` 只代表可以进入迁移，不代表可以直接交付；
- 返回 `kind` 让调用方知道该走哪条路。

#### 4.4.3 `migrateLegacy()`（新增，放在 `readInternal` 之前）

```js
async function migrateLegacy(db, cacheKey, rec, checked) {
  var started = Date.now();
  var buf = null;
  try {
    // 关键：这里读的是原 Blob，必须在任何 put 之前；不要先 touch 再读。
    buf = await withTimeout(
      Promise.resolve().then(function () { return checked.blob.arrayBuffer(); }),
      MIGRATE_TIMEOUT_MS,
      "读取旧缓存"
    );
  } catch (err) {
    diag("cache_migrate", {
      expectedKey: cacheKey,
      result: "failed",
      reason: "unreadable",
      detail: String((err && err.message) || err).slice(0, 120),
      size: checked.size,
      elapsedMs: Date.now() - started,
    });
    return null;
  }

  var size = buf.byteLength;
  var sig = dataSig(buf);
  if (!size ||
      (checked.expected.size > 0 && checked.expected.size !== size) ||
      (checked.expected.head && checked.expected.head !== sig.head) ||
      (checked.expected.tail && checked.expected.tail !== sig.tail)) {
    diag("cache_migrate", {
      expectedKey: cacheKey,
      result: "failed",
      reason: "mismatch",
      size: size,
      expectedSize: checked.expected.size,
      head: sig.head,
      expectedHead: checked.expected.head,
      tail: sig.tail,
      expectedTail: checked.expected.tail,
      elapsedMs: Date.now() - started,
    });
    return null;
  }

  var at = Number(rec && rec.at) || 0;
  var gameId = (rec && rec.gameId) || String(cacheKey).split("@")[0];
  var source = (rec && rec.source === "prefetch") ? "prefetch" : "play";
  var next = { gameId: gameId, size: size, at: at, source: source, data: buf, head: sig.head, tail: sig.tail };
  try {
    var tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(next, cacheKey);
    await idbTxDone(tx);
    await updateMetaEntry(db, cacheKey, { size: size, at: at, source: source });
    diag("cache_migrate", {
      expectedKey: cacheKey,
      result: "ok",
      size: size,
      elapsedMs: Date.now() - started,
    });
    return { data: buf, size: size, at: at, format: "data", migrated: true };
  } catch (err) {
    // 写失败不阻塞本次游戏：数据已经在内存里，直接交给调用方；旧记录保留，下次再试。
    diag("cache_migrate", {
      expectedKey: cacheKey,
      result: "failed",
      reason: "write_failed",
      detail: String((err && err.message) || err).slice(0, 120),
      size: size,
      elapsedMs: Date.now() - started,
    });
    return { data: buf, size: size, at: at, format: "data", migrated: false };
  }
}
```

要点：

- **先全量读，后写**；绝不先 touch/put Blob。
- 超时用 15s，而不是 `SIG_TIMEOUT_MS=2000`；33MB 本地读通常远小于 15s。
- 全量读成功后再次校验 size/head/tail，防止迁移坏字节。
- 写失败仍返回内存数据，游戏可启动；旧记录保留，下次再尝试。
- 迁移不调用 `pruneInternal`：key 不变，条目数/总量不变。

#### 4.4.4 `readInternal()`（`:281-347`）

目标：返回统一结构；新格式直接命中；旧格式在真实游玩时迁移；touch 只写元数据；坏记录删除。

```js
async function readInternal(db, cacheKey, touch, onBad) {
  var started = Date.now();
  var rec = null;
  try {
    var tx = db.transaction(STORE, "readonly");
    rec = await idbRequest(tx.objectStore(STORE).get(cacheKey));
  } catch (err) {
    diag("cache_read", { expectedKey: cacheKey, hit: false, error: String((err && err.message) || err) });
    if (onBad) { try { onBad("read_error", false); } catch (e) {} }
    return null;
  }

  var checked = await inspectRecord(rec);
  if (!checked.ok) {
    if (onBad) { try { onBad(checked.reason, !!rec); } catch (e) {} }
    diag("cache_bad", {
      expectedKey: cacheKey,
      reason: checked.reason,
      size: checked.size || recordSize(rec),
      expectedSize: checked.expected.size,
      expectedHead: checked.expected.head,
      head: checked.sig ? checked.sig.head : "",
      expectedTail: checked.expected.tail,
      tail: checked.sig ? checked.sig.tail : "",
      elapsedMs: Date.now() - started,
    });
    if (rec) await deleteCacheKey(db, cacheKey);
    diag("cache_read", { expectedKey: cacheKey, hit: false, reason: checked.reason, elapsedMs: Date.now() - started });
    return null;
  }

  var hit = null;
  if (checked.kind === "data") {
    hit = { data: checked.data, size: checked.size, at: Number(rec.at) || 0, format: "data" };
  } else if (touch) {
    // 真实游玩：旧 Blob 必须全量读一次确认可用，再决定迁移/删除。
    var migrated = await migrateLegacy(db, cacheKey, rec, checked);
    if (!migrated) {
      if (onBad) { try { onBad("legacy_unreadable", true); } catch (e) {} }
      diag("cache_bad", {
        expectedKey: cacheKey,
        reason: "legacy_unreadable",
        size: checked.size,
        expectedSize: checked.expected.size,
        head: checked.sig ? checked.sig.head : "",
        tail: checked.sig ? checked.sig.tail : "",
        elapsedMs: Date.now() - started,
      });
      await deleteCacheKey(db, cacheKey);
      diag("cache_read", {
        expectedKey: cacheKey,
        hit: false,
        reason: "legacy_unreadable",
        elapsedMs: Date.now() - started,
      });
      return null;
    }
    hit = migrated;
  } else {
    // 预取/peek：不付全量读成本，存在即命中；真实游玩时再迁移。
    hit = { data: null, size: checked.size, at: Number(rec.at) || 0, format: "blob", legacy: true };
  }

  // LRU 的 at 以元数据为准；读不到元数据时退回记录里的 at。
  var metaInfo = await readMeta(db);
  var metaEntry = metaInfo.meta.entries[cacheKey];
  if (metaEntry && Number.isFinite(metaEntry.at)) hit.at = metaEntry.at;
  if (metaInfo.changed) await writeMeta(db, metaInfo.meta);

  var touched = false;
  if (touch) {
    var now = Date.now();
    // 关键：只写小元数据，不 put 整条 33MB 记录，也不重新 put Blob。
    touched = await touchMeta(db, cacheKey, now, rec);
    if (touched) hit.at = now;
  }

  diag("cache_read", {
    expectedKey: cacheKey,
    hit: true,
    size: hit.size,
    expectedSize: checked.expected.size,
    head: checked.sig ? checked.sig.head : "",
    at: hit.at,
    touched: touched,
    format: hit.format,
    migrated: !!hit.migrated,
    elapsedMs: Date.now() - started,
  });
  return hit;
}
```

要点：

- 旧格式在 `touch=true` 时**全量读失败即删**，返回 null，让 `prepare()` 在同一次调用里继续下载；不需要 `play.js` 再重试。
- 旧格式在 `touch=false`（预取/peek）时不算坏、不删除、不迁移；避免预取后台读 33MB。
- 新格式命中不再碰 `blob`；`data` 是 IDB 反序列化出的独立 ArrayBuffer，`db.close()` 后仍有效。
- `cache_bad.size` 使用 `checked.size || recordSize(rec)`，不再假设 `rec.blob` 存在。
- `readMeta`/`writeMeta` 失败不影响命中；`touched` 可能为 false，LRU 退化到写入时间。

#### 4.4.5 `deleteCacheKey()` / `deleteKeys()`（`:192-201`、`:370-376`）

删除字节记录时同步删元数据条目：

```js
async function deleteCacheKey(db, cacheKey) {
  return deleteKeys(db, [cacheKey]);
}

async function deleteKeys(db, keys) {
  if (!keys.length) return false;
  try {
    var tx = db.transaction(STORE, "readwrite");
    var store = tx.objectStore(STORE);
    for (var i = 0; i < keys.length; i++) store.delete(keys[i]);
    await idbTxDone(tx);
    var got = await readMeta(db);
    var changed = false;
    for (var j = 0; j < keys.length; j++) {
      if (Object.prototype.hasOwnProperty.call(got.meta.entries, keys[j])) {
        delete got.meta.entries[keys[j]];
        changed = true;
      }
    }
    if (changed) await writeMeta(db, got.meta);
    return true;
  } catch (e) {
    return false;
  }
}
```

注意：`deleteCacheKey` 现在返回 `deleteKeys` 的布尔值；原先返回 true/false，调用方不依赖具体值，兼容。

#### 4.4.6 `statsInternal()`（`:350-368`）

目标：不再对每条记录 `get()`；用元数据；缺失时逐条兜底并回填。

```js
async function statsInternal(db) {
  var keys = await idbRequest(
    db.transaction(STORE, "readonly").objectStore(STORE).getAllKeys()
  );
  var got = await readMeta(db);
  var meta = got.meta;
  var changed = got.changed;
  var rows = [];
  var total = 0;
  var actual = {};

  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (k === META_KEY) continue;
    actual[k] = true;
    var e = meta.entries[k];
    if (!e || !Number.isFinite(Number(e.size))) {
      // 元数据缺失（旧客户端写入/元数据丢失）：只对未知 key 做一次 get。
      // 旧 Blob 的 get 很便宜；新 ArrayBuffer 记录通常不会走到这里。
      var rec = null;
      try {
        rec = await idbRequest(
          db.transaction(STORE, "readonly").objectStore(STORE).get(k)
        );
      } catch (err) {}
      e = {
        size: recordSize(rec),
        at: Number(rec && rec.at) || 0,
        source: (rec && rec.source === "prefetch") ? "prefetch" : "play",
      };
      meta.entries[k] = e;
      changed = true;
    }
    rows.push({ key: k, size: e.size, at: e.at });
    total += e.size;
  }

  // 清理已不存在记录的孤儿元数据。
  for (var ek in meta.entries) {
    if (!Object.prototype.hasOwnProperty.call(meta.entries, ek)) continue;
    if (!actual[ek]) { delete meta.entries[ek]; changed = true; }
  }

  if (changed) {
    try { await writeMeta(db, meta); } catch (e) {}
  }
  return { rows: rows, total: total };
}
```

要点：

- 正常路径只 `get(META_KEY)`，不碰 33MB 数据；
- 元数据缺失时才 `get` 未知 key；旧 Blob 便宜，新记录异常路径才贵；
- 清理孤儿条目，避免旧客户端删除记录后元数据膨胀；
- `META_KEY` 永远不计入 entries/bytes。

#### 4.4.7 `pruneInternal()`（`:379-426`）

逻辑基本不变，只是 `statsInternal` 变便宜、`deleteKeys` 同步元数据。注意：

- `before.rows.length` 现在是真实 ROM 条目数（不含 `META_KEY`），`MAX_ENTRIES=24` 语义不变；
- `deleted` 里的 `size/at` 来自元数据；若元数据缺失，`statsInternal` 已回填；
- 删除后 `deleteKeys` 会更新元数据；`prune` 日志的 `before/after/bytes` 与旧版一致。

无需新增逻辑，但要确认 `deleteKeys` 的元数据更新不会递归调用 `prune`（不会）。

#### 4.4.8 `writeInternal()`（`:428-451`）

```js
async function writeInternal(db, cacheKey, gameId, data, opts) {
  opts = opts || {};
  var prefetch = opts.prefetch === true;
  var size = data && data.byteLength;
  if (!size) throw new Error("ROM 为空");
  var sig = null;
  try { sig = dataSig(data); } catch (e) {}

  var at = prefetch ? 0 : Date.now();
  var tx = db.transaction(STORE, "readwrite");
  var record = {
    gameId: gameId,
    size: size,
    at: at,
    source: prefetch ? "prefetch" : "play",
    data: data,
  };
  if (sig) {
    record.head = sig.head;
    record.tail = sig.tail;
  }
  tx.objectStore(STORE).put(record, cacheKey);
  await idbTxDone(tx);

  try {
    await updateMetaEntry(db, cacheKey, { size: size, at: at, source: record.source });
  } catch (e) {
    // 元数据失败不影响字节缓存；stats 会兜底重建。
    diag("cache_meta", {
      expectedKey: cacheKey,
      result: "failed",
      reason: "write_failed",
      error: String((e && e.message) || e),
    });
  }

  if (!prefetch && opts.prune !== false) await pruneInternal(db, cacheKey, gameId);
  return sig;
}
```

要点：

- 不再用 `blob.size`；`data.byteLength` 是唯一大小来源；
- 预取 `at=0` 的语义不变；元数据也写 `at:0`，让 LRU 优先淘汰没玩过的预取；
- 写入失败（QuotaExceeded 等）由 `prepare` 捕获，游戏仍可用内存数据启动；
- 元数据写失败只记诊断，不抛。

#### 4.4.9 `fetchBlob()` → `fetchRomData()`（`:488-552`）

建议改名，避免“Blob”误导；同时更新测试注入名。

```js
function concatChunks(chunks, loaded, expected) {
  if (!loaded) throw new Error("ROM 为空");
  var exact = (expected > 0 && expected === loaded);
  var out = new Uint8Array(exact ? expected : loaded);
  var off = 0;
  for (var i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].length;
  }
  // 若 expected 与实际不一致，out 的长度就是实际 loaded；调用方用 decodedMismatch 判定不入缓存。
  return exact ? out.buffer : out.buffer;
}

async function fetchRomData(url, opts) {
  opts = opts || {};
  var maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_FILE;
  var res = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
    signal: opts.signal,
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  var wireLength = Number(res.headers.get("content-length")) || 0;
  var decodedLength = Number(res.headers.get("x-retro-rom-size")) || 0;
  diag("rom_fetch", { wireBytes: wireLength, decodedBytes: decodedLength });
  var limitLength = decodedLength || wireLength;
  if (limitLength > maxBytes) return { oversize: true, size: limitLength };

  if (!res.body || typeof res.body.getReader !== "function") {
    var whole = await res.arrayBuffer(); // 不是 res.blob()
    if (whole.byteLength > maxBytes) return { oversize: true, size: whole.byteLength };
    if (!whole.byteLength) throw new Error("ROM 为空");
    return {
      data: whole,
      size: whole.byteLength,
      expectedSize: decodedLength,
      decodedMismatch: decodedLength > 0 && whole.byteLength !== decodedLength,
    };
  }

  var reader = res.body.getReader();
  var chunks = [];
  var loaded = 0;
  var displayTotal = decodedLength || wireLength;
  var isDecoded = decodedLength > 0;
  for (;;) {
    var step = await reader.read();
    if (step.done) break;
    if (step.value && step.value.length) {
      chunks.push(step.value);
      loaded += step.value.length;
    }
    if (loaded > maxBytes) {
      try { await reader.cancel(); } catch (e) {}
      return { oversize: true, size: loaded };
    }
    if (isDecoded && loaded > displayTotal) {
      displayTotal = 0;
      isDecoded = false;
    }
    if (opts.onProgress) opts.onProgress(loaded, displayTotal, isDecoded);
  }
  var data = concatChunks(chunks, loaded, decodedLength);
  chunks.length = 0; // 尽快释放引用，降低峰值
  return {
    data: data,
    size: loaded,
    expectedSize: decodedLength,
    decodedMismatch: decodedLength > 0 && loaded !== decodedLength,
  };
}
```

要点：

- 非流式路径用 `res.arrayBuffer()`，不再产生 Blob；
- 流式路径先收 chunk，再拼成连续 ArrayBuffer；`decodedLength === loaded` 时预分配精确大小，否则按实际长度；
- `decodedMismatch` 语义不变：解码后大小与 `X-Retro-Rom-Size` 不符时，本次可玩但不入缓存；
- `rom_download` 日志仍用 `size`/`decodedBytes`，数字含义不变；
- 若担心拼接峰值，可后续优化为“按 `X-Retro-Rom-Size` 预分配 + 边读边 set”的增量写入（见 4.7），但第一版先保持简单，真机测内存。

#### 4.4.10 `prepare()`（`:558-666`）

命中路径返回 `data`，下载路径写 `data`：

```js
if (db && !opts.skipRead) {
  try {
    var hit = await readInternal(db, cacheKey, true, function (reason, hadRecord) {
      badReason = reason || "invalid_record";
      badHadRecord = !!hadRecord;
    });
    if (hit && isArrayBuffer(hit.data)) {
      try { db.close(); } catch (e) {}
      if (opts.onStatus) opts.onStatus("已从本地缓存读取 ROM，正在启动模拟器…");
      return { data: hit.data, size: hit.size, hit: true, migrated: !!hit.migrated };
    }
    // 防御：正常不会走到这里；旧格式在 touch=true 时要么迁移成功，要么返回 null。
  } catch (err) {
    console.warn("[rom-cache] 读取缓存失败", err);
  }
}
```

下载路径：

```js
var got = await fetchRomData(url, {
  signal: opts.signal,
  onProgress: function (loaded, total, isDecoded) {
    if (opts.onProgress) opts.onProgress(loaded, total, isDecoded);
  },
});
diag("rom_download", {
  size: got.size || 0,
  decodedBytes: got.expectedSize || got.size || 0,
});
if (got.oversize) {
  diag("cache_skip", { expectedKey: cacheKey, size: got.size, reason: "oversize" });
  if (opts.onStatus) opts.onStatus("ROM 较大，本次不缓存，正在启动模拟器…");
  return { oversize: true };
}
if (got.decodedMismatch) {
  diag("cache_skip", {
    expectedKey: cacheKey,
    size: got.size,
    expectedSize: got.expectedSize,
    reason: "size_mismatch",
  });
  if (opts.onStatus) opts.onStatus("ROM 大小校验异常，本次不缓存，正在启动模拟器…");
  return { data: got.data, size: got.size };
}
var written = false;
if (db) {
  try {
    var sig = await writeInternal(db, cacheKey, game.id, got.data, {});
    written = true;
    markCached();
    diag("cache_write", {
      expectedKey: cacheKey,
      size: got.data.byteLength,
      expectedSize: got.expectedSize || 0,
      head: sig ? sig.head : "",
      hit: false,
    });
  } catch (err) {
    logWriteError({
      expectedKey: cacheKey,
      size: got.data.byteLength,
      error: String((err && err.message) || err),
      source: "rom_cache_write",
    });
    console.warn("[rom-cache] 写入缓存失败（不影响本次游戏）", err);
  }
}
if (opts.onStatus) {
  opts.onStatus(written ? "ROM 已缓存，正在启动模拟器…" : "ROM 下载完成，正在启动模拟器…");
}
return { data: got.data, size: got.size };
```

要点：

- `hit.data` 是 ArrayBuffer；`db.close()` 后仍有效；
- 旧 Blob 全量读失败时，`readInternal` 已删除并返回 null，`prepare` 继续走下载；`badHadRecord=true` 的提示文案保持“本地缓存已失效”；
- 下载/写入失败仍返回 `data`，游戏可启动；
- `skipRead` 重试仍可用（测试/兜底），但 `play.js` 不再需要它。

#### 4.4.11 预取（`:998-1047`）

预取命中改为“只查 key/元数据”，不做 `get` 全量、不迁移：

```js
var current = await statsInternal(db);
var known = {};
current.rows.forEach(function (row) { known[row.key] = row; });
var entryCount = current.rows.length;
var cacheBytes = current.total;
var sessionBytes = 0;

// 循环内：
var existing = known[cacheKey];
if (existing) {
  stats0.hits++;
  diag("cache_hit", {
    gameId: pick.id,
    expectedKey: cacheKey,
    size: existing.size,
    touched: false,
  });
  continue;
}
// ... 下载 ...
var got = await fetchRomData(romUrl, { signal: signal, maxBytes: PREFETCH_MAX_FILE });
// ...
if (got.data.byteLength > PREFETCH_MAX_FILE) { ... }
if (sessionBytes + got.data.byteLength > PREFETCH_TOTAL_BUDGET) { ... }
await writeInternal(db, cacheKey, pick.id, got.data, { prefetch: true, prune: false });
entryCount++;
cacheBytes += got.data.byteLength;
sessionBytes += got.data.byteLength;
stats0.bytes += got.data.byteLength;
known[cacheKey] = { key: cacheKey, size: got.data.byteLength, at: 0 };
// ... 超限删除也同步 deleteKeys ...
```

要点：

- 不再调用 `readInternal(db, cacheKey, false)`；避免命中时 `get` 33MB；
- 预取不再校验已有记录的内容；坏记录留给真实游玩修复，这是有意的取舍（预取不应为了校验而读 33MB）；
- `known` 用 `statsInternal` 的行（元数据），新写入后更新；
- `entryCount/cacheBytes` 不含 `META_KEY`；
- 预取写入的 `at=0`，元数据也 `at=0`，容量吃紧时优先淘汰。

#### 4.4.12 公开 API / 测试钩子（`:1137-1151`）

- `prepare` 返回结构从 `{blob,hit}` 变为 `{data,size,hit,migrated}`；
- `read`/`peek` 返回 `{data,size,at,format,legacy?}`；`read` 对旧 Blob 在 touch 时迁移，`peek` 不迁移；
- `stats` 返回不变 `{entries,bytes}`；
- 为测试注入保留/新增：
  ```js
  _fetchBlob: fetchRomData,      // 兼容旧测试名
  _fetchRomData: fetchRomData,
  _statsInternal: statsInternal,
  _readInternal: readInternal,
  _META_KEY: META_KEY,
  ```
- 不新增任何对外业务 API。

### 4.5 `play.js` 交接改造

当前 `play.js:2775-2780` 的 `toArrayBuffer(blob)` 和 `:2797-2867` 的失败重试，是为“缓存层返回 Blob、交接触发全量读”设计的。新设计下 `prepare()` 直接返回 ArrayBuffer，交接变成同步赋值：

```js
// 删除 toArrayBuffer（:2775-2780）
if (wantRomCache) {
  let cached = null;
  let prepareError = null;
  try {
    cached = await RT_ROM_CACHE.prepare(state.game, romVersion, romApiUrl, romCacheOpts);
  } catch (err) {
    prepareError = err;
    console.warn("[rom-cache] 准备缓存失败，回退直连", err);
    diagLog("rom_handoff", {
      phase: "prepare",
      result: "failed",
      reason: "download_failed",
      detail: String((err && err.message) || err).slice(0, 120),
      gameId,
    });
  }

  if (cached && cached.data && cached.data.byteLength > 0) {
    emuGameData = cached.data;
    diagLog("rom_handoff", {
      phase: "arraybuffer",
      result: "ok",
      size: emuGameData.byteLength,
      migrated: !!cached.migrated,
      gameId,
    });
    if (state.game.ext) emuGameName = `${state.game.name}.${state.game.ext}`;
  } else if (!(cached && cached.oversize)) {
    diagLog("rom_handoff", {
      phase: "fallback_url",
      result: "fallback_url",
      reason: prepareError ? "prepare_failed" : "prepare_empty",
      gameId,
    });
    setStartHint("正在交给模拟器直接读取 ROM…");
  }
}
window.EJS_gameUrl = emuGameData || emuGameUrl; // :2874 不变
```

要点：

- 不再有 `blob_unreadable` 的 `rom_handoff` 失败；失败发生在 `prepare` 内部，由 `cache_bad`/`cache_migrate` 记录；
- `skipRead` 重试路径可以删除；如果保守想保留，可在 `cached` 无 data 时调用一次 `prepare(...,{skipRead:true})`，但正常不可达；
- `EJS_disableDatabases` / `EJS_CacheLimit`（`:2885-2886`）不变；EJS 对 ArrayBuffer 的 `toData()` 短路逻辑（`emulator.js:92-104`、`:162-175`）保证不会走 blob URL/自己的 IDB；
- `play.js:2752-2758` 的注释更新：缓存返回 ArrayBuffer，直接交给 EJS；不再经过 Blob。

### 4.6 指纹与校验

- **写入新记录**：`dataSig(data)` 取首/尾 32 字节 hex，写入 `head/tail`；
- **命中新记录**：`inspectRecord` 先用 `data.byteLength` 对 `size`，再用 `dataSig` 对 `head/tail`；成本 64 字节；
- **旧 Blob 小切片**：沿用 `blobSig`，仅用于决定“是否值得尝试迁移”；
- **旧 Blob 迁移**：全量 `arrayBuffer()` 后再算一次 `dataSig`，与 `expected` 比对；不一致视为坏记录；
- **不引入加密哈希**：当前指纹是“首尾哨兵”，不是完整性证明；ArrayBuffer 化后字节由 IDB 事务保证，首尾校验足以发现截断/串档；如果未来要更强校验，可加 CRC32，但不在本方案。
- **超时**：小切片 2s；旧 Blob 全量 15s；新记录命中无 I/O 超时（只有 IDB `get` 受浏览器控制）。

### 4.7 内存、配额、写放大

#### 4.7.1 内存峰值

| 阶段 | 峰值构成 | 量级（33MB ROM） | 说明 |
|---|---|---|---|
| 下载（流式） | chunks + 连续 buffer | ~33–66MB | `concatChunks` 在 `decodedLength===loaded` 时预分配精确 buffer；chunk 引用随后释放 |
| 下载（非流式） | `res.arrayBuffer()` | ~33MB | 单次分配 |
| 写入 IDB | data + 序列化副本 | ~33–66MB | structured clone/事务可能复制；写完后 data 仍要交给 EJS |
| 命中读取 | IDB 反序列化 data | ~33MB | `get()` 产生独立 ArrayBuffer |
| 交给 EJS | EJS `new Uint8Array(data)` | +33MB | `emulator.js:805` 会复制一次（现有行为）；`toData` 的 view 本身不复制 |
| 旧 Blob 迁移 | Blob backing + 新 buffer + 序列化 | ~66–100MB | 一次性；迁移后旧 Blob 可被 GC |
| stats/prune/预取 | 仅元数据 | ~KB | **必须**；否则 24×33MB |

结论：单次峰值约 66MB 量级，iOS 18 WKWebView 通常可承受；但不能让 `stats/prune` 逐条 `get` 33MB。

#### 4.7.2 配额

- 33MB/条计入 IDB 配额；`MAX_TOTAL=512MB`、`MAX_ENTRIES=24` 不变；按 33MB 算实际约 15 条触发总量淘汰，这是预期行为。
- 12:33 日志 `usage` 约 1MB 而 `db_stats` 33MB，说明 `navigator.storage.estimate()` 可能没把 Blob backing file 计入；ArrayBuffer 化后 `usage` 可能明显上升（每条 +33MB）。`quota` 约 10.3GB，512MB 上限远低于配额，不必因为 `usage` 变大而误判。
- `persisted:false` 仍在：IDB 是 best-effort，系统可整体驱逐；ArrayBuffer 不解决这个。需要宿主侧 `WKWebsiteDataStore` 持久化或原生容器（见 `docs/1.1.5-persist-experiment.md`）。
- 写入 `QuotaExceededError`：现有 `writeInternal` catch + `logWriteError`，游戏仍用内存 data 启动；不阻塞。

#### 4.7.3 写放大

- 新下载：一次 33MB 写；旧版 Blob 写也是把字节落到 backing store，量级相近；
- 真实游玩命中：**不再写 33MB**，只写 ~KB 元数据；这是关键改进；
- 预取：一次 33MB 写/条，和现有预取写 Blob 量级相近；
- 旧记录迁移：一次性 33MB 读 + 33MB 写；可读的旧记录不需要网络，读不出的才重下；
- 不建议每次 touch 重写记录；元数据方案避免闪存写放大和 33MB 重写竞态。

### 4.8 兼容与迁移

#### 4.8.1 新旧记录共存

- 新客户端读旧 `blob` 记录：`inspectRecord` 识别为 `kind:"blob"`；真实游玩走 `migrateLegacy`；预取当命中；
- 新客户端读新 `data` 记录：直接命中；
- 旧客户端读新 `data` 记录：`!rec.blob` → `invalid_record` → 删除 → 重下 → 写回 Blob。**不会崩溃**，但新格式缓存不会在降级后保留；
- 旧客户端读 `META_KEY`：`rec.size` 不存在、`rec.blob` 不存在 → size 0、at 0；`pruneInternal` 排序时最先淘汰；不会挤掉真实 ROM。详见 4.8.3。

#### 4.8.2 升级后第一次进入会不会每个游戏都重下？

- **可读的旧 Blob**：`migrateLegacy` 全量读成功 → 原地写 `data` 记录，**不下载**；用户最多感知到一次短暂的“校验缓存”延迟；
- **读不出的旧 Blob**：字节已不可恢复，只能删除并重下**一次**；之后该游戏写的是 `data` 记录，后续命中不再重下；
- **预取**：不迁移、不后台批量读；旧记录计入命中，不会制造“升级风暴”；
- **新下载**：从当次起直接写 `data`，不再产生新的坏 Blob；
- **如果旧记录全部已坏**：每个游戏第一次进入都会重下一次，这是无法在网页层避免的；若要零重下，只能依赖服务端/中继/HTTP 缓存（C1/C4）或宿主原生缓存。文档不会承诺“升级后零重下”，只承诺“坏记录只重下一次，之后不再重下”。
- **origin/port 变化**：如果重启后端口变了，IDB 是另一套，任何记录都没有；这不是迁移能解决的。需要稳定端口/宿主持久化/服务端缓存。

#### 4.8.3 为什么元数据 key 对旧客户端是相对安全的

旧客户端 `statsInternal` 会把 `META_KEY` 当普通记录：

- `size = Number(rec.size) || Number(rec.blob && rec.blob.size) || 0` → 0；
- `at = Number(rec.at) || 0` → 0；
- `stats()` 的 `entries` 会多 1（最多 25），`bytes` 不变；
- `pruneInternal` 按 `at` 升序，`META_KEY` 的 0 最小；一旦条目数 >24，它**第一个**被删，不会淘汰真实 ROM；
- 预取的 `entryCount` 会多 1，可能让预取在满 24 条时少写一条；这是可接受的降级；
- 旧客户端不会读取/写入 `META_KEY` 的 entries，也不会因此崩溃。

如果产品绝对不能接受“旧客户端 stats 多 1 条”，用 4.8.4 的退化方案。

#### 4.8.4 退化方案：localStorage-only 元数据

如果评审拒绝在 IDB 加保留 key：

- 元数据只放 `localStorage`（`retrotoys.romCacheMeta.v1`），不写 `META_KEY`；
- `statsInternal` 用 localStorage；缺失的 key 逐条 `get` 回填；
- 优点：旧客户端完全无感；缺点：localStorage 被清后，新格式记录（ArrayBuffer）逐条 `get` 重建，可能是 24×33MB 的一次性峰值；且元数据与 IDB 不在同一事务，回滚/多标签下更容易漂移。
- 本方案默认选 IDB 元数据 + localStorage 镜像；退化方案只作为评审备选。

#### 4.8.5 回滚

- DB version 仍为 1，store 不变；旧版 `indexedDB.open(DB_NAME, 1)` 不会 `VersionError`；
- 旧版会把 `data` 记录当 `invalid_record`，删除并重下；`META_KEY` 会被 prune 优先删除；
- 回滚后缓存不保留新格式数据，这是预期代价；不会阻塞游戏；
- 若需要“回滚也保留缓存”，只能在回滚前把 `data` 转回 Blob；但 Blob 正是问题源，不建议。

### 4.9 诊断字段

在 `diag.js:20-32` 的 `FIELD_KEYS` 增加：

```js
"format", "migrated",
```

（`result/reason/size/expectedSize/head/tail/elapsedMs/touched/error` 等已存在。）

新增/变化事件：

- `cache_read`：新增 `format:"data"|"blob"`、`migrated:true|false`；`size` 对两种格式都有效；
- `cache_migrate`：`{expectedKey,result:"ok"|"failed",reason,size,elapsedMs,detail?}`；
- `cache_bad`：新增 `reason:"legacy_unreadable"`（旧 Blob 全量读失败）；`size` 不再假设 `blob`；
- `cache_meta`：`{expectedKey,result:"failed",reason:"write_failed",error}`（元数据写失败，低频）；
- `cache_write`：`size` 来自 `data.byteLength`；`head` 不变；
- `rom_handoff`：成功路径只有 `phase:"arraybuffer", result:"ok", size, migrated`；不再有 `blob_unreadable`；
- `db_stats`：`keys/bytes` 不含 `META_KEY`；数值语义不变。

安全：新字段只含格式名/布尔/数字，不含字节、URL、路径、token；继续走白名单。

### 4.10 明确不改的东西

- `indexedDB.open(DB_NAME, 1)`（`rom-cache.js:242`）：版本保持 1；
- store 名 `roms`、DB 名 `retrotoys-roms`：不变；
- `MAX_FILE=64MB`、`MAX_TOTAL=512MB`、`MAX_ENTRIES=24`、预取 32MB/96MB/10 条：不变；
- 预取命中不刷新 `at`、预取写入 `at=0`：不变；
- 任何缓存失败不阻塞游戏：不变；
- `app/server/server.js`：不需要改；gzip/`X-Retro-Rom-Size`/immutable 逻辑继续用；
- URL、版本号、changelog：本任务不动。

---

## 5. 风险、回滚、验证

### 5.1 风险清单与缓解

| 风险 | 概率/影响 | 缓解 |
|---|---|---|
| 33MB ArrayBuffer 写入慢/失败 | 中/中 | 写入在下载后、启动前；失败 catch 后仍用内存 data 启动；诊断 `cache_write`/`write_error` |
| 命中 `get` 反序列化 33MB 造成卡顿 | 中/中 | 一次命中一次 `get` 是必要的；用元数据避免 stats/prune/prefetch 的额外 `get`；真机测 `cache_read.elapsedMs` |
| 旧 Blob 迁移全量读超时/失败 | 中/中 | 15s 超时；失败删除+重下一次；不阻塞游戏 |
| 迁移写失败 | 低/低 | 返回内存 data，游戏启动；旧记录保留，下次再试 |
| 元数据记录丢失/损坏 | 低/中 | localStorage 镜像；`statsInternal` 未知 key 兜底 `get` 重建；不阻塞 |
| 旧客户端把 `data` 记录当坏记录删除 | 高（仅降级时）/低 | 可接受；回滚不保证缓存保留；文档写明 |
| 旧客户端 stats 多 1 条 | 高（仅降级时）/很低 | `META_KEY` at=0 优先被 prune；必要时用 4.8.4 退化 |
| iOS 对 IDB 大 ArrayBuffer 有其他 bug | 未知/高 | 真机跨会话验证；失败则切 C2 Cache API / C3 OPFS spike |
| origin/port 变化导致整库 miss | 高（若端口随机）/高 | **本方案不解决**；需稳定 origin/宿主持久化/服务端缓存；诊断 `game_enter.origin` + `db_stats keys` |
| `persisted:false` 导致系统驱逐 | 中/高 | 宿主侧持久化是根治；前端只能接受 miss 重下；`persist` 实验继续 |
| 更新后第一次进入每个游戏都重下 | 中/中 | 可读旧记录原地迁移；坏记录只重下一次；不批量迁移；如实告知用户 |
| EJS 仍复制一次 33MB | 确定/低 | 现有 `emulator.js:805` 行为；不在本方案改 EJS；内存预算按 2× 估算 |

### 5.2 升级/降级路径

**升级（1.1.5-2 → 新版本）**

1. DB version 不变，打开即用；不触发 `onupgradeneeded`（除非 DB 不存在，仍创建同一 store）。
2. 旧记录保留；首次真实游玩按需迁移；预取不迁移。
3. 新下载写 `data`；元数据记录懒创建。
4. 若迁移失败：删除旧 key，重下，写 `data`。
5. 诊断：`cache_migrate`、`cache_read.format/migrated`、`cache_write`。

**降级（新版本 → 1.1.5-2）**

1. 旧版能打开 DB（version 1、store 相同），不会 `VersionError`。
2. 旧版读到 `data` 记录 → `invalid_record` → 删除 → 重下 → 写回 `blob`；游戏可用。
3. 旧版 prune 会把 `META_KEY` 当 0 字节最旧记录删除。
4. 旧版预取可能删除新格式记录；缓存逐步回到 Blob 格式。
5. 结论：**功能安全，缓存不保留**；如果产品要求降级保留缓存，需要在发布说明中明确不支持。

### 5.3 失败回退

- `idbOpen()` 失败：`prepare` 捕获，`fetchRomData` 下载，返回 data；游戏启动（现有逻辑）。
- `get`/反序列化失败：`readInternal` catch → `cache_read hit:false error` → `prepare` 下载；不阻塞。
- `migrateLegacy` 失败：删除+重下；`prepare` 继续；不阻塞。
- `writeInternal` 失败：catch，返回 data；游戏启动；`write_error`。
- `fetchRomData` 失败/abort：`prepare` 抛出或返回 null；`play.js` 回退 `romApiUrl` 交给 EJS；现有 fallback。
- `oversize`/`decodedMismatch`：不缓存，返回 data 或不返回（oversize 由 EJS 直连）；现有语义。
- 元数据失败：忽略；缓存仍可用；stats 兜底。
- 任何诊断失败：`diag()` 已有 try/catch；不影响游戏。

### 5.4 真机验证清单（重点：跨会话）

**前置**：同一 origin/固定端口；打开诊断；清空旧缓存或保留旧缓存分别测。

1. **新下载**
   - 进入游戏 A，等待下载完成；
   - 期望：`cache_write size=33554432`，`db_stats keys=1 bytes=33554432`；
   - 记录 `usage`（可能从 ~1MB 变为 ~34MB，属预期）。
2. **同会话二次进入**
   - 返回首页再进 A；
   - 期望：`cache_read hit:true format:"data"`，`rom_handoff ok`，**无** `rom_fetch`/`rom_download`。
3. **杀进程/重启后二次进入（核心验证）**
   - 上滑杀死 App，重新启动，保持同一 origin/端口；
   - 进入 A；
   - 期望：`cache_read hit:true format:"data"`，`rom_handoff ok`，**无** `rom_fetch`/`rom_download`；
   - 重复 3 次以上；再测试锁屏 10 分钟、切后台再回来。
4. **升级迁移（旧 Blob 可读）**
   - 先用 1.1.5-2 写入缓存，再升级新版本，重启，进入 A；
   - 期望：`cache_migrate result:"ok"`，`cache_read format:"data" migrated:true`，**无** `rom_fetch`；
   - 第二次进入：`format:"data"`，无迁移日志。
5. **升级迁移（旧 Blob 不可读）**
   - 用当前已坏的旧记录（如 12:33 日志的状态）；
   - 期望：`cache_migrate result:"failed" reason:"unreadable"`，`cache_bad reason:"legacy_unreadable"`，一次 `rom_fetch`/`rom_download`，写 `data`；
   - 第二次进入：命中，无下载。
6. **预取**
   - 首页预取候选；期望：已有旧记录计 `cache_hit`，不触发 `cache_migrate`；新预取写 `data`；`prefetch_done` 正常。
7. **坏记录自愈**
   - 人为构造 size/head 不符（devtools/测试 seed）；
   - 期望：`cache_bad` + 删除 + 重下一次 + 写 `data`；下次命中。
8. **容量/上限**
   - 多条 33MB 记录；期望：`prune` 后 `bytes<=512MB`、`entries<=24`；预取不淘汰真实记录。
9. **origin 变化对照**
   - 记录 `game_enter.origin`；换端口启动；期望：`db_stats keys:0`（说明是 origin 问题，不是 Blob 问题）；不要误判为 A 失败。
10. **Android/桌面 Chrome 回归**
    - 同一套代码；期望：命中/迁移正常；无额外下载；无报错。
11. **性能**
    - 记录 `cache_read.elapsedMs`、`cache_write` 前后时间、`db_stats` 时间；目标：命中 < 300ms（33MB 反序列化+校验），stats < 50ms（24 条元数据）；若明显超标，再优化（见 5.6）。
12. **回滚**
    - 安装回 1.1.5-2；进入 A；期望：不崩溃；旧版删除 `data` 记录并重下；`META_KEY` 被 prune；游戏可玩。

### 5.5 单元/探针测试

更新 `tools/probe-rom-cache-integrity.mjs`（Node VM + fake IDB）：

- fake IDB 增加 `put/get/delete/getAllKeys` 的调用计数；
- 测试 1：新格式 `data` 命中，无网络，`got.data instanceof ArrayBuffer`，元数据 `at` 刷新，**不 put ROM key**；
- 测试 2：旧格式无指纹，小切片可读 + 全量可读 → 迁移成功，无网络，记录变 `data`，`cache_migrate ok`；
- 测试 3：旧格式“小切片可读、`arrayBuffer()` 抛 `The object can not be found here.`” → `cache_migrate failed` + `cache_bad legacy_unreadable` + 一次下载 + 写 `data`；第二次命中不再下载；
- 测试 4：新格式 size/head/tail 不符 → `cache_bad` + 重下；
- 测试 5：`decodedMismatch` → 可玩但不写缓存；
- 测试 6：`stats()` 对 3 条新格式记录不 `get` 数据 key（只 `get` 元数据），证明无读放大；
- 测试 7：命中 touch 不 `put` ROM key，只 `put` 元数据（小）；
- 测试 8：旧格式 `touch=false` 返回 `{format:"blob",data:null}`，不迁移、不删除；
- 测试 9：`skipRead` 仍直接下载，不读缓存；
- 测试 10：元数据缺失时 `statsInternal` 回填；孤儿元数据被清理。

运行：

```bash
node tools/probe-rom-cache-integrity.mjs
```

（本任务只写文档，不运行修改后的测试；以上为实施阶段验证。）

### 5.6 如果真机性能/内存不达标

按顺序考虑：

1. **下载增量预分配**：已知 `X-Retro-Rom-Size` 时，边读边写入预分配 buffer，减少 chunks+concat 的 2× 峰值；
2. **写入后台化**：`prepare` 先返回 data 启动游戏，`writeInternal` 异步完成；注意页面卸载/DB 关闭，需要独立的写入生命周期管理；
3. **Cache API / OPFS spike**：若 IDB ArrayBuffer 在 iOS 上仍有不可接受的问题，用 C2/C3 替换存储层，EJS 交接不变；
4. **EJS 复制优化**：`emulator.js:805` 的 `new Uint8Array(data)` 若 data 已是 Uint8Array，可避免复制；但这是 EJS 源码改动，需单独评估，不放进本方案。

---

## 6. 实施步骤（若批准）

### 6.1 分步

**Step 0（可选，0.5 天）— 根因区分实验**
- 临时诊断构建：读前/读后全量读 + 禁用 touch 重写；
- 真机跑一次，确认是跨会话失效、touch 重写、还是两者叠加；
- 无论结果，Step 1 起按推荐方案实施；实验结果写入实施报告。

**Step 1（0.5 天）— 元数据与工具**
- `rom-cache.js` 顶部加 `META_KEY/META_MIRROR_KEY/MIGRATE_TIMEOUT_MS`；
- 加 `isArrayBuffer/dataSig/recordSize/normalizeMeta/readMeta/writeMeta/updateMetaEntry/touchMeta`；
- 不改变现有读写行为；单测元数据归一化/镜像。

**Step 2（0.5 天）— 双格式校验与迁移**
- 改 `inspectRecord` 支持 `data`/`blob`；
- 加 `migrateLegacy`；
- 改 `readInternal`：新格式命中、旧格式 touch 迁移、坏记录删除、touch 只写元数据；
- 更新 `deleteCacheKey/deleteKeys` 同步元数据；
- 单测：可读旧 Blob 迁移、不可读旧 Blob 删除+重下、新格式命中、touch 不重写。

**Step 3（0.5 天）— 写入/统计/淘汰**
- 改 `writeInternal` 写 `data` + 元数据；
- 改 `statsInternal` 用元数据 + 缺失回填；
- `pruneInternal` 适配（主要复用 `statsInternal/deleteKeys`）；
- 单测：stats 不 `get` 数据、prune 计数/字节、预取 at=0。

**Step 4（0.5 天）— 下载/准备/预取**
- `fetchBlob` → `fetchRomData`（ArrayBuffer、`concatChunks`）；
- 改 `prepare` 返回 `data`、写 `data`；
- 改预取命中为 key/元数据判断，写入 `data`；
- 单测：流式/非流式、oversize、decodedMismatch、预取命中。

**Step 5（0.5 天）— 交接与诊断**
- `play.js`：删 `toArrayBuffer`/失败重试，直接 `emuGameData = cached.data`；
- 更新 `:2752-2758` 注释；
- `diag.js` 加 `format/migrated`；
- 单测/手工：EJS 启动、无 `rom_fetch`。

**Step 6（1 天）— 真机验证**
- 按 5.4 清单，重点 3（杀进程重启）、4/5（升级迁移）、9（origin 对照）；
- 记录 `cache_read/cache_migrate/cache_write/db_stats/rom_handoff`；
- 若失败，按 5.6 处理，不直接上线。

**Step 7（0.5 天）— 文档与评审**
- 更新 `docs/rom-cache-implementation-report.md`（实施后）；
- 发布说明写清：升级后坏记录会重下一次；降级不保留新格式缓存；origin/port 问题另行处理；
- 本任务不 commit/push/改版本号；由用户决定后续发布流程。

### 6.2 文件清单

| 文件 | 改动 |
|---|---|
| `app/www/js/rom-cache.js` | 主改动：元数据、双格式、迁移、ArrayBuffer 读写、预取、诊断 |
| `app/www/js/play.js` | 交接改为 `cached.data`；删 `toArrayBuffer`/重试；注释 |
| `app/www/js/diag.js` | 白名单加 `format/migrated` |
| `tools/probe-rom-cache-integrity.mjs` | 更新/新增测试 |
| `docs/rom-cache-arraybuffer-plan.md` | 本文（规划） |
| `docs/rom-cache-implementation-report.md` | 实施完成后更新（非本任务） |
| `app/server/server.js` | **不改** |
| 版本号/changelog/url | **不改** |

### 6.3 每步验证命令

```bash
# 单元/探针（实施后）
node tools/probe-rom-cache-integrity.mjs

# 现有 ROM 进度探针（回归）
node tools/probe-rom-progress.mjs

# 构建（实施后，按仓库现有脚本）
tools/build-www.sh
# 打包（发布阶段，用户批准后）
tools/package.sh
```

真机验证以 5.4 清单为准；没有真机跨会话数据，不应宣称问题已解决。

### 6.4 工作量与顺序

- 编码 + 单测：约 2.5–3 天；
- 真机验证/调优：约 1–2 天（取决于中继带宽和复现次数）；
- 总计约 4–5 天（不含发布流程）。
- 顺序：Step 1 → 2 → 3 → 4 → 5 → 6；Step 0 可选但建议做，能显著提高根因置信度。

### 6.5 暂不做的事（明确边界）

- 不改 DB version，不新增 store；
- 不引入 Cache API/OPFS（作为 Plan B，不在第一版）；
- 不改 server/relay/宿主；
- 不做后台批量迁移；
- 不做分块/base64/双份存储；
- 不改 EJS 源码；
- 不承诺解决 origin/port 变化和 `persisted:false` 的整体驱逐；
- 本任务不 commit、不 push、不改版本号/changelog/url。

---

## 附录 A：源码位置索引

| 位置 | 内容 |
|---|---|
| `app/www/js/rom-cache.js:17-33` | DB/STORE/上限/指纹常量 |
| `:126-154` | `bytesToHex` / `blobSig` |
| `:164-190` | `inspectRecord`（当前只校验小切片） |
| `:192-201` | `deleteCacheKey` |
| `:234-255` | `idbOpen`（version 1） |
| `:281-347` | `readInternal`（touch 重新 put Blob） |
| `:350-368` | `statsInternal`（逐条 get） |
| `:379-426` | `pruneInternal` |
| `:428-451` | `writeInternal`（写 Blob） |
| `:488-552` | `fetchBlob`（`res.blob()` / `new Blob(chunks)`） |
| `:558-666` | `prepare`（返回 blob） |
| `:998-1047` | 预取命中/写入 |
| `:1137-1151` | 导出 API |
| `app/www/js/play.js:2752-2758` | ArrayBuffer 交接注释 |
| `app/www/js/play.js:2775-2780` | `toArrayBuffer(blob)` |
| `app/www/js/play.js:2781-2867` | prepare/失败重试/fallback |
| `app/www/js/play.js:2874` | `EJS_gameUrl = emuGameData || emuGameUrl` |
| `app/www/js/diag.js:20-32` | 诊断字段白名单 |
| `app/server/server.js:312-345` | gzip 响应头（`X-Retro-Rom-Size`） |
| `app/server/server.js:952-989` | ROM 路由 / immutable 缓存 |
| `app/www/emulatorjs/src/emulator.js:92-104` | `downloadFile` 对 ArrayBuffer 短路 |
| `app/www/emulatorjs/src/emulator.js:162-175` | `toData` |
| `app/www/emulatorjs/src/emulator.js:777-915` | `downloadRom`（HEAD/GET/`new Uint8Array(data)`） |

## 附录 B：日志字段换算与对照

- `at:1796733151336` → `2026-12-08T12:32:31.336Z`；`cache_read` 12:32:44.286Z → 记录约 12.95s 前写入。
- `at:1796733183484` → `2026-12-08T12:33:03.484Z`；`cache_read` 12:33:20.532Z → 记录约 17.05s 前写入。
- `usage:1057053` / `quota:10307921511` 与 `db_stats bytes:33554432` 不一致：说明 `estimate().usage` 未把 Blob backing file 计入（推断）；ArrayBuffer 化后应重新观察 `usage`。
- 09:33 日志 origin `:60124`；09:34 日志 origin `:60354`，后者 `db_stats keys:0`：不同端口 = 不同 origin = 不同 IDB。

## 附录 C：外部资料与不确定性声明

- 【外部资料】WebKit/Safari IndexedDB Blob 跨会话/进程失效、`NotFoundError: The object can not be found here`、`WebKitBlobResource:1`、stale Blob 类问题，以及“改存 ArrayBuffer”作为 workaround，来自公开 bug/社区资料的检索摘要；本次未能直接抓取原始 bug 页面（部分域名被网络策略拦截），因此不把它们当作一手证据。
- 【推断】“小切片走范围读取、全量读走 backing file 物化”是机制解释，不是本次日志直接观测。
- 【待真机验证】ArrayBuffer 在本项目 iOS WKWebView + FNOS 宿主下跨进程/页面重载是否稳定；Cache API/OPFS 的可用性；33MB 写入/读取的实际耗时与内存峰值。
- 本文所有“已验证”标签只对应 12:33/09:33/09:34 日志与当前源码行；未验证的外部资料均明确标注。

---

**结论：建议批准“ArrayBuffer + 元数据 + 旧记录按需迁移”方案，先做 Step 0 根因区分实验，再按 Step 1–6 实施；不要把全量读探针单独当主方案，也不要承诺解决 origin/port 变化。**
