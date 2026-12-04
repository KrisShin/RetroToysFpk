# RetroToys 飞牛复古模拟器应用 · 方案框架

> 状态：**框架草案 v0.1**，仅用于逐节讨论细化，未定稿、未开工。
> 定稿后另出《实施文档》，再按文档落实。
> 最后更新：2026-12-04

---

## 0. 前置条件核对

| 项 | 状态 | 备注 |
|---|---|---|
| 开发者账号 | ✅ 已注册并激活 | 老大已完成 |
| 开发者中心创建应用 | ✅ 已创建 | **appname = `RetroToys`**，网关路径 `/app/RetroToys`、入口 ID `RetroToys.Application`、共享目录 `RetroToys/roms` |
| 本机注册为测试设备 | ✅ 已完成 | 可装 `--nosign` 本地包 |
| 开发者证书 | ❓ 待确认 | `fnpack cert status` 目前显示未配置。未导入证书只能 `--nosign` 本地调试，**不能上架** |
| fnOS 版本 | ✅ 1.2.1202 | 高于统一网关要求 1.1.3100，也高于 JS SDK 要求的 1.2.0401 |
| fnpack 版本 | ⚠️ 1.3.3 | 官方最新 1.3.4，支持签名，可升级也可不升 |
| 代码仓库 | ✅ 已建 | <https://github.com/KrisShin/RetroToysFpk>（公开），文档在 `docs/` |

**待老大确认**：
- [ ] 商店显示名称用「RetroToys」还是中文名（如「复古玩具」）？
- [ ] 证书是否已申请？CSR 生成、上传、下载证书这三步做到哪了？

---

## 1. 产品定位与范围

### 1.1 一句话定位
把开源复古模拟器做成飞牛原生应用：**ROM 放 NAS，浏览器/手机打开即玩，存档跟着账号走**。

### 1.2 机型矩阵（待定稿）

分三档，先定「首发支持」和「明确不支持」，避免商店描述与实物不符。

| 档位 | 机型 | 对应 core | 浏览器端可行性 | 首发 |
|---|---|---|---|---|
| **轻量** | NES / SNES / GB / GBC / GBA / MD / SMS / GG / PCE / 街机(CPS1/2/FBNeo) / Atari2600 / 7800 / Lynx / WS / NGP / Coleco / Vectrex / C64 / ZX / CPC / Amiga | fceumm、nestopia、snes9x、gambatte、mgba、genesis_plus_gx、picodrive、smsplus、mednafen_pce、fbneo、fbalpha2012_cps1/2、stella2014、prosystem、handy、mednafen_wswan、mednafen_ngp、gearcoleco、beetle_vb、vice_x64、fuse、cap32、crocods、puae | ✅ 稳 | 是 |
| **中量** | PS1 / N64 / NDS / 3DO / Jaguar / Saturn | pcsx_rearmed、mednafen_psx_hw、mupen64plus_next、melonds、desmume、opera、virtualjaguar、yabause | ⚠️ 吃客户端性能，弱机掉帧 | 是（标注「建议中高配电脑/平板」） |
| **重量** | 3DS / GC / Wii / PS2 / PSP | Citra 无 WASM；Dolphin WASM 实验性；ppsspp 需 SharedArrayBuffer | ❌ 浏览器端不可行 / 不可靠 | **否** |

**建议明确写进商店描述的边界**：
- 不支持 3DS / GameCube / Wii / PS2
- PSP 视网关能否透传 COOP/COEP 响应头再定（见 §7 风险 R1）
- 不内置、不提供任何 ROM 与 BIOS 下载

### 1.3 与在架 NES 应用的差异
商店已有「ABXY 复古游戏库」「小牛霸王学习机」。差异化不靠机型数量堆砌，靠这三点：
1. **手机端横屏 + 触屏手柄**（`feature.app.pageOrientation: landscape` + 自绘顶栏）
2. **ROM 目录走飞牛原生授权选择器**（点两下授权 `/vol1/xxx/roms`，不用手填路径）
3. **存档跟账号走**（网关注入 `X-Trim-Userid`，一人一份存档，NAS 端持久化）

---

## 2. 形态决策：原生 fpk vs Docker fpk（待拍板）

### 2.1 两条路的客观对比

| 维度 | 原生 fpk（Node + 静态前端） | Docker fpk |
|---|---|---|
| 包体积 | ~101 MB（32 core 离线资源 + 前端 + 后端） | 镜像 2 GB+，用户拉取慢 |
| 架构支持 | `platform=all` 真成立（Node/wasm 与 CPU 架构无关） | 必须 `linux/amd64` + `linux/arm64` 双架构镜像，否则只能 x86 |
| 依赖 | `install_dep_apps=nodejs_v24` | 依赖用户已装 Docker（系统自带，非应用中心可声明依赖） |
| 统一网关 | 直接监听 `${TRIM_APPDEST}/app.sock` | 需把 `${TRIM_APPDEST}` 挂进容器，容器内建 socket |
| 升级 | 换 fpk 重装 | 可只换镜像 tag，但要处理 compose 变更 |
| 审核 | 干净，无 root、无特权 | 需说明镜像来源、数据卷、是否有特权 |
| 调试成本 | 低，本机 node 直接跑 | 高，多一层容器网络与权限 |
| 扩展性 | 想加新 core 要重新打包发版 | 换镜像即可 |

