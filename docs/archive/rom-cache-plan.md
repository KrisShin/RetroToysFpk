# RetroToys ROM 缓存方案（根因调研 + 实施计划）

> 状态：方案稿，**本次未修改任何源码**。调研基于仓库当前 `main`（6d3af25）。
> 目标场景：手机浏览器经飞牛中继访问，带宽约 2 Mbps，ROM 常见 8–16 MB。
> 目标：第二次打开同一游戏时，不再下载 ROM 本体（理想情况下连核心 `.data` 也不再下载）。

---

## 0. 结论速览

1. **直接根因**：`app/www/js/play.js:977` 硬编码 `window.EJS_disableDatabases = true;`。EmulatorJS 把
   ROM / BIOS / 核心三层 IndexedDB 存储全部替换成 `EJS_DUMMYSTORAGE`（`emulator.js:282-292`），
   所以每次「开始游戏」都会重新走网络：ROM 重下，**核心 `*-wasm.data`（mGBA/fceumm 约 1.1 MB）也每次重下**。
   服务端 `ETag + 304` 只能减少 HTTP 层的字节，不能消除 EJS 每次开局的重新取数流程。

2. **但不能只把这一行改成 `false`**：EmulatorJS 的 ROM 缓存键取自 URL 最后一段
   （`emulator.js:904` → `gameUrl.split("/").pop()`），当前 URL 是 `/api/games/<id>/rom`，
   **所有游戏的缓存键都是字符串 `"rom"`**；命中只比较 `content-length`。GBA ROM 按卡带容量常被补齐到
   8/16/32 MB，两个不同游戏大小完全相同的概率很高 → 会出现「打开 B 却载入 A 的 ROM」的串档。
   因此版本化缓存键是必选项，不是优化项。

3. **推荐路线 A**：`EJS_disableDatabases=false`（做成默认开启的本地开关）
   + ROM URL 版本化（`gameId + size + mtime`，与服务端 ETag 同一公式）
   + `EJS_CacheLimit` 收紧到 64 MB（限制**单文件**，不是总量）。
   只改 `play.js` 与 `server.js`，**不碰 `app/www/emulatorjs/` 下任何文件**，无需同步 src/min 两份实现。

4. **唯一前置验证**：飞牛中继是否原样保留 HEAD/GET 的 `Content-Length`。
   保留 → 路线 A 可用；不保留 → 退路线 C（Service Worker）或路线 B（前端自管缓存）。
   验证方法见 §6.0，是一次 2 分钟的浏览器控制台探针，不需要改代码。

---

## 1. 现状逐条核对

| # | 你的判断 | 核对结果 | 证据 |
|---|---|---|---|
| 1 | `play.js:977` 硬编码 `EJS_disableDatabases = true` | ✅ 正确 | `play.js:977`；全仓库仅此一处设置该全局变量，`loader.js:119` 透传 |
| 2 | 为真时 rom/bios/core 全为 `EJS_DUMMYSTORAGE`，为假时走 IndexedDB | ⚠️ 基本正确，一处需修正 | `emulator.js:282-292`。修正：`storage.bios` **初始化后从未被使用**（全仓无第二处引用）；BIOS 实际缓存进 `storage.rom`（`downloadGameFile`，`emulator.js:724-753`，带 `type:"bios"`）；核心走 `storage.core`（`emulator.js:603-633`） |
| 3 | 非 debug 时先 HEAD 拿 content-length，与缓存比对，相同则直接返回 | ✅ 正确 | `emulator.js:900-914`。补充：命中还要求 `storage.rom.get(name)` 返回真值；min 版 `emulator.min.js` 含同构字符串（`content-length"]===...headers["content-length"]&&"game"!==e`） |
| 4 | 下载成功 `storage.rom.put(...)`，`cacheLimit` 默认 1 GB，超过不缓存 | ⚠️ 正确但语义要修正 | `emulator.js:892-898`。`cacheLimit` 是**单文件大小上限**（`parseFloat(content-length) < limit`），**不是总容量上限**；EJS 没有全局 LRU/配额管理。另外：GET 若没拿到 `content-length`，`parseFloat(undefined)=NaN`，比较为假，**永远不会写入缓存** |
| 5 | Cache Manager 按钮在 `disableDatabases` 时隐藏；2336-2388 是可清理弹窗 | ✅ 正确，补充一点 | 隐藏：`emulator.js:1943-1947`；弹窗：`2336-2388`。补充：弹窗只枚举/清理 `storage.rom`，**`storage.core` 的缓存没有清理入口**；每项显示的是缓存键（如 `rom?v=...`）而非游戏名 |
| 6 | `storage.states` 无论如何都是 `EJS_STORAGE`，存档不受影响 | ✅ 正确（行号小偏差） | 实际在 `emulator.js:296`（不是 291）。补充：本应用里即时存档由 `play.js` 的 `EJS_onSaveState` / `EJS_onLoadState` / `EJS_onSaveSave` / `EJS_onLoadSave` 接管，走 NAS 接口，**根本不会落到 EJS 的 states 库**，所以开关对该应用存档零影响 |
| 7 | `/api/games/:id/rom` 有 ETag + `private, max-age=0, must-revalidate`，带 If-None-Match 返 304 | ✅ 正确 | `server.js:522-543`（ETag 533，Cache-Control 534，304 535-537）。补充：`HEAD` 会被路由当成 GET 匹配（`server.js:431`），`sendFile` 对 HEAD 也设置 `Content-Length`（`server.js:402-404`），所以直连时 HEAD 一定带长度 |
| 8 | `EJS_gameUrl` 只有 game id，无版本/hash | ✅ 正确 | `play.js:969`；`api()` 前缀来自 `<base href>`（`play.js:12-25`） |

