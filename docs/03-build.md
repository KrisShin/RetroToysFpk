# RetroToys · 构建与本地调试

> 适用版本：1.1.5-4（EmulatorJS 4.3.0-pre 验证批）
> 最后更新：2026-12-09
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

仓库已经入库了运行时的**源码性文件**（`loader.js`、`emulator.min.js`、CSS、`src/`、`compression/`、`localization/`、`cores/cores.json` 等），但没有入库体积较大的 wasm 核心二进制（`app/www/emulatorjs/cores/*.data`，四变体合计约 118 MB，已由 `.gitignore` 排除）。clone 后只需补齐这些核心即可打包。

> **4.3.0-pre 是上游预发布版。** 上游明确说明核心与旧版本不通用，JS、`version.json`、`cores/*.data` 必须成对替换；不要只换其中一部分。当前定位是连发能力验证批，不是默认生产升级。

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
- 按 24 种机型清单复制 25 个核心的 `-wasm.data` / `-legacy-wasm.data` / `-thread-wasm.data` / `-thread-legacy-wasm.data`（共 100 个文件；打包时只保留 plain WebGL2 变体，约 29 MB）；
- 复制 `cores/cores.json`、`cores/reports/*.json` 与 `LICENSE`；
- **不会覆盖已存在的 `emulator.min.js` 与 `localization/zh.json`**；若 `emulator.min.js` 缺失，用 `tools/patch-ejs-zh.mjs` 从上游生成汉化版（见第 5 节）。

完成后检查：

```bash
du -sh app/www/emulatorjs                 # 约 121 MB
find app/www/emulatorjs/cores -name '*.data' | wc -l   # 100
find app/www/emulatorjs/cores -maxdepth 1 -name '*-wasm.data' ! -name '*-thread*' ! -name '*-legacy*' | wc -l  # 25（打包实际只带这些）
```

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
| `app/www/emulatorjs/emulator.min.js` | 设置菜单分区标题、选项文字汉化；强制 plain 核心；核心选项名去掉冗余前缀 |
| `app/www/emulatorjs/localization/zh.json` | 以旧版 409 键中文为基底，补齐 4.3 新键，共 413 键 |

`emulator.min.js` 的硬编码汉化与两个打包定制集中在 [`tools/patch-ejs-zh.mjs`](../tools/patch-ejs-zh.mjs)。脚本对每条替换断言出现次数；升级到新的 4.3.x 小版本时，先让 `build-www.sh` 生成一版，再对照失败信息更新补丁。

如需强制使用上游原版，请先备份再手动删除目标文件后重新执行脚本；但这样会丢失汉化，不建议。

> 升级 EmulatorJS 版本时请注意：新版本可能引入新的设置项，需要同步更新 `emulator.min.js` 与 `zh.json` 中的文案，不能只替换二进制核心。4.3 新增的「连发 / 连发间隔」通过语言文件提供，不需要改 min.js。

---

## 6. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `package.sh` 报 `app/www/emulatorjs 不完整` | 未执行 `tools/build-www.sh`，缺少 `loader.js` 或核心 |
| 模拟器能启动但游戏黑屏 / 无画面 | 确认 `cores/*.data` 与 `cores/cores.json` 均已生成；检查浏览器控制台是否 404 |
| 重新 clone 后包体很小（约 3 MB） | 正常，wasm 核心未入库，执行一次 `build-www.sh` 后会恢复到约 121 MB |
| 设置菜单又变回英文 | `emulator.min.js` 或 `zh.json` 被上游文件覆盖，恢复仓库版本即可 |
| `build-www.sh` 报 `emulator.min.js 不是 4.3.0-pre 构建产物` | 仓库里仍是旧的 4.2.3 汉化文件；删除后重跑脚本，或用 `tools/patch-ejs-zh.mjs` 从 4.3 上游重新生成 |
| 网关部署后 `/api/*` 返回 401 | 请求没有经过飞牛网关，缺少 `X-Trim-Userid`；本地调试请勿设置 `SOCKET_PATH` |
