# Synthesized sound for leeway-burn-16x9.mp4. Timeline mirrors burn-motion.js.
# usage: python burn-audio.py out.wav
import sys, wave
import numpy as np
from scipy.signal import butter, sosfilt

SR = 48000; D = 12.0; N = int(SR * D); t = np.arange(N) / SR
rng = np.random.default_rng(4663)
LOCK, VERIFY, SHINE = 7.15, 8.0, 9.3
NROW = 7                                   # = BURN.rows.length in burn-data.js
ROW0, FILL = 2.4, 0.45
ROWSTEP = (LOCK - ROW0 - 0.1 - FILL) / max(1, NROW - 1)   # last bar finishes at LOCK (same formula as burn-motion.js)

def lp(x, f, o=4): return sosfilt(butter(o, f, 'low', fs=SR, output='sos'), x)
def hp(x, f, o=4): return sosfilt(butter(o, f, 'high', fs=SR, output='sos'), x)
def bp(x, a, b, o=3): return sosfilt(butter(o, [a, b], 'band', fs=SR, output='sos'), x)
def at(a): x = (t - a).clip(0); return x, (t >= a)
nz = rng.standard_normal(N)

def thump(a, g, f0=48):
    x, on = at(a); return np.sin(2 * np.pi * (f0 + 70 * np.exp(-x * 30)) * x) * np.exp(-x * 7) * on * g
def ignite(a, g):   # gas-catch "fwump": band noise, fast attack, 0.4 s body
    x, on = at(a); env = np.minimum(1, x / 0.012) * np.exp(-x * 6) * on
    return bp(nz, 180, 1600) * env * g + thump(a, g * 0.9)
def hiss(a, dur, g):  # burning fuse running along the bar
    x, on = at(a); env = np.sin(np.pi * np.clip(x / dur, 0, 1)) ** 1.5 * on * (x < dur)
    return hp(nz, 2500) * env * g
def stamp(a, g):     # pill stamp: dry knock + click
    x, on = at(a)
    return (np.sin(2 * np.pi * (190 + 260 * np.exp(-x * 60)) * x) * np.exp(-x * 26) + hp(nz, 3000) * np.exp(-x * 180) * 0.6) * on * (x < 0.3) * g
def bell(a, f0, g, d=1.6):
    x, on = at(a)
    y = sum(m2 * np.sin(2 * np.pi * f0 * m * x) * np.exp(-x / (d * dc)) for m, m2, dc in [(1, 1, 1), (2.0, .4, .7), (3.01, .18, .45), (4.2, .07, .3)])
    return y * on * np.minimum(1, x / 0.005) * g
def whoosh(a, dur, g, lo=300, hi=3000):
    x, on = at(a); return bp(nz, lo, hi) * np.sin(np.pi * np.clip(x / dur, 0, 1)) ** 2 * on * (x < dur) * g
def boom(a, g):
    x, on = at(a); return (np.sin(2 * np.pi * (36 + 50 * np.exp(-x * 8)) * x) * np.exp(-x * 1.5) + lp(nz, 220) * np.exp(-x * 5) * 0.5) * on * g

# fire bed: low rumble + slow E drone, grows with each burn
burnt = sum((t > ROW0 + i * ROWSTEP + 0.1).astype(float) for i in range(NROW))
rumble = lp(nz, 160) * (0.35 + 0.6 * burnt / NROW) * 0.5
drone = sum(g * np.sin(2 * np.pi * f * t + rng.random() * 6) for f, g in [(41.2, .6), (82.41, .45), (123.47, .25), (164.81, .14), (246.94, .06)])
bed = (rumble + drone * 0.6) * np.clip(t / 1.2, 0, 1) * np.clip((D - t) / 1.6, 0, 1) * 0.12

# crackle: sparse clicks, density rises with burns
cr = np.zeros(N)
for _ in range(520):
    a = rng.uniform(0.3, D - 0.6)
    dens = 0.2 + 0.84 * sum(a > ROW0 + i * ROWSTEP for i in range(NROW)) / NROW
    if rng.random() > dens: continue
    i0 = int(a * SR); L = int(0.006 * SR)
    cr[i0:i0 + L] += rng.standard_normal(L) * np.exp(-np.arange(L) / (L / 4)) * rng.uniform(0.2, 1)
cr = hp(cr, 1800) * 0.16 * np.clip((D - t) / 1.2, 0, 1)

fx = np.zeros(N)
fx += whoosh(0.35, 0.7, 0.05, 400, 2500)
fx += whoosh(0.95, 0.9, 0.11, 200, 1800) + ignite(1.05, 0.08)          # "Burned forever." ignites
fx += whoosh(1.4, 0.6, 0.05, 600, 4000)                                   # card rises
scale = [329.63, 392.0, 440.0, 493.88, 587.33, 659.25, 783.99, 880.0, 987.77, 1174.66]   # E minor climb, one note per burn
for i in range(NROW):
    a = ROW0 + i * ROWSTEP
    fx += ignite(a + 0.1, 0.16 + 0.09 * i / NROW) + hiss(a + 0.1, FILL, 0.05)
    fx += stamp(a + 0.1 + FILL + 0.03, 0.2) + bell(a + 0.1 + FILL + 0.05, scale[i % len(scale)], 0.035, 1.0)
fx += boom(LOCK, 0.5) + bell(LOCK + 0.02, 659.25, 0.05, 2.2) + bell(LOCK + 0.06, 987.77, 0.035, 2.2) + bell(LOCK + 0.1, 1318.5, 0.02, 2.2)
fx += whoosh(VERIFY - 0.1, 0.6, 0.06, 500, 3500) + bell(VERIFY + 0.3, 1318.5, 0.03, 1.4) + bell(VERIFY + 0.42, 1975.5, 0.022, 1.4)
fx += whoosh(SHINE, 0.9, 0.035, 3000, 9000) + bell(SHINE + 0.45, 2637.0, 0.012, 1.6)

mono = bed + cr + fx
L, R = mono.copy(), mono.copy()
for dl, g in [(0.029, .28), (0.043, .24), (0.067, .2), (0.109, .15), (0.167, .1), (0.241, .07)]:
    d = int(dl * SR); L[d:] += mono[:-d] * g; d2 = int(d * 1.12); R[d2:] += mono[:-d2] * g
out = np.stack([L, R], 1); out = out / np.abs(out).max() * 0.89
w = wave.open(sys.argv[1] if len(sys.argv) > 1 else 'burn.wav', 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
w.writeframes((out * 32767).astype(np.int16).tobytes()); w.close(); print('ok')