### 1.1 根因链（实际发生的事）

```
打开 play.html
  → play.js:969  EJS_gameUrl = /<gw>/api/games/<id>/rom
  → play.js:977  EJS_disableDatabases = true
  → emulator.js:282-292  storage.rom/core/bios = EJS_DUMMYSTORAGE
  → 点「开始游戏」
  → downloadFiles() → downloadRom(): HEAD（有）→ storage.rom.get("rom") 恒为 undefined
  → 全量 GET ROM
  → downloadCore(): storage.core.get(...) 恒为 undefined → 全量 GET 核心 .data
```

即使浏览器 HTTP 缓存按服务端 ETag 返回 304（省掉字节），EJS 依然每次都走「HEAD → 取数 → 解压 → 写 MEMFS」，
核心也每次都重新取。所以症状在客户端表现为「每次都加载很久」，在网络层则取决于中继/浏览器缓存是否真的生效。

### 1.2 现有服务端缓存为什么可能没帮上忙（待实测确认）

服务端逻辑本身是对的，但字节是否被省掉取决于两件事：

- 飞牛中继是否原样转发 `If-None-Match` / `ETag` / `Cache-Control`；
- 手机浏览器的 HTTP 缓存是否愿意保留 8–16 MB 的 XHR 响应（部分移动端对大响应体的磁盘缓存很保守）。

这两个都是外部行为，**不是代码 bug**。也正因如此，把 ROM 落到 IndexedDB（应用自己可控）比依赖 HTTP 缓存更稳。

---

## 2. 六个问题逐条回答

### Q1. 把 `EJS_disableDatabases` 改成开关，是否最小改动就能生效？默认开还是关？副作用？

**不是「只改一行」就安全。** 需要同时满足两个条件：

1. `EJS_disableDatabases = false`（开启 EJS 的 IndexedDB 缓存）；
2. ROM URL 带**唯一且随内容变化**的版本参数，否则所有游戏共用一个键 `"rom"`（见 §1 第 2 条）。

**默认值建议：开启（缓存 ON）。** 理由：这个 fpk 的核心场景就是低带宽手机访问；关闭只会让每次开局多花
32–64 秒。给需要省存储/排障的用户一个本地关闭入口即可（见 Q5）。
注意 EmulatorJS 上游默认本身就是「开启数据库」，是 `play.js` 主动关掉的。

**开启后的副作用：**

| 副作用 | 说明 | 评价 |
|---|---|---|
| 核心 `.data` 也被缓存 | 每个「核心×线程×legacy」变体约 0.9–8.3 MB（`app/www/emulatorjs/cores/`，mGBA/fceumm 约 1 MB，fbneo 约 8.2 MB），通常只会用到其中 1–2 个变体 | ✅ 低带宽下是明显收益（每次省 1.1 MB ≈ 4.4 秒） |
| BIOS 也被缓存 | BIOS 走 `downloadGameFile` → `storage.rom`，单文件上限同样受 `cacheLimit` 约束 | ✅ 收益；占用通常几 MB |
| 菜单出现「缓存管理器」 | `emulator.js:1943-1947` 的隐藏条件解除 | 中性：多一个菜单项，但这是唯一现成的清理入口 |
| 存储占用增长 | 总量无上限（只有单文件上限），直到浏览器配额/驱逐；Cache Manager 只有「全部清除」+ 单项删除 | ⚠️ 需要用 `EJS_CacheLimit` 收紧单文件上限，并告知用户可清理 |
| 存档 | 不受影响。即时存档/SRAM 由 `play.js` 接管走 NAS；`storage.states` 本来就不受该开关控制；本地设置由 `EJS_disableLocalStorage=false` 单独控制 | ✅ 无影响 |
| 首页/详情接口 | 需要新增 `romVersion` 字段（否则无法安全地版本化） | 低风险，纯增量字段 |

### Q2. HEAD + content-length 的失效策略可靠吗？同大小替换会怎样？有没有更好的键？

**可靠性：有条件成立，不足以单独作为失效键。**

