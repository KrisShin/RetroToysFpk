# RetroToys 飞牛复古游戏站 · 方案框架

> 状态：**v1.0 已实现**，本文记录最终架构与关键决策。
> 最后更新：2026-12-04

---

## 0. 前置条件核对

| 项 | 状态 | 备注 |
|---|---|---|
| 开发者账号 | ✅ 已注册并激活 | |
| 开发者中心创建应用 | ✅ 已创建 | `appname = com.kris.retrotoys`、公开网关路径 `/app/com-kris-retrotoys`、入口 ID `com.kris.retrotoys.Application` |
| 本机注册为测试设备 | ✅ 已完成 | 可安装 `--nosign` 本地包 |
| 开发者证书 | ✅ 已导入 | `.secrets/developer.{key,crt}`，有效期至 2027-12-04；`tools/package.sh` 默认签名 |
| fnOS 版本 | ✅ 1.2.1202 | 满足统一网关与 App 容器要求 |
| fnpack | ✅ 1.3.4 | 支持 `build --nosign` 与正式签名 |
| 代码仓库 | ✅ 已建 | <https://github.com/KrisShin/RetroToysFpk> |

---

## 1. 产品定位与范围

### 1.1 一句话定位

把开源复古模拟器做成飞牛原生应用：**ROM 放 NAS，浏览器 / 手机打开即玩，存档跟着账号走。**

### 1.2 机型矩阵（最终）

首发只做**轻量档**，共 29 种系统、29 个核心：

| 系统 | 核心 | BIOS |
|---|---|---|
| FC / NES（含 FDS） | fceumm、nestopia | 否 |
| SFC / SNES | snes9x | 否 |
| Game Boy / GBC | gambatte、mgba | 否 |
| Game Boy Advance | mgba | 可选 |
| MD / Genesis | genesis_plus_gx、picodrive | 否 |
| 32X | picodrive | 否 |
| Master System / Game Gear | smsplus、genesis_plus_gx | 否 |
| SG-1000 / SC-3000 | genesis_plus_gx | 否 |
| Mega CD | genesis_plus_gx | 是 |
| 街机（CPS1 / CPS2 / FBNeo） | fbneo、fbalpha2012_cps1、fbalpha2012_cps2 | 是 |
| PC Engine | mednafen_pce | 否 |
| Neo Geo Pocket | mednafen_ngp | 否 |
| WonderSwan | mednafen_wswan | 否 |
| Atari 2600 / 7800 / 5200 | stella2014、prosystem、a5200 | 否 |
| Atari Lynx | handy | 是 |
| Virtual Boy | beetle_vb | 否 |
| ColecoVision | gearcoleco | 是 |
| Amiga | puae | 是 |
| Commodore 64 / VIC-20 / Plus/4 / 128 | vice_x64、vice_xvic、vice_xplus4、vice_x128 | 否 |
| Amstrad CPC | cap32、crocods | 否 |
| ZX Spectrum | fuse | 否 |
| ZX81 | 81 | 否 |

**明确不支持**：PS1、N64、NDS、3DO、Jaguar、Saturn、3DS、GameCube、Wii、PS2、PSP。商店描述必须与实物一致，不写「即将支持」。

### 1.3 差异化

1. 离线优先：EmulatorJS、核心、中文语言包全部打进 fpk，不依赖 CDN；封面可在需要时按 ROM 名称在线刮削（可关闭），不随包分发任何封面。
2. 原生共享目录：ROM 直接放 `com.kris.retrotoys/roms`，无需在应用内逐目录授权。
3. 存档跟账号走：网关注入 uid，`saves/{uid}/` 一人一份，NAS 持久化。
4. 手机可用：离线运行时 + 横竖屏自适应 + 手柄支持。

---

## 2. 形态决策：纯原生 fpk

**结论：方案 A，纯原生 fpk（Node + 静态前端）。**

