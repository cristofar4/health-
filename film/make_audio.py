"""FitPulse film: original score, sound design and final mix, synthesised from scratch.

Usage: python3 film/make_audio.py <cues.json> <vo_dir> <out.wav>

Every sound here is generated in numpy (no samples). Timing comes from cues.json,
which render.js writes from the director timeline, including telemetry recorded
from the site itself (its heartbeats and the tracker gauge), so the audio lands on
the exact frames where things happen on screen.
"""
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import butter, fftconvolve, sosfilt

SR = 48000
cues = json.loads(Path(sys.argv[1]).read_text())
VO_DIR = Path(sys.argv[2])
OUT = Path(sys.argv[3])
DUR = float(cues["duration"])
N = int(DUR * SR)
BPM = 100
BEAT = 60 / BPM          # 0.6 s
BAR = 4 * BEAT           # 2.4 s
NBARS = int(round(DUR / BAR))
rng = np.random.default_rng(20261207)


# ------------------------------------------------------------------ helpers
def tt(n):
    return np.arange(n) / SR


def mtof(m):
    return 440.0 * 2 ** ((m - 69) / 12)


def sos(kind, f, order=2):
    nyq = SR / 2
    if kind == "band":
        lo, hi = f
        return butter(order, [max(20, lo) / nyq, min(hi, nyq * 0.95) / nyq], "band", output="sos")
    return butter(order, min(f, nyq * 0.95) / nyq, kind, output="sos")


def lp(x, f, order=2):
    return sosfilt(sos("low", f, order), x, axis=0)


def hp(x, f, order=2):
    return sosfilt(sos("high", f, order), x, axis=0)


def bp(x, lo, hi, order=2):
    return sosfilt(sos("band", (lo, hi), order), x, axis=0)