- 服务端确实在 HEAD 响应里给了 `Content-Length`（`server.js:402-404`），GET 也给。
- 但缓存命中完全依赖中继把这两个值原样带到浏览器；若中继改成分块/压缩/改写头，命中率会变成 0
  （此时 `content-length` 为 `null`，而缓存写入也会因 `NaN < limit` 被跳过 —— **静默失效**，不报错）。
- **ROM 被替换但大小不变**：旧逻辑会认为命中，直接返回**旧 ROM**，而且网络层完全看不出来（用户会一直玩旧内容）。
  这是「大小即版本」策略的硬伤。

**更好的失效键：`gameId + size + mtime`（即服务端 ETag 的同一公式），拼进 URL。**
理由：

- 与 `server.js:533` 的 ETag 公式一致，天然对齐；
- 文件替换/重命名/重新拷贝只要 mtime 或大小变了，键就变 → 必然重下，不依赖 content-length；
- 加上 `gameId` 是必须的：只拼 `size-mtime` 也不够，批量拷贝的 ROM 集经常「大小相同 + mtime 相同」；
- URL 变更后，EJS 的 HEAD 比对退化成「兜底确认」，不再是唯一正确性来源。

代价：重新拷贝但内容没变也会触发一次重下（mtime 变了）。可接受；如果以后觉得浪费，再在扫描时算内容 hash。

### Q3. 前端自管 IndexedDB/Cache API + blob URL，能否绕开限制？会不会破坏存档？

**能绕开，而且可控性最好。** 关键细节：

- `emulator.js:886-889`：非 http(s) 协议（blob:）走 `fetch(path)` 分支；`URL.revokeObjectURL` 在读取后调用。
  所以 blob URL 是「一次性」的，**下次打开必须重新 `createObjectURL`**（从我们自己的 IDB 里取 Blob 再建）。
- 若仍传字符串 blob URL，`downloadRom` 的 HEAD 分支会得到空 headers（`downloadFile` 对非 http 协议直接
  `cb({headers:{}})`），随后 `getBaseFileName(true)` 因为 `startsWith("blob:")` 而回落到 `gameName`
  （`emulator.js:648-660`），FS 文件从 `"rom"` 变成游戏名（无扩展名）。
- **更推荐传 `File` 对象**：`new File([blob], game.file, {type:"application/octet-stream"})`。
  `downloadFile` 的 `toData` 能直接吃 Blob/File；`downloadRom` 会在 `gotGameData` 前把
  `config.gameUrl` 替换成 `file.name`（`emulator.js:886-887`），于是 **FS 文件名保留真实扩展名**，
  比现在的 `"rom"` 更接近核心期望。且 `saveInBrowserSupported()` / `getBaseFileName()` /
  `getLocalStorageKey()` 都先判断 `gameName` 是字符串，不会踩到 `.startsWith` 的类型问题
  （`emulator.js:650,664,4144-4159`）。
- **存档连续性不受影响**：即时存档/SRAM 全部由 `play.js` 的 EJS 事件钩子发往 NAS；
  EJS 的 states 库与 localStorage 键都以 `EJS_gameName` 为主，不受 URL 形态影响。

代价（也是没有直接推荐它的原因）：

- 第一次播放的缓存填充要自己处理。两种做法：
  - 自己先下载（可控进度，但要改开场 UX，把 EJS 的「开始游戏」延后）；
  - 让 EJS 照常下载，`EJS_onGameStart` 后从 MEMFS 读回（零额外流量，但只适合**单文件 ROM**；
    `.zip` 多文件 / cue+bin 需要额外处理，否则跳过缓存）。
- 多一份内存峰值（Blob → Uint8Array → MEMFS，16 MB × 3）。
- 要自己实现 LRU/配额和清理 UI（约 100+ 行，移动端调试成本高）。
- 如果为了顺带缓存核心而保留 `disableDatabases=false`，Cache Manager 会出现在菜单里却基本是空的，需要解释。

### Q4. Service Worker 拦截 ROM 请求，在飞牛网关路径下可行吗？

**可行，但只建议作为路线 A 验证失败后的兜底，不建议首发。**

- 前提：Service Worker 只在**安全上下文**可用。经飞牛中继是 HTTPS → 可用；`http://局域网IP:端口` → 不可用，
  必须优雅降级回现状。
- 作用域：`play.html` 在 `/<gw>/` 下，注册 `/<gw>/sw.js` 默认作用域就是 `/<gw>/`，能覆盖
  `/<gw>/api/games/...`。网关前缀剥离发生在服务端，浏览器看到的完整路径对 SW 匹配是透明的。
- 同源/COEP：同源请求没问题；应用在网关模式下发 COOP/COEP，SW 返回同源响应需要保持
  `Cross-Origin-Resource-Policy: same-origin`。
- 更新失效：页面从 `/api/games/:id` 拿到 `romVersion` 拼进 URL（同 Q2），SW 用「URL 作 cache key +
  cache-first」，版本一变自然是未命中；旧版本在 activate 或收到 message 时清理。