| 维度 | 结论 |
|---|---|
| 模拟器位置 | 浏览器端运行，NAS 只负责文件与存档 |
| 包体积 | 约 39 MB（29 个 4.3.0-pre plain wasm 核心 ≈34 MB + 前端 + 后端 + 码库；开发目录同样只保留 plain） |
| 架构 | `platform=all`，Node 与 wasm 均与 CPU 架构无关 |
| 依赖 | `install_dep_apps=nodejs_v24` |
| 权限 | `run-as=package`，非 root |
| Docker | 首发不用；二期如需服务端串流再单独出包 |

---

## 3. 技术架构

```text
┌─────────────────────────────────────────────┐
│ 浏览器 / 飞牛桌面窗口 / 飞牛 App              │
│  ├ index.html  游戏库（封面墙 + 机型筛选）    │
│  └ play.html   播放页（EmulatorJS 画布）      │
└──────────────┬──────────────────────────────┘
               │ HTTP，/app/com-kris-retrotoys/*
┌──────────────▼──────────────────────────────┐
│ 飞牛统一网关（校验登录态，注入用户 Header）    │
└──────────────┬──────────────────────────────┘
               │ Unix Socket: ${TRIM_APPDEST}/app.sock
┌──────────────▼──────────────────────────────┐
│ Node 后端（零 npm 依赖，node:http）           │
│  ├ 静态资源 + 离线 EmulatorJS                │
│  ├ ROM 扫描 / Range 流式下载                 │
│  ├ 存档读写（按 uid 隔离）                    │
│  └ BIOS 管理（管理员上传）                    │
└──────────────┬──────────────────────────────┘
               │
   TRIM_DATA_SHARE_PATHS             TRIM_PKGVAR
   roms/（用户放 ROM）               config/、bios/、pid、log
   saves/（用户可见存档）
```

### 3.1 关键取舍

- **零 npm 依赖**：仅使用 `node:http` / `node:fs` / `node:crypto`，无 `node_modules`，降低供应链与审核风险。
- **完全离线**：`EJS_pathtodata = new URL("emulatorjs/", document.baseURI).href`，不请求 `cdn.emulatorjs.org`；4.3 loader 会给相对路径补 `../`，页面又注入 `<base>`，因此必须传绝对 URL。
- **只保留 plain 核心**：`tools/build-www.sh` 只复制 `<core>-wasm.data`，开发目录与交付物一致（29 个约 34 MB）；`tools/package.sh` 仍保留 staging 裁剪作为旧工作区/手动放入变体的防御。前端强制 `webgl2Enabled=enabled`、`ejs_threads=disabled`，且 min.js 固定拼 plain 文件名，不会请求不存在的变体。
- **存档接管**：使用 `EJS_onSaveState` / `EJS_onLoadState` / `EJS_onSaveSave` / `EJS_onLoadSave` 四个钩子上传 NAS；4.3 不再传递 `EJS_disableDatabases`，改用 `EJS_cacheConfig.enabled=false` 关闭 EJS 自带缓存（ROM 由 `RT_ROM_CACHE` 管理）。
- **自动存档**：EmulatorJS 的 `EJS_fixedSaveInterval` 不可靠，前端自建 60 秒定时器调用 `getSaveFile()`。
- **连发**：4.3 新增 `Autofire` / `Autofire Interval`，通过「控制设置」按按键开启，默认 100ms；键盘、虚拟手柄、物理手柄统一走该状态。

---

## 4. 与飞牛系统的集成点（最终实现）

