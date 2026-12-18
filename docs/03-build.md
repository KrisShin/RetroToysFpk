# RetroToys · 构建与本地调试

> 适用版本：1.1.10（EmulatorJS 4.3.0-pre）
> 最后更新：2026-12-10
> 相关脚本：[`tools/build-www.sh`](../tools/build-www.sh)、[`tools/package.sh`](../tools/package.sh)

---

## 1. 环境要求

| 项 | 要求 | 说明 |
|---|---|---|
| 操作系统 | Linux x64 | fnOS / Debian 系均可；Windows 建议用 WSL |
| Node.js | ≥ 18 | 后端零 npm 依赖；运行时环境为 fnOS 的 `nodejs_v24`（开发机建议 Node 24） |
| fnpack | 1.3.4 | 飞牛应用打包工具，需在 `PATH` 中（fnOS 上通常是 `/usr/trim/bin/fnpack`） |
| 7-Zip | `7z` / `7za` | 解压 EmulatorJS 发布包 |
| 其他 | `git`、`curl`、`bash` | |

检查：

```bash
node -v          # v18 及以上
fnpack build --help
7z | head -1
```

---

## 2. 获取 EmulatorJS 运行时

仓库已经入库了运行时的**源码性文件**（`loader.js`、`emulator.min.js`、CSS、`src/`、`compression/`、`localization/`、`cores/cores.json` 等），但没有入库体积较大的 wasm 核心二进制（`app/www/emulatorjs/cores/*.data`，仅 plain 变体 29 个约 34 MB，已由 `.gitignore` 排除）。clone 后只需补齐这些核心即可打包。

> **4.3.0-pre 是上游预发布版。** 上游明确说明核心与旧版本不通用，JS、`version.json`、`cores/*.data` 必须成对替换；不要只换其中一部分。
>
> **1.1.7 起核心必须使用 4.3.0-pre 构建。** 4.2.3 稳定版核心没有导出 `EmulatorJSGetState`，4.3 前端调用即时存档会直接报 `this.Module.EmulatorJSGetState is not a function`。判断方法：mGBA 核心约 889 KB（旧稳定版约 1.03 MB）；或解压核心后检查 `mgba_libretro.js` 是否包含 `EmulatorJSGetState`。

### 2.1 下载 4.3.0-pre 发布包（推荐）

当前内置版本为 **EmulatorJS 4.3.0-pre**，发布资产为 `4.3.0-pre.7z`：

```bash
# 1. 下载（pre-release 资产）
curl -LO https://github.com/EmulatorJS/EmulatorJS/releases/download/v4.3.0-pre/4.3.0-pre.7z

# 2. 解压到一个独立目录
mkdir -p ~/EmulatorJS
7z x 4.3.0-pre.7z -o$HOME/EmulatorJS
```

解压后应能看到 `~/EmulatorJS/data/loader.js`、`~/EmulatorJS/data/cores/` 等目录。

> 发布页：<https://github.com/EmulatorJS/EmulatorJS/releases/tag/v4.3.0-pre>
> 如果资产文件名或 tag 有变化，以发布页为准，只要最终参数指向 **`data/` 目录** 即可。

### 2.2 或者从 Git 仓库获取

```bash
git clone --depth 1 --branch v4.3.0-pre https://github.com/EmulatorJS/EmulatorJS.git ~/EmulatorJS
```

### 2.3 组装运行时

```bash
cd /path/to/RetroToysFpk
tools/build-www.sh ~/EmulatorJS/data
```

也可以使用环境变量（脚本会自动读取 `ref/ejs/data` 作为本地兜底）：

```bash
EJS_SRC=~/EmulatorJS/data tools/build-www.sh
```

脚本会：