- 主要风险：
  - 只能缓存 HTTPS 场景，局域网直连回退后两套行为；
  - SW 出错会影响整个应用（必须只拦截 `/api/games/*/rom`，其余 `return fetch(...)`）；
  - 手机端没有顺手可用的 DevTools，排障成本高；
  - Feiniu 桌面若把应用放进 iframe/沙箱，SW 注册行为需要实测；
  - 缓存响应会绕过网关注入的身份头（ROM 是共享静态内容，当前无按游戏 ACL，风险可接受，
    但将来若加权限需要处理）；
  - 首次注册/更新有生命周期坑（`skipWaiting` / `clients.claim` / 旧 cache 清理）。

### Q5. 开关放哪里最合适？

**结论：做成「全局设置」，不进播放页顶栏，不做每游戏开关。**

理由：缓存是浏览器级策略，不是单局策略；顶栏已经有 存/读/布局/全屏 4 个按钮 + 核心选择，
`play.css:192-213` 在窄屏还会隐藏核心选择，再加第 5 个按钮会明显挤压标题。

分阶段建议：

- **v1（推荐）**：默认开启，**不加任何新按钮**。清理走 EmulatorJS 原生「缓存管理器」（开启后自动出现）。
- **v1.5（如果用户确实需要关）**：在首页顶栏加一个「设置」入口（或复用侧栏 `#userbox` 下方），
  弹窗里放「缓存游戏文件（省流量）」开关 + 占用估算 + 清理。存储可用
  `localStorage["retrotoys.romCache"]`；若希望跨设备同步，服务端已有 `/api/settings` 脚手架
  （`GET /api/settings` 在 `server.js:675`，`POST` 在 `681`，`SETTINGS_DEFAULTS` 在 `640`），
  加一个 `romCache: true` 字段即可。
- **不建议**：放进 EmulatorJS 汉堡菜单。菜单只有游戏开始后才存在，玩家在那儿切换只能「下次打开生效」，
  语义别扭；如果一定要放，复用 `play.js:648-690` 的 `injectMenuPadButton` / `armMenuPadButton` 机制，文案必须写明「下次进入生效」。

### Q6. 需要「已缓存」状态和手动清理入口吗？

- **清理：v1 直接用原生 Cache Manager，不重复造。** 它能列出 `storage.rom` 里的每一项、显示大小、
  单项删除和「全部清除」（`emulator.js:2336-2388`）。
- **但它有两个不足**：
  1. 显示的是缓存键（`rom?v=...`），不是游戏名；
  2. 只覆盖 `storage.rom`，核心 `.data` 所在的 `EmulatorJS-core` 库**没有 UI**（通常每个核心 1–8 MB，
     数量等于用过的核心/变体数，可接受，但需要知道）。
- **「已缓存」徽标：v1 不做。** 首页卡片加徽标需要 `app.js` 直接读 EJS 的 IndexedDB（`EmulatorJS-roms`），
  与 EJS 实现耦合，收益有限。真要做，放在「设置」弹窗里显示「已用 X MB」即可，不做逐卡状态。
- 若希望 Cache Manager 里的名字可读，可选地把 ROM URL 改成 `/api/games/:id/rom/<文件名>?v=...`
  （多一个服务端路由别名），缓存键会变成 `文件名?v=...`；代价是 FS 文件名也会跟着变（更正确，但要回归测试）。

---

## 3. 路线对比

| 维度 | **A. 开启 EJS IndexedDB 缓存 + 版本化 URL（推荐）** | **B. 前端自管缓存（IDB/Cache API → File/blob）** | **C. Service Worker 拦截** | **D. 仅服务端 Cache-Control + 版本化 URL（补充）** |
|---|---|---|---|---|
| 改动量 | 小：`play.js` 约 6–10 行 + `server.js` 约 4–8 行（候选 2 处） | 中：`play.js` 约 100–150 行（缓存读写、LRU、首次填充、UI） | 中：新增 `sw.js` 约 120 行 + 注册/消息/清理逻辑 | 极小：`server.js` 2–5 行（+ 同样需要版本化 URL） |
| 是否动 emulatorjs | ❌ 不动（只改配置） | ❌ 不动 | ❌ 不动 | ❌ 不动 |
| 可靠性 | 中高：依赖中继保留 `Content-Length` 且浏览器 IDB 可用；版本键解决陈旧/串档 | 高：命中路径不依赖任何网络头；完全自控 | 高（HTTPS 下）：直接截获响应体；但排障难 | 中低：完全依赖浏览器 HTTP 缓存对大响应体的保留策略；不可见、不可控 |
| 首次播放体验 | 不变（EJS 原生进度条） | 需自己接管下载（或从 MEMFS 回读） | 不变 | 不变 |
| 副作用 | 核心/BIOS 一并缓存；Cache Manager 出现；IDB 占用增长 | 多一份内存峰值；需自建清理 UI；`.zip`/多文件 ROM 难处理 | 影响全局 fetch；SW 生命周期/更新风险；HTTP 场景不可用 | 无 UI、无可见状态；缓存被浏览器任意驱逐 |
| 容量管理 | 弱：只有**单文件**上限（建议 64 MB），总量靠浏览器配额 + 手动「全部清除」 | 强：可做 LRU / 总量上限 / 按游戏删除 | 强：Cache API 可按前缀/版本清理 | 无：浏览器全权管理 |
| 存档影响 | 无（NAS 存档 + `storage.states` 均不受影响） | 无（键仍以 `EJS_gameName` 为主） | 无 | 无 |
| 跨游戏串档风险 | 版本化后无；**不版本化则严重** | 无（键自控） | 版本化后无 | 版本化 URL 后无（但旧 URL 条目会滞留） |
| 适用结论 | ✅ 首发 | 备选 / 后续增强 | A 失败时的兜底 | 只作为 A 的叠加项 |

