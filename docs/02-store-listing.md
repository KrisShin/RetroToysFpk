# RetroToys · 商店上架材料

> 用途：提交飞牛应用中心时直接取用。所有表述与 1.1.3-2 实际功能一致，不写未实现能力。
> 更新：2026-12-07

---

## 1. 基本信息

| 字段 | 内容 |
|---|---|
| 应用名 | RetroToys - 复古游戏模拟器 |
| 包名（`appname`） | `com.kris.retrotoys`（公开网关路径 `/app/com-kris-retrotoys`） |
| 版本 | 1.1.3-2 |
| 分类 | 娱乐 / 游戏（以开发者中心可选分类为准） |
| 支持平台 | 全部（`platform=all`） |
| 依赖 | `nodejs_v24` |
| 权限 | `run-as=package`（非 root） |
| 网络 | 不需要外网；运行时零外部请求 |
| 开源许可 | **完全开源免费**，GPLv3（EmulatorJS 及其核心遵循各自许可） |
| 仓库 | <https://github.com/KrisShin/RetroToysFpk> |

## 2. 一句话简介

完全开源免费的飞牛复古游戏站：ROM 放 NAS 共享目录，浏览器打开即玩，存档按账号隔离。24 种轻量机型，完全离线无遥测。源码：https://github.com/KrisShin/RetroToysFpk

## 3. 商店描述（可直接粘贴）

RetroToys 是完全开源免费的飞牛 NAS 复古游戏站（GPLv3，源码：https://github.com/KrisShin/RetroToysFpk）。模拟器内核采用 EmulatorJS 4.3.0-pre（验证批），全部随包离线内置，不访问 CDN、不加载外链资源、无遥测；模拟计算在浏览器端完成，NAS 只负责提供 ROM 与保存存档。

**主要功能**

- 24 种轻量机型：FC/NES、SFC/SNES、GB/GBC/GBA、MD/32X/Master System/Game Gear/Mega CD、街机（CPS1/CPS2/FBNeo）、PC Engine、Neo Geo Pocket、WonderSwan、Atari 2600/5200/7800/Lynx、Virtual Boy、ColecoVision、Amiga、C64、CPC、ZX Spectrum。
- ROM 放飞牛安装时自动创建并授权的共享目录 `com.kris.retrotoys/roms`（在文件管理器中可见，按机型分子目录），应用内一键扫描、搜索、排序、收藏；不需要复制到应用自身目录。其他已授权挂载目录可通过 `RETRO_ROM_DIRS` 追加。
- 存档按飞牛账号隔离，存在 `com.kris.retrotoys/saves/{用户ID}/`；SRAM 自动存档 + 5 个即时存档位，手动读档前自动备份，可撤销恢复。
- 支持桌面窗口、浏览器与飞牛手机 App；适配手柄与触摸虚拟按键，布局可拖拽调整。
- 完全离线：核心仅保留 WebGL2 变体，整包约 35 MB，不依赖外网。

**使用前提**

- 本应用不包含任何游戏 ROM 或 BIOS，需用户自行准备并确保拥有合法使用权。
- Mega CD、街机、Lynx、ColecoVision、Amiga 需要 BIOS，由管理员在应用内上传；GBA 内置开源替代实现，不装 BIOS 也能运行绝大多数游戏。

**不支持**

PS1、N64、NDS、3DS、GameCube、Wii、PS2、PSP 等中重量级机型不在本版本支持范围内。

## 4. 亮点短句（用于商店卡片）

- 完全开源免费，GPLv3，源码公开可审计
- ROM 放 NAS，浏览器打开即玩
- 存档按飞牛账号隔离，换设备接着玩
- 完全离线，24 种机型，约 35 MB

## 5. 截图计划

| # | 场景 | 内容要点 |
|---|---|---|
| 1 | 桌面游戏库 | 封面墙、左侧机型筛选、顶部搜索与扫描按钮 |
| 2 | 游戏播放页 | 画布运行画面、工具栏（存档 / 读档 / 全屏 / 退出） |
| 3 | 存档界面 | 自动存档与 5 个即时存档位、时间与大小 |
| 4 | 手机端 | 竖屏游戏库 + 横屏虚拟按键（飞牛 App 内截图） |