- 复制 `loader.js`、CSS、`src/`（含新增的 `src/vendor/`）、`compression/`，并写入真实的 `version.json`（上游发布包里的版本文件仍停留在 4.2.3）；
- 先清空再复制 `cores/*.data` 与 `cores/reports/`，避免 4.2.3 核心混入；
- 按 29 种机型清单复制 29 个核心的 plain WebGL2 变体 `-wasm.data`（约 34 MB；legacy/thread 变体不复制，开发目录与交付物一致）；
- 复制 `cores/cores.json`、`cores/reports/*.json` 与 `LICENSE`；
- **不会覆盖已存在的 `emulator.min.js` 与 `localization/zh.json`**；若 `emulator.min.js` 缺失，用 `tools/patch-ejs-zh.mjs` 从上游生成汉化版（见第 5 节）。

完成后检查：

```bash
du -sh app/www/emulatorjs                 # 约 36 MB
find app/www/emulatorjs/cores -maxdepth 1 -name '*.data' | wc -l   # 29（全部为 plain 变体）
```

如果上游发布包里的核心仍是 4.2.3 稳定版，直接从 4.3.0-pre CDN 同步 29 个 plain 核心（文件名不变）：

```bash
for n in $(ls app/www/emulatorjs/cores/*-wasm.data | sed 's#.*/##; s/-wasm.data$//'); do
  curl -fL "https://cdn.emulatorjs.org/4.3.0-pre/data/cores/${n}-wasm.data" \
    -o "app/www/emulatorjs/cores/${n}-wasm.data"
done
```

核心包是 7z 格式；`build-cheats`、前端加载都不要求解压。若要把「核心必须含 `EmulatorJSGetState`」做成 CI 检查，可解压后用 `grep` 验证 `*_libretro.js`。

### 2.4 金手指码库（可选重生成）

`app/www/cheats/` 已入库（约 13 MB），由 libretro-database 的 `cht/` 转换而来，正常打包不需要重新生成。需要更新码库时：

```bash
# 1. 稀疏 clone libretro-database，只取实际支持的系统目录（约 78 MB 工作区）
git clone --depth 1 --filter=blob:none --sparse https://github.com/libretro/libretro-database.git /tmp/libretro-db
git -C /tmp/libretro-db sparse-checkout set 'cht/Nintendo - Nintendo Entertainment System' ...
# 2. 生成（会先清空 app/www/cheats 再重建）
node tools/build-cheats.mjs /tmp/libretro-db app/www/cheats
```

- 目录名用 RetroToys 系统 key，文件名用 EmulatorJS `getCore(true)` 实际请求的 key；
- 只保留字符串形式的作弊码（`cheatN_code`）。Atari/Coleco/FBNeo 等使用 `address/value` 字段的系统无法用 EJS 的 `{desc, code}` JSON 表达，会跳过，仍可在游戏内手动输入；
- 描述由 `tools/cheat-zh.mjs` 做离线汉化：`build-cheats.mjs` 生成时自动调用；对已生成的码库可单独运行 `node tools/translate-cheats.mjs`。只翻译能完整识别的常用句式，长尾游戏专用说明保留英文，避免中英混杂；
- 数据来源是 CC-BY-SA 4.0，生成目录会附带 `README.md` 和 `manifest.json`（含源提交号与署名）。

### 2.5 游戏名中文别名与语言版本标记

`app/www/js/cheat-game-zh.js` 只影响「添加作弊 → 从数据库导入」的游戏下拉显示，`option.value` 仍是英文原名，码库查找与 ROM 自动匹配不受影响。

- `EXACT`：经典游戏的完整中文名；
- `SERIES`：系列前缀，显示为「中文系列｜英文原名」；
- `POKE_VERSION`：宝可梦各语言版本（英/德/法/西/意/日），并自动加 `·德语`、`·法语`、`·西语`、`·意语`、`·日语` 标记，避免同一游戏不同语言版本看起来像重复项；
- 下拉框带搜索框，可输入中文或英文过滤；同一个 ROM 手动选过的条目会记录在 localStorage，下次自动选中。
- 移动端 WebView 不支持 `option.hidden`，搜索采用**重建 option 列表**实现；搜索词只在当前游戏内保留，切换游戏（重新进播放页）自动清空。

新增游戏翻译时优先补 `EXACT`（完整中文名）；只在能确定系列时加 `SERIES` 前缀，不要把无关标题硬套到系列上。语言标记只对特征明确的标题生效，避免把 `Die Hard` 之类英文名误判成德语。

