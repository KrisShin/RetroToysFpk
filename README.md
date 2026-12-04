# RetroToys · 飞牛复古模拟器应用

把开源复古游戏模拟器做成飞牛（fnOS）原生应用：**ROM 放 NAS，浏览器 / 飞牛桌面 / 手机 App 打开即玩，存档跟着账号走。**

- 应用名：`RetroToys`
- 仓库：<https://github.com/KrisShin/RetroToysFpk>
- 模拟器内核：[EmulatorJS](https://github.com/EmulatorJS/EmulatorJS)（GPLv3）完全离线内置
- 接入方式：飞牛统一网关（`/app/RetroToys`），`run-as=package`，非 root

## 文档

全部文档在 [`docs/`](docs/) 目录。当前处于**方案阶段**，未开始编码。

| 文档 | 内容 |
|---|---|
| [01-framework.md](docs/01-framework.md) | 方案框架：定位、机型矩阵、原生 vs Docker、架构、飞牛集成点、数据模型、里程碑、风险、未决问题 |

## 支持范围

| 档位 | 机型 | 状态 |
|---|---|---|
| 轻量 | NES / SNES / GB / GBC / GBA / MD / SMS / GG / PCE / 街机 / Atari / Lynx / WS / NGP / Coleco / VB / C64 / ZX / CPC / Amiga | 计划首发 |
| 中量 | PS1 / N64 / NDS / 3DO / Jaguar / Saturn | 计划首发（建议中高配客户端） |
| 重量 | 3DS / GameCube / Wii / PS2 / PSP | **不支持**（浏览器端无可行方案） |

## 不做什么

- 不内置、不提供任何 ROM 与 BIOS
- 不做 ROM 下载站、不做破解相关功能
- 不以 root 运行任何常驻服务

## 许可

本项目代码待定；内置的 EmulatorJS 及其 core 为 GPLv3，分发时须遵守其条款。
