"""Frame QC: find frames that lost their picture (a half-painted capture, a missing file).

Usage: python3 film/qc.py <frames_dir> [cues.json]

A capture taken before the page finished painting shows a near-empty screen for one frame while
its neighbours are full of detail. This measures the detail (edge energy) of every frame and flags
any frame far below both neighbours, outside the film's deliberate black and flash frames.
Prints the frame numbers to re-render, one per line; exits 1 if there are any.
"""
import json
import sys
from multiprocessing import Pool
from pathlib import Path

import numpy as np
from PIL import Image

DIR = Path(sys.argv[1])


def detail(p):
    g = np.asarray(Image.open(p).convert("L").resize((384, 216), Image.BILINEAR), dtype=np.float32)
    return float(np.abs(np.diff(g, axis=0)).mean() + np.abs(np.diff(g, axis=1)).mean())


if __name__ == "__main__":
    cues = json.loads(Path(sys.argv[2]).read_text()) if len(sys.argv) > 2 else {}
    frames = int(cues.get("frames", 0)) or len(list(DIR.glob("f_?????.jpg")))
    fps = float(cues.get("fps", 60))
    files = [DIR / f"f_{f:05d}.jpg" for f in range(frames)]
    missing = [f for f, p in enumerate(files) if not p.exists()]
    with Pool() as pool:
        d = np.array(pool.map(detail, [p for p in files if p.exists()], chunksize=16))
    have = [f for f, p in enumerate(files) if p.exists()]
    dd = dict(zip(have, d))
    # deliberate: the strobe, flashes, the black beat before the second drop
    skip = set()
    for h in cues.get("hits", []):
        if h.get("flash", 0) >= 0.3:
            skip.update(range(int(h["t"] * fps) - 2, int(h["t"] * fps) + 6))
    for s in cues.get("strobe", []):  # (the last one runs into the black beat before the drop)
        skip.update(range(int(s * fps) - 1, int(s * fps) + int(0.56 * fps)))
    bad = list(missing)
    for i, f in enumerate(have[1:-1], 1):
        a, b, c = dd[have[i - 1]], dd[f], dd[have[i + 1]]
        if f not in skip and b < 0.45 * min(a, c) and min(a, c) > 1.0:
            bad.append(f)
    for f in sorted(bad):
        print(f)
    print(f"checked {len(have)} frames, {len(missing)} missing, {len(bad) - len(missing)} suspicious", file=sys.stderr)
    sys.exit(1 if bad else 0)