### 2.6 金手指前备份与启动策略

- 首次把某条金手指从「未启用」切到「启用」时，前端先抓当前状态并保存到 NAS 的 `cheat` 槽位：
  - 核心支持即时存档 → `cheat.state`（精确恢复）；
  - 核心不支持 → 回退 `cheat.sram`（游戏内存档，恢复后需重新进入游戏生效）。
- 侧栏「金手指前备份 / 金手指前存档」提供恢复按钮；恢复会先关闭所有金手指，并给当前进度留一份误触备份。
- **启动时不自动启用金手指**：服务器和 localStorage 里的 `checked` 会在开始游戏前清空，避免坏代码在主循环启动阶段改内存或卡死。金手指一律由用户本次手动勾选，勾选前自动创建备份。
- `updateCheatUI()` 只对已勾选条目调用核心 `set_cheat`；未勾选条目不再把代码字符串传给核心（多行 GameShark 代码在部分核心上会让主线程卡死）。

### 2.7 用户设置同步（NAS 为准）

localStorage 只作本机缓存。以下长期设置按「账号 + 游戏」或「账号」同步到 NAS 存档共享目录：

- EJS 音量/静音、控制设置、画面/核心选项：`saves/<uid>/<gameId>/ejs-settings.json`，接口 `GET/PUT /api/games/:id/ejs-settings`；
- 最近游玩、收藏、手柄布局、画面微调、后台预取开关：`saves/<uid>/config/prefs.json`（`js/prefs.js` + `/api/prefs`）；
- 收藏：`saves/<uid>/config/favorites.json`。

这样手机通过飞牛内置浏览器/反代访问、端口或 origin 变化导致 localStorage 丢失时，重新进入游戏仍会从 NAS 拉回设置。游戏库筛选等临时 UI 状态仍留在 localStorage。

---

## 3. 打包

`tools/package.sh` 会先把 `manifest`、`ICON*.PNG`、`app/`、`cmd/`、`config/`、`wizard/` 复制到临时目录再调用 `fnpack build`，避免 `devdata/`、`ref/`、`.tools/` 等本地内容混入 fpk。

### 3.1 本地调试包（不签名）

```bash
tools/package.sh --nosign
```

产物：仓库根目录 `com.kris.retrotoys.fpk`，可直接在已开启开发者模式的测试设备上安装。

### 3.2 正式签名包

需要开发者私钥与证书：

- `.secrets/developer.key`
- `.secrets/developer.crt`

```bash
tools/package.sh
```

两个文件存在时脚本会自动传 `--key` / `--cert`；缺少时退回 `fnpack build`（等价于不签名）。`.secrets/` 已在 `.gitignore` 中，**不要提交**。外部开发者请使用自己的证书（`fnpack cert` 导入）或先用 `--nosign` 验证。

> 打包前请确认 `app/www/emulatorjs/loader.js` 与核心 `.data` 已就位，否则脚本会直接报错退出。

### 3.3 两种产物：本地安装包 vs 商店上传包

同一份源码需要产出两个 fpk，差别只在 `manifest` 的 `install_dep_apps` 一行：

| 用途 | `install_dep_apps` | 命名 / 去向 |
|---|---|---|
| **本地设备安装 / 复测** | **删除该行**（不声明 `nodejs_v24` 依赖） | `com.kris.retrotoys-<version>-install.fpk`，留在构建目录用于安装 |
| **上传商店 / 归档** | 保留 `install_dep_apps = nodejs_v24` | `com.kris.retrotoys-<version>.fpk`，复制到 `/vol1/1000/Downloads/` |

约定（1.1.4-2 起执行）：

