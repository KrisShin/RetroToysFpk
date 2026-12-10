# RetroToys · Logo 设计稿

> 版本：v2（2026-12-04）
> 状态：**已选定方案 B（掌机），并已落地到全部图标位**

## 1. 设计前提（从项目文档读出来的约束）

| 来源 | 约束 |
|---|---|
| `ref/docs/core-concepts_icon.md` | 包图标 `ICON.PNG` 64×64、`ICON_256.PNG` 256×256；PNG/JPG、sRGB、≤1024 KB、**圆角矩形主体、不能直角满铺**；64px 下仍要清晰 |
| `app/www/css/style.css` | 深色底 `#0d1017`，主色 `#ff5d3b`（橙红），辅色 `#35d6a4`（青绿），文字 `#e8edf7` |
| `README.md` / `docs/01-framework.md` | 定位是「复古游戏站」：ROM 放 NAS、浏览器即玩、24 种轻量机型；强调**离线、原生、不内置 ROM** |
| 品类语境 | 飞牛应用中心里同类多为工具类蓝/灰图标，复古游戏品类用暖橙更抓眼，也正好是站点现有主色 |

设计方向因此定为：**深色圆角底 + 橙红像素主体 + 青绿像素点缀**，与站点 UI 同一套色，不引入新色系。

## 2. 色彩令牌

| 用途 | 值 |
|---|---|
| 画布底渐变 | `#1d2536` → `#131926` → `#090c12` |
| 主体（掌机机身） | `#ff9678` → `#ff5d3b` → `#d63a1b` |
| 屏幕 | `#06090e` → `#1b2534` |
| 像素点缀（播放键、A 键） | `#35d6a4` |
| 字标正文 / 强调 | `#e8edf7` / `#ff5d3b` |
| 副标题 | `#8b97ad` |

圆角：外框 `rx=54`（256 画布），与飞牛系统图标一致；四周留 8px 透明边距，不贴边。

## 3. 最终方案：B 掌机

![方案 B](candidate-b-handheld-256.png)

**概念**：竖版掌机剪影——橙红机身 + 深色屏幕 + 青绿播放键 + 左下十字键 + 右侧 A/B 键 + 底部喇叭孔。

**为什么选它**：用户选定。它的「Toys」感最强，比卡带更活泼、更有辨识度，且颜色与站点 UI 同源。

**关键几何**（`candidate-b-handheld.svg`，viewBox 0 0 256 256）：

| 元素 | 参数 |
|---|---|
| 圆角底 | `rect x=8 y=8 w=240 h=240 rx=54` + 同位置 `radialGradient #glow` |
| 机身 | `rect x=64 y=38 w=128 h=180 rx=30`，投影 `translate(0,7)` opacity .38 |
| 屏幕外框 | `rect x=80 y=54 w=96 h=76 rx=13` `#0b0f17` opacity .55 |
| 屏幕 | `rect x=84 y=58 w=88 h=68 rx=9` |
| 播放键 | `path M112 72 L112 112 L146 92 Z`，`#35d6a4`，stroke-width 6 + round join（矢量三角，64px 下仍锐利） |
| 十字键 | 横 `rect x=84 y=158 w=36 h=12 rx=4` + 竖 `rect x=96 y=146 w=12 h=36 rx=4` |
| A / B 键 | `circle cx=152 cy=158 r=9` 青绿 / `circle cx=170 cy=176 r=9` 深色 .55 |
| 喇叭孔 | `cx=148/158/168 cy=200 r=2.5` `#0b0e15` opacity .28 |

## 4. 三个候选（存档）

| # | 文件 | 概念 | 结论 |
|---|---|---|---|
| A | `candidate-a-cartridge.svg` | 游戏卡带，标签窗里是像素播放键 | 未采用；品类最直白，可作活动图/教程插图 |
| **B** | `candidate-b-handheld.svg` | 竖版掌机剪影 | **已采用** |
| C | `candidate-c-pixel-r.svg` | 5×7 像素网格字母 R | 未采用；最耐缩，可留作角标/加载动画 |

![对比图](preview-board.png)

## 5. 横版字标

![wordmark](wordmark-960.png)

`wordmark.svg`：B 掌机图标 + `Retro`（浅色 `#e8edf7`）+ `Toys`（橙红 `#ff5d3b`）+ 副标「飞牛复古游戏站」。
用于 README 头图、商店详情页 banner、GitHub social preview。

## 6. 落地清单（已完成）

正式图标 = 掌机主体 + 右下角 TopUtils 角标，角标取自 `brand/toputils-mark.png`（512×512 透明底），不再从低分辨率截图取样。

| 目标文件 | 尺寸 | 说明 |
|---|---|---|
| `ICON.PNG` | 64×64 | 飞牛包图标规范尺寸 |
| `ICON_256.PNG` | 256×256 | 飞牛包图标规范尺寸 |
| `app/ui/images/icon_64.png` | **256×256** | 文件名沿用 `icon_64`，实际给 256px：飞牛快捷方式按这个名字取图，高分屏放大时不会发糊 |
| `app/ui/images/icon_256.png` | 256×256 | 同上 |
| `app/www/favicon.png` | **256×256** | 浏览器标签页 / 主屏快捷方式 |
| `app/www/icons/icon-192.png` | 192×192 | `manifest.json`（浏览器主屏快捷方式） |
| `app/www/icons/icon-512.png` | 512×512 | 同上 |
| `app/www/icons/apple-touch-icon.png` | 180×180 | iOS / 部分 Android 快捷方式 |
| `docs/logo/retrotoys-icon-1024.png` | 1024×1024 | 母版留档 |
| `docs/logo/candidate-b-handheld-64.png` / `-256.png` | 64 / 256 | 旧版无角标预览留档 |

重新生成全部图标位（改色改形状后执行）：

```bash
python3 tools/build-icons.py
```

脚本先按 4× 渲染 1024 母版，再下采样到各尺寸，避免 64px 图标被系统放大后发糊。

## 7. 不要做

- 不要在图标里塞文字（`RetroToys` 全称在 64px 下不可读）。
- 不要用直角满铺的方块底，飞牛要求圆角矩形主体。
- 不要用真实游戏封面、主机厂商 logo（版权风险，和商店文案红线一致）。
- 不要为了「复古」加扫描线/噪点纹理，64px 下会变成脏点。
- 播放键不要用像素阶梯（第一版做过，64px 下阶梯边缘糊成毛刺，改成了矢量三角）。
