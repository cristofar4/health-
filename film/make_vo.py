"""Generate the voice-over lines with Kokoro (local, offline TTS).

Usage: python3 film/make_vo.py <model.onnx> <voices.bin> <out_dir>
Writes one 48 kHz WAV per line plus vo_durations.json.
"""
import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro
from scipy.signal import resample_poly

model, voices, out = sys.argv[1], sys.argv[2], Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)
script = json.loads((Path(__file__).parent / "vo_script.json").read_text())
k = Kokoro(model, voices)

durations = {}
for line in script["lines"]:
    audio, sr = k.create(line["text"], voice=line.get("voice", script["voice"]), speed=line.get("speed", script["speed"]), lang="en-us")
    audio = np.asarray(audio, dtype=np.float32)
    # trim silence (keep a few ms of breath)
    env = np.abs(audio)
    idx = np.where(env > 0.01)[0]
    a = max(0, idx[0] - int(0.03 * sr))
    b = min(len(audio), idx[-1] + int(0.12 * sr))
    audio = audio[a:b]
    # 24 kHz -> 48 kHz
    audio = resample_poly(audio, 2, 1).astype(np.float32)
    sr2 = sr * 2
    # gentle fades
    f = int(0.01 * sr2)
    audio[:f] *= np.linspace(0, 1, f)
    audio[-f:] *= np.linspace(1, 0, f)
    peak = np.max(np.abs(audio))
    audio = audio / peak * 0.89
    sf.write(out / f"{line['id']}.wav", audio, sr2, subtype="PCM_24")
    durations[line["id"]] = round(len(audio) / sr2, 3)
    print(line["id"], durations[line["id"]], "s")

(out / "vo_durations.json").write_text(json.dumps(durations, indent=2))
