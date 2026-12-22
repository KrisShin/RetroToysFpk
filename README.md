# RetroToys · 飞牛复古游戏站

把开源复古模拟器做成飞牛（fnOS）原生应用：**ROM 放 NAS，浏览器 / 飞牛桌面 / 手机 App 打开即玩，存档跟着账号走。**

- 应用名：`RetroToys`
- 包名（`appname`）：`com.kris.retrotoys`
- 仓库：<https://github.com/KrisShin/RetroToysFpk>
- 模拟器内核：[EmulatorJS](https://github.com/EmulatorJS/EmulatorJS) 4.3.0-pre（GPLv3，验证批），完全离线内置
- 接入方式：飞牛统一网关 `/app/com-kris-retrotoys`，Unix Socket `${TRIM_APPDEST}/app.sock`
- 注意：公开网关路径不能含点号；飞牛会把 `appname` 中的 `.` 归一化为 `-`，因此包名是 `com.kris.retrotoys`，URL 前缀是 `/app/com-kris-retrotoys`
- 运行权限：`run-as=package`，全程非 root
- 后端：Node.js（`nodejs_v24`），零 npm 依赖

## 当前状态

| 项 | 状态 |
|---|---|
| 功能开发 | ✅ 1.1.11 功能完成（29 种机型、游戏库、存档、BIOS、金手指账号同步 + 离线码库 + 中文描述/游戏名标记，移动端横屏优化，在线封面刮削与传输/并发优化） |
| 本地打包 | ✅ `fnpack build --nosign` 通过（29 机型 ≈39 MB） |
| 本地安装验证 | ✅ 生命周期脚本 / 网关 Socket / 用户身份校验已模拟验证 |
| 开发者证书与签名 | ✅ 证书已导入，`tools/package.sh` 默认构建签名包 |
| 商店文案与审核说明 | 🟡 已起草（[docs/02-store-listing.md](docs/02-store-listing.md)），截图待补 |

### 1.1.11 亮点

- **手机端游戏库布局重做**：顶栏改为「品牌 + 搜索/排序/图标操作」两行，解决窄屏下刮封面/扫描按钮竖排换行；机型筛选从多行列表改为单行横向滑动胶囊条；游戏列表改为紧凑双列卡片并从首屏直接展示；高级设置收进顶栏设置图标并以居中弹层展示；保留安全区适配，桌面端不变。

### 1.1.10 亮点

- **新增 5 种轻量机型**：SG-1000 / SC-3000、ZX81、Commodore VIC-20、Commodore Plus/4、Commodore 128（沿用 `genesis_plus_gx` 与四个新 `vice`/`81` 核心，整包增加约 4 MB）。
- **在线封面刮削**：游戏库新增「刮封面」按钮，自动/手动从 libretro-thumbnails 匹配并缓存封面；支持 29 种机型，本地自备封面仍然优先。
  - **列表缩略图**：游戏库卡片请求 `/api/boxart/:id?thumb=1`，服务端首次按需用 `vips` / ImageMagick 生成 360px WebP 缓存到 `.retrotoys/boxart/.thumbs/`（平均 270KB 原图降到约 15~30KB）；图像工具不可用时自动回退原图。列表仍使用浏览器懒加载，只请求可视区域附近的封面，避免中继下一次性下载几十 MB。
  - **多语言/多版本匹配**：GBA 读卡带编号（`gba-serials.json`）；GB/GBC/SNES/MD/32X 读 ROM 内部标题；所有有 libretro RDB 的机型支持 CRC32 反查官方标题（`app/server/title-db/`）；文件名自动去除全角/半角括号标签、汉化/中文版/日版/欧版等后缀、`v1.1`/`Rev 1` 等版本号，`&`/`_` 统一归一化；内置中文别名表与系列别名（`game-aliases-zh.json`）。
  - 在线刮削可在「高级设置」关闭。
- **传输优化**：静态 JS/CSS/金手指 JSON 与 API JSON 支持 gzip；带构建指纹的静态资源与 EmulatorJS 运行时改为长期缓存；ROM gzip 缓存访问时刷新 mtime，避免 30 天误删。
- **ROM 压缩等级**：实测 33 MB GBA 与多个 NES/GB ROM，gzip L6 与 L9 体积差约 0.3% 但快约 3 倍，默认等级从 9 调整为 6。
- **并发安全与缓存**：收藏/设置/偏好/金手指等用户配置写入按文件串行化，避免多标签页/多设备同时保存互相覆盖；用户配置读取增加 5 秒短缓存；扫描与存档列表读取并发化。
- **机型 Logo 与简写**：29 种机型统一使用短名（FC / SFC / GB / GBC / GBA / MD / 32X / SMS / GG / MCD / SG / 街机 / 2600 / 7800 / 5200 / PCE / NGP / WS / Lynx / VB / Coleco / Amiga / C64 / VIC / P4 / C128 / CPC / ZX / ZX81），配套 29 个按游戏机外观特征绘制的独立 SVG 徽标，用于游戏库侧栏、卡片角标、无封面占位与播放页标题；完整机型名保留在悬停提示中。
- **播放页拆分**：`play.js` 拆为 `play-core/background/touch/saves/cheats/audio/pad/diagnostics/view/cheatsync.js` 与入口 `play.js`，按顺序加载、共享全局作用域，未改动原有逻辑。
- **自动化测试**：新增 `tests/server.test.mjs`（`npm test`），覆盖静态/API/ROM 压缩缓存、播放页模块加载、并发写锁、设置校验、在线封面刮削（mock 上游）等。

### 1.1.9 亮点

- **手机横屏重做**：App 原生锁定竖屏，物理横屏时页面内部旋转 90°；header 固定在手机底部侧（浏览器顶栏对侧），游戏区居中，标题/按钮文字回正。
- **横竖屏偏好同步**：跟随「账号 + 游戏」配置保存到 NAS（与按键/连发/金手指同一套配置），进入游戏或恢复存档时自动还原。
- **防误触返回**：横屏返回按钮增加顶部安全距离，改为 3 秒内双击返回，第一下橙色高亮。
- **画面外状态**：帧率/加速/减速状态移到画面右上角外侧；取消全屏，改为「横屏/竖屏」按钮。

### 1.1.8 亮点

- **手机播放页顶栏**：系统名改用 GBA/SFC/MD 等缩写，竖屏顶栏由 115px 压到 47px、横屏 45px 压到 33px；标题与按钮不再折行，「布局」入口移入游戏内右上角菜单。
- **高清图标**：图标改用 1024px 母版下采样，修复手机桌面小图标发糊；补齐 manifest 与 192/512px 浏览器快捷方式图标。
- **设置可靠性**：NAS 设置读取超时/失败时不再用启动默认值回写；切后台用 `sendBeacon` 落盘；偏好只上传真正改过的字段，避免清空手柄布局。
- **iOS 稳定性**：切后台回到前台时立即保存即时状态并自动重进恢复，进度不丢；帧率/加速状态移到画面外，不遮挡游戏。
- **诊断**：新增每 10 秒核心帧率/音频状态/跳帧采样，便于定位「画面卡但 FPS 显示 60」。

### 1.1.7 亮点

- **金手指码库**：内置 libretro-database 转换的离线码库（16 个系统、11,774 个游戏、228,308 条代码），支持账号同步、手动输入与「从数据库导入」。
- **中文体验**：常用作弊码描述离线汉化（宝可梦系列全覆盖）；游戏名提供中文别名/系列前缀，德/法/西/意/日语言版本带地区标记，下拉框支持中英文搜索并记住每个 ROM 上次选择。
- **金手指前备份**：首次启用金手指前自动保存一份专用备份（优先即时存档，核心不支持时用游戏内存档），侧栏可一键恢复并自动关闭所有金手指。
- **核心升级**：25 个核心全部切换到 EmulatorJS 4.3.0-pre 构建，修复 `EmulatorJSGetState is not a function`，即时存档恢复可用。
- **缓存修复**：EmulatorJS 运行时改用带构建号的路径，彻底绕过浏览器/WebView 的旧 4.2.3 缓存。
- **稳定性**：启动时不再自动应用金手指；修复开始游戏白屏/卡死、音量/静音无效、mGBA 核心缺失、压缩 worker 卡 100% 等问题。

## 支持机型（29 种，仅轻量档）

| 平台 | 核心 |
|---|---|
| FC / NES（含 FDS） | fceumm、nestopia |
| SFC / SNES | snes9x |
| Game Boy / Game Boy Color | gambatte、mgba |
| Game Boy Advance | mgba |
| MD / Genesis、32X、Master System、Game Gear、Mega CD | genesis_plus_gx、picodrive、smsplus |
| 街机（CPS1 / CPS2 / FBNeo） | fbneo、fbalpha2012_cps1、fbalpha2012_cps2 |
| PC Engine | mednafen_pce |
| Neo Geo Pocket / WonderSwan | mednafen_ngp、mednafen_wswan |
| Atari 2600 / 7800 / 5200 / Lynx | stella2014、prosystem、a5200、handy |
| Virtual Boy / ColecoVision | beetle_vb、gearcoleco |
| Amiga / C64 / VIC-20 / Plus/4 / C128 / CPC / ZX Spectrum / ZX81 | puae、vice_x64、vice_xvic、vice_xplus4、vice_x128、cap32、crocods、fuse、81 |

**不支持**：PS1、N64、NDS、3DS、GameCube、Wii、PS2、PSP 等中重量级机型。这些平台要么超出浏览器端稳定模拟范围，要么对客户端性能要求过高，本版本不声明支持。

## 使用

1. 安装 `com.kris.retrotoys.fpk` 后，在文件管理器中找到共享目录 `com.kris.retrotoys/roms`，把 ROM 按机型放进子目录（如 `nes/`、`gba/`、`arcade/`）。**不需要把 ROM 复制到应用自身目录**；安装时飞牛会自动创建并授权该共享目录，应用启动时直接扫描它。
2. 打开飞牛桌面上的 **RetroToys** 图标，点击右上角「扫描」。
3. 选择游戏即可游玩。存档写入共享目录 `com.kris.retrotoys/saves/{用户ID}/`，不同飞牛账号互相隔离。
4. 也可在应用中心「授权目录」追加外部 ROM 目录；回到应用点「扫描」即可识别，**无需重启**。
5. 金手指：游戏中打开菜单 →「秘籍」→「添加作弊」。可以从内置数据库导入（按游戏搜索，中文/English 均可），也可以手动输入。首次启用某条金手指前会自动创建「金手指前备份」，之后可在侧栏一键恢复。

> 金手指不会随游戏启动自动启用，每次进入游戏后需要在菜单里手动勾选；勾选动作本身会先触发备份，避免坏代码直接改坏当前进度。

> 关于「挂载目录」：飞牛 fpk 的 `TRIM_DATA_SHARE_PATHS` 是应用包 `config/resource` 声明、安装时由系统创建并授权的数据共享目录列表（冒号分隔），**不是**用户在「应用设置」里随意改绑的路径。本应用按顺序把第一个共享目录当作 ROM 根目录、第二个当作存档目录；用户把 ROM 放入 `com.kris.retrotoys/roms` 即可被自动扫描，不应改动存档目录。若确有额外 ROM 挂载目录，可由部署者在 environment 追加 `RETRO_ROM_DIRS`（多个路径用冒号分隔），启动脚本会与默认 ROM 目录合并后全部扫描；`info.log` 会逐条打印每个 ROM 根目录及用途。

BIOS 由管理员在应用内上传到 `${TRIM_PKGVAR}/bios/<system>/`，按必需程度分两类：

- **必需**（缺文件则核心无法启动）：Mega CD、街机（CPS1 / CPS2 / FBNeo，含 `neogeo.zip`）、Atari Lynx、ColecoVision、Amiga。
- **可选**：GBA —— `mgba` 核心内置开源 BIOS 替代实现（HLE），绝大多数游戏不装 BIOS 也能直接运行；只有少数会校验开机画面的游戏才需要真实的 `gba_bios.bin`。

播放页对 BIOS 的处理是「有就用、没有就跳过」（`app/www/js/play.js`），不会因为缺 BIOS 而阻塞启动。**应用不内置、不下载任何 ROM 或 BIOS。**

## 构建

> **`app/www/emulatorjs/` 的源码与汉化文件已入库**，但 wasm 核心二进制
> （`cores/*.data`，仅 plain 变体 29 个约 34 MB，必须使用 **4.3.0-pre** 构建，含 `EmulatorJSGetState`）不入库。`git clone` 后仍需执行第 1 步补齐核心，
> 否则打包出的应用没有模拟器内核。也可用环境变量指定：
> `EJS_SRC=/path/to/emulatorjs/data tools/build-www.sh`。完整说明见
> [docs/03-build.md](docs/03-build.md)。

```bash
# 1. 组装完全离线的 EmulatorJS 运行时（需要 EmulatorJS 4.3.0-pre 源码；预发布版，核心与 4.2.3 不通用）
#    下载：https://github.com/EmulatorJS/EmulatorJS/releases
tools/build-www.sh /path/to/emulatorjs/data

# 2. 干净打包（本地调试，无签名）
tools/package.sh --nosign

# 正式签名包（自动使用 .secrets/developer.key 与 developer.crt）
tools/package.sh
```

> 证书文件不入库；`.secrets/` 与 `.fnpack-config/` 均已加入 `.gitignore`。签名包可以直接上传应用中心。

## 本地一键启动（Windows）

不想打包、只想在局域网里用手机试玩时，可以直接以开发模式启动后端：

```powershell
powershell -ExecutionPolicy Bypass -File tools\start-dev.ps1
```

或直接双击仓库根目录的 `start-retrotoys.cmd`。脚本会：

- 自动选用仓库根目录的 `GBA_Roms/`（不存在时回退 `devdata\roms`）作为 ROM 目录；
- 用 `devdata\data\saves` 存放存档和用户配置，监听 `0.0.0.0:3000`；
- 在控制台打印本机地址和局域网地址，手机与电脑同一 Wi-Fi 即可访问；
- `Ctrl+C` 停止。可用 `-Port`、`-RomDir`、`-SaveDir`、`-DataDir`、`-NoOpen` 覆盖默认值。

> 首次运行时 Windows 防火墙可能询问是否允许 Node.js 入站访问，需要允许，手机才能连上。

`tools/package.sh` 只会把 `manifest`、`ICON*.PNG`、`app/`、`cmd/`、`config/`、`wizard/` 复制到临时目录后打包，避免 `devdata/` 中的测试 ROM、`ref/`、`.tools/` 等本地内容进入 fpk。

### 测试

```bash
npm test
# 等价于：node --test tests/server.test.mjs
```

测试在临时目录启动后端与 mock 封面上游，不会改动 `devdata/`，也不需要联网。

## 目录结构

```text
manifest                 应用元数据（网关模式、依赖 nodejs_v24）
ICON.PNG / ICON_256.PNG  应用图标
app/
  server/                Node 后端（server.js、systems.js、boxart.js 在线封面刮削、rominfo.js ROM头/CRC、title-db/ RDB 标题表、gba-serials.json、game-aliases-zh.json）
  ui/config              桌面入口（统一网关 iframe）
  ui/images/             入口图标
  www/                   前端
  www/emulatorjs/        离线 EmulatorJS 运行时（源码入库；wasm 核心由 build-www.sh 生成）
  www/cheats/            离线金手指码库（CC-BY-SA 4.0，中文描述）
  www/js/cheat-game-zh.js 码库游戏名中文别名/多语言标记
  www/js/play-*.js       播放页拆分模块（core/background/touch/saves/cheats/audio/pad/diagnostics/view/cheatsync）
  www/icons/systems/     29 种机型 SVG 徽标（<system key>.svg，纳入 BUILD_ID 指纹）
cmd/main                 start / stop / status 生命周期脚本
config/privilege         run-as=package
config/resource          com.kris.retrotoys/roms、com.kris.retrotoys/saves 共享目录
tests/                    Node 内置 test runner 集成测试（`npm test`）
devdata/                 本地测试数据（已忽略，不随包分发）
docs/                    方案与实施文档
tools/build-www.sh       组装离线运行时
tools/package.sh         干净打包（临时目录 staging）
tools/build-cheats.mjs   从 libretro-database 生成金手指码库
tools/cheat-zh.mjs       金手指描述离线汉化规则
tools/translate-cheats.mjs 对已生成码库批量汉化
```

## 数据与安全

- **身份**：只信任网关注入的 `X-Trim-Userid` / `X-Trim-Username` / `X-Trim-Isadmin`。网关模式下缺失身份 Header 的 `/api/*` 请求直接返回 401。
- **隔离**：存档路径为 `saves/{uid}/{gameId}/`，普通用户无法读取他人存档。
- **配置持久化**：收藏、最近游玩、手柄布局、画面微调、后台预取开关按用户保存在共享目录 `com.kris.retrotoys/saves/.retrotoys/config/{uid}/`；EJS 的音量/静音、控制设置、画面/核心选项按账号+游戏保存在 `saves/{uid}/{gameId}/ejs-settings.json`。localStorage 只作本机缓存，手机反代端口变化导致缓存丢失后仍会从 NAS 恢复。飞牛升级或重装 fpk 不会丢失；旧版本写在 `${TRIM_PKGVAR}/config/` 的数据会在首次读取时自动迁移。
- **管理操作**：BIOS 上传仅管理员可用（403 拒绝普通用户）。
- **路径安全**：ROM、存档、BIOS 的读取均经过路径规范化与根目录校验，拒绝目录穿越。
- **离线优先**：模拟器运行时、核心、中文语言包与金手指码库完全离线内置，无遥测。封面查找优先读 ROM 同目录 / `boxart/` / `media/boxart/` 的本地图片；缺失时可在界面点击「刮封面」或开启自动刮削，按 ROM 名称从 libretro-thumbnails 匹配下载并缓存到共享目录 `.retrotoys/boxart/`（默认每 12 小时自动最多补 120 个缺失封面，可在高级设置关闭）。
- **封面刮削网络来源与配置**：列表通过 GitHub Git Tree API 获取（缓存 7 天），图片优先 jsDelivr CDN，失败时回退到 gh-proxy 镜像的 GitHub raw。可用环境变量覆盖：`RETRO_BOXART_TREE_API`、`RETRO_BOXART_CDN_BASE`、`RETRO_BOXART_CDN_FALLBACKS`（逗号分隔，支持 `{repo}` / `{path}`，设为空可禁用回退）、`RETRO_BOXART_GITHUB_TOKEN`（提高 API 限额）、`RETRO_BOXART_DISABLED=1`（完全关闭刮削）。请求只包含公开游戏/文件路径，不发送账号或 ROM 内容。
- **输入校验**：用户设置按白名单字段写入，数值与枚举均做范围校验。

## 许可

本项目以 **GNU General Public License v3.0** 发布，见 [LICENSE](LICENSE)。

内置的 EmulatorJS 及其 libretro 核心遵循各自的开源许可（主要为 GPLv3），许可证全文随包位于 `app/www/emulatorjs/LICENSE`。分发本应用即表示同时遵守这些许可条款；如需修改并再分发，请保留相应源代码与许可声明。

本项目不包含任何 ROM、BIOS 或游戏封面素材。
