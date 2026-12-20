"""SUPERSEDED: renders the former CandleDesk icon (assets/icon.png, 1024x1024) — three candles
on a dark tile. Not used since the rename to InstitutionalCharts: the app icons are generated
from assets/icon.svg (the brand logo) with `npx tauri icon assets/icon.svg`; see docs/BUILDING.md.
"""
from pathlib import Path
from PIL import Image, ImageDraw

S = 1024
SS = 4  # supersampling for smooth edges
img = Image.new("RGBA", (S * SS, S * SS), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
u = lambda v: int(v * SS)

# Tile: macOS-style rounded square with a margin.
d.rounded_rectangle([u(64), u(64), u(960), u(960)], radius=u(200), fill=(19, 23, 34, 255))

GREEN = (8, 153, 129, 255)
RED = (242, 54, 69, 255)
# (center x, wick top, body top, body bottom, wick bottom, color)
candles = [
    (300, 330, 420, 700, 790, RED),
    (512, 210, 300, 560, 640, GREEN),
    (724, 260, 360, 520, 700, GREEN),
]
for cx, wt, bt, bb, wb, col in candles:
    d.rounded_rectangle([u(cx - 9), u(wt), u(cx + 9), u(wb)], radius=u(9), fill=col)
    d.rounded_rectangle([u(cx - 62), u(bt), u(cx + 62), u(bb)], radius=u(18), fill=col)

out = Path(__file__).with_name("icon.png")
img.resize((S, S), Image.LANCZOS).save(out)
print(out)
