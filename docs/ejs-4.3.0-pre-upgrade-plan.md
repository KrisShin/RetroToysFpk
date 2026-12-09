# EmulatorJS 4.3.0-pre 运行时升级验证方案

> 状态：执行前方案（执行过程中如与源码事实冲突，以源码为准，并在第 7 节记录偏离）
> 基线：`0eea8ca` / 版本 `1.1.5-4`（商店最后发布版）
> 目标：`v4.3.0-pre`（上游唯一预发布版，2026-05-17 发布，commit `5628818822054610a2f06e61a6dc802fd1a3681f`）
> 范围：只替换 `app/www/emulatorjs/` 运行时与配套前端/构建脚本/文档；不改版本号、不改 `manifest`、不改 `app/server/server.js`、不推送。

---

## 1. 现状与差异清单

### 1.1 为什么升

用户反馈「手柄模式没有连发」。当前运行时 4.2.3 的 `src/emulator.js` 中 `autofire` 出现 **0 次**，这是运行时能力缺失，不是开关或布局问题。4.3.0-pre 新增完整连发子系统：

- `startAutofire` / `stopAutofire` / `stopAllAutofire` / `isAutofireEnabled`
- 控制设置中每个按键的 `Autofire` 勾选列
- `Autofire Interval` 菜单（20/50/100/200/500ms，默认 100ms）
- 键盘、虚拟手柄、物理手柄三条输入路径均接入
- 窗口失焦自动停止连发

### 1.2 运行时文件级差异（4.2.3 → 4.3.0-pre）

| 类别 | 4.2.3 当前 | 4.3.0-pre | 处理 |
|---|---|---|---|
| 加载器 | `loader.js` 7,594 | 8,935 | 替换 |
| 主程序 | `emulator.min.js` 426,270 | 483,434 | 替换后重新汉化/定制 |
| 样式 | `emulator.css` 33,532 / `emulator.min.css` 25,630 | 37,832 / 28,854 | 替换 |
| `src/` | 8 个文件 | 14 个文件（12 个顶层文件 + `vendor/` 2 个；新增 `cache.js`、`consts.js`、`license.js`、`netplay.js`、`setup.js`、`utils.js`） | 整体替换，删除根目录旧 `nipplejs.js`、`socket.io.min.js` |
| 解压模块 | 5 个文件 | 5 个文件，逐字节一致 | 保留/原样复制 |
| 本地化 | `en-US.json` 337 键、`zh-CN.json` 409 键 | 22 个语言 JSON + `README.md`，命名规范化为 `en.json`、`zh.json` 等 | 迁移为 `en.json`、`zh.json` |
| 版本文件 | `version.json` = 4.2.3 | 上游 `version.json` 仍是 4.2.3（未更新） | 由构建脚本写入真实的 4.3.0-pre |
| 核心 | 25 个 × 4 变体 = 100 个，约 118 MB | 49 个核心 × 4 变体（白名单 25 个齐全），核心二进制与 4.2.3 不通用 | 白名单 25 个换为 4.3 plain 变体；不再复制四变体 |

补充：上游发行包中的 `localization/retroarch.json` 未被 `loader.js` / `src/` 引用，不纳入；`emulator.min.js.map` 不纳入；其余 21 个语言文件不纳入，最终只保留 `en`、`zh`，减小包体并避免死文件。

### 1.3 核心差异与决策依据

上游 4.3.0-pre 发布说明明确写着：

> Many, many things have changed. **Cores are not inter-changable between versions.**

本地抽查也确认核心哈希不同（例如 `a5200-wasm.data`：4.2.3 为 `c82476478d6b…`，4.3.0-pre 为 `bd8fab9f7223…`）。因此**核心必须随运行时一起升级**，不能只换 JS。

白名单 25 个核心在 4.3.0-pre 发行包中均存在，且四变体齐全：

| 变体 | 4.3.0-pre 本地（白名单 25 个） | 4.3.0-pre 发行包（全部核心） |
|---|---|---|
| plain `*-wasm.data` | 25 个 / 29.4 MB | 49 个 / 60.7 MB |
| legacy `*-legacy-wasm.data` | 25 个 / 29.4 MB | 49 个 / 60.7 MB |
| thread `*-thread-wasm.data` | 25 个 / 29.6 MB | 51 个 / 69.9 MB |
| thread-legacy `*-thread-legacy-wasm.data` | 25 个 / 29.6 MB | 49 个 / 61.7 MB |