| # | 集成点 | 实现 |
|---|---|---|
| 4.1 | 桌面入口 | `app/ui/config`：`type=iframe`、`gatewayPrefix=/app/com-kris-retrotoys`、`gatewaySocket=app.sock`、`url=/app/com-kris-retrotoys/`、`allUsers=true` |
| 4.2 | 手机端容器 | `feature.app`：`navigationStyle=default`、白字、`navigationBarBackgroundColor=0d1017`、`backgroundColor=0d1017`、`pageOrientation=auto`、`desktopMode=auto` |
| 4.3 | 用户身份 | 只读网关 Header `X-Trim-Userid` / `X-Trim-Username` / `X-Trim-Isadmin`；缺失时 401，不降级为本地管理员 |
| 4.4 | ROM 目录 | `config/resource` 声明 `com.kris.retrotoys/roms`、`com.kris.retrotoys/saves`；`disable_authorization_path=true`，不使用 SDK 目录选择器 |
| 4.5 | 运行权限 | `config/privilege`：`run-as=package` |
| 4.6 | 运行时 | `install_dep_apps=nodejs_v24`；`cmd/main` 将 `/var/apps/nodejs_v24/target/bin` 置于 PATH 首位 |
| 4.7 | 生命周期 | `cmd/main` 处理 start / stop / status；等待 Socket 最多 15 秒；失败写入 `$TRIM_TEMP_LOGFILE` 并非零退出；status 未运行 `exit 3` |
| 4.8 | 网关路由 | 服务端兼容带 `/app/com-kris-retrotoys` 前缀与不带前缀两种请求 |

> **公开网关路径不能含点号。** 包名（`manifest` 的 `appname`）可以是 `com.kris.retrotoys`，但飞牛会把 appname 中的 `.` 归一化为 `-` 作为公开路径（SAC 条目的 `url.fnDomain` 同样是 `com-kris-retrotoys`）。`gatewayPrefix` 必须写成归一化后的 `/app/com-kris-retrotoys`：若直接写 `/app/com.kris.retrotoys`，应用中心不会把 `gatewayPrefix` / `gatewaySocket` 写入 SAC 条目，统一网关找不到 upstream，打开应用只会得到 9 字节的纯文本 `not found`（表现为黑屏 + 左上角 notfound）。

> 本期不注册文件打开方式，不申请 `trim.file.userAccess`，因此 `disable_authorization_path=true`。

---

## 5. 数据模型与存储

```text
${TRIM_DATA_SHARE_PATHS[0]}    com.kris.retrotoys/roms      ← 用户放 ROM
${TRIM_DATA_SHARE_PATHS[1]}    com.kris.retrotoys/saves     ← 存档 + 用户配置
    ├ {uid}/{gameId}/{slot}.state|.sram
    └ .retrotoys/config/{uid}/   ← favorites / settings / prefs（升级不丢）
${TRIM_PKGVAR}/
    ├ bios/{system}/
    ├ app.pid
    └ info.log
```

> 用户配置放在共享目录而不是 `TRIM_PKGVAR`：飞牛升级或重装 fpk 会清空包变量目录，
> 共享目录在 NAS 上长期保留。1.1.x 及更早版本的 `${TRIM_PKGVAR}/config/{uid}/`
> 会在首次读取时自动迁移到新位置。

### 5.1 标识

- `gameId = md5(rootIndex + ":" + relPath).slice(0, 12)`：只依赖相对路径，不依赖 inode。
- 用户标识使用网关 uid，不使用可变的用户名。
- 存档路径：`{saves}/{uid}/{gameId}/{slot}.state|.sram`。

### 5.2 存档

| 类型 | 文件 | 触发 |
|---|---|---|
| SRAM | `auto.sram` | 游戏内保存、每 60 秒、退出前 |
| 即时存档 | `quick.state`、`1.state`…`5.state` | 用户手动点击 |

### 5.3 BIOS

- 仅管理员可上传：`POST /api/bios/:system/:file` 校验 `X-Trim-Isadmin`。
- 存放于 `${TRIM_PKGVAR}/bios/{system}/`。
- **不随包分发任何 BIOS**，应用内不提供下载。
- 必需性分两级（见 1.2 表）：**必需**为 Mega CD、街机、Lynx、ColecoVision、Amiga，缺文件时核心直接拒绝启动；**可选**为 GBA，`mgba` 核心自带 HLE BIOS 替代实现，未上传时用内置实现运行，仅少数校验开机画面的游戏需要真实 BIOS。
- 播放页逻辑为「有则加载、无则跳过」：`app/www/js/play.js` 取 `/api/bios/:system` 的文件列表，只有存在 `.zip` 时才设置 `window.EJS_biosUrl`，缺失不阻塞启动。