def tv_filter(x, fcs, kind="low", bw=1.0, block=128):
    """Time-varying filter: cutoff (or band centre) per sample, processed in short blocks."""
    y = np.zeros_like(x)
    zi = None
    for i in range(0, len(x), block):
        fc = float(np.clip(fcs[min(i + block // 2, len(fcs) - 1)], 30, SR * 0.45))
        if kind == "band":
            s = sos("band", (fc / (1 + bw / 2), fc * (1 + bw / 2)))
        else:
            s = sos(kind, fc)
        if zi is None:
            zi = np.zeros((s.shape[0], 2))
        y[i:i + block], zi = sosfilt(s, x[i:i + block], zi=zi)
    return y


def saw(freq, n, ph0=None):
    """Band-limited (polyBLEP) sawtooth. freq: scalar or per-sample array."""
    dt = np.broadcast_to(np.asarray(freq, dtype=np.float64) / SR, (n,))
    ph = ((rng.random() if ph0 is None else ph0) + np.cumsum(dt)) % 1.0
    y = 2 * ph - 1
    m = ph < dt
    x = ph[m] / dt[m]
    y[m] -= x + x - x * x - 1
    m = ph > 1 - dt
    x = (ph[m] - 1) / dt[m]
    y[m] -= x * x + x + x + 1
    return y


def sine(freq, n, ph0=0.0):
    f = np.broadcast_to(np.asarray(freq, dtype=np.float64), (n,))
    return np.sin(2 * np.pi * (ph0 + np.cumsum(f) / SR))


def env_ar(n, a, r):
    e = np.ones(n)
    na, nr = int(a * SR), int(r * SR)
    if na:
        e[:na] = np.linspace(0, 1, na) ** 1.5
    if nr:
        e[-nr:] *= np.linspace(1, 0, nr) ** 1.5
    return e


def pan_gains(p):
    a = (p + 1) * np.pi / 4
    return np.cos(a) * np.sqrt(2), np.sin(a) * np.sqrt(2)


class Bus:
    def __init__(self):
        self.x = np.zeros((N, 2))

    def add(self, sig, t, gain=1.0, pan=0.0):
        i = int(round(t * SR))
        if i >= N or len(sig) == 0:
            return
        if i < 0:
            sig = sig[-i:]
            i = 0
        sig = sig[: N - i]
        if sig.ndim == 1:
            gl, gr = pan_gains(pan)
            self.x[i:i + len(sig), 0] += sig * gain * gl
            self.x[i:i + len(sig), 1] += sig * gain * gr
        else:
            self.x[i:i + len(sig)] += sig * gain


def make_ir(sec, seed, damp=5500.0, pre=0.018):
    r = np.random.default_rng(seed)
    n = int(sec * SR)
    t = tt(n)
    env = 10 ** (-3 * t / sec)  # -60 dB at `sec`
    ir = np.stack([r.standard_normal(n), r.standard_normal(n)], 1) * env[:, None]
    # high frequencies die faster: blend towards a dark copy over time
    dark = lp(ir, damp * 0.35, 1)
    k = np.clip(t / (sec * 0.6), 0, 1)[:, None]
    ir = lp(ir, damp, 1) * (1 - k) + dark * k
    ir = np.concatenate([np.zeros((int(pre * SR), 2)), ir])
    return ir / np.sqrt(np.sum(ir ** 2) / 2)


def reverb(x, ir):
    return np.stack([fftconvolve(x[:, c], ir[:, c])[:N] for c in range(2)], 1)


# ------------------------------------------------------------------ arrangement
def section(b):
    if b < 4:
        return "intro"
    if b < 8:
        return "A"
    if b < 12:
        return "A2"
    if b == 12:
        return "brk"
    if b < 16:
        return "B"
    if b < 20:
        return "B2"
    if b < 23:
        return "half"
    if b < 27:
        return "C"
    if b < 30:
        return "build"
    if b < 32:
        return "drop"
    return "end"


CHORDS = {
    "Dm": dict(root=38, pad=[50, 57, 62, 65, 69], arp=[62, 65, 69, 72, 74]),
    "Bb": dict(root=34, pad=[46, 53, 58, 62, 65], arp=[58, 62, 65, 69, 70]),
    "F": dict(root=41, pad=[53, 57, 60, 65, 69], arp=[60, 65, 69, 72, 76]),
    "C": dict(root=36, pad=[48, 55, 60, 64, 67], arp=[60, 64, 67, 72, 74]),
}
PROG = ["Dm", "Bb", "F", "C"]
END_PROG = {32: "Dm", 33: "Bb", 34: "F"}


def chord(b):
    return CHORDS[END_PROG.get(b, PROG[b % 4])]


drums, bass, pad, arp, fx, vo_bus = Bus(), Bus(), Bus(), Bus(), Bus(), Bus()
kick_times = []


# ------------------------------------------------------------------ instruments
def kick(vel=1.0):
    n = int(0.55 * SR)
    t = tt(n)
    f = 44 + 100 * np.exp(-t / 0.032)
    body = sine(f, n) * np.exp(-t / 0.3)
    click = hp(rng.standard_normal(n) * np.exp(-t / 0.0035), 1800) * 0.3
    return np.tanh(body * 1.5 + click) * vel


def clap(vel=1.0):
    n = int(0.5 * SR)
    t = tt(n)
    e = sum(np.where(t >= d, np.exp(-(t - d) / 0.0065), 0) for d in (0, 0.011, 0.023)) + 0.55 * np.exp(-t / 0.13) * (t >= 0.023)
    s = bp(rng.standard_normal(n) * e, 950, 6500)
    body = sine(185, n) * np.exp(-t / 0.045) * 0.35
    return (s + body) * vel * 0.8


def hat(vel=1.0, open_=False):
    n = int((0.42 if open_ else 0.07) * SR)
    t = tt(n)
    metal = sum(np.sign(sine(f, n)) for f in (3140, 4210, 5320, 6370, 7650, 8810)) / 6
    s = hp(rng.standard_normal(n) * 0.7 + metal * 0.5, 7200, 2)
    return s * np.exp(-t / (0.11 if open_ else 0.014)) * vel * 0.45


def bass_note(m, dur, vel=1.0, cutoff=420):
    n = int(dur * SR)
    t = tt(n)
    f = mtof(m)
    raw = saw(f, n) * 0.7 + sine(f, n) * 0.6
    dark, bright = lp(raw, cutoff, 2), lp(raw, cutoff * 4, 2)
    s = dark + (bright - dark) * np.exp(-t / 0.06)
    return np.tanh(s * 1.3) * env_ar(n, 0.004, min(0.04, dur * 0.3)) * vel


def sub_note(m, dur, vel=1.0):
    n = int(dur * SR)
    return sine(mtof(m), n) * env_ar(n, 0.02, 0.2) * vel


def pad_chord(notes, dur, cutoff, a=0.5, r=1.1):
    n = int((dur + r) * SR)
    out = np.zeros((n, 2))
    for m in notes:
        for k, c in enumerate((-13, -6, 0, 7, 14)):
            v = saw(mtof(m) * 2 ** (c / 1200), n)
            gl, gr = pan_gains((k - 2) / 2.2)
            out[:, 0] += v * gl
            out[:, 1] += v * gr
    out = lp(out, cutoff, 4)
    e = np.ones(n)
    na = int(a * SR)
    e[:na] = np.linspace(0, 1, na) ** 2
    nr = int(r * SR)
    e[-nr:] = np.linspace(1, 0, nr) ** 2
    return out * e[:, None] / (len(notes) * 5) * 2.2


def pluck(m, vel=1.0, tau=0.2):
    n = int(0.7 * SR)
    t = tt(n)
    f = mtof(m)
    s = sine(f, n) * 0.6 + sine(2 * f, n) * 0.22 * np.exp(-t / 0.05) + lp(saw(f, n), 2600) * 0.25
    return s * np.exp(-t / tau) * env_ar(n, 0.002, 0.05) * vel


def bell(m, vel=1.0, tau=1.2):
    n = int(2.5 * SR)
    t = tt(n)
    f = mtof(m)
    s = sine(f, n) + 0.45 * sine(f * 2.76, n) * np.exp(-t / 0.4) + 0.25 * sine(f * 5.4, n) * np.exp(-t / 0.15)
    return s * np.exp(-t / tau) * env_ar(n, 0.003, 0.1) * vel * 0.5


def heartbeat(vel=1.0):
    n = int(0.6 * SR)
    t = tt(n)

    def thump(f0, f1, tau):
        f = f1 + (f0 - f1) * np.exp(-t / 0.03)
        return sine(f, n) * np.exp(-t / tau) + lp(rng.standard_normal(n) * np.exp(-t / 0.02), 220) * 0.5

    lub = thump(78, 46, 0.11)
    dub = np.roll(thump(92, 55, 0.08), int(0.16 * SR)) * 0.62
    dub[: int(0.16 * SR)] = 0
    return np.tanh((lub + dub) * 1.6) * vel


def boom(vel=1.0):
    n = int(3.5 * SR)
    t = tt(n)
    f = 38 + 70 * np.exp(-t / 0.09)
    sub = sine(f, n) * np.exp(-t / 1.1)
    thud = lp(rng.standard_normal(n) * np.exp(-t / 0.25), 260, 2) * 0.9
    return np.tanh((sub * 1.2 + thud) * 1.3) * vel


def crash(dur=3.0, vel=1.0):
    n = int(dur * SR)
    t = tt(n)
    metal = sum(sine(f, n, rng.random()) for f in (3523, 4691, 5933, 7187, 8432, 9911)) / 6
    s = bp(rng.standard_normal(n), 2800, 14000) * 0.8 + hp(metal, 3000) * 0.35
    return s * np.exp(-t / (dur * 0.38)) * env_ar(n, 0.002, 0.3) * vel


def reverse_swell(dur, vel=1.0):
    c = crash(dur + 0.4, 1.0)[: int(dur * SR)][::-1]
    return c * np.linspace(0, 1, len(c)) ** 2 * vel


def riser(dur, vel=1.0, f0=300, f1=7000):
    n = int(dur * SR)
    t = tt(n)
    k = t / dur
    noise = tv_filter(rng.standard_normal(n), f0 * (f1 / f0) ** (k ** 1.6), "band", 0.8)
    tone = sine(140 * 2 ** (3.2 * k ** 1.8), n) * 0.18
    trem = 0.75 + 0.25 * np.sin(2 * np.pi * np.cumsum(2 + 22 * k ** 2) / SR)
    return (noise * 0.9 + tone) * (k ** 2.2) * trem * vel


def whoosh(dur, vel=1.0, f_lo=380, f_hi=2600):
    n = int(dur * SR)
    t = tt(n)
    k = t / dur
    centre = f_lo + (f_hi - f_lo) * np.sin(np.pi * k) ** 1.5
    s = tv_filter(rng.standard_normal(n), centre, "band", 1.1)
    return s * np.sin(np.pi * k) ** 2.2 * vel


def click(vel=1.0, f=2500):
    n = int(0.05 * SR)
    t = tt(n)
    s = sine(f, n) * np.exp(-t / 0.009) + hp(rng.standard_normal(n), 4500) * np.exp(-t / 0.0025) * 0.6
    return s * vel


def pop(vel=1.0):
    n = int(0.25 * SR)
    t = tt(n)
    f = 300 + 700 * np.exp(-t / 0.018)
    return sine(f, n) * np.exp(-t / 0.05) * vel


# ------------------------------------------------------------------ score
for b in range(NBARS):
    t0 = b * BAR
    sec = section(b)
    ch = chord(b)

    # pad: always present, its colour follows the story
    cutoff = {"intro": 600 + 300 * b, "A": 1700, "A2": 2300, "brk": 3200, "B": 1900, "B2": 2300,
              "half": 2700, "C": 3000, "build": [1500, 2600, 4600][min(2, max(0, b - 27))], "drop": 900, "end": 2600}[sec]
    level = {"intro": 0.32 + 0.1 * b, "A": 0.55, "A2": 0.55, "brk": 0.85, "B": 0.5, "B2": 0.52, "half": 0.75,
             "C": 0.55, "build": 0.6 + 0.1 * (b - 27), "drop": 0.55, "end": 0.95}[sec]
    a = 1.4 if sec in ("intro", "brk", "end") else 0.35
    notes = ch["pad"] + ([ch["pad"][2] + 12] if sec in ("half", "end", "brk") else [])
    pad.add(pad_chord(notes, BAR + (2.6 if b == NBARS - 1 else 0), cutoff, a=a), t0, level)

    # drums
    if sec in ("A", "A2", "B", "B2", "C") or (sec == "build" and b < 29):
        for i in range(4):
            kick_times.append(t0 + i * BEAT)
            drums.add(kick(1.0 if i == 0 else 0.92), t0 + i * BEAT, 0.95)
        for i in (1, 3):
            drums.add(clap(0.95), t0 + i * BEAT, 0.62, pan=0.05)
    if sec == "half":
        for i, v in ((0, 1.0), (2.5, 0.8)):
            kick_times.append(t0 + i * BEAT)
            drums.add(kick(v), t0 + i * BEAT, 0.95)
        drums.add(clap(1.0), t0 + 2 * BEAT, 0.7)
    if sec == "build" and b == 29:
        # snare roll: 8ths → 16ths → 32nds, rising
        steps = [(i * 0.5, 0) for i in range(4)] + [(2 + i * 0.25, 1) for i in range(4)] + [(3 + i * 0.125, 2) for i in range(8)]
        for j, (bt, _) in enumerate(steps):
            v = 0.35 + 0.65 * (j / len(steps)) ** 1.3
            drums.add(clap(v), t0 + bt * BEAT, 0.6, pan=0.15 * np.sin(j))
    # hats
    hat_div = {"A": 2, "A2": 4, "B": 2, "B2": 4, "C": 4, "half": 2, "build": 4, "brk": 2}.get(sec, 0)
    if sec == "intro" and b == 3:
        hat_div = 4
    for i in range(4 * hat_div):
        if sec == "build" and b == 29 and i >= 12:
            break
        pos = i / hat_div
        accent = 1.0 if (i % hat_div) == hat_div // 2 else (0.55 if hat_div == 4 and i % 2 else 0.75)
        g = 0.42 if sec != "brk" else 0.2
        if sec == "intro":
            g = 0.1 + 0.25 * i / 16
        drums.add(hat(accent), t0 + pos * BEAT, g, pan=0.25 if i % 2 else -0.15)
    if sec == "C":
        for i in range(4):
            drums.add(hat(0.7, True), t0 + (i + 0.5) * BEAT, 0.22, pan=0.3)

    # bass
    if sec in ("A", "A2", "B", "B2", "C", "build"):
        cut = {"build": 380 + 250 * (b - 27)}.get(sec, 520 if sec in ("A2", "C") else 430)
        for i in range(8):
            m = ch["root"] + (12 if i == 7 else 0)
            bass.add(bass_note(m, BEAT / 2 * 0.92, 0.95 if i % 2 == 0 else 0.78, cut), t0 + i * BEAT / 2, 0.5)
        if sec == "build" and b == 29:
            pass
    if sec == "half":
        bass.add(sub_note(ch["root"], BAR * 0.98, 1.0), t0, 0.55)
        bass.add(bass_note(ch["root"], BAR * 0.95, 0.8, 300), t0, 0.35)
    if sec == "intro" and b >= 2:
        for i in range(4):
            bass.add(bass_note(ch["root"], BEAT * 0.5, 0.6 + 0.1 * i, 220 + 60 * (b - 2) + 30 * i), t0 + i * BEAT, 0.42)
    if sec == "drop":
        bass.add(sub_note(38, BAR * 0.98, 0.7), t0, 0.35)

    # arp
    arp_div = {"A": 2, "A2": 4, "B": 2, "B2": 4, "C": 4, "build": 4, "brk": 1}.get(sec, 0)
    pattern = [0, 2, 1, 3, 2, 4, 3, 1]
    for i in range(4 * arp_div):
        if sec == "build" and b == 29 and i >= 12:
            break
        m = ch["arp"][pattern[i % 8]] + (12 if sec == "C" and i % 4 == 3 else 0)
        v = 0.75 if i % 4 == 0 else 0.55
        g = {"A": 0.16, "A2": 0.2, "B": 0.15, "B2": 0.19, "C": 0.24, "build": 0.14 + 0.06 * (b - 27), "brk": 0.22}[sec]
        arp.add(pluck(m, v, 0.16 if arp_div == 4 else 0.24), t0 + i * BEAT / arp_div, g, pan=0.35 * np.sin(i * 1.7))

# ------------------------------------------------------------------ hits, swells, risers
for t, big in ((9.6, 1.0), (31.2, 0.45), (48.0, 0.95), (55.2, 0.7), (76.8, 1.15)):
    fx.add(boom(big), t, 0.9)
    fx.add(crash(3.2 if big > 0.8 else 2.2, big), t, 0.55)
for t, d in ((9.6, 1.8), (48.0, 1.2), (55.2, 1.2), (76.8, 1.8)):
    fx.add(reverse_swell(d, 0.9), t - d, 0.5)
for t0, t1, g in ((6.9, 9.6, 0.5), (29.6, 31.2, 0.3), (69.6, 72.0, 0.55), (75.0, 76.8, 0.5)):
    fx.add(riser(t1 - t0), t0, g)

# ------------------------------------------------------------------ sound design synced to picture
for h in cues["heartbeats"]:
    fx.add(heartbeat(1.0), h - 0.01, 0.85)
for h in cues.get("endBeats", []):
    fx.add(heartbeat(0.95), h - 0.01, 0.8)
# the site's own heart: audible while the Pulse Island is on camera (it races during the scroll burst)
for h in cues.get("siteBeats", []):
    if 19.6 <= h <= 27.9:
        fx.add(heartbeat(0.75), h - 0.005, 0.42)

# island link sweep: rising pentatonic plucks
for i, h in enumerate(cues.get("hovers", [])):
    m = [74, 77, 79, 81, 84, 86][i % 6]
    fx.add(pluck(m, 0.9, 0.22), h - 0.03, 0.26, pan=-0.5 + i * 0.2)
    fx.add(bell(m + 12, 0.5, 0.5), h - 0.03, 0.08, pan=-0.5 + i * 0.2)

# clicks (press + release)
for c in cues["clicks"]:
    fx.add(click(0.9, 2600), c["t"], 0.32)
    fx.add(click(0.6, 1900), c["t"] + 0.09, 0.26)
    if c["what"] == "add-task":
        fx.add(pop(1.0), c["t"] + 0.1, 0.4)
        for k, m in enumerate((86, 90, 93)):
            fx.add(bell(m, 0.6, 0.35), c["t"] + 0.12 + k * 0.05, 0.05, pan=0.3)

# tracker gauge: a soft tick for every percent, pitch climbing with progress
for t, v in cues.get("gauge", []):
    if v > 0 and 38.0 < t < 48.0:
        fx.add(click(0.5, 1400 * 2 ** (v / 50 * 1.2)), t, 0.07, pan=0.35)

# camera moves and UI motion
WHOOSH = [
    (19.0, 1.3, 0.38, -0.3), (24.4, 0.9, 0.18, 0.2), (26.7, 1.1, 0.34, 0.3), (27.65, 0.75, 0.4, 0.5),
    (29.35, 0.8, 0.32, -0.4), (37.6, 1.2, 0.36, -0.2), (41.2, 1.2, 0.16, 0.4), (45.9, 1.5, 0.36, 0.0),
    (48.9, 0.6, 0.22, -0.6), (49.15, 0.6, 0.24, 0.0), (49.45, 0.6, 0.22, 0.6), (51.6, 0.9, 0.2, 0.0),
    (53.4, 1.0, 0.26, -0.3), (54.6, 1.1, 0.36, 0.4), (63.6, 1.3, 0.36, -0.3), (65.7, 0.8, 0.2, 0.4),
    (66.9, 0.8, 0.2, -0.3), (71.4, 1.1, 0.34, 0.0), (74.1, 0.7, 0.34, 0.0), (76.0, 0.8, 0.3, 0.0),
]
for t, d, g, p in WHOOSH:
    fx.add(whoosh(d, 1.0), t, g, pan=p)

# cold-open title shimmer and end-card sting
for t in (1.1, 2.25):
    fx.add(reverse_swell(0.5, 0.35), t - 0.45, 0.22)
for k, m in enumerate((74, 77, 81, 86, 89)):
    fx.add(bell(m, 0.8, 1.6), 77.3 + k * 0.07, 0.11, pan=-0.4 + k * 0.2)

# ------------------------------------------------------------------ voice-over
vo_env = np.zeros(N)
for v in cues["vo"]:
    w, sr = sf.read(VO_DIR / f"{v['id']}.wav", dtype="float64")
    assert sr == SR, sr
    if w.ndim > 1:
        w = w.mean(1)
    w = hp(w, 85, 2)
    vo_bus.add(w, v["t"], 0.92)
    i = int(v["t"] * SR)
    j = min(N, i + len(w))
    vo_env[i:j] = np.maximum(vo_env[i:j], 1.0)

# ------------------------------------------------------------------ mix
# kick sidechain pump on the tonal buses
pump = np.ones(N)
L = int(0.32 * SR)
pt = tt(L)
shape = 1 - 0.55 * np.exp(-pt / 0.11) * np.clip(pt / 0.004, 0, 1)
for k in kick_times:
    i = int(k * SR)
    j = min(N, i + L)
    pump[i:j] = np.minimum(pump[i:j], shape[: j - i])

# smooth voice ducking envelope (attack 60 ms, release 380 ms)
def smooth(x, a, r):
    y = np.zeros_like(x)
    ka, kr = np.exp(-1 / (a * SR)), np.exp(-1 / (r * SR))
    # vectorised enough: process in chunks with a python loop over a decimated signal
    dec = 48
    xd = x[::dec]
    yd = np.zeros_like(xd)
    s = 0.0
    ka, kr = np.exp(-dec / (a * SR)), np.exp(-dec / (r * SR))
    for i, v in enumerate(xd):
        s = v + (s - v) * (ka if v > s else kr)
        yd[i] = s
    return np.interp(np.arange(len(x)), np.arange(len(xd)) * dec, yd)


duck = 1 - 0.5 * smooth(vo_env, 0.06, 0.38)

ir_big = make_ir(3.2, 1, 6000)
ir_small = make_ir(1.1, 2, 7000, 0.012)

music = drums.x * 0.9 + (bass.x * 1.0 + pad.x * 0.8 + arp.x * 0.85) * pump[:, None]
# ping-pong delay on the arp (3/16)
d = int(0.45 * SR)
arp_wet = np.zeros_like(arp.x)
for k in range(1, 5):
    g = 0.38 ** k
    ch = (k % 2)
    arp_wet[d * k:, ch] += arp.x[:-d * k].sum(1) * g * 0.5
music += arp_wet * 0.7 * pump[:, None]
send = pad.x * 0.35 + arp.x * 0.45 + drums.x * 0.06 + arp_wet * 0.3
music += reverb(send, ir_big) * 0.55
music *= duck[:, None]

sfx = fx.x + reverb(fx.x * 0.35, ir_big) * 0.6
voice = vo_bus.x + reverb(vo_bus.x * 0.1, ir_small) * 0.5

mix = music * 0.62 + sfx * 0.7 + voice * 1.0
# fade the very end
fl = int(1.5 * SR)
mix[-fl:] *= np.linspace(1, 0, fl)[:, None] ** 2
mix = hp(mix, 25, 2)


# -1.7 dBFS sample ceiling leaves room for AAC overshoot (true peak stays under -1 dBTP)
CEILING = 0.82


def limiter(x, ceiling=CEILING, release=0.08):
    """Look-ahead peak limiter (2 ms) with smooth release."""
    peak = np.max(np.abs(x), 1)
    la = int(0.002 * SR)
    # running max over the look-ahead window
    from scipy.ndimage import maximum_filter1d
    p = maximum_filter1d(peak, size=2 * la + 1, origin=0)
    g = np.minimum(1.0, ceiling / np.maximum(p, 1e-9))
    # release smoothing on the gain (attack instant, release slow)
    dec = 16
    gd = g[::dec]
    out = np.zeros_like(gd)
    s = 1.0
    kr = np.exp(-dec / (release * SR))
    for i, v in enumerate(gd):
        s = v if v < s else v + (s - v) * kr
        out[i] = s
    gs = np.interp(np.arange(len(g)), np.arange(len(gd)) * dec, out)
    gs = np.minimum(gs, g)
    return x * gs[:, None]


def lufs(x):
    tmp = OUT.with_suffix(".measure.wav")
    sf.write(tmp, x.astype(np.float32), SR, subtype="FLOAT")
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(tmp), "-af", "ebur128=peak=true", "-f", "null", "-"],
                       capture_output=True, text=True)
    tmp.unlink()
    line = [l for l in r.stderr.splitlines() if l.strip().startswith("I:")][-1]
    return float(line.split()[1])


TARGET = -14.0
mix = limiter(mix / max(1e-9, np.max(np.abs(mix))) * 0.7)
for _ in range(3):
    lv = lufs(mix)
    mix = limiter(mix * 10 ** ((TARGET - lv) / 20))
final = lufs(mix)
OUT.parent.mkdir(parents=True, exist_ok=True)
sf.write(OUT, mix.astype(np.float32), SR, subtype="PCM_24")
print(f"wrote {OUT}  {DUR:.1f}s  integrated {final:.2f} LUFS  peak {20 * np.log10(np.max(np.abs(mix))):.2f} dBFS")
