#!/bin/bash
# 干净打包：只复制上架所需文件到临时目录，避免 devdata/（测试 ROM）、ref/、
# .tools/、.git/ 等本地内容被打进 fpk。
#
# 用法：
#   tools/package.sh --nosign          # 本地调试包
#   tools/package.sh                   # 使用已导入证书签名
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
if [ -r "${ROOT}/.secrets/developer.key" ] && [ -r "${ROOT}/.secrets/developer.crt" ]; then
    case " $* " in
        *" --nosign "*) ;;
        *) SIGN_ARGS=(--key "${ROOT}/.secrets/developer.key" --cert "${ROOT}/.secrets/developer.crt") ;;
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
