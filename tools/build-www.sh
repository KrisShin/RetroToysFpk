#!/bin/bash
# Assemble the fully offline EmulatorJS runtime into app/www/emulatorjs/
#
# 仓库已经包含运行时源码（loader.js / emulator.min.js / css / src / compression /
# localization / cores.json）。本脚本只补齐发布包中的大体积二进制核心（cores/*.data），
# 以及在文件缺失时复制基础运行时，因此 clone 后执行一次即可打包。
#
# Usage: tools/build-www.sh <EJS_SRC_DIR>
#        tools/build-www.sh            # 从 EJS_SRC 环境变量或本地 ref/ejs/data 取
#
# <EJS_SRC_DIR> 是 EmulatorJS 发布包的 data/ 目录（内含 loader.js、cores/、src/ 等）。
# 当前内置版本 v4.3.0-pre，对应发布资产 4.3.0-pre.7z（解压后取其中的 data/ 目录）：
#   curl -LO https://github.com/EmulatorJS/EmulatorJS/releases/download/v4.3.0-pre/4.3.0-pre.7z
#   7z x 4.3.0-pre.7z -o/path/to/EmulatorJS && tools/build-www.sh /path/to/EmulatorJS/data
#
# 注意：v4.3.0-pre 是上游预发布版，核心与 4.2.3 不通用，JS 和 cores/ 必须一起替换。
#       emulator.min.js 由 tools/patch-ejs-zh.mjs 生成/校验；localization/zh.json
#       已在本仓库汉化，重新执行本脚本时不会覆盖，避免把汉化冲掉。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$(cd "$HERE/.." && pwd)"
DEST="$APP/app/www/emulatorjs"
EJS_VERSION="4.3.0-pre"

# 解析 EmulatorJS 源码目录：显式参数 > EJS_SRC 环境变量 > 仓库内 ref/ejs/data
EJS_SRC="${1:-${EJS_SRC:-}}"
if [ -z "$EJS_SRC" ] && [ -f "$APP/ref/ejs/data/loader.js" ]; then
  EJS_SRC="$APP/ref/ejs/data"
fi

if [ -z "$EJS_SRC" ]; then
  cat >&2 <<'EOF'
错误：未指定 EmulatorJS 源码目录。

  EmulatorJS 运行时（约 71 MB）不随仓库分发，需要单独下载后生成：

    1. 下载 https://github.com/EmulatorJS/EmulatorJS/releases/tag/v4.3.0-pre
       的 4.3.0-pre.7z，解压后取其中的 data/ 目录
    2. 执行：tools/build-www.sh /path/to/EmulatorJS/data
       或设置环境变量：export EJS_SRC=/path/to/EmulatorJS/data && tools/build-www.sh

  注意：4.3.0-pre 是预发布版，核心与 4.2.3 不通用。

EOF
  exit 1
fi

[ -d "$EJS_SRC" ] || { echo "错误：目录不存在：$EJS_SRC" >&2; exit 1; }
[ -f "$EJS_SRC/loader.js" ] || { echo "错误：$EJS_SRC 下没有 loader.js，请确认指向 EmulatorJS 的 data/ 目录" >&2; exit 1; }

# Cores we ship: one per system family (fast + compatible variants where useful)
CORES="
fceumm nestopia
snes9x
gambatte mgba
genesis_plus_gx picodrive smsplus
fbneo fbalpha2012_cps1 fbalpha2012_cps2
stella2014
mednafen_pce mednafen_ngp mednafen_wswan
handy prosystem gearcoleco a5200 beetle_vb
fuse vice_x64 vice_xvic vice_xplus4 vice_x128 cap32 crocods puae
81
"

mkdir -p "$DEST/cores" "$DEST/localization" "$DEST/src" "$DEST/compression"

echo "== base runtime ($EJS_VERSION)"
cp -f "$EJS_SRC/loader.js" "$EJS_SRC/emulator.min.css" "$DEST/"
[ -f "$EJS_SRC/emulator.css" ] && cp -f "$EJS_SRC/emulator.css" "$DEST/"

# src 在 4.3 中新增 vendor/ 等目录；先删后建，避免 4.2.3 的根级
# nipplejs.js / socket.io.min.js 残留被 loader 误加载。
rm -rf "$DEST/src"
cp -a "$EJS_SRC/src" "$DEST/src"

rm -rf "$DEST/compression"
mkdir -p "$DEST/compression"
cp -a "$EJS_SRC/compression/." "$DEST/compression/"

