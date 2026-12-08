# ROM 后台预取 + 优先级排序 + SQLite 元数据底座：修正版方案（给 Claude 评估）

> 日期：2026-12-08。基于前两轮讨论：
> - `docs/rom-local-storage-plan.md`（大肥鱼初版）、`docs/rom-local-storage-plan-claude.md`（Claude 997 行评审）
> - `docs/rom-precache-plan-claude.md`（Claude 对初版预取方案的 643 行评审）
> - `docs/rom-local-storage-summary.md`（综合对比与拍板建议）
>
> 本文把老大两次纠正 + SQLite 提议全部落实成可评估方案，**未改任何源码、未打包**。
> 给 Claude 的评估请求见文末 §10。

---

## 0. 一句话

保留「进入首页后台预取最近/收藏 ROM」的核心思路，但修正两处被我错误套用的前提（首页 tab 切换不中断、优先级数据可以直接加），把 SQLite 定位为「预取排序的数据底座」而非「防浏览器丢」的手段；优先级排序为 **gzip > LRU > 元数据 SQLite**。

---

## 1. 需求原文与共识边界

老大原话（m00048）：

> 1-5我都认 6我认为没必要 几个G的Rom不该留在浏览器缓存里面 有些爱好者甚至有几十个G的rom不可能都下载 那NAS完全成了云存档机器 而丢失主要价值了 还有一个弥补方案 就是在进入模拟器的时候就检查缓存是否存在 后台主动拉取最近游玩和收藏的游戏rom 并且游玩次数越多时间越长时间越近的游戏越先下载 这样在gzip优化之后 从你进入模拟器 到你进入游戏的时候已经拉取了一部分甚至已经拉好了 然后在游玩这个游戏的时候游玩不占带宽除了传存档 就可以继续下载其他游戏rom 这个思路你就说屌不屌 你和Claude同步评估一下 再给我一个总结 是否能实现

「1-5我都认」指前次五项共识：
1. 服务端 gzip（32MB → 7.4MB，2Mbps 下 128s → 约 30s）；
2. 缓存键用内容特征替代 mtime；
3. LRU 替代 FIFO、命中刷新时间戳、合理放宽配额；
4. `persist()` 只当加分项不当依赖；
5. miss 时静默重下并回填。

第 6 项（一键预缓存全部 ROM）被否：几十 GB ROM 不该全塞浏览器缓存，NAS 会退化成云存档机器。

---

## 2. 源码事实（均已读码核验）

### 2.1 最近游玩 / 收藏 / 偏好数据在哪

- `app/www/js/prefs.js`：localStorage + `/api/prefs` 双写，权威在 NAS 存档目录。
- `app/server/server.js:307-310` `CONFIG_DIR = path.join(SAVE_DIR, ".retrotoys", "config")`；`:321` `readUserJSON`、`:337` `writeUserJSON`。
- `app/server/server.js:886-930`：`prefsDefaults() = { recentGames: [], padLayout: {}, canvasAdjust: {} }`；`sanitizePrefs` 只保留 `{id, name, systemLabel, at}`，`slice(0,50)`，id 正则 `^[a-zA-Z0-9_-]+$`。新字段（如 `plays`）会被剥掉。
- `app/server/server.js:813-832` `/api/favorites`：收藏存 NAS，条目 `{id, addedAt: Date.now()}`。
- `app/www/js/play.js:501-535` `recordRecentGame()`：条目 `{id, name, systemLabel, at: Date.now()}`，同 id 先删再 unshift，`RECENT_MAX = 20`，**无游玩次数/时长**。调用点 `app/www/js/play.js:2558-2570` `EJS_onGameStart`。
- `app/www/js/app.js:28` `state.filter = "all"`（默认非 recent）；`:76` `RECENT_KEY`；`:81` `readRecent()` 走 `RT_PREFS.get("recentGames")`；`:100-106` 侧栏渲染（all/recent/favorites）；`:127-131` 切 tab 只改 `state.filter` + `renderSystems()` + `loadGames()`，**无导航**；`:242-244` 点卡片 `location.href = play.html?id=...` 才导航；`:254-265` `loadGames()`，recent 不传 system、按 `readRecent()` 重排；`:212` 收藏只 POST `/api/favorites`，首页从不 GET。

