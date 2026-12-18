#!/usr/bin/env python3
"""Draws the app icons in pwa/ (needs Pillow). Run once after changing the design:
    python3 tools/make_icons.py
A ring in the accent colour with a burst of tones through it, on the app's dark background."""
import math, os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "pwa")
BG, ACCENT, WAVE = (11, 15, 20), (110, 139, 255), (76, 201, 240)
S = 1024  # draw large, scale down for smooth edges


def draw(scale):
    """scale: share of the icon the ring spans (smaller for maskable icons, which get cropped)."""
    im = Image.new("RGB", (S, S), BG)
    d = ImageDraw.Draw(im)
    c, r = S / 2, S * scale / 2
    w = int(S * 0.055 * scale / 0.78)
    d.ellipse([c - r, c - r, c + r, c + r], outline=ACCENT, width=w)
    # tone burst: a sine whose amplitude rises and falls across the ring
    span, rb = r * 1.45, w * 0.42  # stamped with a round brush: PIL's thick polylines get jagged
    for i in range(3000):
        t = i / 2999
        env = math.sin(math.pi * t) ** 1.5
        x, y = c - span / 2 + span * t, c - env * r * 0.42 * math.sin(2 * math.pi * 3.5 * t)
        d.ellipse([x - rb, y - rb, x + rb, y + rb], fill=WAVE)
    return im


def save(im, size, name):
    im.resize((size, size), Image.LANCZOS).save(os.path.join(OUT, name), optimize=True)


os.makedirs(OUT, exist_ok=True)
full = draw(0.78)
save(full, 192, "icon-192.png")
save(full, 512, "icon-512.png")
save(full, 180, "apple-touch-icon.png")
save(draw(0.6), 512, "icon-maskable-512.png")  # Android crops maskable icons to a circle
print("icons written to", OUT)
