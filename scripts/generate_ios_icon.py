"""Generate opaque RGB iOS AppIcon PNGs inspired by the LocationLab icon."""

import math
from pathlib import Path
from PIL import Image, ImageDraw

OUT_DIR = (
    Path(__file__).resolve().parent.parent
    / "ios-app"
    / "Resources"
    / "Assets.xcassets"
    / "AppIcon.appiconset"
)

ICON_SPECS = {
    "Icon-60@2x.png": 120,
    "Icon-60@3x.png": 180,
    "Icon-76@2x.png": 152,
    "Icon-83.5@2x.png": 167,
    "Icon-1024.png": 1024,
}


def render_master_icon(size: int = 1024) -> Image.Image:
    """Render a 4x supersampled opaque RGB icon and downsample cleanly."""
    scale = 4
    w = h = size * scale

    gw = gh = 256
    grad_small = Image.new("RGBA", (gw, gh), (13, 71, 161, 255))
    gpx = grad_small.load()
    for y in range(gh):
        ny = y / (gh - 1)
        for x in range(gw):
            nx = x / (gw - 1)
            t = 0.55 * nx + 0.45 * ny
            r = 26 * (1.0 - t) + 13 * t
            g = 123 * (1.0 - t) + 71 * t
            b = 255 * (1.0 - t) + 161 * t
            dx = nx - 0.82
            dy = ny - 0.85
            dist2 = dx * dx + dy * dy
            glow = max(0.0, 1.0 - dist2 / 0.55) ** 2 * 0.42
            r = r * (1.0 - glow) + 0 * glow
            g = g * (1.0 - glow) + 196 * glow
            b = b * (1.0 - glow) + 180 * glow
            gpx[x, y] = (int(r), int(g), int(b), 255)

    bg = grad_small.resize((w, h), Image.Resampling.BICUBIC)
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    cx = w * 0.5
    cy = h * 0.42
    tip_y = h * 0.79

    for rx, ry, alpha, width in [
        (w * 0.27, h * 0.082, 65, int(w * 0.008)),
        (w * 0.17, h * 0.052, 110, int(w * 0.010)),
    ]:
        draw.ellipse(
            [cx - rx, tip_y - ry, cx + rx, tip_y + ry],
            outline=(255, 255, 255, alpha),
            width=width,
        )

    pin_r = w * 0.24
    draw.ellipse(
        [cx - pin_r, cy - pin_r, cx + pin_r, cy + pin_r],
        fill=(255, 255, 255, 255),
    )

    angle = math.radians(32)
    tx_offset = pin_r * math.cos(angle)
    ty_offset = pin_r * math.sin(angle)
    tip_radius = w * 0.022
    draw.polygon(
        [
            (cx - tx_offset, cy + ty_offset),
            (cx + tx_offset, cy + ty_offset),
            (cx + tip_radius * 0.7, tip_y - tip_radius * 0.5),
            (cx, tip_y),
            (cx - tip_radius * 0.7, tip_y - tip_radius * 0.5),
        ],
        fill=(255, 255, 255, 255),
    )
    draw.ellipse(
        [cx - tip_radius, tip_y - tip_radius, cx + tip_radius, tip_y + tip_radius],
        fill=(255, 255, 255, 255),
    )

    outer_hole_r = pin_r * 0.52
    draw.ellipse(
        [cx - outer_hole_r, cy - outer_hole_r, cx + outer_hole_r, cy + outer_hole_r],
        fill=(18, 97, 212, 255),
    )
    inner_dot_r = pin_r * 0.26
    draw.ellipse(
        [cx - inner_dot_r, cy - inner_dot_r, cx + inner_dot_r, cy + inner_dot_r],
        fill=(0, 212, 196, 255),
    )

    return Image.alpha_composite(bg, overlay).convert("RGB").resize((size, size), Image.Resampling.LANCZOS)


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    master = render_master_icon(1024)
    for filename, px_size in ICON_SPECS.items():
        resized = master if px_size == 1024 else master.resize((px_size, px_size), Image.Resampling.LANCZOS)
        assert resized.mode == "RGB"
        resized.save(OUT_DIR / filename, format="PNG", optimize=True)
        print(f"Wrote {filename} ({px_size}x{px_size}, {resized.mode})")


if __name__ == "__main__":
    main()
