"""Finishing grade: downscale the 2x frames to 1080p and add a lens bloom and an anamorphic streak.

Usage: python3 film/finish.py <frames_dir> <frame_count> [workers]  >  raw rgb24 frames on stdout

Called by film/encode.sh, which pipes the output straight into the encoder (no intermediate files).
Everything happens in linear light: highlights above a soft knee are blurred at quarter resolution
into a round bloom and a long horizontal streak (tinted blue, like a coated anamorphic lens), then
added back on top of the picture. Dark frames get nothing; white type and bright UI get a glow.
"""
import sys
from multiprocessing import Pool
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, gaussian_filter1d

DIR = Path(sys.argv[1])
COUNT = int(sys.argv[2])
WORKERS = int(sys.argv[3]) if len(sys.argv) > 3 else 4
W, H = 1920, 1080

_c = np.arange(256) / 255.0
TO_LIN = np.where(_c <= 0.04045, _c / 12.92, ((_c + 0.055) / 1.055) ** 2.4).astype(np.float32)
# linear -> sRGB through a 4096-entry table (fast and plenty precise for 8-bit output)
_l = np.linspace(0, 1, 4096)
TO_SRGB = (np.where(_l <= 0.0031308, _l * 12.92, 1.055 * _l ** (1 / 2.4) - 0.055) * 255 + 0.5).clip(0, 255).astype(np.uint8)

BLOOM_KNEE, BLOOM_GAIN, BLOOM_SIGMA = 0.45, 0.16, 5.5      # quarter-res sigma (x4 at 1080p)
STREAK_KNEE, STREAK_GAIN, STREAK_SIGMA = 0.68, 0.2, 42.0
STREAK_TINT = np.array([0.55, 0.75, 1.25], np.float32)


def highlights(lin, knee):
    y = lin @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    k = np.clip((y - knee) / (1 - knee), 0, 1) ** 2      # soft knee
    return lin * k[..., None]


def grade(f):
    im = Image.open(DIR / f"f_{f:05d}.jpg").convert("RGB")
    if im.size != (W, H):
        im = im.resize((W, H), Image.LANCZOS)
    lin = TO_LIN[np.asarray(im)]
    small = TO_LIN[np.asarray(im.resize((W // 4, H // 4), Image.BILINEAR))]
    bloom = highlights(small, BLOOM_KNEE)
    bloom = np.stack([gaussian_filter(bloom[..., c], BLOOM_SIGMA) for c in range(3)], -1)
    streak = highlights(small, STREAK_KNEE)
    streak = gaussian_filter1d(gaussian_filter1d(streak, STREAK_SIGMA, axis=1), 0.8, axis=0) * STREAK_TINT
    streak = streak / (1 + 6 * streak)                    # big white type must not wash the frame out
    glow = bloom * BLOOM_GAIN + streak * STREAK_GAIN
    if glow.max() > 1e-4:
        # bilinear upsample of the glow, one channel at a time (PIL float mode)
        up = np.stack([np.asarray(Image.fromarray(glow[..., c].astype(np.float32), "F").resize((W, H), Image.BILINEAR))
                       for c in range(3)], -1)
        lin = lin + up * (1 - lin)                         # screen-like add: never clips harshly
    out = TO_SRGB[(np.clip(lin, 0, 1) * 4095 + 0.5).astype(np.int32)]
    return out.tobytes()


if __name__ == "__main__":
    out = sys.stdout.buffer
    with Pool(WORKERS) as pool:
        for buf in pool.imap(grade, range(COUNT), chunksize=4):
            out.write(buf)
    out.flush()