1. `tools/package.sh` 的默认产物是**带依赖版本**（`manifest` 保持 `install_dep_apps = nodejs_v24`），也就是商店上传用的完整包。
2. 本地安装/复测**一律使用不带 node24 依赖的版本**：复制一份 `manifest`，删掉 `install_dep_apps = nodejs_v24` 这一行，再打包并在文件名后加 `-install`。例如 1.1.4-2 的安装包就是这样得到的 `com.kris.retrotoys-1.1.4-2-install.fpk`。
3. `/vol1/1000/Downloads/` 里只放**带依赖版本**（第 1 步的完整包），供商店上传；不要用 `-install` 包代替。
4. 两种包必须来自同一份源码、同一个版本号；不要为了生成安装包去改仓库里的 `manifest`，只在临时副本上删行。

> 判断方法：`fnpack` 解包或直接查看 fpk 内的 `manifest`，本地安装包不应出现 `install_dep_apps` 行，商店包必须保留 `install_dep_apps = nodejs_v24`。

### 3.4 本地设备更新流程（不卸载数据也可保留）

当前应用中心不支持本地 fpk 原位升级（`install-fpk` 会报 10236 已安装，本地更新报 10371）。实际做法是「备份数据 → 卸载 → 安装 `-install.fpk`」：

```bash
# 1. 先备份共享目录（虽然实测卸载会保留，但不要依赖）
B=/vol1/1000/WorkSpace/retrotoys-data-backup-$(date +%Y%m%d-%H%M)
mkdir -p "$B"
fnos-cli ... file cp /vol1/@appshare/com.kris.retrotoys/roms "$B" --yes
fnos-cli ... file cp /vol1/@appshare/com.kris.retrotoys/saves "$B" --yes

# 2. 卸载并安装本地无依赖包
fnos-cli ... app uninstall com.kris.retrotoys --yes
fnos-cli ... app install-fpk \
  /vol1/1000/WorkSpace/RetroToys/com.kris.retrotoys-<version>-install.fpk \
  --accept-license --yes
```

ROM 与存档位于 `data-share` 目录 `/vol1/@appshare/com.kris.retrotoys/`，卸载重装后仍在；应用中心显示版本会更新为安装包版本。商店包只用于上传/归档，不建议装到本机测试（会重新引入 `nodejs_v24` 依赖声明）。

---

## 4. 本地调试

直接用 Node 启动后端即可，不需要 fnpack，也不需要 fnOS 网关。**不要设置 `SOCKET_PATH`**：未走网关时后端会回退为本地管理员用户（`local`），方便调试；一旦设置 `SOCKET_PATH`，缺少 `X-Trim-Userid` 的 `/api/*` 请求会被 401 拒绝。

```bash
cd /path/to/RetroToysFpk

PORT=8080 \
GATEWAY_PREFIX=/app/com-kris-retrotoys \
RETRO_ROM_DIRS="$PWD/devdata/roms" \
RETRO_DATA_DIR="$PWD/devdata/data" \
RETRO_WWW_DIR="$PWD/app/www" \
node app/server/server.js
```

浏览器打开：<http://127.0.0.1:8080/app/com-kris-retrotoys/>

五个环境变量的作用：

| 变量 | 示例 | 说明 |
|---|---|---|
| `PORT` | `8080` | HTTP 监听端口；未设置 `SOCKET_PATH` 时生效（默认 3000） |
| `GATEWAY_PREFIX` | `/app/com-kris-retrotoys` | 网关路径前缀，默认 `/app/com-kris-retrotoys`；请求会按此前缀剥离后再路由 |
| `RETRO_ROM_DIRS` | `$PWD/devdata/roms` | ROM 根目录，多个目录用 `:` 分隔 |
| `RETRO_DATA_DIR` | `$PWD/devdata/data` | 配置 / BIOS 根目录，默认 `devdata/data` |
| `RETRO_WWW_DIR` | `$PWD/app/www` | 前端静态资源目录，默认 `app/www` |

补充：

- 存档目录由 `RETRO_SAVE_DIR` 控制，默认是 `<RETRO_DATA_DIR>/saves`，一般不用单独设置。
- `devdata/` 不入库，可自行创建：`mkdir -p devdata/roms/nes devdata/data/bios`，再放入测试 ROM。
- 若只想验证模拟器页面，没有 ROM 时也可以直接访问静态页面检查汉化与布局。

---

## 5. ⚠️ 已修改文件：不要被上游覆盖

