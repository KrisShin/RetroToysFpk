# RetroToys ROM 本地持久化方案（大肥鱼 / lead 版）

> 状态：方案稿，**未修改任何源码、未打包**。
> 日期：2026-12-08（Asia/Shanghai）。仓库 HEAD `92ec605`（1.1.3-2）。
> 对应需求：老大 2026-12-08 09:45 提出（见 §0）。
> 说明：本文只说**我的**判断；已另发交接文档给 Claude 出独立方案，最终以老大拍板为准。

---

## 0. 需求原话（逐字）

> 我发现rom缓存到本地很不稳定   就是隔一段时间之后缓存会丢失  我在想是否能走飞牛下载到本地   而不是缓存到飞牛的内置浏览器中  反正游戏Rom都是很老的游戏  并不会更新 所以只要一个开关让用户同意存到本地之后就走本地  不然隔一段时间就会需要重新下载rom  而走中继的话只有2M带宽  32MB的游戏rom还是需要挺久才能下载好  所以我们要尽量优化体验你看看这个能做吗

拆成四条：

1. **痛点 A**：ROM 缓存隔一段时间就丢，隔一阵又要重下。
2. **痛点 B**：走飞牛中继只有约 2 Mbps，32 MB 的 ROM 要下挺久。
3. **用户诉求**：一个开关，用户同意后把 ROM「存到本地」，之后走本地，不再重下。
4. **前提假设**：游戏 ROM 都是老游戏、不会更新（可据此简化缓存失效策略）。

---

## 1. 先纠正一个措辞：现在的缓存不是「浏览器缓存」

`app/www/js/play.js:545-549` 的 ROM 缓存是 **play.js 自己管理的 IndexedDB Blob**，不是浏览器 HTTP 缓存：

```
ROM_CACHE_DB    = "retrotoys-roms"
ROM_CACHE_STORE = "roms"
ROM_CACHE_MAX_FILE  = 64 MB    // 单文件上限，排除 PS1 大镜像
ROM_CACHE_MAX_TOTAL = 512 MB   // 总量上限
ROM_CACHE_MAX_ENTRIES = 24     // 条数上限
```

- 缓存键 `romCacheKey(id, version) = \`${id}@${version}\``（`play.js:601`）。
- `version` 来自 `/api/games/:id` 返回的 `romVersion`，公式 = `size.toString(16) + "-" + Math.floor(mtimeMs).toString(16)`（`app/server/server.js:619-637`），与 ROM 路由 ETag 同款。
- 命中就 `URL.createObjectURL(blob)` 喂给 EJS（`play.js:2720-2740`），EJS 不发任何 ROM 请求；未命中就 `fetchRomBlob()` 流式下载并写入（`play.js:698-748`）。
- 全仓**没有** `navigator.storage.persist()` / `estimate()` / Service Worker / manifest。

结论：所以「浏览器清缓存」不是主要嫌疑，问题在下面三条。

---

## 2. 「隔一段时间就丢」的三个候选原因（按可能性排序）

### 2.1 缓存键带 mtime —— 嫌疑最大（且是我们自己代码的设计缺陷）

缓存键 = `gameId@size-mtime`。只要 NAS 上 ROM 文件的 **mtime 变了**，缓存键就变，旧缓存永远不再命中；而 `romCachePrune()`（`play.js:621-655`）会**主动删掉同一游戏的所有旧版本键**。

谁能改 mtime：备份软件、同步盘、fnOS 媒体索引、chmod/touch、一次 `cp -a` 写错、迁移目录。老大这批 ROM 是从别的机器拷进来的，任何后台任务「摸」过文件，缓存就会静默全废——**没有任何报错**，表现为「隔一段时间又重下」。

### 2.2 没有申请持久化存储

没有 `navigator.storage.persist()`，IndexedDB 属于 best-effort。手机空间紧张或系统清理时会被直接驱逐。这正好符合「隔一段时间」。