### 3.1 各路线简述

**A. EJS 缓存（推荐）**
把 `EJS_disableDatabases` 变成开关并默认开启，同时把 `EJS_gameUrl` 改成
`/api/games/<id>/rom?v=<gameId>-<size-hex>-<mtime-hex>`。EJS 用这个 URL 作为缓存键，
天然做到「一游戏一版本一条目」。`EJS_CacheLimit` 设为 64 MB，避免把 300–700 MB 的 PS1 镜像也塞进手机存储。
优点是与 EJS 原生进度条、Cache Manager 完全兼容，改动最小；缺点是语义上仍信任 `Content-Length`。

**B. 前端自管**
`play.js` 自己维护 `RetroToys-rom-cache`：键 `${gameId}@${romVersion}`，值 `{blob, size, savedAt}`。
命中时 `new File([blob], game.file)` 赋给 `EJS_gameUrl`，EJS 完全不走网络（连 HEAD 都省了）。
首次填充建议「让 EJS 正常下载，`EJS_onGameStart` 后从 MEMFS 读回」，零额外流量；`.zip`/多文件系统跳过。
可顺带保留 `EJS_disableDatabases=false` 以缓存核心（传 File 时 EJS 不会重复缓存 ROM：headers 为空 →
`NaN < limit` → 不写）。
优点是彻底、可控；缺点是要自己写缓存/清理/首次填充，移动端测试面大。

**C. Service Worker**
只拦截 `/<gw>/api/games/*/rom`，cache-first；页面用版本化 URL，版本变化自然 miss；activate 时清旧 cache。
它能绕开「中继改写头」和「EJS 的 content-length 比对」，并且能对 HEAD 请求直接返回缓存里的
`Content-Length`。但需要 HTTPS，且 SW 的调试/生命周期成本最高，适合作为 A 验证失败后的 Plan B。

**D. 服务端头**
在 ROM 路由里，当 `v` 参数等于当前 `size-mtime` 时返回
`Cache-Control: private, max-age=31536000, immutable`，否则维持现在的 `must-revalidate`。
这让浏览器 HTTP 缓存可以零请求命中。它不改客户端，但看不到、清不掉、可能被驱逐，
**只能作为 A 的叠加保险**，不建议单独实施（尤其不能在没有版本化 URL 时使用 `immutable`）。

---

## 4. 推荐方案 A 的具体改动点（本次不落地）

### 4.1 服务端：给详情接口补 `romVersion`（必做）

文件：`app/server/server.js`，函数/路由：`route("GET", "/api/games/:id", ...)`（509–520 行）。

在 `const game = getGame(params.id)` 之后，对 ROM 做一次实时 `stat`（不要用扫描时缓存的 `game.mtime`，
否则 ROM 被替换但没点「扫描」时版本不会变）：

```js
// 示意，本次不写入
const abs = romPathOf(game);
const st = abs ? await fsp.stat(abs).catch(() => null) : null;
const romVersion = st
  ? `${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}` // 与 533 行 ETag 同一公式
  : "";
```

响应里加 `game: { ...publicGame(game), romVersion }`。
`romVersion` 不含敏感信息；纯增量字段，旧前端不受影响。

> 为什么不复用 `publicGame`（241–254）里已有的 `size`：列表接口的 `size` 来自扫描快照，且没有 mtime，
> 无法覆盖「同大小替换」；详情页多做一次 `stat` 成本可忽略。

### 4.2 服务端（可选，叠加 D）：版本匹配时给 immutable

文件：`app/server/server.js`，`route("GET", "/api/games/:id/rom", ...)`（522–543 行）。

- 解析 query 里的 `v`（当前 handler 只接收 `params`，需要从 `req.url` 用
  `new URL(req.url, "http://localhost").searchParams` 取；`handle()` 的网关前缀剥离只动 pathname，
  query 会保留）。