upstream 发行包四变体齐全，但本应用开发目录原先也照搬了四变体（100 个文件、约 118 MB，整个 `app/www/emulatorjs/` 约 121 MB）。经审阅确认，四变体在运行时完全用不到，现已改为**只复制 plain 变体**：开发目录与最终 fpk 一致，25 个文件、约 29.4 MB。`tools/package.sh` 仍保留打包暂存区裁剪作为旧工作区的防御。详见第 8 节。

---

## 2. 替换策略

### 2.1 替换范围

从 4.3.0-pre 发行包 `data/` 复制：

- `loader.js`、`emulator.min.css`、`emulator.css`
- `src/` 整体（含 `vendor/`）
- `compression/`（内容未变，仍走构建脚本复制，保证一致性）
- `cores/cores.json`、`cores/README.md`、`cores/reports/*.json`
- 白名单 25 个核心的 plain 变体（`*-wasm.data`；legacy/thread 变体不再复制）
- `localization/en.json`、`localization/zh.json`

不复制：`.map`、`retroarch.json`、其余语言、上游 `version.json`（内容过期）。

### 2.2 保留并迁移的定制

`emulator.min.js` 继续采用“入库汉化版优先、构建不覆盖”的方式，并用脚本固化补丁，避免手工漂移：

1. **plain 核心文件名强制**  
   4.3 原始逻辑会根据 WebGL2/线程选择 `-legacy` / `-thread` 后缀；本地包只有 plain 变体。改为始终请求：
   ```js
   let o=this.getCore()+"-wasm.data";
   ```
   与 4.2.3 定制等价：即使客户端 WebGL2 探测异常或误开线程，也不会去请求本地不存在的变体、回退外网 CDN。
2. **核心选项名清洗**  
   保留 4.2.3 的“去掉厂商前缀 + 下划线转空格 + 首字母大写”逻辑，替换 4.3 的“取最后一个连字符之后”逻辑。
3. **设置菜单中文**  
   移植 4.2.3 已汉化的分区标题、截图/码率选项、系统保存间隔、虚拟手柄、核心选项、RetroArch 选项等字符串；新增 4.3 的 `Controller Port Devices`、`Control Settings` 弹窗标题。
4. **新增连发文案**  
   `Autofire`、`Autofire Interval` 通过 `localization/zh.json` 翻译为「连发」「连发间隔」，不硬改 min.js，保持与上游键值机制一致。

补丁脚本 `tools/patch-ejs-zh.mjs` 对每条替换断言出现次数为 1（`Virtual Gamepad` 为 3），次数不符直接失败，防止上游小版本变化后静默改错。

### 2.3 加载器与路径

4.3 `loader.js` 新增逻辑：相对 `EJS_pathtodata` 会被加上 `../` 前缀。服务端会给 HTML 注入 `<base href="${GATEWAY_PREFIX}/">`，当网关前缀非根路径时，`emulatorjs/` 会被解析到应用根之外。因此 `play.js` 改为传绝对 URL：

```js
window.EJS_pathtodata = new URL("emulatorjs/", document.baseURI).href;
```

`isAbsoluteUrl()` 接受 `http(s)://`，不会再补 `../`；`<base>` 存在与否都能落到正确的 `.../emulatorjs/`。

语言从 `zh-CN` 改为 `zh`，直接命中 `localization/zh.json`，避免先 404 再回退的无效请求。

### 2.4 ROM 交接方式（源码事实修正）

4.3 的 `download()` 对 `ArrayBuffer` 的处理链存在一个上游缺口：

- `downloadFile()` 对 ArrayBuffer 直接返回 `{ headers:{}, data: Uint8Array }`；
- `download()` 把这个 `Uint8Array` 原样赋给 `returnData`；
- `startGameFromDownload(romData)` 却无条件遍历 `romData.files`。

结果是 **4.3 直接传 ArrayBuffer 会在 `romData.files` 处抛错**。4.2.3 的 `downloadRom()` 没有这条路径，所以旧代码直接传 ArrayBuffer 是可行的；升级后必须调整。