以下两个文件在仓库中做过定制，**重新执行 `tools/build-www.sh` 时不会被覆盖**（脚本对已存在的目标文件执行跳过）：

| 文件 | 定制内容 |
|---|---|
| `app/www/emulatorjs/emulator.min.js` | 设置菜单/选项汉化；强制 plain 核心；核心选项名清洗；修复 4.3.0-pre 的 text 下载分支；连发默认 200ms/长按连发/默认连发；菜单栏「关闭」+ 兜底按钮；音量主 gain；`File` ROM 的码库匹配；码库先读系统文件、非 JSON 回退；未勾选金手指不调用 `set_cheat`；游戏下拉中文别名 |
| `app/www/emulatorjs/localization/zh.json` | 以旧版 409 键中文为基底，补齐 4.3 新键，共 423 键 |
| `app/www/js/cheat-game-zh.js` | 码库游戏名中文别名、系列前缀、宝可梦多语言版本标记 |
| `app/www/js/play.js` + `play-core.js` / `play-background.js` / `play-touch.js` / `play-saves.js` / `play-cheats.js` / `play-audio.js` / `play-pad.js` / `play-diagnostics.js` / `play-view.js` / `play-cheatsync.js` | 播放页模块：按 `play.html` 中的顺序加载，共享全局作用域，合并后的行为与原单文件 `play.js` 一致；涵盖金手指同步/备份/恢复、码库搜索与记忆选择、EJS 运行时构建版本化路径、启动不自动启用金手指、AudioContext 输出端 master gain 音量控制 |

`emulator.min.js` 的硬编码汉化与全部打包定制集中在 [`tools/patch-ejs-zh.mjs`](../tools/patch-ejs-zh.mjs)。脚本对每条替换断言出现次数；升级到新的 4.3.x 小版本时，先让 `build-www.sh` 生成一版，再对照失败信息更新补丁。

如需强制使用上游原版，请先备份再手动删除目标文件后重新执行脚本；但这样会丢失汉化，不建议。

> 升级 EmulatorJS 版本时请注意：新版本可能引入新的设置项，需要同步更新 `emulator.min.js` 与 `zh.json` 中的文案，不能只替换二进制核心。4.3 新增的「连发 / 连发间隔」通过语言文件提供，不需要改 min.js。

---

## 6. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `package.sh` 报 `app/www/emulatorjs 不完整` | 未执行 `tools/build-www.sh`，缺少 `loader.js` 或核心 |
| 模拟器能启动但游戏黑屏 / 无画面 | 确认 `cores/*.data` 与 `cores/cores.json` 均已生成；检查浏览器控制台是否 404 |
| 重新 clone 后包体很小（约 3 MB） | 正常，wasm 核心未入库，执行一次 `build-www.sh` 后会恢复到约 36 MB |
| 设置菜单又变回英文 | `emulator.min.js` 或 `zh.json` 被上游文件覆盖，恢复仓库版本即可 |
| `build-www.sh` 报 `emulator.min.js 不是 4.3.0-pre 构建产物` | 仓库里仍是旧的 4.2.3 汉化文件；删除后重跑脚本，或用 `tools/patch-ejs-zh.mjs` 从 4.3 上游重新生成 |
| 网关部署后 `/api/*` 返回 401 | 请求没有经过飞牛网关，缺少 `X-Trim-Userid`；本地调试请勿设置 `SOCKET_PATH` |
| 存档提示 `EmulatorJSGetState is not a function` | 核心是 4.2.3 稳定版，缺少 4.3 状态导出；按 2.3 从 4.3.0-pre CDN 同步全部核心（mGBA 约 889 KB） |
| 开始游戏后白屏、页面无响应 | 确认没有混入旧 4.2.3 核心；确认金手指未在启动时自动启用（1.1.7 起强制手动勾选）；日志看最后一条 `boot` 心跳 |
| 金手指下拉看不到「从数据库导入」 | 确认 `window.EJS_cheatPath` 指向 `cheats/<system>/` 且 `cheats/<system>/<system>.json` 存在；导出诊断看 `cheat_db` 事件 |