- 该路由已经算出 `stat`，期望值就是 ETag 去掉引号的部分：`const expected = etag.slice(1, -1)`。
- 若 `v === expected`，`cacheControl` 用
  `"private, max-age=31536000, immutable"`；否则维持 `"private, max-age=0, must-revalidate"`。
- ETag/304 分支保持不变。

这样即使 EJS 的 IDB 缓存因配额/驱逐失效，浏览器 HTTP 缓存也能在第二轮兜底。

### 4.3 前端：URL 版本化 + 开关

文件：`app/www/js/play.js`。

1. 新增一个小工具（放在 `boot()` 之前即可）：

```js
// 示意
function romCacheEnabled() {
  try { return localStorage.getItem("retrotoys.romCache") !== "off"; } catch { return true; }
}
```

2. `boot()` 里 `const detail = await fetchJSON(...)`（940 行）之后：

```js
// 示意
const wantRomCache = romCacheEnabled();
const ver = detail.game && detail.game.romVersion;
const canCache = wantRomCache && !!ver; // 服务端没升级时强制关闭，避免共用 "rom" 键
```

3. `play.js:969` 改为：

```js
// 示意
const romUrl = api(`/api/games/${gameId}/rom`) + (ver ? `?v=${gameId}-${ver}` : "");
window.EJS_gameUrl = romUrl;
```

> 键必须带 `gameId`：批量拷贝的 ROM 常出现「大小 + mtime 完全相同」，只拼版本仍会串档。

4. `play.js:977`（原硬编码）改为：

```js
// 示意
window.EJS_disableDatabases = !canCache;
window.EJS_CacheLimit = canCache ? 64 * 1024 * 1024 : 0;
```

`EJS_CacheLimit` 由 `loader.js:101` 透传，必须在追加 `emulatorjs/loader.js`（1016–1019 行）之前赋值——
`boot()` 里的位置正好满足。

> `canCache === false` 时也保留版本化 URL：无害，且能让浏览器 HTTP 缓存随版本失效。
> 若 `ver` 为空（旧服务端），自动退回现状，绝不启用共享键缓存。

### 4.4 默认值与开关存储

- 功能开关语义：`retrotoys.romCache`，默认 **"on"**（不写 localStorage 也视为开启）。
- 关闭方式：设为 `"off"` 后重载播放页 → `EJS_disableDatabases=true`，Cache Manager 隐藏，行为与今天一致。
- 跨设备同步（可选）：在 `server.js` 的 `SETTINGS_DEFAULTS`（640）与 `sanitizeSettings`（652）加
  `romCache: true`，前端启动时 GET `/api/settings`。v1 不必做。
- 不改 `manifest` 版本号。

### 4.5 UI 落地

- v1：**零新 UI**。默认开启；清理走 EJS 菜单里的「缓存管理器」（开启后自动出现）。
- v1.5（按需）：首页顶栏右侧「设置」入口 → 弹窗（缓存开关 / 已用空间 / 清除）。
  不要在播放页顶栏加按钮，也不要放到 `EmulatorJS` 汉堡菜单里影响操作语义。

### 4.6 改动清单（文件:行号）

| 文件 | 位置 | 改动 |
|---|---|---|
| `app/server/server.js` | `route("GET", "/api/games/:id")`，509–520 | 实时 stat ROM，返回 `romVersion` |
| `app/server/server.js`（可选） | `route("GET", "/api/games/:id/rom")`，522–543 | query `v` 匹配时 `immutable` |
| `app/www/js/play.js` | `boot()` 940 行后 | 读开关、读 `romVersion`、算 `canCache` |
| `app/www/js/play.js` | 969 | URL 拼 `?v=<id>-<ver>` |
| `app/www/js/play.js` | 977 附近 | `disableDatabases = !canCache`；`EJS_CacheLimit = 64MB` |
| `app/www/js/play.js` | 文件顶部工具区 | `romCacheEnabled()` |
| `app/www/js/play.js`（可选 v1.5） | 首页/设置 | 开关与清理入口 |

**不修改**：`app/www/emulatorjs/**`、`manifest`、`app/www/js/app.js`（v1）。

---

## 5. 风险清单