# 用 heredoc 写版本文件：上游 4.3.0-pre 发布包里的 version.json 仍停留在 4.2.3。
cat > "$DEST/version.json" <<EOF
{
    "read_me": "CURRENT_VERSION IS NO LONGER UPDATED. USE VERSION",
    "current_version": 999999,
    "version": "$EJS_VERSION"
}
EOF

# emulator.min.js 已汉化并做了核心变体/选项名定制，入库版本优先，不覆盖。
# 缺失时从上游生成；已存在时校验版本串，防止误用旧的 4.2.3 文件。
if [ -f "$DEST/emulator.min.js" ]; then
  if ! grep -q "\"$EJS_VERSION\"" "$DEST/emulator.min.js"; then
    echo "错误：$DEST/emulator.min.js 不是 $EJS_VERSION 构建产物" >&2
    echo "      请删除该文件后重跑本脚本，或手动执行：" >&2
    echo "      node tools/patch-ejs-zh.mjs \"$EJS_SRC/emulator.min.js\" \"$DEST/emulator.min.js\"" >&2
    exit 1
  fi
  echo "== keep existing emulator.min.js ($EJS_VERSION，已汉化)"
else
  echo "== generate emulator.min.js (汉化补丁)"
  node "$HERE/patch-ejs-zh.mjs" "$EJS_SRC/emulator.min.js" "$DEST/emulator.min.js"
fi

echo "== localization"
# 4.3 语言文件命名规范化为 en.json / zh.json；只随包发布这两种。
rm -f "$DEST/localization/en-US.json" "$DEST/localization/zh-CN.json"
for l in en zh; do
  [ -f "$EJS_SRC/localization/$l.json" ] || continue
  # zh.json 已汉化并补齐拼接键，入库版本优先，不覆盖。
  if [ -f "$DEST/localization/$l.json" ]; then
    echo "== keep existing localization/$l.json"
  else
    cp -f "$EJS_SRC/localization/$l.json" "$DEST/localization/"
  fi
done

echo "== cores"
# 先清掉旧版本核心与报告，避免 4.2.3 二进制混入 4.3 运行时。
find "$DEST/cores" -maxdepth 1 -type f -name '*.data' -delete
rm -rf "$DEST/cores/reports"
mkdir -p "$DEST/cores/reports"
: > "$DEST/cores/.manifest"
# 只复制 plain WebGL2 变体（<core>-wasm.data）。上游发行包还有
# -legacy / -thread / -thread-legacy 三种变体，但前端固定
# webgl2Enabled=enabled、ejs_threads=disabled，且 min.js 已强制拼 plain 文件名，
# 运行时不会请求其它变体。开发目录与最终 fpk 保持一致（30 个），
# 避免每次打包再删 90 多 MB，也避免旧工作区残留变体被误认为交付内容。
for c in $CORES; do
  if [ -f "$EJS_SRC/cores/$c-wasm.data" ]; then
    cp -f "$EJS_SRC/cores/$c-wasm.data" "$DEST/cores/"
    echo "$c" >> "$DEST/cores/.manifest"
  else
    echo "WARN: core $c not found" >&2
  fi
done
sort -u "$DEST/cores/.manifest" -o "$DEST/cores/.manifest"

echo "== cores.json (metadata for extension mapping)"
cp -f "$EJS_SRC/cores/cores.json" "$DEST/cores/cores.json"
cp -f "$EJS_SRC/cores/README.md" "$DEST/cores/README.md" 2>/dev/null || true

echo "== core reports (enables EmulatorJS core caching)"
cp -f "$EJS_SRC/cores/reports/"*.json "$DEST/cores/reports/" 2>/dev/null || true

echo "== licenses"
cp -f "$(dirname "$EJS_SRC")/LICENSE" "$DEST/LICENSE" 2>/dev/null || true

echo "== checks"
[ -f "$DEST/src/cache.js" ] || { echo "错误：src/cache.js 缺失，src 复制不完整" >&2; exit 1; }
[ -f "$DEST/localization/zh.json" ] || { echo "错误：localization/zh.json 缺失" >&2; exit 1; }
[ "$(find "$DEST/cores" -maxdepth 1 -name '*.data' | wc -l)" -gt 0 ] || { echo "错误：没有复制到核心" >&2; exit 1; }

du -sh "$DEST"
echo "done -> $DEST"