截图要求：真实运行画面，不合成、不使用版权游戏封面做宣传；如需展示封面，使用自有或已授权素材。建议 16:9 或飞牛商店规定比例，避免含个人信息。

## 6. 更新说明（changelog）

> 以下是打进 `manifest` 的 `changelog` 字段内容（用 `<br/>` 换行、`•` 分点，商店渲染器不吃 Markdown 无序列表）。历史版本细节见 README。

```text
• 完全开源免费（GPLv3），源码：https://github.com/KrisShin/RetroToysFpk<br/>• 应用名统一为「RetroToys - 复古游戏模拟器」（桌面入口、应用中心、页面标题一致）<br/>• 核心包精简：仅保留 WebGL2 变体，安装包约 35MB（原约 140MB），功能与存档不受影响<br/>• 修复首次进游戏读档从头开始、全屏输入提示、下滑误退出全屏、布局拖拽不跟手<br/>• 存档改为原子写入，载入失败自动重试，手动读档前自动备份可撤销
```

## 7. 审核说明（提交给审核员）

1. 安装后确认依赖 `nodejs_v24` 已自动安装。
2. 在文件管理器打开共享目录 `com.kris.retrotoys/roms`（安装时自动创建、已授权，无需复制到应用目录），放入一个自备的测试 ROM（如 `nes/` 下的 `.nes` 文件）。
3. 打开桌面图标 RetroToys，点击右上角「扫描」，游戏出现在列表中。
4. 点击游戏进入播放页，确认画面与声音正常；使用工具栏保存 / 读取即时存档。
5. 换另一个飞牛账号登录，确认看不到上一个账号的存档。
6. 管理账号可在设置中上传 BIOS；普通账号调用 BIOS 上传接口应返回 403。

技术说明：

- 后端为 Node.js 零依赖服务，仅监听 `${TRIM_APPDEST}/app.sock`，由飞牛统一网关转发 `/app/com-kris-retrotoys`。
- ROM 根目录：飞牛安装时按 `config/resource` 创建并授权的共享目录列表 `TRIM_DATA_SHARE_PATHS`（冒号分隔），第 1 个为 ROM、第 2 个为存档；`RETRO_ROM_DIRS` 可追加更多 ROM 根目录，应用启动日志（`info.log`）会逐条打印每个目录及用途。
- 用户身份只读取网关注入的 `X-Trim-Userid` / `X-Trim-Username` / `X-Trim-Isadmin`，不信任客户端参数。
- 无 ROM、BIOS、游戏封面随包分发；应用不提供任何下载源。

## 8. 隐私说明

- 不收集、不上传任何用户数据，无统计、无遥测、无第三方 SDK。
- 运行时不发起外部网络请求；封面仅读取 ROM 同目录或 `boxart/` 下的本地图片。
- 存档与用户配置仅保存在本机 NAS：共享目录 `com.kris.retrotoys/saves/` 与 `${TRIM_PKGVAR}`。
- 卸载应用不会自动删除共享目录中的 ROM 与存档，需用户自行清理。

## 9. 上架前检查清单

- [x] `manifest` 元数据、图标（64 / 256）、入口配置完整
- [x] 24 种机型与商店描述一致
- [x] 生命周期 start / stop / status 验证
- [x] 网关身份校验、存档隔离、BIOS 管理员校验
- [x] 设置白名单、路径穿越防护、错误码规范（400 / 401 / 403 / 404 / 413）
- [x] 干净打包，`devdata/`、`ref/`、`.git/` 不进入 fpk
- [x] 导入开发者证书并构建签名包（`tools/package.sh` 默认签名）
- [ ] 按第 5 节补齐截图
- [ ] 在真实飞牛 App（iOS / Android）完成一次横屏试玩

## 10. 宣传口径红线

- 不说「支持全部模拟器」「支持 PS1/N64/3DS」等超出范围的话。
- 不暗示应用附带游戏或 BIOS。
- 不使用「免费下载游戏」「海量游戏」等可能引发版权审核风险的表述。
- 商店描述中的机型列表以 `app/server/systems.js` 为准，改代码必须同步改文案。
