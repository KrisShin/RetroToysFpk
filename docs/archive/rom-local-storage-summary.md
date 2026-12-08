# ROM 本地持久化：两份方案对比与综合建议（给老大拍板）

> 日期：2026-12-08。基于大肥鱼版 `docs/rom-local-storage-plan.md` 与 Claude 版 `docs/rom-local-storage-plan-claude.md`（997 行）。
> 本文只做对比与建议，**未改任何源码、未打包**。

---

## 0. 一句话汇报

**能做，但「永久存在手机本地、永不重下」在飞牛内置浏览器里做不到无条件保证。** 两份方案在核心判断上高度一致，分歧主要在于「gzip 优先级」和「mtime 换键是不是主因」。我（大肥鱼）综合后的建议是：

> **先诊断（P0）不猜 + 尽早做 gzip（P2）+ 开关/缓存加固（P1）进 1.1.3-3；FSA 下载到手机做实验（P4），不承诺永久。**

---

## 1. 两份方案的核心共识

| 议题 | 大肥鱼版 | Claude 版 | 是否一致 |
|---|---|---|---|
| 现状实现 | IDB Blob 自管缓存，键 `gameId@size-mtime`，24 条/512MB/64MB 单文件 | 同上，且指出命中不刷新 at = 实际是 FIFO 不是 LRU | ✅ Claude 更细 |
| 「隔一段就丢」主因排序 | mtime 换键（嫌疑最大）> 无 persist > 24 条淘汰 | WebView 回收/origin 分裂 > 24 条+FIFO > mtime 换键 | ⚠️ 排序不同（见 §2） |
| mtime+prune 链 | 成立，可能主因 | 成立但**局部、非主因**（备份 mtime 是历史时间，不会周期性变；只影响单个游戏） | ⚠️ 分歧点 |
| persist() | 建议申请一次，WebView 大概率被拒 | 更悲观：Android WebView 的 DURABLE_STORAGE 直接 DENIED（Chromium issue 40431493） | ✅ Claude 更准 |
| 「下载到手机本地」 | 安卓 WebView 不能持久存文件（初版判断） | WebView 132+ 可用 FSA，但需手势/授权、不静默 | ⚠️ 已核实并更正我的文档（见 §3） |
| gzip 压缩传输 | P1，值得做（46% 压缩率） | P2，**投入产出比最高、建议尽早做** | ⚠️ 优先级不同 |
| OPFS / Service Worker | 不推荐 | 不推荐（不解决 WebView 清库） | ✅ |
| 内容 hash | 视诊断结果 | 视诊断结果，先做「同尺寸复用」过渡 | ✅ |
| 版本铁律 | 只改后缀 1.1.3-3 | 同 | ✅ |

---

## 2. 关键分歧一：mtime 换键到底是不是主因

- **我的初版判断**：缓存键含 mtime，任何后台任务 touch 一下 ROM，键就变，`romCachePrune()` 又删掉旧键 → 静默重下。嫌疑最大。
- **Claude 的反驳（有数据支撑）**：备份里 287 个 ROM 的 mtime 大多是 2001–2022 的历史时间，**没有周期性被 touch 的迹象**；这条链只影响「单个游戏重下一次」，不能解释「整库/多个游戏反复丢失」。

**我的裁定**：Claude 对，我把 mtime 排第一是过度推测。mtime 换键是**真实存在的局部缺陷**（需要修），但不是「隔一段时间整库丢」的主因。更可能的主因是：
1. WebView 在空间压力下回收 IndexedDB（`persist()` 在 WebView 里基本无效）；
2. 手机在 LAN / 中继之间切换，`location.origin` 变了 → IndexedDB 本来就是两套；
3. 24 条上限 + 命中不刷新 at（FIFO 而非 LRU）→ 老游戏被误淘汰。

这三个才符合「隔一段时间」和「不报错」的现象。**所以第一步必须是诊断，不是直接改缓存算法。**

---

## 3. 关键分歧二：能不能「下载到手机本地」——我查错了，已更正

我初版写「安卓 WebView 全不支持 File System Access API」，**这是错的**。核实后：