处理：把 `RT_ROM_CACHE` 返回的 ArrayBuffer 包装成 `File`：

```js
new File([emuGameData], emuGameName || "game", { type: "application/octet-stream" })
```

4.3 对 `File` 有完整分支：按内容哈希判缓存、按核心决定是否解压、构造带 `files` 的 `EJS_CacheItem`，`startGameFromDownload()` 可正常消费。`RT_ROM_CACHE` 仍是唯一 ROM 缓存，ArrayBuffer 直传的初衷（避开 Blob URL/HEAD）保持不变。

### 2.5 EJS 自带缓存

4.3 重写了缓存：`EJS_cacheConfig { enabled, cacheMaxSizeMB, cacheMaxAgeMins }`；旧的 `EJS_disableDatabases` 不再由 loader 传入，`EJS_CacheLimit` 被标记为 deprecated 且语义变为**总量** MB。

由于：

- ROM 已由 `RT_ROM_CACHE` 管理；
- `File` 分支会按内容哈希再存一份 ROM，造成双份占用；
- 核心是本地文件，EJS 缓存的收益有限；

`play.js` 明确关闭 EJS 自带缓存：

```js
window.EJS_cacheConfig = { enabled: false, cacheMaxSizeMB: 512, cacheMaxAgeMins: 7200 };
```

并移除旧的 `EJS_disableDatabases` / `EJS_CacheLimit` 赋值，避免误以为仍在生效。若后续要做“回退 URL 时由 EJS 缓存兜底”，再单独评估开启。

### 2.6 构建脚本

`tools/build-www.sh` 更新：

- 版本与下载说明改为 4.3.0-pre，标注 pre-release 不建议生产直接使用；
- 直接用 heredoc 写 `version.json`（上游文件是 4.2.3，不能复制）；
- `src/` 先删后建，`cp -a` 复制，解决旧根目录 `nipplejs.js` / `socket.io.min.js` 残留，以及 `src/vendor/` 目录复制失败；
- `compression/` 使用 `cp -a`；
- 本地化只处理 `en`、`zh`，删除旧的 `en-US.json` / `zh-CN.json`；
- 核心复制前清理旧 `cores/*.data` 与 `cores/reports/`，避免 4.2.3 二进制混入；
- 核心只复制 plain 变体 `<core>-wasm.data`，不再复制 legacy/thread/thread-legacy，开发目录与 fpk 保持一致；
- 若 `emulator.min.js` 不存在，调用 `tools/patch-ejs-zh.mjs` 生成，而不是直接复制英文原版；
- 若 `emulator.min.js` 已存在，校验其中包含 `4.3.0-pre` 版本串，防止误用旧汉化文件。

---

## 3. 中文迁移

### 3.1 文件与键

- `localization/en-US.json` → `localization/en.json`（4.3 上游 338 键 + `Autofire Interval` 自描述键）
- `localization/zh-CN.json` → `localization/zh.json`
- 以现有 409 键中文文件为基底，保留人工翻译和拼接键（`RetroArch Options (需要重启)` 等）；
- 新增 4 键：

| 键 | 值 |
|---|---|
| `Autofire` | 连发 |
| `Autofire Interval` | 连发间隔 |
| `LOADED STATE FROM BROWSER` | 已从浏览器加载状态 |
| `SAVED STATE TO BROWSER` | 已将状态保存至浏览器 |

最终 `zh.json` 为 413 键。4.3 上游 `zh.json` 中 `Autofire` 未翻译、`Requires restart` 退回英文、大量截图/录屏项也是英文；因此不直接采用上游 `zh.json`，而是以旧中文为基底补齐。4.3 的 `localization(text)` 是 `langJson[text] || text`，缺失键会显示英文，不会报错。

### 3.2 硬编码字符串补丁

以下字符串不经过语言文件，必须在 `emulator.min.js` 中替换（与旧版保持一致，新增项单独标注）：