| 严重度 | 风险 | 触发条件 | 缓解 |
|---|---|---|---|
| 🔴 高 | 跨游戏串档（A 的旧键 `"rom"`） | 只翻开关、不做版本化 URL；两个 ROM 大小相同 | 版本化键必须与开关同批上线；`gameId` 必须在键里；上线前做「同为 8 MB 的两游戏」回归 |
| 🔴 高 | 缓存陈旧（同大小替换） | 只用 content-length 失效 | 用 `size+mtime` 版本键；版本变了 URL 必变 |
| 🟠 中 | 中继不保留 `Content-Length` → 缓存永远不命中/永远不写入 | 代理改写头、分块、压缩 | §6.0 探针先行；失败则走 C/B |
| 🟠 中 | 浏览器配额不足导致静默不缓存 | 缓存了很多 ROM / 网关同源下其他应用也占存储 | 单文件 64 MB；提示可清理；必要时降级 B（可 LRU） |
| 🟠 中 | 移动端存储被驱逐（iOS ITP 7 天不用清 storage；低存储清理） | 用户隔很久再玩 | 属浏览器行为，所有客户端方案同受影响；在文档/提示里说明「缓存可能被系统清理」 |
| 🟠 中 | 共享同源：缓存跨用户/跨飞牛应用共享 | 同一浏览器同一网关源 | 当前 ROM 无按游戏 ACL，无泄露；将来加 ACL 需在登出/切用户时清缓存 |
| 🟡 低 | Cache Manager 只清 ROM，不清核心 | 用户以为「全部清除」= 全清 | 文档说明；必要时后续加核心清理或直接 `indexedDB.deleteDatabase("EmulatorJS-core")` |
| 🟡 低 | mtime 变化导致重复下载一次 | 重新拷贝 ROM | 可接受；如频繁再考虑内容 hash |
| 🟡 低 | `v` 参数进入 URL 后 FS 文件名仍是 `"rom"` | 版本参数在 query，`getBaseFileName` 会剥掉 query | 行为与现状一致，无回归 |
| 🟡 低 | PS1 等超大 ROM 占用存储 | 用户玩 300–700 MB 镜像 | 64 MB 单文件上限直接排除 |
| 🟡 低 | 旧版本缓存条目滞留 | 同一游戏更新多次 | Cache Manager「全部清除」；后续可按前缀清理 |

---

## 6. 验收方法

### 6.0 前置探针（2 分钟，确认中继行为；本会话不执行）

在**经飞牛中继打开的播放页**控制台执行（URL 取自当前页面）：

```js
const u = window.EJS_gameUrl;
const h = await fetch(u, { method: "HEAD" });
const g = await fetch(u);
const g2 = await fetch(u, { headers: { "If-None-Match": g.headers.get("etag") } });
console.log({
  headStatus: h.status,
  headCL: h.headers.get("content-length"),
  getStatus: g.status,
  getCL: g.headers.get("content-length"),
  etag: g.headers.get("etag"),
  cc: g.headers.get("cache-control"),
  revalidateStatus: g2.status, // 期望 304
});
```

判读：

| 结果 | 含义 | 决策 |
|---|---|---|
| `headCL` 与 `getCL` 都存在且相等 | 中继保留长度 | ✅ 路线 A 可用 |
| `headCL` 为 `null` | 缓存永远不命中/不写入 | ❌ A 不可行 → C（或 B） |
| `headCL` ≠ `getCL` | 可能被压缩/改写 | ❌ A 不可行 → C |
| `revalidateStatus === 304` | ETag 正常 | D 可叠加 |
| `revalidateStatus === 200` | 需再确认：Chrome 可能把 304 折叠成缓存的 200 返回给 `fetch`，应以 DevTools Network 面板里该请求的真实状态码 / `from disk cache` 标记为准 | A 仍可用；若 Network 里确实是 200 则 D 无效 |

> 注意：若浏览器已有该 URL 的 HTTP 缓存，`fetch(u)` 可能直接返回缓存副本（`from disk cache`），
> 此时看不到真实网络响应；先在 DevTools 勾选「Disable cache」或换一个带随机 query 的 URL 再测。

> 顺带说明：当前应用能正常开局，说明 HEAD 本身在中继下可用（若 HEAD 返回 4xx/5xx，EJS 会在
> `res.headers` 上抛异常而卡住），所以探针只需关注「长度/ETag 是否保留」。

### 6.1 功能验收（改动后执行）

1. **第二次不下载（核心指标）**
   - 清空站点数据 → 打开游戏 A → 等待进入游戏；
   - 返回首页（或刷新）→ 再次打开 A → 点「开始游戏」；
   - DevTools Network 过滤 `rom`：第二次应只出现 1 个很小的 HEAD（EJS 的 HEAD 不带条件头，
     所以是 200 + `Content-Length`，不是 304），**没有大体积 GET**；
   - Application → IndexedDB → `EmulatorJS-roms` 应存在键 `rom?v=<gameId>-<ver>`，大小为 ROM 字节数。
   - 手机端无 DevTools 时用秒表：2 Mbps 下 16 MB ≈ 64 秒；第二次应 < 3 秒进入核心启动画面。
2. **核心也被缓存**：第二次开局 Network 中 `cores/mgba-wasm.data`（或对应变体）不应再出现 GET。
3. **跨游戏不串档**：准备两个同为 8 MB 的不同 ROM，先玩 A 再玩 B；B 必须加载 B 的内容
   （可用画面/标题验证），且 IndexedDB 中出现两个不同 `?v=` 键。
4. **同大小替换**：用不同内容、相同字节数的 ROM 覆盖 A，并保持或改变 mtime；
   直接重新打开播放页即可（详情接口实时 `stat`，无需重新扫描）→ 必须重新下载并运行新内容。