### 2.2 三个候选方案

- **方案 A：纯原生**（推荐）
  一个 fpk 搞定全部。简单、体积小、双架构、审核干净。
- **方案 B：纯 Docker**
  直接包 RomM 或 RetroArch 容器。功能最全（刮削、多用户、netplay、3DS 串流），但 2 GB+ 镜像、双架构难、审核解释成本高。
- **方案 C：原生主包 + Docker 可选附属包**（分两期）
  首发只做 A；二期再加一个独立 fpk 做「进阶模式」，用户自愿装。

**我的倾向：A 首发，C 作为二期路线图写进商店描述，B 直接排除。** 理由：模拟器本身在浏览器跑，NAS 端只是发文件和存存档，用 Docker 是纯粹的成本，没有收益；只有 3DS/串流这类「必须服务端算力」的才值得容器化，而那一档我们已经决定首发不支持。

> 待老大拍板：A / B / C。

---

## 3. 技术架构

### 3.1 组成
```
┌─────────────────────────────────────────────┐
│ 浏览器 / 飞牛桌面窗口 / 飞牛 App              │
│  ├ index.html  游戏库（封面墙 + 机型筛选）    │
│  └ play.html   播放页（EmulatorJS 画布）      │
└──────────────┬──────────────────────────────┘
               │ HTTP / WebSocket，路径 /app/RetroToys/*
┌──────────────▼──────────────────────────────┐
│ 飞牛统一网关（校验 NAS 登录态，注入用户 Header）│
└──────────────┬──────────────────────────────┘
               │ unix socket: ${TRIM_APPDEST}/app.sock
┌──────────────▼──────────────────────────────┐
│ Node 后端（零 npm 依赖，node:http）           │
│  ├ 静态资源（含离线 EmulatorJS）              │
│  ├ ROM 扫描 / 流式下载（Range）               │
│  ├ 存档读写（SRAM + 即时存档，按 uid 隔离）    │
│  └ BIOS 管理                                  │
└──────────────┬──────────────────────────────┘
               │
   ${TRIM_DATA_SHARE_PATHS}          ${TRIM_PKGVAR}
   roms/（用户放 ROM）                saves/{uid}/（存档）
```

### 3.2 关键设计取舍

- **模拟器跑在浏览器，不在 NAS**：NAS 只做文件服务。4 核 N100 服务端跑模拟器只能一对一，浏览器方案可以多人同时玩。
- **零 npm 依赖后端**：只用 `node:http`/`node:fs`/`node:crypto`。避免 `node_modules` 进包，也避免审核时的供应链疑问。
- **EmulatorJS 完全离线**：把 `data/`（loader.js、emulator.min.js/css、cores、localization、compression）打进包内，`EJS_pathtodata` 指本地。不依赖 cdn.emulatorjs.org，内网/离线可用。
- **core 按需打包**：只打矩阵里声明支持的 core，每个 core 需要 `-wasm.data` + `-legacy-wasm.data` 两份（兼容不支持 WebGL2 的浏览器）。实测 32 个 core 双份 ≈ 101 MB。
- **存档接管**：EmulatorJS 提供 `EJS_onSaveState` / `EJS_onLoadState` / `EJS_onSaveSave` / `EJS_onLoadSave` 四个钩子，返回即接管内置的 IndexedDB 行为，改为上传到 NAS。默认关闭 IndexedDB（`EJS_disableDatabases`）。

### 3.3 为什么不用「服务端模拟 + 串流」
3DS/GC 需要真实 CPU 算力，N100 上 Citra 跑不满速，串流还要 WebRTC 或 noVNC，复杂度翻倍且体验不稳。等二期用 Docker 单独做，不进主包。

---

## 4. 与飞牛系统的集成点（逐条落实清单）

