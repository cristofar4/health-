"""Colour-grade source photos into the FitPulse navy / electric-blue look.

Usage: python3 tools/grade_images.py <src_dir> <cut_dir> <out_dir>

src_dir  : original Unsplash JPGs (named <photo-id>.jpg)
cut_dir  : rembg cut-outs (PNG with alpha) named <photo-id>.png
out_dir  : assets/img
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

SRC, CUT, OUT = (Path(p) for p in sys.argv[1:4])
OUT.mkdir(parents=True, exist_ok=True)

NAVY = np.array([6, 13, 34], dtype=np.float32) / 255
MID = np.array([52, 86, 168], dtype=np.float32) / 255
HIGH = np.array([226, 236, 255], dtype=np.float32) / 255


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def grade(rgb, keep=0.32, lift=0.0, contrast=1.12, exposure=1.0):
    """Split-tone gradient map mixed with a little of the original colour."""
    x = rgb.astype(np.float32) / 255 * exposure
    lum = (0.2126 * x[..., 0] + 0.7152 * x[..., 1] + 0.0722 * x[..., 2])[..., None]
    lum = np.clip((lum - 0.5) * contrast + 0.5 + lift, 0, 1)
    t1 = smoothstep(0.0, 0.55, lum)
    t2 = smoothstep(0.45, 1.0, lum)
    gmap = NAVY * (1 - t1) + MID * t1
    gmap = gmap * (1 - t2) + HIGH * t2
    # keep some natural colour (skin) but cool it down
    natural = x * np.array([0.92, 0.97, 1.08], dtype=np.float32)
    out = gmap * (1 - keep) + natural * keep
    return np.clip(out * 255, 0, 255).astype(np.uint8)


def rim_light(rgba, strength=0.9, side=-1.0, radius=22):
    """Add a soft electric-blue rim light along the alpha edge (side -1 = light from left)."""
    a = rgba[..., 3].astype(np.float32) / 255
    a_img = Image.fromarray((a * 255).astype(np.uint8))
    blur = np.asarray(a_img.filter(ImageFilter.GaussianBlur(radius)), dtype=np.float32) / 255
    # shift the blurred matte away from the light so the rim sits on the lit side
    shift = int(radius * 0.8)
    blur = np.roll(blur, int(-side * shift), axis=1)
    rim = np.clip(a - blur, 0, 1) * a
    rim = np.clip(rim * 2.2, 0, 1) ** 1.2
    col = np.array([110, 160, 255], dtype=np.float32)
    rgb = rgba[..., :3].astype(np.float32)
    rgb = 255 - (255 - rgb) * (1 - rim[..., None] * strength * col / 255)  # screen blend
    out = rgba.copy()
    out[..., :3] = np.clip(rgb, 0, 255).astype(np.uint8)
    return out


def save_webp(arr, name, width=None, quality=82, mode="RGB"):
    im = Image.fromarray(arr, mode)
    if width and im.width > width:
        im = im.resize((width, round(im.height * width / im.width)), Image.LANCZOS)
    im.save(OUT / f"{name}.webp", "WEBP", quality=quality, method=6)
    print(name, im.size, (OUT / f"{name}.webp").stat().st_size // 1024, "KB")


def crop_to_alpha(rgba, pad=24):
    a = rgba[..., 3]
    ys, xs = np.where(a > 8)
    y0, y1 = max(ys.min() - pad, 0), min(ys.max() + pad, a.shape[0])
    x0, x1 = max(xs.min() - pad, 0), min(xs.max() + pad, a.shape[1])
    return rgba[y0:y1, x0:x1]


# ---- photos -----------------------------------------------------------
PHOTOS = {
    # id: (output name, width, grade kwargs)
    "1434682881908-b43d0467b798": ("athlete-back", 2000, dict(keep=0.38, contrast=1.15)),
    "1550345332-09e3ac987658": ("athlete-focus", 1400, dict(keep=0.25, contrast=1.1, lift=0.02)),
    "1549719386-74dfcbf7dbed": ("gloves", 1400, dict(keep=0.28, contrast=1.1)),
    "1552674605-db6ffd4facb5": ("runners", 2000, dict(keep=0.45, contrast=1.05)),
    "1509563268479-0f004cf3f58b": ("arena", 2000, dict(keep=0.35, contrast=1.1, exposure=1.15)),
    "1594882645126-14020914d58d": ("runner-dusk", 2000, dict(keep=0.12, contrast=1.15, exposure=1.05)),
    "1591117207239-788bf8de6c3b": ("punch", 1800, dict(keep=0.2, contrast=1.15)),
    "1532384748853-8f54a8f476e2": ("dumbbell", 1800, dict(keep=0.3, contrast=1.1)),
    "1622599511051-16f55a1234d0": ("boxer-neon", 1400, dict(keep=0.4, contrast=1.08)),
}

for pid, (name, width, kw) in PHOTOS.items():
    p = SRC / f"{pid}.jpg"
    if not p.exists():
        continue
    rgb = np.asarray(Image.open(p).convert("RGB"))
    save_webp(grade(rgb, **kw), name, width)

# ---- cut-outs ---------------------------------------------------------
CUTS = {
    "1599552683573-9dc48255fe85": ("athlete-hero", 1400, dict(keep=0.5, contrast=1.08, exposure=0.95), -1.0),
    "1595078475328-1ab05d0a6a0e": ("athlete-strength", 1200, dict(keep=0.42, contrast=1.1), 1.0),
}
for pid, (name, width, kw, side) in CUTS.items():
    p = CUT / f"{pid}.png"
    if not p.exists():
        continue
    rgba = np.asarray(Image.open(p).convert("RGBA")).copy()
    rgba = crop_to_alpha(rgba)
    rgba[..., :3] = grade(rgba[..., :3], **kw)
    rgba = rim_light(rgba, strength=0.85, side=side)
    save_webp(rgba, name, width, quality=86, mode="RGBA")

# ---- ghost silhouette for the hero motion trail -------------------------
hero = OUT / "athlete-hero.webp"
if hero.exists():
    rgba = np.asarray(Image.open(hero).convert("RGBA")).astype(np.float32)
    lum = (0.2126 * rgba[..., 0] + 0.7152 * rgba[..., 1] + 0.0722 * rgba[..., 2]) / 255
    lum = np.clip(lum * 1.3 + 0.15, 0, 1)[..., None]
    col = np.array([40, 90, 255], np.float32) * (1 - lum) + np.array([170, 205, 255], np.float32) * lum
    ghost = np.dstack([col, rgba[..., 3:4]]).astype(np.uint8)
    save_webp(ghost, "athlete-hero-ghost", 700, quality=70, mode="RGBA")
