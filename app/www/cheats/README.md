# RetroToys 金手指码库

由 `tools/build-cheats.mjs` 从 [libretro-database](https://github.com/libretro/libretro-database) 的 `cht/` 转换生成。

- 源仓库：https://github.com/libretro/libretro-database
- 源提交：`493bd57d76085920649f3e2e07fb14c766fc638b`
- 生成时间：2026-12-09T13:34:26.504Z
- 许可：**CC-BY-SA 4.0**（https://creativecommons.org/licenses/by-sa/4.0/）

这些 JSON 是 libretro-database 金手指数据的改编版本，按 CC-BY-SA 4.0 分发；
RetroToys 应用代码本身仍按 GPLv3 分发，两者相互独立。

```
app/www/cheats/<RetroToys 系统 key>/<EmulatorJS system key>.json
```

- 目录名是 RetroToys 的系统 key；
- 文件名是 EmulatorJS `getCore(true)` 实际请求的 key。
  例如 Sega 系列共用 `genesis_plus_gx` 时，4.3 的 consts 顺序会先命中
  `segaMS`，因此各目录里都是 `segaMS.json`。
- `desc` 通过 `tools/cheat-zh.mjs` 做离线中文映射；未覆盖的长句保留英文。