| # | 集成点 | 做法 | 依据 |
|---|---|---|---|
| 4.1 | 桌面入口 | `app/ui/config` 里 `.url["RetroToys.main"]`，`type: iframe`、`gatewayPrefix: /app/RetroToys`、`gatewaySocket: app.sock`、`url: /app/RetroToys` | 统一网关文档 |
| 4.2 | 手机端体验 | `feature.app`：`pageOrientation: landscape`、`navigationStyle: custom`、`statusBarStyle: hidden`、`backgroundColor: 111111`、`hideCopyLink: true` | 应用入口文档；需飞牛 App ≥1.36.0 |
| 4.3 | 用户身份 | 读网关 Header `X-Trim-Userid` / `X-Trim-Username` / `X-Trim-Isadmin`，**不信客户端传的 uid** | 统一网关文档 |
| 4.4 | ROM 目录授权 | `micro_app=true` + `@trimjs/web-app` SDK 的 `pickUserFile({directory:true})`；后端用 `trim.file.getUserAccessibleFolders` 按 uid 查授权目录 | 开放 API 文档；需 `api-scope: ["trim.file.userAccess"]` |
| 4.5 | 共享目录兜底 | `config/resource` 声明 `data-share: [{name: "RetroToys/roms"}, {name: "RetroToys/saves"}]`，用户可在文件管理器直接拖 ROM | 应用资源文档 |
| 4.6 | 运行权限 | `config/privilege`: `run-as=package`（**绝不 root**，root 长期 Web 服务不能上架） | FAQ |
| 4.7 | 运行时 | `install_dep_apps=nodejs_v24`，`cmd/main` 里 `export PATH=/var/apps/nodejs_v24/target/bin:$PATH` | 运行时文档 |
| 4.8 | 生命周期 | `cmd/main` 处理 start/stop/status；status 未运行 `exit 3`；失败原因写 `$TRIM_TEMP_LOGFILE` 并非零退出 | 应用框架文档 |
| 4.9 | 平台配置 | 前端 `sdk.getPlatformConfig()` 读主题/语言，跟随系统深色模式 | 平台配置文档 |

### 4.1 的待定细节
- 入口 ID 已定 `RetroToys.Application`（与 `desktop_applaunchname` 保持一致）
- `control.accessPerm` 用 `editable`（用户可改可见性）还是 `readonly`

### 4.4 的待定细节
- 是否**同时**保留「应用设置里手动授权目录」这条老路（`disable_authorization_path=false`），让用户两种方式都能用
- ROM 目录允许授权多个，还是只允许一个（影响库扫描逻辑与去重）

---

## 5. 数据模型与存储

### 5.1 目录布局
```
${TRIM_DATA_SHARE_PATHS[0]}    /vol1/.../RetroToys/roms    ← 用户放 ROM
${TRIM_DATA_SHARE_PATHS[1]}    /vol1/.../RetroToys/saves   ← 可选，存档备份可见
${TRIM_PKGVAR}/                /vol1/@appdata/RetroToys/      ← 运行时数据
    ├ saves/{uid}/{gameId}/{slot}.state|.sram
    ├ config/{uid}/favorites.json, settings.json
    ├ bios/{system}/
    ├ library.json               ← 扫描结果缓存
    └ app.pid / info.log
```

### 5.2 标识
- `gameId = md5(rootIndex + ":" + relPath).slice(0,12)` —— 相对路径哈希，**不含 inode、不含设备号**（FAQ 明确禁止用 inode 长期识别）
- 用户标识用网关 uid，不用用户名（用户名可改）

### 5.3 存档
| 类型 | 文件 | 触发 | 大小 |
|---|---|---|---|
| SRAM（游戏内存档） | `{gameId}/auto.sram` | 游戏内保存后、退出时、每 60s | 几 KB ~ 几百 KB |
| 即时存档 | `{gameId}/{slot}.state` | 用户点「存档」，slot = quick/1-9 | 几十 KB ~ 几 MB |
| 缩略图 | 随 state 一起 | 存档时截屏 | 可选 |

> 待定：即时存档是否带截图（好看但体积翻倍）、每个游戏保留几份、是否做「云存档冲突提示」

### 5.4 BIOS
部分机型需要 BIOS（PS1、PCE-CD、Amiga、C64、NDS 部分）。策略待定：
- 方案 i：用户自己把 BIOS 文件放进 `bios/{system}/`（合法、干净）
- 方案 ii：应用内提供上传界面
- **不做**：随包分发任何 BIOS（版权问题，审核风险）

---

## 6. 里程碑拆分

> 每个里程碑都要有明确验收标准，做完才进下一个。

### M0 决策与文档（当前）
- 产出：本框架定稿 + 《实施文档》
- 验收：§2 形态、§1.2 机型矩阵、§9 未决问题全部拍板
- **不写代码**

### M1 骨架跑通（最小可验证闭环）
- 范围：统一网关 + 静态首页 + 1 个 core（NES）+ 手动指定单个 ROM 文件
- 验收：`--nosign` 装到本机，桌面图标点开能看到页面，能玩一局 NES，刷新后能读档
- 风险验证：网关 socket、Header 注入、静态资源路径

### M2 游戏库
- 范围：ROM 目录扫描、机型识别、封面墙、搜索排序、收藏
- 验收：放 50 个跨机型 ROM，识别率 ≥95%，列表 1 秒内出