- [Chrome 官方博客](https://developer.chrome.com/blog/new-in-chrome-132)（2025-01-14）明确：**Chrome 132 起 File System Access API 在 Android 和 WebView 可用**；[Chrome Q1 2025 博客](https://developer.chrome.com/blog/new-in-chrome-video-q1-2025) 和 [Cordova issue #1776](https://github.com/apache/cordova-android/issues/1776) 同样确认 WebView 132+ 支持 `showSaveFilePicker` / `showOpenFilePicker`。
- 但 [caniuse](https://caniuse.com/native-filesystem-api) 仍把 Chrome for Android 标为 not supported（含 157），口径冲突；且这些 API 要求安全上下文、用户手势，重启后权限常变回 `prompt`，需用户再授权。飞牛内置浏览器的实际 WebView 版本未知。

**裁定**：Claude 的「实验性支持、不承诺」是准确表述。我已经把我那份文档的相关段落更正了（§3.2）。结论不变：**这条路只能做兜底实验，不能当默认方案**；真机第一件事是查 `typeof showSaveFilePicker` 和 UA/WebView 版本。

---

## 4. 两者互补、Claude 明显更细的地方

这些我要如实标出来，供老大判断文档质量：

1. **FIFO vs LRU**：Claude 发现 `romCacheRead()` 命中后不更新 `at`，`romCachePrune()` 按写入时间淘汰 —— 常玩的老游戏也会被「下载得早」误伤。这是代码里最确定、最可复现的缺陷，我的初版漏了。
2. **origin 分裂**：Claude 指出 LAN（`http://192.168.x.x`）和中继（`https://xxx.fnos.net`）是两个 origin，IndexedDB 不共享 —— 可能根本不是「丢」，而是「换了个入口看到空库」。这个视角我完全没提。
3. **EJS 不会重复存一份 ROM**：Claude 走查确认 blob URL 下 EJS 的缓存判断 `parseFloat(undefined)=NaN` 为 false，不会二次存储。排除了一个潜在嫌疑人。
4. **诊断字段设计**：Claude 给出了完整的诊断 JSON（origin/UA/WebView 版本/persisted/estimate/DB keys/hit/writeError），并强调不记录完整 URL/token、默认关闭、不破坏「完全离线无遥测」承诺。
5. **gzip 实现细节**：`-gz` 变体 ETag、`Vary: Accept-Encoding`、Range/HEAD 跳过 gzip、并发限制、`RETROTOYS_ROM_GZIP=0` 一键回滚 —— 这些我没展开，Claude 给得很完整。

---

## 5. 综合建议（供拍板）

### 5.1 优先级重排（结合两份意见）

| 优先级 | 动作 | 理由 | 进哪个版本 |
|---|---|---|---|
| **P0** | 诊断日志 + 状态面板（默认关闭，`?diag=1` 开启） | 先分清 WebView 回收 / origin 分裂 / 24 条 FIFO / mtime 换键，不猜 | 可以先做，测试期用 |
| **P2** | 服务端 gzip（带回滚开关） | **不依赖缓存是否持久**，32MB 在 2Mbps 下 128s→30s，是「缓存丢了」最直接的止损 | 尽早，独立发布 |
| **P1.1** | 用户开关 + 缓存状态 + 清理入口 | 老大要的「开关」；默认保持开，用首次提示告知 | 1.1.3-3 |
| **P1.2** | 缓存加固：命中刷新 LRU、提高上限（动态 quota）、同尺寸复用、写入前预清理、失败可见、pin 常用游戏 | 修掉 FIFO 误伤、mtime 空变、配额死局 | 1.1.3-3 |
| **P3** | 内容 hash（仅在 P0 证明 mtime 频繁空变时） | 正确但偏重，先做同尺寸复用过渡 | 视诊断 |
| **P4** | 导出/导入 + FSA 实验（WebView 132+） | 满足「下载到手机」诉求，但需真机验证，不承诺永久 | 1.1.3-4 实验 |

**明确不做**：OPFS 迁移、Service Worker 重写、全量预载 3.2GB、原生桥接（超范围）。

### 5.2 给老大的三个拍板选项

1. **保守型（推荐）**：先做 P0 诊断版 + P2 gzip。诊断版正常玩两三天拿到日志，再决定 P1 怎么做。gzip 独立先上，立刻缓解 2Mbps 的重下痛苦。
2. **一步到位型**：P0 + P2 + P1 一起进 1.1.3-3。好处是一次搞定，坏处是没诊断就改了缓存策略，万一主因是 origin 分裂就白改。
3. **只解决下载慢**：只做 P2 gzip。缓存该丢还丢，但每次重下从 2 分钟变半分钟。

我的意见：**选 1**。诊断成本很低（半天），能避免「按错误假设改一堆代码」。

---

## 6. 下一步需要老大确认

1. 选哪个拍板选项（保守 / 一步到位 / 只做 gzip）？
2. P1 开关默认状态：保持「默认开启 + 提示可关」（我建议）还是「默认关闭，明确同意才缓存」？
3. P4「下载到手机」是否值得花时间做实验功能？（我的意见：先不做，等 P0/P2 见效）
4. 诊断日志是否允许写 NAS（仅 origin/path/元数据，不记 URL/token，默认关闭）？

**按惯例，我不动代码，等老大逐节确认。**