| 英文 | 中文 |
|---|---|
| `Disk ` | 磁盘  |
| `Graphics Settings` | 图形设置 |
| `0/90/180/270 deg` | 0/90/180/270 度 |
| `Screen Capture` | 录屏与截图 |
| `native` | 原始 |
| `1/2/2.5/3/4 Mbit/sec`、`64/128/192/256/320 Kbit/sec` | 对应 `Mbit/秒`、`Kbit/秒` |
| `Speed Options` | 速度 |
| `Input Options` | 输入 |
| `Save States` | 即时存档 |
| `Virtual Gamepad`（3 处） | 虚拟手柄 |
| `Backend Core Options` | 核心选项 |
| `RetroArch Options (` | RetroArch 选项 ( |
| `Controller Port Devices`（新增） | 手柄端口设备 |
| `createPopup("Control Settings"`（新增） | 控制设置 |
| 系统保存间隔 `{0:"Disabled",30:"30 seconds",…}` | `{0:"关闭",30:"30 秒",…}` |

`"Disabled"` 在 4.3 min.js 中出现 13 次，只替换上述对象中的那一次，不做全局替换。`"Control Settings"` 的按钮 displayName 会走语言文件，只替换 `createPopup(` 上下文。

已知未覆盖：4.3 新增的 Cache Manager 面板（标题、表头、按钮）是硬编码英文，且不在旧汉化范围。它不影响主流程，列为已知小缺口，不在本次强行扩展。

---

## 4. 定制回归清单

| # | 定制点 | 4.3 兼容性 | 本次动作 |
|---|---|---|---|
| 1 | `EJS_onSaveState` / `EJS_onLoadState` / `EJS_onSaveSave` / `EJS_onLoadSave` | 4.3 loader 仍注册 `saveState` / `loadState` / `saveSave` / `loadSave` | 不改，实机回归 |
| 2 | `EJS_disableDatabases` | 4.3 loader 不再传该字段 | 改用 `EJS_cacheConfig.enabled=false`，旧字段移除 |
| 3 | `EJS_fixedSaveInterval` | 代码路径仍存在，但本项目未使用 | 保持未使用；自动存档仍由 `play.js` 60 秒定时器负责 |
| 4 | `.ejs_virtualGamepad_left/right/top/bottom`、`.b_l/.b_r/.b_a/.b_b/.b_x/.b_y/.b_start/.b_select`、`.ejs_dpad_main` 尺寸测量 | 4.3 保留这些 class，新增 `ejs-vgamepad-active`（emulator.js 内） | `padReserveBottom()` 不改，实机确认安全区/竖屏避让 |
| 5 | ROM 缓存 ArrayBuffer 直传 `EJS_gameUrl` | **4.3 直接传 ArrayBuffer 会在 `startGameFromDownload` 抛错**（见 2.4） | 包装为 `File`；`RT_ROM_CACHE` 逻辑不变 |
| 6 | 离线 `EJS_pathtodata` | 4.3 loader 会对相对路径补 `../` | 改为 `new URL("emulatorjs/", document.baseURI).href` |
| 7 | gzip / `compression/` 模块 | 4.3 解压模块重构，但文件与 4.2.3 一致 | 仍复制同一套 `extract7z.js` / `extractzip.js` / `libunrar.*` |
| 8 | 核心变体选择 | 4.3 动态拼 `-legacy` / `-thread` | min.js 强制 plain；`EJS_threads=false`、`webgl2Enabled=enabled` 保留 |
| 9 | 键盘连发 | 4.2.3 无 | 4.3 走控制设置勾选 + 间隔；`play.html` 说明改为准确描述 |
| 10 | 物理手柄/虚拟手柄连发 | 4.2.3 无 | 4.3 同一套 autofire 状态；实机确认 |
| 11 | `EJS_noAutoFocus` / `EJS_defaultOptions` / `EJS_gameID` / `mgba_frameskip` 种子逻辑 | 4.3 保留这些配置键 | 不改，回归验证 |
| 12 | `play.js` 布局编辑器、安全区、菜单追加 | 依赖 EJS DOM class | 不改，重点实机回归 |

---

## 5. 风险与回滚

### 5.1 风险

1. **上游是预发布版**：4.3.0-pre 发布已半年无后续正式版，上游自己标注不稳定；本次定位为“验证批次”，不是默认生产升级。
2. **核心不通用**：JS 与核心必须成对发布；只回滚 JS 或只回滚核心都会导致黑屏/加载失败。回滚必须整体回退。
3. **File 交接是新路径**：4.3 对 `File` 的分支比 4.2.3 的 ArrayBuffer 路径更长（哈希、解压、缓存判断），首次加载耗时和内存峰值需实机观察。
4. **EJS 缓存关闭**：URL 回退场景（RT 缓存 prepare 失败/超大 ROM）不会由 EJS 再缓存，重复进入会重新下载；这是为避免 ROM 双份占用的取舍。
5. **虚拟手柄布局**：4.3 新增 `ejs-vgamepad-active`，class 集合和菜单层级有变化；`padReserveBottom()` 的尺寸测量可能仍准确，但必须实机确认。
6. **中文覆盖**：旧汉化键已迁移，但 4.3 新增的 Cache Manager 等硬编码英文未覆盖；上游部分新键可能显示英文。
7. **网关前缀**：绝对 `EJS_pathtodata` 已规避 `<base>` + `../` 问题，但根路径/非根路径两种部署都要各验一次。
8. **性能**：4.3 架构改为 ES6 模块、动态 `import()`、缓存/下载器重构，低端盒子的首屏和核心加载时间可能变化。
9. **上游 text 下载缺陷**：4.3 的 `downloadFile(responseType:"text")` 会把 `EJS_CacheItem` 直接返回，调用方按字符串解析会失败。实测表现为 `cores/reports/*.json` 解析失败、控制台出现 “Core caching will be disabled”。本项目已关闭 EJS 缓存、核心全在本地，因此只损失 EJS 自带核心缓存，不影响启动与存档；本次不修改上游逻辑，仅记录。若后续启用 EJS 缓存或金手指在线 JSON，需要先修这一处。

### 5.2 回滚

基线：commit `0eea8ca`，版本 `1.1.5-4`。

```bash
git revert --no-edit <本次提交>
# 或整体回到基线（会丢弃本次全部改动）：
git reset --hard 0eea8ca
tools/build-www.sh /path/to/EmulatorJS-4.2.3/data   # 重新生成 4.2.3 核心
```

一句话：**回滚 = 回退本次提交并用 4.2.3 发行包重跑 `build-www.sh`，JS 与核心必须一起回退。**

---

## 6. 验证清单

### 6.1 代码级自动检查（本次执行）

| 检查 | 命令/方法 | 通过标准 |
|---|---|---|
| JS 语法 | `node --check` 所有改动的 `.js` / `.mjs` | 全部通过 |
| min.js 可解析 | acorn parse | 无语法错误 |
| 补丁完整性 | `tools/patch-ejs-zh.mjs` 重新生成并 diff | 与入库文件一致 |
| 连发能力 | 统计 `emulator.min.js` 中 `autofire` / `Autofire` | 存在且大于 0 |
| 中文连发 | `zh.json` 中 `Autofire` / `Autofire Interval` | 值为「连发」「连发间隔」 |
| 版本 | `version.json` / min.js 内版本串 | `4.3.0-pre` |
| 核心 | 白名单 25 个 plain 变体存在 | 25 个文件，无非 plain 残留 |
| 构建 | `tools/build-www.sh` 指向 4.3 发行包 | 成功，输出 25 个核心（约 29.4 MB） |
| 资源完整性 | 无旧 `src/nipplejs.js`、`src/socket.io.min.js`、`localization/zh-CN.json` | 不存在 |
| 路径 | `play.js` 中 `EJS_pathtodata` / `EJS_language` / `EJS_cacheConfig` | 符合方案 |
| 缓存探针 | `node tools/probe-rom-cache-integrity.mjs` | 通过 |
| 页面冒烟 | 本地启动 server + `tools/e2e-test.mjs`（有 ROM 时） | EJS 启动、画布出帧 |
| 安全区探针 | `tools/probe-safe-area.mjs`（portrait/landscape） | 布局不遮挡、画面避让 |
| 版本边界 | `git diff -- manifest app/server/server.js` | 无改动 |

### 6.2 需要老板实机确认

**A. 连发 / 输入**
- 物理手柄：控制设置里每个按键出现「连发」勾选列；勾选后按住该键持续连发；取消后恢复单发。
- 「连发间隔」可选 20/50/100/200/500ms，切换后手感变化；默认 100ms。
- 键盘：按控制设置中勾选连发的键，确认连发；`play.html` 不再宣称 A/S 是固定连发键。
- 虚拟手柄：触屏按键勾选连发后长按生效。
- 切后台/失焦后连发停止，回到前台按键不粘滞。
- 手柄热插拔、虚拟手柄与物理手柄同时存在时无冲突。

**B. 即时存档 / SRAM**
- 保存即时存档 → 退出 → 重新进入 → 读取，进度正确。
- 读档前自动备份、误触恢复仍可用。
- SRAM 自动上传/下载、启动时「加载并继续」询问仍正常。
- 四个 EJS 钩子在 4.3 下均被触发（保存/读取各一次，NAS 存档列表刷新）。

**C. 虚拟手柄布局 / 安全区**
- 竖屏：画面不被虚拟手柄遮挡，底部安全区留白正确。
- 横屏：左右安全区、刘海/挖孔不遮挡按键。
- 菜单栏、布局编辑器、全屏切换后 `padReserveBottom` 仍准确。
- 4.3 新增 `ejs-vgamepad-active` 不会导致按键错位或层级遮挡。

**D. ROM 缓存**
- 首次进入下载并写入缓存；第二次进入秒开、无重复下载。
- 清除缓存后重新下载；缓存损坏时自动重下。
- 大于 64MB 的 ROM 走回退 URL 仍能启动（此时 EJS 缓存已关闭）。
- 压缩包 ROM（zip/7z）解压、CUE/多文件 ROM 选择正确。

**E. 其他**
- 非根网关前缀 `/app/com-kris-retrotoys/` 与根路径部署都能加载 `loader.js` / 语言 / 核心。
- 桌面键盘自动聚焦正常；手机不自动聚焦、不弹「检测到输入」。
- 核心切换（同一系统多核心）、BIOS 加载、金手指、截图/录屏、全屏、退出确认。
- 低端盒子首次加载耗时、内存占用可接受；WebGL2 不可用时不会请求不存在的 legacy 核心。

---

## 7. 执行偏离记录

执行过程中按源码事实修正了以下内容（均已回写到上文）：

1. **核心体积修正**：方案初稿按 4.2.3 的 34 MB/变体估算，实际 4.3 白名单 plain 为 25 个 / 29.4 MB；四变体合计 100 个 / 118.1 MB，整个运行时 121 MB。打包后实际只带 29.4 MB 核心。审阅处理后开发目录也已只保留 plain，见第 8 节。
2. **`src/` 文件数修正**：4.3 是 12 个顶层 JS + `vendor/` 2 个，共 14 个，不是 15 个。
3. **语言文件数修正**：上游 localization 目录是 22 个语言 JSON + `README.md`；本包只保留 `en.json`、`zh.json`。
4. **`emulator.min.js` 文本下载缺陷（新增已知问题）**：`downloadFile(..., responseType:"text")` 返回的是 `EJS_CacheItem`，report/cheats 调用方按字符串消费会失败。实测 core report 解析失败并打印 “Core caching will be disabled!”。因本项目 EJS 缓存关闭、核心本地，启动、画面、存档均不受影响；本次不扩大补丁范围去改上游下载器，已在 5.1 第 9 条记录。
5. **核心报告文件**：构建脚本按上游 `cores/reports/*.json` 全量复制，因此除白名单 25 个外，还带入了 `azahar.json`、`bsnes.json`、`freeintv.json`、`genesis_plus_gx_wide.json` 四个非白名单核心的报告元数据；它们不被现有核心引用，仅占少量体积，不影响运行。
6. **验证 ROM 限制**：`devdata/roms` 中只有 `240pee.nes`、`cpu.nes`、`nestest.nes` 是有效 NES ROM，其余多为 2–19 字节占位文件。`probe-startup-save-load.mjs` 对占位版 Super Mario 报 `Error: PG`，是无效 ROM 导致的核心拒绝；同一探针换 `240pee.nes` 后 9/9 通过，不视为 4.3 回归。
7. **未改项**：`manifest`、`app/server/server.js`、版本号、changelog、`?v=`、`install_dep_apps` 均未改；`tools/package.sh` 的裁剪逻辑未改，仅更新注释。

---

## 8. 实际结果（审阅问题处理）

评审提交 `5424360` 后，打包方提出两项疑问。逐条核实与处理如下。

### 8.1 语言文件回退策略：无需改动

**核实结论**：

- 4.3 `loader.js` 的通用行为描述基本成立：`prepareLanguage()` 在未设置 `EJS_language` 时取系统 locale，`loadLanguage()` 对 `en` / `en-US` 直接返回，因此裸 loader 场景下英文系统用户显示英文。
- 但「4.2.3 下非中文系统用户会拿到中文」不成立：4.2.3 同样按系统 locale 加载，`en-US` 系统命中的是 `en-US.json`（英文）；只有中文系统才命中 `zh-CN.json`。
- 更关键的是，**本应用从不依赖自动语言检测**：基线 `0eea8ca` 的 `play.js` 已无条件设置 `window.EJS_language = "zh-CN"`；当前 `play.js:2832` 在注入 `loader.js`（`play.js:2917`）之前无条件设置 `window.EJS_language = "zh"`。

**4.3 实际调用链**（`app/www/emulatorjs/loader.js`）：

1. `prepareLanguage()`：`config.language = window.EJS_language || systemLang` → `"zh"`；
2. `EJS_disableAutoLang` 未设置（`undefined !== false`），进入 `loadLanguage(config)`；
3. `defaultLangs = ["en", "en-US"]` 不包含 `"zh"`，继续加载；
4. `getLanguagePath("zh")` → `localization/zh.json`，本包该文件存在 → 加载成功。

因此无论用户系统语言是中文、英文还是其它，4.3 下都会加载 `zh.json`，界面为中文。不存在「非中文系统回退英文」的回归。

**决策：不修改 `play.js`。** 不需要设置 `EJS_disableAutoLang`：

- 设 `true` 与当前 `undefined` 等价，语言包照常加载，属于冗余；
- 设 `false` 反而会让 `prepareLanguage()` 跳过 `loadLanguage()`，`langJson` 为空，界面退回英文——这正是要避免的结果。

4.3 的判断写成了 `window.EJS_disableAutoLang !== false`，含义是「没有明确要求禁用就加载」，与 4.2.3 第二分支的条件相同；不要按字面把 `disableAutoLang` 理解成「设为 true 就禁用自动语言」。

### 8.2 线程/legacy 核心残留：已改为只取 plain 变体

**交付物确认**：用当前源码执行 `tools/package.sh --nosign` 生成 fpk，解包 `app.tgz` 后统计：

- `www/emulatorjs/cores/*.data` 共 **25 个**，全部为 `<core>-wasm.data`；
- `-legacy` / `-thread` / `-thread-legacy` 变体 **0 个**；
- plain 核心合计 **30,867,040 字节（29.44 MiB）**。

结论：最终 fpk 确实只含 25 个 plain 核心，约 29.4 MB。

**开发目录是否需要保留四变体：不需要。** 依据：

- `play.js` 固定 `webgl2Enabled=enabled`、`ejs_threads=disabled`；
- `tools/patch-ejs-zh.mjs` 已把核心文件名固定为 `this.getCore()+"-wasm.data"`，不会拼 `-legacy` / `-thread`；
- `tools/package.sh` 原本就会在 staging 删除非 plain 变体，即四变体从未进入交付物；
- `*.data` 已被 `.gitignore` 排除，所以对 `git status` 和仓库体积无影响；但保留它们会多占约 88 MB 开发盘、拉长打包复制时间，并让评审误以为交付物也带四变体。

**处理**：

- `tools/build-www.sh` 的核心复制循环改为只复制 `$EJS_SRC/cores/$c-wasm.data`；
- 当前开发目录已清理非 plain 变体：`cores/*.data` 从 100 个降到 25 个，`app/www/emulatorjs/` 从 121 MB 降到约 32 MB；
- `tools/package.sh` 的 staging 裁剪**保留**（只更新注释），用于清理旧工作区或手动放入的变体；`KEEP_ALL_CORE_VARIANTS=1` 仍可绕过。

复现验证：

```bash
tools/build-www.sh /path/to/EmulatorJS-4.3.0-pre/data
find app/www/emulatorjs/cores -maxdepth 1 -name '*.data' | wc -l   # 25

tools/package.sh --nosign
# 解包 fpk → app.tgz：cores/*.data 为 25 个 plain，合计 29.44 MiB，0 个非 plain
```
