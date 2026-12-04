#!/bin/bash
# Assemble the fully offline EmulatorJS runtime into app/www/emulatorjs/
#
# EmulatorJS 运行时（约 71 MB）不入库，clone 后必须先跑本脚本才能打包。
#
# Usage: tools/build-www.sh <EJS_SRC_DIR>
#        tools/build-www.sh            # 从 EJS_SRC 环境变量或本地 ref/ejs/data 取
#
# <EJS_SRC_DIR> 是 EmulatorJS 发布包的 data/ 目录（内含 loader.js、cores/、src/ 等）。
# 下载：https://github.com/EmulatorJS/EmulatorJS/releases
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$(cd "$HERE/.." && pwd)"
DEST="$APP/app/www/emulatorjs"

# 解析 EmulatorJS 源码目录：显式参数 > EJS_SRC 环境变量 > 仓库内 ref/ejs/data
EJS_SRC="${1:-${EJS_SRC:-}}"
if [ -z "$EJS_SRC" ] && [ -f "$APP/ref/ejs/data/loader.js" ]; then
  EJS_SRC="$APP/ref/ejs/data"
fi

if [ -z "$EJS_SRC" ]; then
  cat >&2 <<'EOF'
错误：未指定 EmulatorJS 源码目录。

  EmulatorJS 运行时（约 71 MB）不随仓库分发，需要单独下载后生成：

    1. 下载 https://github.com/EmulatorJS/EmulatorJS/releases 的 data 目录
       （或 git clone https://github.com/EmulatorJS/EmulatorJS）
    2. 执行：tools/build-www.sh /path/to/EmulatorJS/data
       或设置环境变量：export EJS_SRC=/path/to/EmulatorJS/data && tools/build-www.sh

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
fuse vice_x64 cap32 crocods puae
"

mkdir -p "$DEST/cores" "$DEST/localization" "$DEST/src" "$DEST/compression"

echo "== base runtime"
cp -f "$EJS_SRC/loader.js" "$EJS_SRC/emulator.min.js" "$EJS_SRC/emulator.min.css" "$DEST/"
[ -f "$EJS_SRC/emulator.css" ] && cp -f "$EJS_SRC/emulator.css" "$DEST/"
cp -f "$EJS_SRC/version.json" "$DEST/" 2>/dev/null || true
cp -f "$EJS_SRC/src/"* "$DEST/src/" 2>/dev/null || true
cp -f "$EJS_SRC/compression/"* "$DEST/compression/" 2>/dev/null || true

echo "== localization"
for l in en-US zh-CN zh-TW ja-JP; do
  [ -f "$EJS_SRC/localization/$l.json" ] && cp -f "$EJS_SRC/localization/$l.json" "$DEST/localization/"
done

echo "== cores"
: > "$DEST/cores/.manifest"
for c in $CORES; do
  ok=0
  for suffix in "-wasm.data" "-legacy-wasm.data"; do
    if [ -f "$EJS_SRC/cores/$c$suffix" ]; then
      cp -f "$EJS_SRC/cores/$c$suffix" "$DEST/cores/"
      ok=1
    fi
  done
  [ "$ok" = 1 ] && echo "$c" >> "$DEST/cores/.manifest" || echo "WARN: core $c not found" >&2
done
sort -u "$DEST/cores/.manifest" -o "$DEST/cores/.manifest"

echo "== cores.json (metadata for extension mapping)"
cp -f "$EJS_SRC/cores/cores.json" "$DEST/cores/cores.json"
cp -f "$EJS_SRC/cores/README.md" "$DEST/cores/README.md" 2>/dev/null || true

echo "== core reports (enables EmulatorJS core caching)"
mkdir -p "$DEST/cores/reports"
cp -f "$EJS_SRC/cores/reports/"*.json "$DEST/cores/reports/" 2>/dev/null || true

echo "== licenses"
cp -f "$(dirname "$EJS_SRC")/LICENSE" "$DEST/LICENSE" 2>/dev/null || true

du -sh "$DEST"
echo "done -> $DEST"
