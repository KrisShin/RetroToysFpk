#!/usr/bin/env python3
"""重新生成 RetroToys 的全部图标位。

几何以 256×256 设计稿为准（docs/logo/candidate-b-handheld.svg），
以 4× 画布生成 1024 母版后下采样，避免小尺寸图标被系统放大发糊。
右下角 TopUtils 角标使用 brand/toputils-mark.png（512×512 透明底），
不再从低分辨率截图里取角标。

用法：python3 tools/build-icons.py
依赖：rsvg-convert、Pillow
"""
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SVG = ROOT / "docs/logo/candidate-b-handheld.svg"
MARK = ROOT / "brand/toputils-mark.png"

# 256 设计稿中的角标几何
SCALE = 4                      # 1024 母版
BADGE_CX, BADGE_CY = 212, 212  # 角标圆心
BADGE_R = 28                   # 角标半径
LOGO_W, LOGO_H = 34, 25        # 角标内蓝色 mark 的可见尺寸
LOGO_CX, LOGO_CY = 211, 211.5

MASTER = 256 * SCALE
SUPER = 4                      # 角标超采样倍数，保证圆边平滑


def render_base() -> Image.Image:
    with tempfile.NamedTemporaryFile(suffix=".png") as tmp:
        subprocess.run(
            ["rsvg-convert", "-w", str(MASTER), "-h", str(MASTER), str(SVG), "-o", tmp.name],
            check=True,
        )
        return Image.open(tmp.name).convert("RGBA")


def make_badge() -> Image.Image:
    """返回与母版同尺寸的角标层（白圆 + TopUtils mark）。"""
    size = MASTER * SUPER
    layer = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    cx, cy, r = BADGE_CX * SCALE * SUPER, BADGE_CY * SCALE * SUPER, BADGE_R * SCALE * SUPER
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 255, 255, 255))

    mark = Image.open(MARK).convert("RGBA")
    mark = mark.crop(mark.getchannel("A").getbbox())
    w = LOGO_W * SCALE * SUPER
    h = round(mark.height * w / mark.width)
    mark = mark.resize((w, h), Image.LANCZOS)

    lx = round(LOGO_CX * SCALE * SUPER - w / 2)
    ly = round(LOGO_CY * SCALE * SUPER - h / 2)
    layer.alpha_composite(mark, (lx, ly))
    return layer.resize((MASTER, MASTER), Image.LANCZOS)


def main():
    base = render_base()
    base.alpha_composite(make_badge())

    outputs = [
        ("ICON_256.PNG", 256),
        ("ICON.PNG", 64),
        ("app/ui/images/icon_256.png", 256),
        # 文件名沿用 icon_64，但提供 256 像素：飞牛快捷方式按这个名字取图，
        # 系统再放大到 120px 左右时不会发糊。
        ("app/ui/images/icon_64.png", 256),
        ("app/www/favicon.png", 256),
        ("app/www/icons/icon-192.png", 192),
        ("app/www/icons/icon-512.png", 512),
        ("app/www/icons/apple-touch-icon.png", 180),
        ("docs/logo/retrotoys-icon-1024.png", 1024),
    ]
    for rel, px in outputs:
        dest = ROOT / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        img = base if px == MASTER else base.resize((px, px), Image.LANCZOS)
        img.save(dest, "PNG", optimize=True)
        print(f"{rel}: {px}px")


if __name__ == "__main__":
    main()