---

## 6. 安全设计

| 项 | 做法 |
|---|---|
| 身份 | 只信网关 Header；Socket 模式下 `/api/*` 缺失 Header 直接 401 |
| 越权 | 所有存档/收藏/设置按 `uid` 分目录；BIOS 写操作要求管理员 |
| 路径穿越 | `safeJoin` 规范化并校验根目录；拒绝 `..` 与 NUL |
| Socket | 不再 `chmod 666`，仅应用运行用户与系统网关可连接 |
| 输入 | 设置白名单字段 + 类型/范围校验；收藏与游戏 ID 校验 |
| 网络 | 模拟器运行零外部请求、无遥测；仅在线封面刮削（用户主动或自动设置开启时）访问 GitHub/jsDelivr/gh-proxy |
| 进程 | `run-as=package`，无 root、无特权 |

---

## 7. 里程碑

| 阶段 | 内容 | 状态 |
|---|---|---|
| M0 | 方案与机型矩阵定稿 | ✅ |
| M1 | 网关 + 静态首页 + NES 跑通 | ✅ |
| M2 | ROM 扫描、机型识别、搜索排序、收藏 | ✅ |
| M3 | uid 隔离、管理员校验、设置白名单 | ✅ |
| M4 | 29 种机型、手柄、全屏、移动端布局 | ✅ |
| M5 | 签名、商店截图、描述、审核材料 | 🟡 签名包已构建，描述/审核/隐私文案已备，截图待补 |

### 二期（不承诺进首发）

- Docker 附属包（服务端串流 / 重量级机型）
- 金手指、Netplay、刮削
- 存档缩略图、多设备冲突提示

---

## 8. 风险清单

| # | 风险 | 应对 |
|---|---|---|
| R1 | 飞牛 App WebView 的 WebGL2 性能 / 兼容性 | 精简包只带 plain WebGL2 变体，且强制 `webgl2Enabled=enabled`；目标设备必须支持 WebGL2。不可用时不会回退 legacy，需在实机确认 |
| R2 | 包体积约 39 MB | 已裁剪到 29 个 4.3.0-pre plain 核心（≈34 MB）+ 约 13 MB 金手指码库；商店描述注明首次安装体积 |
| R3 | 审核对模拟器品类态度 | 明确不含 ROM/BIOS、不提供下载、仅运行环境 |
| R4 | EmulatorJS 升级导致存档不兼容 | 升级前做迁移测试；存档按扩展名与核心隔离 |
| R5 | 大目录扫描耗时 | 扫描结果内存缓存 + 手动/启动刷新 |
| R6 | 手机端无实体键盘 | 依赖 EmulatorJS 虚拟按键与手柄；M5 前真机验证 |

---

## 9. 上架材料清单

- [x] 可构建的完整源码（GPLv3）
- [x] `--nosign` 本地包与生命周期验证
- [x] 导入开发者证书并构建签名 `.fpk`
- [ ] 商店截图：桌面游戏库、播放页、手机端、存档界面（至少 4 张）
- [ ] 商店描述：机型清单、明确不支持项、ROM/BIOS 需自备
- [ ] 更新说明 changelog
- [ ] 审核说明：核心功能、验证步骤、依赖 `nodejs_v24`
- [ ] 隐私说明：不联网、不收集数据、无遥测

---

## 附：调研依据

- 官方文档：<https://developer.fnnas.com/docs/>
- 开放 API：<https://developer.fnnas.com/api/>
- EmulatorJS：<https://github.com/EmulatorJS/EmulatorJS>（GPLv3，v4.3.0-pre 验证批）
- 参考实现：`chickenbox/EmulatorFpk`（依赖公网 CDN，本项目改为全离线）
- 本机实测：29 个 4.3.0-pre plain 核心开发目录约 36 MB；fnOS 1.2.1202；Node v24.22.3
