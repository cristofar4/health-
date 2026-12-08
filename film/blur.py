"""Motion blur: average each frame's sub-frame samples into the final frame.

Usage: python3 film/blur.py <frames_dir> [workers]

render.js captures f_00123_00.jpg ... f_00123_NN.jpg for frames that move. The samples span half a
frame (a 180-degree shutter); averaging them in linear light gives true motion blur, with bright
highlights streaking the way they do on film. Writes f_00123.jpg and removes the samples.
"""
import json
import sys
from multiprocessing import Pool
from pathlib import Path

import numpy as np
from PIL import Image

DIR = Path(sys.argv[1])
WORKERS = int(sys.argv[2]) if len(sys.argv) > 2 else 4

# sRGB <-> linear lookup tables (8-bit in, float out; and back)
_c = np.arange(256) / 255.0
TO_LIN = np.where(_c <= 0.04045, _c / 12.92, ((_c + 0.055) / 1.055) ** 2.4).astype(np.float32)


def to_srgb(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(x, 1 / 2.4) - 0.055)


def merge(item):
    f, n = item
    parts = [DIR / f"f_{int(f):05d}_{k:02d}.jpg" for k in range(n)]
    if not all(p.exists() for p in parts):
        return f, "missing"
    acc = None
    for p in parts:
        lin = TO_LIN[np.asarray(Image.open(p).convert("RGB"))]
        acc = lin if acc is None else acc + lin
    out = (to_srgb(acc / n) * 255 + 0.5).astype(np.uint8)
    Image.fromarray(out).save(DIR / f"f_{int(f):05d}.jpg", quality=95, subsampling=0)
    for p in parts:
        p.unlink()
    return f, "ok"


if __name__ == "__main__":
    manifest = json.loads((DIR / "samples.json").read_text())
    todo = [(f, n) for f, n in manifest.items() if any((DIR / f"f_{int(f):05d}_{k:02d}.jpg").exists() for k in range(n))]
    with Pool(WORKERS) as pool:
        res = pool.map(merge, todo, chunksize=4)
    bad = [f for f, r in res if r != "ok"]
    print(f"merged {len(res) - len(bad)} frames" + (f", missing samples for {bad[:10]}" if bad else ""))
