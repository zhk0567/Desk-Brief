"""生成应用图标与托盘图标（PIL）。

用法：python tools/make_icons.py
产物：assets/icon.png（256）、assets/tray.png（32）
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
ASSETS.mkdir(exist_ok=True)

FONT = r"C:\Windows\Fonts\NotoSerifSC-VF.ttf"
GOLD = (217, 178, 106)
GOLD_SOFT = (238, 215, 168)


def rounded_gradient(size: int, radius: int) -> Image.Image:
    """竖向深色渐变 + 圆角。"""
    grad = Image.new("RGBA", (1, size))
    top = (35, 39, 50)
    bottom = (10, 12, 17)
    for y in range(size):
        t = y / (size - 1)
        grad.putpixel(
            (0, y),
            (
                round(top[0] + (bottom[0] - top[0]) * t),
                round(top[1] + (bottom[1] - top[1]) * t),
                round(top[2] + (bottom[2] - top[2]) * t),
                255,
            ),
        )
    grad = grad.resize((size, size))

    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(grad, (0, 0), mask)
    return out


def build_icon(size: int = 512) -> Image.Image:
    img = rounded_gradient(size, radius=int(size * 0.23))
    d = ImageDraw.Draw(img)

    # 细金边
    d.rounded_rectangle(
        [1, 1, size - 2, size - 2],
        radius=int(size * 0.23) - 1,
        outline=GOLD + (80,),
        width=max(2, size // 256),
    )
    # 顶部高光
    d.arc(
        [int(size * 0.06), int(size * 0.06), int(size * 0.94), int(size * 0.94)],
        start=200,
        end=340,
        fill=(255, 255, 255, 26),
        width=max(2, size // 180),
    )

    # 文字光晕
    glow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    font = ImageFont.truetype(FONT, int(size * 0.56))
    gd.text((size / 2, size / 2 - size * 0.02), "简", font=font, fill=GOLD + (150,), anchor="mm")
    glow = glow.filter(ImageFilter.GaussianBlur(size * 0.035))
    img.alpha_composite(glow)

    # 主字：顶部亮、底部略深，用两遍错位叠加模拟渐变
    d2 = ImageDraw.Draw(img)
    d2.text((size / 2, size / 2 - size * 0.02), "简", font=font, fill=GOLD_SOFT + (255,), anchor="mm")
    shade = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shade)
    sd.text((size / 2, size / 2 - size * 0.02), "简", font=font, fill=(160, 122, 66, 255), anchor="mm")
    shade = shade.filter(ImageFilter.GaussianBlur(size * 0.004))
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rectangle([0, int(size * 0.56), size, size], fill=140)
    img.paste(shade, (0, 0), Image.composite(mask, Image.new("L", (size, size), 0), shade.split()[3]))

    return img


def build_tray(size: int = 64) -> Image.Image:
    """托盘图标：一枚金环 + 中心点，32px 下依然清晰。"""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pad = size * 0.14
    ring = [pad, pad, size - pad, size - pad]
    d.ellipse(ring, outline=GOLD + (255,), width=max(3, size // 16))
    c = size / 2
    r = size * 0.085
    d.ellipse([c - r, c - r, c + r, c + r], fill=GOLD_SOFT + (255,))
    return img


def main() -> None:
    big = build_icon(512)
    big.resize((256, 256), Image.LANCZOS).save(ASSETS / "icon.png")
    big.resize((64, 64), Image.LANCZOS).save(ASSETS / "icon-64.png")
    build_tray(64).resize((32, 32), Image.LANCZOS).save(ASSETS / "tray.png")
    build_tray(64).resize((16, 16), Image.LANCZOS).save(ASSETS / "tray-16.png")
    print("icons written to", ASSETS)


if __name__ == "__main__":
    main()