5. **开关关闭**：`localStorage.setItem("retrotoys.romCache","off")` → 重载播放页 →
   Cache Manager 隐藏，Network 每次都有完整 GET，IndexedDB 不新增条目。
6. **手动清理**：EJS 菜单 →「缓存管理器」→ 删除单项/全部清除 → 再次开局必须重新下载。
7. **存档回归**：缓存开启状态下，即时存档/读档、游戏内 SRAM 存/读、换设备读档都必须正常
   （预期不受影响，因为走 NAS 接口）。
8. **设置回归**：画面比例/手柄布局/跳帧等 localStorage 设置保持不变。
9. **配额兜底**：用 `navigator.storage.estimate()` 观察占用；接近配额时游戏仍能正常开局（只是不缓存），
   不能出现卡死或报错。

### 6.2 回归范围

- 直连 `http://局域网IP:端口`（无中继）与飞牛网关 HTTPS 两种入口；
- 桌面 Chrome/Safari 与手机 Safari/Chrome；
- mGBA（普通 + thread 变体）、fceumm、snes9x 各开一局；
- `.zip` 打包 ROM 与未压缩 ROM 各一局（验证 FS 文件名与启动不受影响）。

---

## 7. 本次明确不做的事

- 不修改 `app/www/emulatorjs/src/**` 与 `emulator.min.js`（路线 A 不需要；若将来要改，两份必须同步）。
- 不修改 `play.js` / `server.js` / `app.js`（本文只做方案）。
- 不引入 Service Worker、不改服务端存储结构、不改 `manifest` 版本号。
- 不做每游戏缓存开关、不做逐卡「已缓存」徽标。
- 不在本会话启动服务、跑探针或打包。

---

## 附录 A. 关键代码位置索引

| 位置 | 作用 |
|---|---|
| `app/www/js/play.js:12-25` | `api()` 网关前缀 |
| `app/www/js/play.js:935-940` | `boot()` 及其拉取 `/api/games/:id` |
| `app/www/js/play.js:969` | `EJS_gameUrl`（待版本化） |
| `app/www/js/play.js:977-978` | `EJS_disableDatabases` / `EJS_disableLocalStorage` |
| `app/www/js/play.js:1016-1019` | 追加 `emulatorjs/loader.js`（配置必须先赋值） |
| `app/www/js/play.js:648-690` | 往 EJS 汉堡菜单注入自定义按钮的现成机制 |
| `app/www/emulatorjs/loader.js:101,119-120` | `EJS_CacheLimit` / `EJS_disableDatabases` 透传 |
| `app/www/emulatorjs/src/emulator.js:282-296` | 存储初始化；`states` 永远真实 |
| `app/www/emulatorjs/src/emulator.js:603-633` | 核心缓存读/写 |
| `app/www/emulatorjs/src/emulator.js:648-665` | `getBaseFileName` / `saveInBrowserSupported` |
| `app/www/emulatorjs/src/emulator.js:724-753` | BIOS/patch/parent 缓存（写入 `storage.rom`） |
| `app/www/emulatorjs/src/emulator.js:886-898` | blob/File 处理 + ROM 缓存写入 |
| `app/www/emulatorjs/src/emulator.js:900-914` | ROM HEAD + content-length 命中判断 |
| `app/www/emulatorjs/src/emulator.js:1943-1947` | Cache Manager 按钮隐藏条件 |
| `app/www/emulatorjs/src/emulator.js:2336-2388` | Cache Manager 弹窗（只清 ROM 库） |
| `app/www/emulatorjs/src/emulator.js:4144-4159` | localStorage 键（优先 `gameName`） |
| `app/www/emulatorjs/src/storage.js:1-103` | `EJS_STORAGE`（IndexedDB） |
| `app/www/emulatorjs/src/storage.js:105-125` | `EJS_DUMMYSTORAGE`（空实现） |
| `app/server/server.js:241-254` | `publicGame`（无 mtime） |
| `app/server/server.js:431` | HEAD 匹配 GET 路由 |
| `app/server/server.js:402-404` | HEAD 也设置 `Content-Length` |
| `app/server/server.js:509-520` | 游戏详情路由（加 `romVersion`） |
| `app/server/server.js:522-543` | ROM 路由（ETag/304） |
| `app/server/server.js:453` | `romPathOf()`（详情路由算版本时复用） |

## 附录 B. src 与 min 的关系

- 运行时加载的是 `emulatorjs/loader.js` → `emulator.min.js`（`loader.js:72-80`，非 debug 分支）；
  `src/*.js` 只在 `EJS_DEBUG_XX=true` 时加载。
- 已确认 `emulator.min.js` 包含与 `src` 同构的缓存逻辑（`content-length` 比对、`storage.rom.put(...split("/").pop())`）。
- 本方案 A **只改配置（`window.EJS_*`）**，不触碰这两份实现，因此没有「改了一份忘改另一份」的问题。