### M3 授权与多用户
- 范围：`micro_app` + SDK 目录选择器、按 uid 隔离存档、管理员/普通用户区分
- 验收：两个飞牛账号分别登录，存档互不可见；普通用户不能改全局设置

### M4 机型铺开 + 手机端
- 范围：全部首发 core、手柄支持、触屏虚拟按键、横屏、全屏
- 验收：手机上玩 GBA 手感可用；蓝牙手柄即插即用

### M5 上架
- 范围：签名、商店截图、描述文案、审核说明
- 验收：开发者中心解析通过 → 审核通过 → 发布上线

### 二期（不进首发）
- Docker 附属包（RomM / RetroArch 串流）
- PSP（若 COOP/COEP 可通过网关）
- 金手指、Netplay、刮削

---

## 7. 风险清单

| # | 风险 | 影响 | 应对 |
|---|---|---|---|
| R1 | 网关是否透传 `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` 响应头 | PSP(ppsspp)、DOS(dosbox_pure) 需要 SharedArrayBuffer，不透传就跑不了 | M1 阶段实测；不行则这两类走端口直连或放弃 |
| R2 | 飞牛 App WebView 里 WebGL2 性能与手柄 API | 手机端体验可能不达标 | M4 真机验证；退路是降低默认分辨率/关 shader |
| R3 | `EJS_fixedSaveInterval` 在 stable 版失效 | 自动存档不生效 | 自建 `setInterval` 调 `getSaveFile()` |
| R4 | 大 ROM（PS1 700MB）流式下载与 Range | 内存爆、拖动进度条失败 | 后端实现 206 Range，不整文件读入内存 |
| R5 | 审核对「模拟器」品类的态度 | 可能被拒或要求补充说明 | 明确不含 ROM/BIOS、不含破解、仅提供运行环境；参考在架两个 NES 应用的描述口径 |
| R6 | 包体积 101 MB | 下载慢、审核关注 | 可选：首发只带轻量档 core（~40 MB），中量档做「按需下载」（但需联网，与离线冲突）→ 待定 |
| R7 | 存档格式与 EmulatorJS 版本绑定 | 升级 EmulatorJS 可能导致旧存档不兼容 | 存档目录带版本号；升级前做迁移测试 |
| R8 | 多用户并发扫描大目录 | CPU 打满 | 扫描结果缓存 + 增量刷新 + 并发限流 |

---

## 8. 上架材料清单

- [ ] 签名后的 `.fpk`（`fnpack build`，非 `--nosign`）
- [ ] 应用图标（ICON.PNG 256×256、ICON_256.PNG）
- [ ] 商店截图（桌面端游戏库、播放页、手机端横屏、存档界面，至少 4 张真实截图）
- [ ] 商店描述文案（含机型支持清单、明确不支持项、ROM 需自备声明）
- [ ] 更新说明 changelog
- [ ] 审核说明（核心功能、验证步骤、依赖条件）
- [ ] 隐私说明（是否联网、是否收集数据、封面图是否走外网）

> 待定：封面图刮削如果走 `thumbnails.libretro.com`，属于「应用会联网」，需要在描述和隐私说明里写清楚；也可以做成可关闭选项，默认关闭。

---

## 9. 未决问题（需要老大拍板）

1. ~~**appname**~~ ✅ 已定：`RetroToys`。**商店显示名**用英文还是中文？
2. **形态**：A 纯原生 / B 纯 Docker / C 原生+Docker 二期？（我倾向 A）
3. **首发机型范围**：轻量档 only，还是轻量+中量一起上？（我倾向一起上，但商店描述标注性能要求）
4. **包体积策略**：全量 101 MB，还是首发只带轻量档 ~40 MB？（我倾向全量，一次到位）
5. **ROM 授权方式**：SDK 目录选择器 / 应用设置手动授权 / 两者都要？
6. **BIOS**：用户自备放目录 / 应用内上传界面 / 都要？
7. **封面刮削**：默认关闭还是默认开启？走外网还是内置缩略图库？
8. **存档**：是否带截图？保留几份？要不要「云存档」概念（多设备同步）？
9. **是否做触屏虚拟按键**（手机端必需，但工作量大）？
10. **二期 Docker 附属包**是否现在就写进路线图对外承诺？

---

## 附：调研依据

- 官方文档：<https://developer.fnnas.com/docs/>
- 开放 API：<https://developer.fnnas.com/api/>
- EmulatorJS：<https://github.com/EmulatorJS/EmulatorJS>（GPLv3，v4.2.3，48 个 core）
- 参考实现：`chickenbox/EmulatorFpk`（gitee，EmulatorJS 方案，依赖公网 CDN——我们要解决的就是这个）
- 本机实测：32 core 双份 wasm ≈ 101 MB；fnOS 1.2.1202；Node v24.22.3 已装