**结论**：次数/最近/收藏**现在就在 NAS 上**，不在浏览器里，重装 fpk 清空 TRIM_PKGVAR 都不丢。真正「隔一段丢失」的是 ROM Blob（IndexedDB）。

### 2.2 ROM 缓存机制

- `app/www/js/play.js:545-549` DB `retrotoys-roms` / `ROM_CACHE_MAX_FILE = 64MB` / `ROM_CACHE_MAX_TOTAL = 512MB` / `ROM_CACHE_MAX_ENTRIES = 24`。
- `:601` `romCacheKey(id, version) = ${id}@${version}`。
- `:621-655` `romCachePrune`：先删同游戏旧版本键，再按 `at` 升序 FIFO 淘汰。
- `:657` `romCacheWrite`；`:668-699` `fetchRomBlob` 只在**完整下载后**写 IDB。
- `:705-748` `prepareRomCache`，调用点 `:2727`，`:2749` `window.EJS_gameUrl`。
- `app/server/server.js:640-671` ROM 路由 ETag / `?v=` / immutable；`:441` 起 `sendFile()` 无 gzip。
- EJS 只在开局 `downloadRom()` 一次，存档每 60s 且很小（`app/www/js/play.js:2558-2570`）。

### 2.3 环境

- Node v24.22.3，运行时 `nodejs_v24`（`docs/03-build.md:14`、`docs/01-framework.md:75`），内置 `node:sqlite` 可用：实测 `DatabaseSync` / `INSERT ... ON CONFLICT DO UPDATE` 自增 / `PRAGMA journal_mode=WAL` 全通过，**零 npm 依赖**，符合项目铁律。
- `.claude-env.sh`：`ANTHROPIC_BASE_URL=https://api.deepseek.com/anthropic`，映射 deepseek-chat / deepseek-reasoner；`claude` CLI 2.1.336 可用。

---

## 3. 对 Claude 初版评审的两处纠正（已核实）

### 3.1 「跳转中断 fetch」不成立

Claude 初版说「首页预取会被导航中断，兑现不了」。核实：切 tab 只在 `app/www/js/app.js:127-131` 改 `state.filter` 并重渲染，**不导航、不卸载页面**；只有点卡片才 `location.href` 跳转（`:242-244`）。用户原话（m00122）：

> 跳转中断fetch那太简单了 只要不跳转就完了…而且如果他切到其他页面 说明他不想玩最近游戏的内容 中断了更符合用户意图 一点毛病没有…首页和最近游戏是一个页面下的不同tab 不存在跳转问题 你少骗人

修正结论：首页预取可以落地，关键变量是**速度**（gzip 后 32MB → 7.4MB ≈ 30s），默认 recent tab 给足窗口，top1 大概率在用户点卡片前完成；用户切到别的 tab / 点卡片时中断预取反而符合意图，不算缺陷。原评分 5/10 应修正至约 7/10。

### 3.2 「优先级数据不够」不成立，直接加

用户原话（m00136）：

> 优先级数据不够的问题 那就更简单了 加上呗 甚至我们按这个顺序可以只留前10 最近游玩的权重稍高一点 不然只存了游玩了几百次的游戏 最近新玩的反而一直加不进排序中

修正设计：
- `recordRecentGame()`（`app/www/js/play.js:507`）：同 id 命中时 `plays += 1; at = Date.now()` 置顶；新条目 `plays = 1`；`RECENT_MAX` 20 → 10。
- `app/server/server.js:905-925` `sanitizePrefs`：白名单加 `plays`，`plays: clampNum(plays, 0, 100000, 1)`；历史条目无 plays 按 1 处理。
- 排序公式：**`score = min(plays, 20)/20 × 4 + max(0, 1 - daysSince/30) × 6`**。plays 封顶 20 防止量纲碾压，recency 权重 6 > plays 权重 4，防「老高频游戏永久霸榜、新玩进不来」。
- 备选（待 Claude 评估）：分名额 recency top6 + plays top6，合并去重取 10。
- 首页默认 tab `app/www/js/app.js:28` `all` → `recent`。
- 收藏需新增 `GET /api/favorites`（当前首页从不拉收藏），与 recent 合并成候选池。