补充证据（外部）：
- MDN：授予 persist 的源会被 LRU 驱逐跳过；数据只在用户主动清除时才删。
- WebKit 官方博客《Updates to Storage Policy》(2023-08-10)：Safari 17 / iOS 17 起，独立浏览器 App 单源配额约 60% 磁盘、**其他嵌入 WebView 的 App 约 15%**；`persist()` 是启发式授予（是否加到主屏等），**普通 WebView 里的 iframe 很可能被拒**。
- Safari ITP：7 天无用户交互会清掉脚本创建的存储（服务器 set 的 cookie 豁免）。
- Android WebView：`persist()` API 存在（55+），但据 [Chromium 讨论](https://groups.google.com/a/chromium.org/g/chromium-discuss/c/AWMgYFJd_gJs) 有些 WebView 需要宿主 App 配合才会真正授予。

### 2.3 容量 / 条数淘汰

24 条 × 32MB = 768MB，但总量上限只有 512MB —— 玩过十几个大游戏就会触发 `romCachePrune` 按 `at` 升序淘汰最早的。这是设计行为，但体感上就是「缓存没了」。

---

## 3. 「走飞牛下载到手机本地、之后一直读本地」能不能做

**部分能做，但和字面理解不一样。** 关键事实：

### 3.1 好消息：EJS 原生支持直接吃 File / Blob

- `app/www/emulatorjs/src/emulator.js:162` 的 `toData()` 接受 `ArrayBuffer | Uint8Array | Blob`。
- `:702`、`:888` 都有 `assetUrl instanceof File` 分支；`:4150` 的 `getLocalStorageKey()` 也识别 `gameUrl instanceof File`。
- `play.js` 现在传的就是 `blob:` URL，等价于走这条路。

所以「让用户选一个本机 ROM 文件直接开玩」技术上零障碍。

### 3.2 现况：安卓 WebView 能否持久保存文件句柄，取决于版本（结论已更正）

File System Access API（`showSaveFilePicker` / `showDirectoryPicker`）—— **2026-12-08 复核后更正**：
- [Chrome 官方博客](https://developer.chrome.com/blog/new-in-chrome-132)（2025-01-14）：**Chrome 132 起 File System Access API 在 Android 和 WebView 可用**；[Chrome Q1 2025 博客](https://developer.chrome.com/blog/new-in-chrome-video-q1-2025)、[Cordova issue #1776](https://github.com/apache/cordova-android/issues/1776) 亦称 WebView 132+ 支持 `showOpenFilePicker`/`showSaveFilePicker`/`showDirectoryPicker`。我最初写的「全不支持」是错的，已更正。
- 但 [caniuse native-filesystem-api](https://caniuse.com/native-filesystem-api) 仍把 Chrome for Android 标为 **not supported（含 157）**，两者口径不一致（可能是分方法统计或权限模型限制）。Safari iOS / Firefox Android / Samsung Internet 全不支持这一点无争议。
- 且这些 API 都要求：安全上下文 + 用户手势 + 文件句柄授权；重启后权限常变回 `prompt`，需要用户再确认一次。飞牛内置浏览器的实际 WebView 版本未知。

推论修正：在 WebView 132+ 的设备上，**有可能**做到「用户选一次位置、之后读同一个文件」，但不能静默、不能跨所有设备保证；在旧 WebView 上仍只能靠 `<input type="file">` 每次重选。因此这条路只能做实验性兜底，不能当默认方案。真机第一件事：`typeof showSaveFilePicker` + UA/WebView 版本。

**能在安卓上接近「永不重下」的方向有两条：让浏览器存储变可靠（IDB/persist），或在 WebView 132+ 上用 FSA 文件句柄；两者都不能跨所有设备无条件保证。**

（P2 兜底除外：给一个「下载 ROM 到本机」按钮用 `Content-Disposition: attachment`，让用户自己归档；但那是手动档，不解决主诉求。）

---

## 4. 我的建议方案（按性价比排序）

| 优先级 | 动作 | 效果 | 风险 |
|---|---|---|---|
| P0 | 缓存键去掉 mtime，改成 `gameId@size`（或纯 `gameId` + size 判失效） | 后台摸文件不再导致失效，直击「隔一段就丢」 | 极低。ROM 永不更新正是老大给的前提 |
| P0 | 启动时申请 `navigator.storage.persist()`，UI 显示「已持久化 / 可能被清理」 | 挡住系统驱逐 | 低。WebView 是否授予需真机验证 |
| P1 | 缓存状态面板：哪些游戏已缓存、占多少、写入时间 | 下次再丢能自己看到是哪一步失效 | 无 |
| P1 | 服务端对 ROM 响应做 gzip（带磁盘缓存），前端 `DecompressionStream('gzip')` 解开再喂 Blob | 2Mbps 下首次下载砍一半以上 | 中低，需改 `sendFile` 的 ETag/Content-Length |
| P2 | 「下载到本机」按钮 + 游玩页「从本机选择 ROM」 | 极端场景兜底 / 归档 | 低，但每次要手动点一次 |

### 4.1 gzip 实测数据（GBA 备份库 `.retrotoys-preuninstall-backup/roms/roms`）

样本 280 个 >500KB：原始 3189 MB → gzip -6 后 1472 MB，**平均降到 46%**。2Mbps 下总时长 13378s → 6176s。

| 文件 | 原始 | gzip -6 | 比例 |
|---|---|---|---|
| 三国志.gba | 8 MB | 3,119,080 | 39% |
| CT特种部队3-生化恐怖.gba | 8 MB | 3,813,420 | 45% |
| GTA.gba | 32 MB | 7,382,676 | 23% |
| 007末日危机.gba | 32 MB | 18,683,787 | 55% |
| 乐高星球大战.gba | 16 MB | 12,841,199 | 80% |

- 32MB 那个：2Mbps 下 2 分 08 秒 → 约 30 秒。
- gzip -6 压缩 32MB 耗时 1.73s；-9 要 10.42s 且收益仅 2%，所以用 -6。
- 核心 `.data` 不可压：`fbneo-wasm.data` 8,273,551 → 8,274,850（100%），所以只压 ROM。

### 4.2 gzip 实现要注意（别踩 EJS 的坑）

- EJS 的 `compression.js:6-14` 只按 magic 识别 zip / 7z / rar，**不认 gzip**。所以必须由我们前端 `DecompressionStream('gzip')` 解开，再喂 Blob 给 EJS，不能让 EJS 直接读 gzip。
- `sendFile()`（`server.js:441`）已有 ETag / If-None-Match / Range / HEAD Content-Length，加 gzip 要同步处理：只对 `.gba` 等 ROM 路径压缩、ETag 用原始 size-mtime、Content-Length 用压缩后长度、Range 要禁用或单独处理。
- 缓存键里的 size 要用**解压后**的真实 size，否则 EJS 的压缩检测会错乱。

---

## 5. 现有可复用的基础设施

- 服务端 `/api/settings`（`server.js:871/877`）+ `sanitizeSettings()`：现成服务端开关通道，前端从未调用，可直接用来存「本地存储开关」。
- `window.RT_PREFS`（`app/www/js/prefs.js`）：localStorage + `/api/prefs` 双写，NAS 持久化，换设备不丢。缓存开关可以并进去。
- ROM 路由已有 ETag / 304（`server.js:640-671`），带 `?v=` 时返回 `immutable`。
- gzip：`node -v = v24.22.3`，`zlib.createGzip` 可用；服务器上 `/usr/bin/zstd`、`/usr/bin/xz` 存在，无 brotli。

---

## 6. 我建议的推进方式（供老大拍板）

1. **先诊断，不猜**：加日志 + 缓存状态面板（P1 里的面板先做），正常玩两三天，看 `romVersion` 有没有在变：
   - 变了 → P0 的「去掉 mtime」就是准确定位；
   - 没变 → 是被系统驱逐，直接上 `persist()` + OPFS。
2. **P0 两个改动**一起上（去 mtime + persist），风险都极低。
3. **P1 gzip** 看老大是否觉得 2Mbps 首次下载 intolerable；如果是，值得做。
4. **P2 下载到本机**先不做，等 P0/P1 见效再说。

**按惯例，我不直接动代码，等老大逐节确认。**
