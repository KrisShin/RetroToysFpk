#!/bin/bash
# 干净打包：只复制上架所需文件到临时目录，避免 devdata/（测试 ROM）、ref/、
# .tools/、.git/ 等本地内容被打进 fpk。
#
# 用法：
#   tools/package.sh --nosign          # 本地调试包
#   tools/package.sh                   # 使用已导入证书签名
#
# 产物约定（详见 docs/03-build.md §3.3）：
#   - 本脚本默认产物保留 manifest 里的 install_dep_apps=nodejs_v24，
#     是复制到 /vol1/1000/Downloads/ 用于商店上传的完整包；
#   - 本地设备安装/复测使用「无 node24 依赖版本」：在临时 manifest 副本里
#     删掉 install_dep_apps=nodejs_v24 再打包，文件名带 -install 后缀。
#   两种包必须来自同一份源码与版本号，不要直接改仓库里的 manifest。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/retrotoys-pkg.XXXXXX")"
trap 'rm -rf "${STAGE}"' EXIT

for item in manifest ICON.PNG ICON_256.PNG app cmd config; do
    [ -e "${ROOT}/${item}" ] || { echo "missing ${item}" >&2; exit 1; }
    cp -a "${ROOT}/${item}" "${STAGE}/"
done
[ -d "${ROOT}/wizard" ] && cp -a "${ROOT}/wizard" "${STAGE}/"

[ -f "${STAGE}/app/www/emulatorjs/loader.js" ] || {
    echo "app/www/emulatorjs 不完整，请先运行 tools/build-www.sh" >&2
    exit 1
}

# 精简核心包：我们只随包发布 plain WebGL2 变体（<core>-wasm.data）。
# tools/build-www.sh 已只复制 plain 变体，正常开发目录与交付物一致；这里保留
# 裁剪作为防御，确保旧工作区或手动放入的 *-legacy / *-thread /
# *-thread-legacy 变体不会被打进 fpk。前端已强制 webgl2Enabled=enabled、
# ejs_threads=disabled，且 min.js 固定拼 plain 文件名，EJS 只会请求 plain
# 变体，不会回退外网 CDN。只在 staging 里删，不动源目录。
# 需要保留全部变体时设 KEEP_ALL_CORE_VARIANTS=1。
if [ "${KEEP_ALL_CORE_VARIANTS:-0}" != "1" ]; then
    find "${STAGE}/app/www/emulatorjs/cores" -type f \( \
        -name '*-legacy-wasm.data' -o \
        -name '*-thread-wasm.data' -o \
        -name '*-thread-legacy-wasm.data' \) -print -delete | wc -l \
        | xargs -I{} echo "stripped {} non-plain core variants from package"
fi
[ -f "${STAGE}/app/www/index.html" ] || { echo "missing app/www/index.html" >&2; exit 1; }

# 统一权限：目录/普通文件可读，生命周期脚本可执行，避免源目录 700 被带进包
chmod -R u+rwX,go+rX "${STAGE}"
find "${STAGE}/cmd" -type f -exec chmod 755 {} +

# 防御性检查：正式包内不允许出现 ROM / 测试数据
if find "${STAGE}" -type d \( -name devdata -o -name ref -o -name .git \) | grep -q .; then
    echo "staging 目录包含不应打包的内容" >&2
    exit 1
fi

cd "${STAGE}"

# 默认使用项目内开发者证书签名（.secrets/ 已在 .gitignore 中）；
# 传 --nosign 时按用户要求跳过签名。
SIGN_ARGS=()
# developer.key 权限可能是 600 nobody:nogroup，构建账号读不到；dev.key 是
# 同一把密钥的可读副本（公钥指纹与 developer.crt 一致），用它兜底签名。
SIGN_KEY=""
if [ -r "${ROOT}/.secrets/developer.key" ]; then
    SIGN_KEY="${ROOT}/.secrets/developer.key"
elif [ -r "${ROOT}/.secrets/dev.key" ]; then
    SIGN_KEY="${ROOT}/.secrets/dev.key"
fi
if [ -n "$SIGN_KEY" ] && [ -r "${ROOT}/.secrets/developer.crt" ]; then
    case " $* " in
        *" --nosign "*) ;;
        *) SIGN_ARGS=(--key "$SIGN_KEY" --cert "${ROOT}/.secrets/developer.crt") ;;
    esac
fi

if [ ${#SIGN_ARGS[@]} -gt 0 ]; then
    fnpack build "${SIGN_ARGS[@]}" "$@"
else
    fnpack build "$@"
fi

OUT="${ROOT}/com.kris.retrotoys.fpk"
mv -f "${STAGE}"/*.fpk "${OUT}"
chmod 644 "${OUT}" 2>/dev/null || true
echo "built: ${OUT}"

# 同时留一份带版本号的文件，便于归档 / 提交商店。
PKG_VERSION="$(awk -F= '/^version[[:space:]]*=/{gsub(/[[:space:]]/,"",$2);print $2;exit}' "$ROOT/manifest")"
if [ -n "$PKG_VERSION" ]; then
    VERSIONED="${ROOT}/com.kris.retrotoys-${PKG_VERSION}.fpk"
    cp -f "$OUT" "$VERSIONED" && chmod 644 "$VERSIONED" 2>/dev/null || true
    echo "versioned copy: ${VERSIONED}"
fi