### 3.3 origin 分裂假设基本不成立（老大纠正）

用户原话（m00001）：

> 你说的切换站点(LAN/中继)导致InnoDB置空的问题我认为可能并不存在 因为我再全屏游戏的时候提示都是 "app.5ddd.com处于全屏模式 向下轻扫退出" 所以手机都是走了这个域名反代

即手机始终经 `app.5ddd.com` 反代访问，`location.origin` 不变，IndexedDB 不会因 LAN/中继切换而分裂。此前 `docs/rom-local-storage-summary.md` §2 把「origin 分裂」列为主因之一，应降级为「未在真机复现、暂不成立」。剩余待诊断主因：WebView 空间压力回收 IDB、`persist()` 在 WebView 基本被拒、24 条 FIFO 误伤、mtime 换键局部缺陷。**这不影响 gzip 的必要性**——重下变快是独立收益。

---

## 4. 预取方案设计

### 4.1 触发时机与对象

- **首页预取**：进入模拟器首页（`index.html`）即启动，默认 recent tab 给足窗口；候选 = recent top10 ∪ favorites（需新增 GET）。
- **玩时预取**：点卡片进入 `play.html` 后，EJS 开局下载目标 ROM；目标 ROM 下载完成后再启动后台预取下一个候选（避免争抢开局带宽），存档很小不占带宽。
- 中断策略：用户切 tab / 点卡片离开首页时可中断预取（符合用户意图，见 §3.1）。

### 4.2 带宽与配额约束（沿用 Claude 评审结论）

- 严格**单并发**，避免多条 32MB 同时挤占带宽。
- 开局后延迟 10s 启动，确保目标 ROM 优先。
- 存档传输期间不暂停（每 60s 且极小）；若 WebView 进入离线/后台则暂停。
- 默认 Wi-Fi 开启、蜂窝关闭（用户可覆盖）。
- 硬预算：top3 ≤ 32MB/文件、总 ≤ 96MB；超过 64MB 单文件的 ROM 跳过预取。
- 入口：`fetchRomBlob()` 完整下载后写 IDB，复用现有 `romCacheWrite`，不引入 EJS 缓存路径。

### 4.3 实施顺序与版本

| 顺序 | 动作 | 理由 |
|---|---|---|
| P0 | 诊断日志（默认关闭，`?diag=1`），记录 origin/UA/WebView 版本/persisted/estimate/DB keys/hit/writeError，不记完整 URL/token | 先分清 WebView 回收 / FIFO / mtime，不猜；origin 分裂已基本排除 |
| P2 | 服务端 gzip（`-gz` 变体 ETag + `Vary: Accept-Encoding`，Range/HEAD 跳过，`RETROTOYS_ROM_GZIP=0` 回滚） | 不依赖缓存是否持久，2Mbps 128s → 30s，独立收益最大 |
| P1 | 缓存加固：命中刷新 LRU、提高上限、同尺寸复用过渡、写入前预清理、失败可见、pin 常用 | 修 FIFO 误伤、mtime 空变、配额死局 |
| 预取 | 首页 + 玩时后台预取（依赖 P2 带宽收益 + §3.2 优先级数据） | 老大核心诉求，放在 gzip 之后 |
| SQLite | 元数据底座（见 §5） | 锦上添花，不挡在 gzip 前 |

版本铁律：未经明确说升级版本，修复重编译只改后缀（如 `1.1.3-3` → `1.1.3-4`），绝不擅自升主版本号。

---

## 5. SQLite 元数据底座（新增，待评估）

### 5.1 定位（先纠正一个误解）

