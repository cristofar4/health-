"""FitPulse film: original score, sound design and final mix, synthesised from scratch.

Usage: python3 film/make_audio.py <cues.json> <vo_dir> <out.wav> [stems_dir]

Every sound here is generated in numpy (no samples). The concept: the heart rate is the tempo.
The cold open is a heartbeat speeding up from 54 to 120 BPM; at the drop it becomes the track's
kick at 120 BPM; at the end it slows back to 60. Timing comes from cues.json, which render.js
writes from the director's timeline (plus telemetry from the site itself, such as its heartbeats
and the tracker gauge), so every hit, whoosh, click and keystroke lands on its frame.
"""
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.ndimage import maximum_filter1d
from scipy.signal import butter, fftconvolve, sosfilt

SR = 48000
cues = json.loads(Path(sys.argv[1]).read_text())
VO_DIR = Path(sys.argv[2])
OUT = Path(sys.argv[3])
DUR = float(cues["duration"])
N = int(DUR * SR)
T0 = float(cues["t0"])           # the drop
BPM = float(cues.get("bpm", 120))
BEAT = 60 / BPM                  # 0.5 s
BAR = 4 * BEAT                   # 2.0 s
STEP = BEAT / 4                  # a sixteenth
rng = np.random.default_rng(20261208)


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
    fcs = np.broadcast_to(np.asarray(fcs, dtype=np.float64), (len(x),))
    for i in range(0, len(x), block):
        fc = float(np.clip(fcs[min(i + block // 2, len(fcs) - 1)], 30, SR * 0.45))
        if kind == "band":
            s = sos("band", (fc / (1 + bw / 2), fc * (1 + bw / 2)))
        else:
            s = sos(kind, fc)
        if zi is None:
            zi = np.zeros((s.shape[0],) + ((2,) if x.ndim == 1 else (2, x.shape[1])))
        y[i:i + block], zi = sosfilt(s, x[i:i + block], axis=0, zi=zi)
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
    na, nr = min(n, int(a * SR)), min(n, int(r * SR))
    if na:
        e[:na] = np.linspace(0, 1, na) ** 1.5
    if nr:
        e[-nr:] *= np.linspace(1, 0, nr) ** 1.5
    return e


def pan_gains(p):
    a = (p + 1) * np.pi / 4
    return np.cos(a) * np.sqrt(2), np.sin(a) * np.sqrt(2)


def seg(t, a, b):
    return np.clip((t - a) / (b - a), 0, 1)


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


def make_ir(sec, seed, damp=5500.0, pre=0.018, width=1.0):
    r = np.random.default_rng(seed)
    n = int(sec * SR)
    t = tt(n)
    env = 10 ** (-3 * t / sec)  # -60 dB at `sec`
    a, b = r.standard_normal(n), r.standard_normal(n)
    ir = np.stack([a, a * (1 - width) + b * width], 1) * env[:, None]
    # high frequencies die faster: blend towards a dark copy over time
    dark = lp(ir, damp * 0.35, 1)
    k = np.clip(t / (sec * 0.6), 0, 1)[:, None]
    ir = lp(ir, damp, 1) * (1 - k) + dark * k
    ir = np.concatenate([np.zeros((int(pre * SR), 2)), ir])
    return ir / np.sqrt(np.sum(ir ** 2) / 2)


def reverb(x, ir):
    return np.stack([fftconvolve(x[:, c], ir[:, c])[:N] for c in range(2)], 1)


def smooth_env(x, a, r, dec=32):
    """One-pole envelope follower (separate attack/release), run on a decimated signal."""
    xd = x[::dec]
    yd = np.zeros_like(xd)
    s = 0.0
    ka, kr = np.exp(-dec / (a * SR)), np.exp(-dec / (r * SR))
    for i, v in enumerate(xd):
        s = v + (s - v) * (ka if v > s else kr)
        yd[i] = s
    return np.interp(np.arange(len(x)), np.arange(len(xd)) * dec, yd)


def compress(x, thr_db, ratio, a=0.005, r=0.12, makeup_db=0.0):
    """Feed-forward RMS-ish compressor on a stereo signal (linked)."""
    lvl = smooth_env(np.max(np.abs(x), 1), a, r)
    thr = 10 ** (thr_db / 20)
    g = np.where(lvl > thr, (np.maximum(lvl, 1e-9) / thr) ** (1 / ratio - 1), 1.0)
    return x * (g * 10 ** (makeup_db / 20))[:, None]


def sat(x, drive=1.0):
    return np.tanh(x * drive) / np.tanh(drive)


# ------------------------------------------------------------------ harmony (F minor)
CHORDS = {
    "Fm": dict(root=29, pad=[53, 56, 60, 63, 67], arp=[65, 68, 72, 75, 77, 79]),
    "Db": dict(root=37, pad=[49, 53, 56, 60, 65], arp=[65, 68, 72, 73, 77, 80]),
    "Ab": dict(root=32, pad=[56, 60, 63, 68, 70], arp=[68, 70, 72, 75, 80, 82]),
    "Eb": dict(root=39, pad=[51, 55, 58, 63, 67], arp=[63, 67, 70, 72, 75, 79]),
}
# one chord per bar from the drop; sections follow the picture (bar k starts at T0 + 2k s)
LOOP = ["Fm", "Db", "Ab", "Eb"]
PLAN = (
    [("A", c) for c in LOOP]                      # 10-18  hero
    + [("B", c) for c in LOOP]                    # 18-26  pulse island, menu
    + [("C", c) for c in LOOP] + [("C", "Fm"), ("C", "Eb")]   # 26-38  dashboard, tracker
    + [("D", "Db"), ("D", "Ab"), ("D2", "Eb"), ("D2", "Eb")]  # 38-46  the phones: breakdown
    + [("E", c) for c in LOOP]                    # 46-54  programs: the build, strobe
    + [("F", "Fm"), ("F", "Db"), ("F2", "Eb")]    # 54-60  second drop, montage, PULSE
    + [("G", c) for c in LOOP[:3]] + [("Gx", "Eb")]   # 60-68  features, manifesto
    + [("H", "Fm"), ("H", "Db"), ("H2", "Eb")]    # 68-74  join
)
NBARS = len(PLAN)
END_T = T0 + NBARS * BAR                          # 74.0: the final hit


def bar_t(b, step=0.0):
    return T0 + b * BAR + step * STEP


drums, bass, pad, arp, fx, hits, vo_bus = Bus(), Bus(), Bus(), Bus(), Bus(), Bus(), Bus()
kick_times = []


# ------------------------------------------------------------------ instruments
def kick(vel=1.0, tone=mtof(29)):
    """Punchy kick tuned to F1: a fast pitch drop into a tuned sub tail, a click on top."""
    n = int(0.6 * SR)
    t = tt(n)
    f = tone + 150 * np.exp(-t / 0.028) + 40 * np.exp(-t / 0.12)
    body = sine(f, n) * (np.exp(-t / 0.32) * 0.85 + 0.15 * np.exp(-t / 0.06))
    click = hp(rng.standard_normal(n) * np.exp(-t / 0.003), 2500) * 0.35
    knock = bp(rng.standard_normal(n), 900, 3000) * np.exp(-t / 0.012) * 0.25
    return sat(body * 1.4 + click + knock, 1.6) * env_ar(n, 0.0005, 0.05) * vel


def snare(vel=1.0, pitch=1.0):
    n = int(0.55 * SR)
    t = tt(n)
    body = (sine(195 * pitch, n) * 0.8 + sine(330 * pitch, n) * 0.35) * np.exp(-t / 0.055)
    noise = bp(rng.standard_normal(n), 1400, 9500) * (np.exp(-t / 0.16) * 0.9 + 0.4 * np.exp(-t / 0.02))
    crack = hp(rng.standard_normal(n), 3000) * np.exp(-t / 0.004) * 0.6
    return sat(body + noise + crack, 1.3) * vel * 0.8


def clap(vel=1.0):
    n = int(0.5 * SR)
    t = tt(n)
    e = sum(np.where(t >= d, np.exp(-(t - d) / 0.0065), 0) for d in (0, 0.010, 0.021)) + 0.6 * np.exp(-(t - 0.021) / 0.14) * (t >= 0.021)
    return bp(rng.standard_normal(n) * e, 900, 7000) * vel * 0.75


def hat(vel=1.0, open_=False):
    n = int((0.5 if open_ else 0.08) * SR)
    t = tt(n)
    metal = sum(np.sign(sine(f, n, rng.random())) for f in (3140, 4210, 5320, 6370, 7650, 8810)) / 6
    s = hp(rng.standard_normal(n) * 0.6 + metal * 0.55, 7000, 2)
    return s * np.exp(-t / (0.12 if open_ else 0.013)) * env_ar(n, 0.0005, 0.01) * vel * 0.42


def shaker(vel=1.0):
    n = int(0.09 * SR)
    t = tt(n)
    return bp(rng.standard_normal(n), 5000, 13000) * np.sin(np.pi * np.clip(t / 0.06, 0, 1)) ** 2 * vel * 0.3


def tom(m, vel=1.0, tau=0.22):
    n = int(0.8 * SR)
    t = tt(n)
    f = mtof(m) * (1 + 0.5 * np.exp(-t / 0.03))
    s = sine(f, n) * np.exp(-t / tau) + lp(rng.standard_normal(n), 1500) * np.exp(-t / 0.02) * 0.4
    return sat(s, 1.4) * vel


def bass808(m, dur, vel=1.0, glide=0.0):
    """Saturated 808: a little pitch punch, a long tuned tail, harmonics for small speakers."""
    n = int(dur * SR)
    t = tt(n)
    f = mtof(m) * 2 ** ((glide * np.exp(-t / 0.05) + 0.25 * np.exp(-t / 0.012)) / 12)
    s = sine(f, n)
    s = sat(s * 2.2, 1.0) * 0.55 + s * 0.6
    s = lp(s, 1800, 2)
    return s * np.exp(-t / 1.6) * env_ar(n, 0.002, min(0.05, dur * 0.4)) * vel


def reese(m, dur, vel=1.0, cutoff=900):
    """Detuned growl an octave above the 808: the second drop's grit."""
    n = int(dur * SR)
    t = tt(n)
    f = mtof(m)
    s = saw(f * 2 ** (-11 / 1200), n) + saw(f * 2 ** (11 / 1200), n) + 0.5 * saw(f / 2, n)
    wob = cutoff * (0.75 + 0.25 * np.sin(2 * np.pi * (BPM / 60) * t))
    s = tv_filter(s, wob, "low", block=256)
    return sat(s * 0.9, 1.8) * env_ar(n, 0.003, min(0.04, dur * 0.3)) * vel * 0.5


def pad_chord(notes, dur, cutoff, a=0.5, r=1.2, width=1.0):
    n = int((dur + r) * SR)
    out = np.zeros((n, 2))
    for m in notes:
        for k, c in enumerate((-14, -7, 0, 7, 14)):
            v = saw(mtof(m) * 2 ** (c / 1200), n)
            gl, gr = pan_gains((k - 2) / 2.2 * width)
            out[:, 0] += v * gl
            out[:, 1] += v * gr
    out = lp(out, cutoff, 4)
    e = np.ones(n)
    na = int(a * SR)
    e[:na] = np.linspace(0, 1, na) ** 2
    nr = int(r * SR)
    e[-nr:] = np.linspace(1, 0, nr) ** 2
    return out * e[:, None] / (len(notes) * 5) * 2.4


def pluck(m, vel=1.0, tau=0.18, bright=2800):
    n = int(0.8 * SR)
    t = tt(n)
    f = mtof(m)
    s = sine(f, n) * 0.55 + sine(2 * f, n) * 0.2 * np.exp(-t / 0.05) + lp(saw(f, n), bright) * 0.3 * np.exp(-t / 0.08)
    return s * np.exp(-t / tau) * env_ar(n, 0.002, 0.05) * vel


def bell(m, vel=1.0, tau=1.2):
    n = int(3.0 * SR)
    t = tt(n)
    f = mtof(m)
    s = sine(f, n) + 0.42 * sine(f * 2.76, n) * np.exp(-t / 0.4) + 0.22 * sine(f * 5.4, n) * np.exp(-t / 0.15)
    return s * np.exp(-t / tau) * env_ar(n, 0.003, 0.1) * vel * 0.5


def heartbeat(vel=1.0, period=1.0):
    """Lub-dub; the gap between the two sounds tightens as the heart speeds up."""
    n = int(0.7 * SR)
    t = tt(n)

    def thump(f0, f1, tau, dly):
        u = np.clip(t - dly, 0, None)
        f = f1 + (f0 - f1) * np.exp(-u / 0.03)
        s = sine(f, n) * np.exp(-u / tau) + lp(rng.standard_normal(n) * np.exp(-u / 0.018), 240) * 0.55
        return s * (t >= dly)

    gap = float(np.clip(0.2 * np.sqrt(period / 1.1), 0.12, 0.21))
    s = thump(82, 44, 0.12, 0) + thump(96, 52, 0.085, gap) * 0.6
    return sat(s * 1.5, 1.3) * vel


def monitor_beep(vel=1.0):
    n = int(0.16 * SR)
    t = tt(n)
    return (sine(1046.5, n) + 0.12 * sine(2093, n)) * np.exp(-t / 0.05) * env_ar(n, 0.003, 0.03) * vel


def boom(vel=1.0, tail=1.2):
    n = int(4.0 * SR)
    t = tt(n)
    f = 34 + 90 * np.exp(-t / 0.08)
    sub = sine(f, n) * np.exp(-t / tail)
    thud = lp(rng.standard_normal(n) * np.exp(-t / 0.22), 280, 2) * 0.9
    return sat(sub * 1.3 + thud, 1.4) * vel


def crash(dur=3.0, vel=1.0):
    n = int(dur * SR)
    t = tt(n)
    metal = sum(sine(f, n, rng.random()) for f in (3523, 4691, 5933, 7187, 8432, 9911)) / 6
    s = bp(rng.standard_normal(n), 2600, 15000) * 0.8 + hp(metal, 3000) * 0.35
    return s * np.exp(-t / (dur * 0.36)) * env_ar(n, 0.002, 0.3) * vel


def braam(root, dur=3.2, vel=1.0, major=False):
    """The cinematic horn blast: stacked detuned saws, the filter flaring open then closing."""
    n = int(dur * SR)
    t = tt(n)
    out = np.zeros((n, 2))
    third = 16 if major else 15
    for m, g in ((root, 1.0), (root + 7, 0.7), (root + 12, 0.8), (root + third, 0.45), (root + 19, 0.3)):
        for k, c in enumerate((-9, 0, 9)):
            v = saw(mtof(m) * 2 ** (c / 1200), n) * g
            gl, gr = pan_gains((k - 1) * 0.7)
            out[:, 0] += v * gl
            out[:, 1] += v * gr
    cut = 140 + 2400 * np.exp(-t / 0.55) * (1 - np.exp(-t / 0.025))
    out = tv_filter(out, cut, "low", block=256)
    out = sat(out * 0.5, 2.2)
    return out * (np.exp(-t / 1.4) * env_ar(n, 0.006, 0.6))[:, None] * vel * 0.6


def punch(vel=1.0):
    """A short cinematic hit for cuts: low thud, body, a breath of noise."""
    n = int(0.9 * SR)
    t = tt(n)
    f = 46 + 110 * np.exp(-t / 0.025)
    s = sine(f, n) * np.exp(-t / 0.2) + bp(rng.standard_normal(n), 300, 5000) * np.exp(-t / 0.035) * 0.45
    return sat(s * 1.4, 1.5) * vel


def clang(vel=1.0):
    """Metallic slam layer for the big words."""
    n = int(1.6 * SR)
    t = tt(n)
    s = sum(sine(f, n, rng.random()) * np.exp(-t / d) for f, d in ((187, 0.5), (413, 0.35), (731, 0.28), (1187, 0.2), (1733, 0.12)))
    s += bp(rng.standard_normal(n), 1500, 9000) * np.exp(-t / 0.05) * 0.8
    return s * vel * 0.35


def reverse_swell(dur, vel=1.0):
    c = crash(dur + 0.4, 1.0)[: int(dur * SR)][::-1]
    return c * np.linspace(0, 1, len(c)) ** 2 * vel


def riser(dur, vel=1.0, f0=300, f1=8000, tone0=110, octaves=3.0):
    n = int(dur * SR)
    t = tt(n)
    k = t / dur
    noise = tv_filter(rng.standard_normal(n), f0 * (f1 / f0) ** (k ** 1.5), "band", 0.8)
    tone = (saw(tone0 * 2 ** (octaves * k ** 1.7), n) * 0.5 + sine(tone0 * 2 ** (octaves * k ** 1.7) * 2, n) * 0.5)
    tone = lp(tone, 3000) * 0.22
    trem = 0.7 + 0.3 * np.sin(2 * np.pi * np.cumsum(2 + 26 * k ** 2) / SR)
    return (noise * 0.9 + tone) * (k ** 2.0) * trem * vel


def whoosh(dur, vel=1.0, f_lo=320, f_hi=3200, peak=0.5):
    """Filtered air: the band sweeps up to the move's peak and back down, louder at the peak."""
    n = int(dur * SR)
    t = tt(n)
    k = t / dur
    shape = np.where(k < peak, (k / peak), (1 - k) / (1 - peak))
    shape = np.sin(np.pi / 2 * np.clip(shape, 0, 1))
    centre = f_lo + (f_hi - f_lo) * shape ** 1.3
    s = tv_filter(rng.standard_normal(n), centre, "band", 1.1)
    s += tv_filter(rng.standard_normal(n), centre * 0.5, "band", 0.6) * 0.5
    return s * shape ** 2.4 * vel


def fly_through(dur, vel=1.0):
    """The zoom through a letter: rushing air with a rising, then dropping pitch."""
    n = int(dur * SR)
    t = tt(n)
    k = t / dur
    w = whoosh(dur, 1.0, 250, 5200, 0.35)
    tone = sine(90 * 2 ** (2.5 * np.sin(np.pi * k * 0.9)), n) * np.sin(np.pi * k) ** 2 * 0.25
    return (w + tone) * vel


def tick(vel=1.0, f=2600):
    n = int(0.05 * SR)
    t = tt(n)
    s = sine(f, n) * np.exp(-t / 0.008) + hp(rng.standard_normal(n), 4500) * np.exp(-t / 0.002) * 0.6
    return s * vel


def key_tap(vel=1.0):
    n = int(0.06 * SR)
    t = tt(n)
    f = 1800 * (1 + 0.15 * rng.standard_normal())
    s = bp(rng.standard_normal(n), 1500, 7000) * np.exp(-t / 0.006) + sine(f, n) * np.exp(-t / 0.01) * 0.3
    return s * vel


def pop(vel=1.0):
    n = int(0.25 * SR)
    t = tt(n)
    f = 320 + 800 * np.exp(-t / 0.016)
    return sine(f, n) * np.exp(-t / 0.05) * vel


# ------------------------------------------------------------------ the cold open (0 - 10 s)
intro_beats = cues["introBeats"]
periods = np.diff([intro_beats[0] - 1.1] + intro_beats)
for i, (h, per) in enumerate(zip(intro_beats, periods)):
    v = 0.72 + 0.28 * i / (len(intro_beats) - 1)
    fx.add(heartbeat(v, per), h - 0.008, 0.95)
    fx.add(monitor_beep(1.0), h - 0.004, 0.05 + 0.03 * i / len(intro_beats), pan=0.15)
    kick_times.append(h)

# a dark drone that opens up as the heart speeds up (Fm9, filter 260 Hz -> 1.6 kHz)
dr_n = int((T0 - 0.2) * SR)
dt_ = tt(dr_n)
drone = np.zeros((dr_n, 2))
for m, g in ((29, 0.9), (41, 0.6), (48, 0.35), (53, 0.3), (56, 0.22), (60, 0.2), (67, 0.12)):
    for k, c in enumerate((-8, 0, 8)):
        v = saw(mtof(m) * 2 ** (c / 1200), dr_n) * g
        gl, gr = pan_gains((k - 1) * 0.8)
        drone[:, 0] += v * gl
        drone[:, 1] += v * gr
drone = tv_filter(drone, 260 * (1600 / 260) ** (seg(dt_, 0.5, 9.4) ** 1.6), "low", block=256)
drone *= (seg(dt_, 0.0, 2.2) ** 1.5 * (0.55 + 0.45 * seg(dt_, 4.5, 9.4)) * (1 - seg(dt_, 9.45, T0 - 0.2) ** 0.5))[:, None]
pad.add(drone * 0.11, 0.0)
# the title shimmer, a sub swell under the words, the riser into the drop
fx.add(reverse_swell(0.9, 0.5), 1.25 - 0.85, 0.16)
fx.add(riser(T0 - 6.3, 1.0, 250, 9000, 98, 3.4), 6.3, 0.36)
fx.add(reverse_swell(1.1, 1.0), T0 - 1.1, 0.42)
fx.add(sine(np.linspace(40, 58, int(3.2 * SR)), int(3.2 * SR)) * np.linspace(0, 1, int(3.2 * SR)) ** 2 * env_ar(int(3.2 * SR), 0.01, 0.15), T0 - 3.25, 0.28)

# ------------------------------------------------------------------ the groove (10 - 74 s)
PAT = {
    # kick steps, snare steps, hat division (per beat), open hats, extra
    "A": dict(k=[0, 8, 11], s=[4, 12], h=2, oh=[], cut=1400, level=0.55),
    "B": dict(k=[0, 8, 11], s=[4, 12], h=4, oh=[], cut=1700, level=0.5),
    "C": dict(k=[0, 8, 11], s=[4, 12], h=4, oh=[6, 14], cut=2100, level=0.5),
    "D": dict(k=[], s=[], h=0, oh=[], cut=1300, level=0.75),
    "D2": dict(k=[0], s=[8], h=2, oh=[], cut=2000, level=0.75),
    "E": dict(k=[0, 4, 8, 12], s=[4, 12], h=2, oh=[], cut=1800, level=0.55),
    "F": dict(k=[0, 4, 8, 12], s=[4, 12], h=4, oh=[2, 6, 10, 14], cut=2600, level=0.55),
    "F2": dict(k=[0, 4], s=[4], h=4, oh=[2, 6], cut=2600, level=0.55),
    "G": dict(k=[0, 8, 11], s=[4, 12], h=4, oh=[6, 14], cut=2300, level=0.5),
    "Gx": dict(k=[], s=[], h=0, oh=[], cut=1500, level=0.7),
    "H": dict(k=[0, 4, 8, 12], s=[4, 12], h=4, oh=[2, 6, 10, 14], cut=2600, level=0.55),
    "H2": dict(k=[0, 4, 8], s=[4], h=4, oh=[2, 6], cut=2800, level=0.55),
}
HAT_ACC = {2: [1.0, 0.7], 4: [0.95, 0.45, 0.75, 0.5]}

for b, (sec, cname) in enumerate(PLAN):
    t0 = bar_t(b)
    ch = CHORDS[cname]
    P = PAT[sec]
    # F2 and H2 hand the second half of the bar to a snare roll: the groove stops at its midpoint (or beat 4)
    stop = {"F2": 8, "H2": 12}.get(sec, 16)

    # pad
    notes = ch["pad"] + ([ch["pad"][1] + 12] if sec in ("D", "D2", "Gx") else [])
    a = 1.2 if sec in ("D", "Gx") else 0.25
    pad.add(pad_chord(notes, BAR, P["cut"], a=a, width=1.25 if sec in ("D", "D2") else 1.0), t0, P["level"])

    # kicks
    for st in P["k"]:
        kt = bar_t(b, st)
        kick_times.append(kt)
        drums.add(kick(1.0 if st % 8 == 0 else 0.88), kt, 0.95)
    # snares + claps (the clap a hair late, for width)
    for st in P["s"]:
        big = sec in ("D2",)
        drums.add(snare(1.0), bar_t(b, st), 0.5 if not big else 0.62)
        drums.add(clap(0.9), bar_t(b, st) + 0.004, 0.42, pan=0.06)
    # ghost snares that lean into the next bar
    if sec in ("C", "G", "H") and b % 2 == 1:
        drums.add(snare(0.35), bar_t(b, 15), 0.35, pan=-0.1)
    # hats
    div = P["h"]
    for i in range(4 * div):
        pos = i * 4 // div
        if pos >= stop:
            break
        acc = HAT_ACC[div][i % div]
        drums.add(hat(acc), bar_t(b, pos), 0.36, pan=0.22 if i % 2 else -0.12)
    for st in P["oh"]:
        drums.add(hat(0.8, True), bar_t(b, st), 0.22, pan=0.3)
    if sec in ("F", "H"):
        for i in range(16):
            drums.add(shaker(0.6 + 0.4 * (i % 2)), bar_t(b, i) + 0.012, 0.25, pan=-0.35)

    # bass: the 808 follows the kicks; in the breakdown it holds long notes
    root = ch["root"]
    if P["k"]:
        steps = P["k"]
        for j, st in enumerate(steps):
            end = steps[j + 1] if j + 1 < len(steps) else stop
            dur = (end - st) * STEP * 0.97
            bass.add(bass808(root, dur, 1.0 if st == 0 else 0.85, glide=-2 if st == 0 and sec in ("F", "H") else 0), bar_t(b, st), 0.62)
    elif sec in ("D", "Gx"):
        bass.add(bass808(root, BAR * 0.98, 0.7), t0, 0.5)
    if sec in ("F", "F2", "H", "H2"):
        for i in range(8):
            if sec in ("F2", "H2") and i >= 4:
                break
            bass.add(reese(root + 12, STEP * 2 * 0.9, 0.9 if i % 2 == 0 else 0.7, 700 if sec[0] == "F" else 900), bar_t(b, i * 2), 0.3)

    # arp: sixteenths in the high-energy sections, eighths elsewhere
    adiv = {"B": 2, "C": 4, "E": 2, "F": 4, "G": 4, "H": 4, "D2": 2}.get(sec, 0)
    pattern = [0, 2, 4, 1, 3, 5, 2, 4]
    for i in range(4 * adiv):
        if sec == "F2" or (sec == "H2" and i >= 3 * adiv):
            break
        m = ch["arp"][pattern[i % 8] % len(ch["arp"])]
        v = 0.8 if i % 4 == 0 else 0.55
        g = {"B": 0.13, "C": 0.15, "E": 0.12 + 0.03 * (b - 18), "F": 0.17, "G": 0.15, "H": 0.17, "D2": 0.12}[sec]
        arp.add(pluck(m, v, 0.15 if adiv == 4 else 0.22), bar_t(b, i * 4 // adiv), g, pan=0.4 * np.sin(i * 1.7))

# the breakdown: the heart becomes the beat again ("Three screens. One rhythm.")
for b in (14, 15):
    for st in (0, 8):
        fx.add(heartbeat(0.85, 1.0), bar_t(b, st) - 0.008, 0.7)
        kick_times.append(bar_t(b, st))
# into the programs: a tom fill
for i, st in enumerate((8, 10, 12, 13, 14, 15)):
    drums.add(tom([41, 41, 44, 44, 46, 48][i], 0.8 + 0.04 * i), bar_t(17, st), 0.5, pan=-0.3 + 0.12 * i)

# the build (50 - 53.75): snare roll, then the strobe; total silence on the last sixteenth
for i in range(16):
    v = 0.35 + 0.65 * (i / 15) ** 1.4
    drums.add(snare(v, 1.0 + 0.02 * i), bar_t(20, i), 0.36, pan=0.12 * np.sin(i))
for i, s_t in enumerate(cues.get("strobe", [])):
    drums.add(snare(1.0, 1.05 + 0.05 * i), s_t, 0.5)
    drums.add(kick(1.0), s_t, 0.85)
    hits.add(tom(53 + 2 * i, 0.9, 0.12), s_t, 0.35, pan=(-1) ** i * 0.3)
    kick_times.append(s_t)
fx.add(riser(3.7, 1.0, 300, 10000, 110, 3.6), 50.0, 0.46)
fx.add(reverse_swell(1.0, 1.0), 53.75 - 1.0, 0.35)

# 59 - 60: the PULSE window, a roll into the zoom
for i in range(8):
    tt_ = 59.0 + i * STEP
    drums.add(snare(0.4 + 0.6 * i / 7, 1.0 + 0.04 * i), tt_, 0.42, pan=0.15 * np.sin(i * 2))
for i in range(8):
    drums.add(snare(0.5 + 0.5 * i / 7, 1.4 + 0.05 * i), 59.5 + i * STEP / 2, 0.36)
fx.add(riser(1.0, 1.0, 600, 11000, 220, 2.0), 59.0, 0.45)
fx.add(reverse_swell(0.8, 1.0), 60.0 - 0.8, 0.4)

# 66 - 68: "one beat at a time" - only the heart, then a lift into the join section
for h in (66.0, 67.0):
    fx.add(heartbeat(0.95, 1.0), h - 0.008, 0.85)
    kick_times.append(h)
fx.add(riser(1.9, 1.0, 300, 7000, 110, 2.5), 66.1, 0.3)
fx.add(reverse_swell(0.9, 1.0), 68.0 - 0.9, 0.3)

# 72 - 74: the last build after "You're in"
for i in range(8):
    drums.add(snare(0.35 + 0.65 * i / 7, 1.0 + 0.03 * i), 73.0 + i * STEP, 0.42, pan=0.1 * np.sin(i))
fx.add(riser(1.6, 1.0, 400, 10000, 130, 2.6), 72.4, 0.4)
fx.add(reverse_swell(1.2, 1.0), END_T - 1.2, 0.45)

# ------------------------------------------------------------------ the end card (74 - 82 s)
end_beats = cues.get("endBeats", [])
for i, h in enumerate(end_beats):
    per = end_beats[i + 1] - h if i + 1 < len(end_beats) else 1.0
    v = 1.0 - 0.3 * i / max(1, len(end_beats) - 1)
    under_tag = any(x["id"] == "vo11" and x["t"] - 0.2 <= h <= x["t"] + x["d"] for x in cues["vo"])
    fx.add(heartbeat(v, per), h - 0.008, 0.6 if under_tag else 0.85)   # softer under the tagline
    fx.add(monitor_beep(1.0), h - 0.004, 0.06, pan=0.15)
    kick_times.append(h)
    bass.add(bass808(29 if i < 3 else 32, min(per, 1.0) * 0.95, 0.6 * v), h, 0.45)
pad.add(pad_chord([49, 53, 56, 60, 65, 68], 2.0, 2600, a=0.05, r=0.8, width=1.3), END_T, 0.75)
pad.add(pad_chord([44, 56, 60, 63, 68, 70, 75], DUR - END_T - 2.0 - 0.6, 2200, a=1.0, r=1.5, width=1.3), END_T + 2.0, 0.85)
for k, m in enumerate((68, 72, 75, 80, 82)):
    fx.add(bell(m, 0.85, 1.8), 76.95 + k * 0.08, 0.1, pan=-0.4 + k * 0.2)

# ------------------------------------------------------------------ impacts
for h in cues["hits"]:
    t, fl = h["t"], h["flash"]
    if fl >= 0.4:
        hits.add(boom(1.0, 1.6 if t >= END_T else 1.1), t, 0.95)
        hits.add(crash(4.0 if t >= END_T else 3.0, 1.0), t, 0.5)
        hits.add(punch(1.0), t, 0.5)
    else:
        hits.add(punch(0.5 + 0.5 * min(1, fl * 4 + h["shake"] / 8)), t, 0.32)
# braams on the three biggest moments
hits.add(braam(29, 3.4), T0, 0.55)
hits.add(braam(29, 2.4), 54.0, 0.55)
hits.add(braam(25, 5.0, 1.0, major=True), END_T, 0.42)   # D-flat major: the end card's warm chord

# kinetic type: the slams hit, the outline words swipe in
for ev in cues["type"]:
    t = ev["t"]
    if ev["bg"]:
        hits.add(punch(1.0), t, 0.55)
        hits.add(clang(1.0), t, 0.5, pan=0.1)
        hits.add(crash(1.2, 0.8), t, 0.2)
    elif t < T0:
        if ev["text"] in ("MAKE", "YOURS"):
            hits.add(punch(0.85), t, 0.4)
            hits.add(clang(0.6), t, 0.18)
        hits.add(tom(41, 0.9, 0.25), t, 0.26)
        fx.add(whoosh(0.32, 1.0, 600, 4200, 0.85), t - 0.28, 0.12, pan=0.2)
    else:
        fx.add(whoosh(0.4, 1.0, 500, 5000, 0.8), t - 0.3, 0.16, pan=-0.3)
        hits.add(tom(44, 0.8, 0.2), t, 0.2)

# whooshes that follow the camera's real moves (from its speed curve), plus the fly-throughs
mot = np.asarray(cues.get("motion", []), dtype=float)
if len(mot):
    on = mot > 22
    i = 0
    while i < len(mot):
        if not on[i]:
            i += 1
            continue
        j = i
        while j < len(mot) and on[j]:
            j += 1
        a, b_ = i / 30, j / 30
        peak = float(mot[i:j].max())
        pk_t = (i + int(np.argmax(mot[i:j]))) / 30
        i = j
        if b_ - a < 0.09 or any(w["zoomAt"] <= a < w["zoomEnd"] + 0.1 for w in cues["windows"]):
            continue
        pre, post = 0.22, 0.3
        d = (b_ - a) + pre + post
        g = float(np.clip(0.1 + 0.06 * np.log2(peak / 22), 0.08, 0.34))
        fx.add(whoosh(d, 1.0, 300, 2600 + min(2400, peak * 6), float(np.clip((pk_t - a + pre) / d, 0.2, 0.8))), a - pre, g,
               pan=float(np.clip(np.sin(a * 1.3) * 0.4, -0.4, 0.4)))
for w in cues["windows"]:
    fx.add(fly_through(0.75, 1.0), w["zoomAt"] - 0.15, 0.4)

# ------------------------------------------------------------------ the interface, heard
for i, h in enumerate(cues.get("hovers", [])):
    m = [77, 80, 82, 84, 87, 89][i % 6]
    fx.add(pluck(m, 0.9, 0.24, 3600), h - 0.02, 0.22, pan=-0.5 + i * 0.2)
    fx.add(bell(m + 12, 0.5, 0.5), h - 0.02, 0.06, pan=-0.5 + i * 0.2)
for c in cues["clicks"]:
    fx.add(tick(0.9, 2700), c["t"], 0.3)
    fx.add(tick(0.6, 1900), c["t"] + 0.085, 0.22)
    if c["what"] == "add-task":
        fx.add(pop(1.0), c["t"] + 0.1, 0.38)
        for k, m in enumerate((84, 87, 91)):
            fx.add(bell(m, 0.6, 0.35), c["t"] + 0.12 + k * 0.05, 0.05, pan=0.3)
    if c["what"] == "submit":
        for k, m in enumerate((68, 72, 75, 80, 84)):
            fx.add(bell(m, 0.8, 0.9), c["t"] + 0.22 + k * 0.06, 0.09, pan=-0.3 + k * 0.15)
for ty in cues.get("typing", []):
    n = ty["n"]
    for k in range(n):
        tk = ty["t0"] + (ty["t1"] - ty["t0"]) * (k / max(1, n - 1))
        fx.add(key_tap(0.7 + 0.3 * rng.random()), tk, 0.14, pan=0.1 * rng.standard_normal())
# the site's own heart: audible while the Pulse Island is on camera (it races during the scroll burst)
sb = [h for h in cues.get("siteBeats", []) if 18.0 <= h <= 25.8]
for i, h in enumerate(sb):
    per = sb[i + 1] - h if i + 1 < len(sb) else 0.6
    fx.add(heartbeat(0.7, per), h - 0.005, 0.3)
for t, v in cues.get("gauge", []):
    if v > 0 and 32.0 < t < 38.0:
        fx.add(tick(0.5, 1400 * 2 ** (v / 50 * 1.2)), t, 0.06, pan=0.35)

# ------------------------------------------------------------------ voice-over
vo_env = np.zeros(N)
THROWS = {"vo02b": 0.4, "vo07b": 0.3, "vo11": 0.32}   # echo throws on the key words
LINE_GAIN = {"vo02b": 1.25, "vo03": 1.15, "vo09": 1.12, "vo11": 1.3}   # lines that sit on big moments
throw_bus = Bus()
for v in cues["vo"]:
    w, sr = sf.read(VO_DIR / f"{v['id']}.wav", dtype="float64")
    assert sr == SR, sr
    if w.ndim > 1:
        w = w.mean(1)
    w = hp(w, 90, 2)
    w = w + bp(w, 2500, 6000) * 0.35          # presence
    w = w - bp(w, 180, 400) * 0.25            # less mud
    w = w * LINE_GAIN.get(v["id"], 1.0)
    vo_bus.add(w, v["t"], 0.95)
    if v["id"] in THROWS:
        tail = w[-int(min(len(w), 0.5 * SR)):]
        throw_bus.add(tail, v["t"] + len(w) / SR - len(tail) / SR, THROWS[v["id"]])
    i = int(v["t"] * SR)
    j = min(N, i + len(w))
    vo_env[i:j] = np.maximum(vo_env[i:j], 1.0)

# ------------------------------------------------------------------ mix
# kick sidechain pump on the tonal buses
pump = np.ones(N)
L = int(0.3 * SR)
pt = tt(L)
shape = 1 - 0.5 * np.exp(-pt / 0.1) * np.clip(pt / 0.004, 0, 1)
for k in kick_times:
    i = int(k * SR)
    j = min(N, i + L)
    if 0 <= i < N:
        pump[i:j] = np.minimum(pump[i:j], shape[: j - i])

# the voice leads: the music dips about 10 dB under her, the effects about 6 dB
duck = 1 - 0.68 * smooth_env(vo_env, 0.05, 0.4)
duck_fx = 1 - 0.5 * smooth_env(vo_env, 0.05, 0.4)

ir_hall = make_ir(3.4, 1, 6000)
ir_plate = make_ir(1.4, 2, 8000, 0.01)
ir_room = make_ir(0.7, 3, 7000, 0.008)

# echo throws: dotted-eighth ping-pong into the hall
d = int(BEAT * 0.75 * SR)
echo = np.zeros_like(throw_bus.x)
src = throw_bus.x.sum(1)
for k in range(1, 6):
    if d * k >= N:
        break
    echo[d * k:, k % 2] += src[:-d * k] * 0.5 ** k
echo = lp(hp(echo, 400), 5000)

drum_bus = compress(drums.x, -14, 3.0, 0.003, 0.09, 2.0)
drum_bus = sat(drum_bus * 1.1, 1.2) / 1.1
music = drum_bus * 0.85 + (bass.x * 0.95 + pad.x * 0.78 + arp.x * 0.8) * pump[:, None]
# ping-pong delay on the arp (dotted eighth)
arp_wet = np.zeros_like(arp.x)
for k in range(1, 5):
    if d * k >= N:
        break
    arp_wet[d * k:, k % 2] += arp.x[:-d * k].sum(1) * 0.36 ** k * 0.5
music += arp_wet * 0.6 * pump[:, None]
send = pad.x * 0.3 + arp.x * 0.4 + arp_wet * 0.3
music += reverb(send, ir_hall) * 0.5 + reverb(drums.x * 0.12, ir_plate) * 0.5
music *= duck[:, None]

sfx = fx.x + reverb(fx.x * 0.3, ir_hall) * 0.55
impacts = hits.x + reverb(hits.x * 0.35, ir_hall) * 0.6
sfx = (sfx + impacts) * duck_fx[:, None]
voice = vo_bus.x + reverb(vo_bus.x * 0.08, ir_room) * 0.5 + reverb(echo, ir_hall) * 0.35 + echo * 0.5
voice = compress(voice, -20, 2.5, 0.004, 0.12, 3.0)

mix = music * 0.6 + sfx * 0.72 + voice * 1.4
if len(sys.argv) > 4:  # optional stems dir, for checking the balance
    sd = Path(sys.argv[4])
    sd.mkdir(parents=True, exist_ok=True)
    for name, x in (("music", music * 0.6), ("sfx", sfx * 0.72), ("voice", voice * 1.4)):
        sf.write(sd / f"{name}.wav", x.astype(np.float32), SR, subtype="FLOAT")
# the black frame before the second drop: a quarter beat of true silence
tm = tt(N)
gate = 1 - (seg(tm, 53.75, 53.765) - seg(tm, 53.995, 54.0))
mix *= gate[:, None]
# fade the very end
fl = int(1.4 * SR)
mix[-fl:] *= np.linspace(1, 0, fl)[:, None] ** 2
mix = hp(mix, 25, 2)
# master glue: gentle bus compression and soft saturation
mix = compress(mix, -10, 1.8, 0.01, 0.2, 0.0)
mix = sat(mix * 1.15, 1.1) / 1.15

# -1.7 dBFS sample ceiling leaves room for AAC overshoot (true peak stays under -1 dBTP)
CEILING = 0.82


def limiter(x, ceiling=CEILING, release=0.08):
    """Look-ahead peak limiter (2 ms) with smooth release."""
    peak = np.max(np.abs(x), 1)
    la = int(0.002 * SR)
    p = maximum_filter1d(peak, size=2 * la + 1, origin=0)
    g = np.minimum(1.0, ceiling / np.maximum(p, 1e-9))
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