SQLite **不是**「防浏览器丢」的方案：次数/最近/收藏已经在 NAS JSON 里；会丢的 ROM Blob 在 IDB，SQLite 救不了。SQLite 的独立价值：
- 预取排序的数据底座：plays / recency / top N 查询一句 SQL；当前 `sanitizePrefs` 白名单只有 4 字段，加 plays 要三处改，表结构一步到位。
- 增量 upsert（`ON CONFLICT DO UPDATE`）比「读整块 JSON → 改 → 写回」干净，并发写更安全。
- 未来把 ROM 缓存元数据（哪些已缓存/大小/时间）并进来一起管。

### 5.2 存放位置（关键约束）

**不能放项目目录**：飞牛升级/重装 fpk 会整体替换项目目录，放那儿等于升级就丢，正好违背初衷。必须放 `CONFIG_DIR = SAVE_DIR/.retrotoys/config/{uid}/`，与现有 `prefs.json` / `favorites.json` 同目录，只是把 JSON 换成 `.db`。该目录特意选在共享存档区就是为了躲 fpk 替换（`app/server/server.js:307-310` 注释写明）。

### 5.3 技术选型

- `node:sqlite`（Node v24 内置），零 npm 依赖，符合「零依赖」铁律。
- WAL 模式；`prefs.json` / `favorites.json` 一次性迁移导入；WAL 文件需跟着一起备份。
- 建议表结构（待 Claude 评估）：
  - `games(id TEXT PRIMARY KEY, name TEXT, system TEXT, plays INTEGER DEFAULT 0, last_played INTEGER, added_at INTEGER, favorite INTEGER DEFAULT 0)`
  - `cache_meta(id TEXT PRIMARY KEY, version TEXT, size INTEGER, cached_at INTEGER, last_hit INTEGER)`
  - 迁移标记表或 schema version，避免重复导入。

### 5.4 代价（如实列出）

- 二进制文件，不能像 JSON 肉眼审计/手工改（用户重视开源可审计，需权衡）。
- 要写迁移脚本，且要考虑降级路径（SQLite 不可用时回退 JSON）。
- WAL 文件备份复杂度。
- 动 `prefs.js` 协议或新增 API，不是小改动。

---

## 6. 验收标准

1. 首页默认 recent tab，最近 10 条按 §3.2 公式排序，新玩游戏能进入前 10。
2. 进首页 30s 内（gzip 后）top1 ROM 完成缓存；点卡片进入游戏不卡开局。
3. 单并发、top3 硬预算 ≤96MB；切 tab/蜂窝自动停。
4. 诊断开关默认关闭，开启后日志不含 URL/token。
5. SQLite 文件在 CONFIG_DIR，升级 fpk 后数据仍在；JSON 迁移一次性完成且可回滚。

---

## 7. 明确不做

- 全量预缓存几十 GB ROM（第 6 项，老大已否）。
- OPFS 迁移 / Service Worker 重写 / 原生桥接（超范围）。
- 把 SQLite 放进项目目录（升级即丢）。
- 未经允许升主版本号。

---

## 8. 请 Claude 评估的具体问题

1. §3.2 的评分公式（plays 封顶 20×4 + recency×6）能否兼顾「高频常玩」与「新玩进榜」？分名额方案是否更好？
2. §4 预取在「首页 recent tab + 玩时开局后 10s」两个触发点，是否真的能做到「进游戏前已拉好、游玩时只传存档」？有没有被 EJS 缓存路径或 WebView 行为打破的隐患？
3. §5 SQLite 底座的必要性：在当前 JSON 双写已满足持久化的前提下，是否值得为预取排序引入？何时做最划算？
4. §3.3 origin 分裂排除后，诊断优先级和「隔一段丢失」主因排序应如何调整？
5. 版本与回滚策略是否合理（P0/P2/P1/预取/SQLite 的顺序）？

---

> 老大指令（m00158）：「OK 落实到文档中给Claude评估一下 你别阻塞 等他后台判断完看结果」。
> 本文即「落实到文档」的产物；接下来交 Claude 后台评估，不阻塞，等结果汇总。
