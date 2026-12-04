# Synthesized sound for robinhood-motion.html (split-flap board). Usage: python robinhood-audio.py flips.json out.wav
# flips.json = window.flipTimes dumped from the page (every flap step); other event times mirror the page schedule.
import json, sys, wave
import numpy as np
from scipy.signal import fftconvolve

SR = 48000; D = 15.0; N = int(SR * D); t = np.arange(N) / SR
rng = np.random.default_rng(4663)
nz = rng.standard_normal(N)
def at(a): x = (t - a).clip(0); return x, (t >= a)
def lp(x, n): return np.convolve(x, np.ones(n) / n, 'same')
def bell(a, f0, g, d=1.4):
    x, on = at(a)
    y = sum(m2 * np.sin(2 * np.pi * f0 * m * x) * np.exp(-x / (d * dc)) for m, m2, dc in [(1, 1, 1), (2.0, .4, .7), (3.01, .18, .45), (4.17, .07, .3)])
    return y * on * np.minimum(1, x / 0.005) * g
def pluck(a, f, g):
    x, on = at(a)
    return (np.sin(2 * np.pi * f * x) + .35 * np.sin(2 * np.pi * 2 * f * x)) * np.exp(-x * 7) * np.minimum(1, x / .003) * on * g
def whoosh(a, dur, g, n=20):
    x, on = at(a); return lp(nz, n) * np.sin(np.pi * np.clip(x / dur, 0, 1)) ** 2 * on * (x < dur) * g
def boom(a, g):
    x, on = at(a); return (np.sin(2 * np.pi * (36 + 50 * np.exp(-x * 10)) * x) * np.exp(-x * 2.2) + lp(nz, 30) * np.exp(-x * 9) * .4) * on * g
def thud(a, g):
    x, on = at(a); return (np.sin(2 * np.pi * (90 + 120 * np.exp(-x * 30)) * x) * np.exp(-x * 22) + nz * np.exp(-x * 60) * .25) * on * g

# --- flap clatter from the page's own flip times
flips = json.load(open(sys.argv[1]))
imp = np.zeros(N)
for ft in flips:
    i = int(ft * SR + rng.integers(0, 90))
    if 0 <= i < N: imp[i] += 0.6 + 0.8 * rng.random()
# soften dense clusters so a full-row flip reads as clatter, not a wall of noise
env = lp(np.abs(imp), 2400) * 2400
imp = imp / np.maximum(1, env) ** 0.45
k = np.arange(int(0.014 * SR)) / SR
kn = rng.standard_normal(len(k))
click = (np.diff(np.concatenate([[0], kn])) * np.exp(-k * 520) * .55      # bright plastic tick
         + np.sin(2 * np.pi * 1850 * k) * np.exp(-k * 700) * .35           # flap body
         + np.sin(2 * np.pi * 240 * k) * np.exp(-k * 260) * .25)           # little thunk
clat = fftconvolve(imp, click)[:N] * 0.13

# --- bed: D minor drone, opens to D major at the lockup
dr = sum(g * np.sin(2 * np.pi * f * t + rng.random() * 6) for f, g in [(36.71, .55), (73.42, .45), (110.0, .25), (146.83, .15), (174.61, .08)])
dr *= np.clip(t / 1.2, 0, 1) * (0.85 + 0.15 * np.sin(2 * np.pi * t / 4.4)) * np.clip((13.4 - t) / .8, 0, 1) * .07
pad = sum(g * np.sin(2 * np.pi * f * t + rng.random() * 6) for f, g in [(73.42, .5), (146.83, .4), (220.0, .3), (293.66, .22), (369.99, .16), (440.0, .1)])
pad *= np.clip((t - 13.2) / .8, 0, 1) * np.clip((15 - t) / 1.4, 0, 1) * .075
beat = 60 / 112; ph = (t % beat) / beat
pul = np.sin(2 * np.pi * 73.42 * t) * np.exp(-ph * 8) * (t > 3.3) * (t < 6.9) * .04

fx = np.zeros(N)
fx += boom(0.1, .16) + bell(0.12, 587.33, .03, 2)
fx += bell(1.0, 880.0, .04, 1.8) + bell(1.06, 1174.66, .03, 1.8)          # ROBINHOOD CHAIN lands
fx += bell(1.5, 1318.51, .03, 1.6)                                         # 4663 row
fx += lp(nz, 5) * np.sin(np.pi * np.clip((t - 1.65) / .6, 0, 1)) ** 2 * (t > 1.65) * (t < 2.25) * .03  # headline shimmer
fx += whoosh(2.6, 1.0, .16, 30)                                            # camera pull back
penta = [587.33, 659.25, 739.99, 880.0, 987.77, 1174.66, 1318.51, 1479.98, 1760.0]
for i, f in enumerate(penta): fx += pluck(3.38 + i * .28 + .3, f, .045)    # tool rows land
fx += bell(6.35, 1174.66, .03, 1.5)                                        # opt-in caption
# boarding pass: print whirr, rise, land
x, on = at(6.95); fx += lp(nz, 6) * (0.6 + 0.4 * np.sign(np.sin(2 * np.pi * 55 * x))) * on * (x < .55) * np.sin(np.pi * np.clip(x / .55, 0, 1)) * .05
fx += whoosh(7.0, .55, .12, 14) + thud(7.5, .18)
for i in range(22): fx += bell(7.65 + i * .8 / 22, 2349.32 + 40 * i, .006, .15)   # risk count-up ticks
fx += bell(8.47, 1760.0, .035, 1.4)
fx += lp(nz, 4) * np.clip((t - 8.55) / .45, 0, 1) ** 2 * (t < 9.0) * .05            # pre-stamp lift
fx += boom(9.0, .17) + thud(9.0, .12)                                       # NEEDS_APPROVAL stamp
fx += whoosh(10.0, .5, .12, 10)                                            # pass out
for i, f in enumerate([880.0, 987.77, 1174.66, 1318.51, 1479.98]): fx += pluck(10.6 + i * .2 + .25, f * .5, .05)
fx += bell(11.75, 1174.66, .03, 1.6)                                       # parity formula
fx += lp(nz, 14) * np.clip((t - 12.3) / .6, 0, 1) ** 2 * (t < 12.95) * .2   # riser
fx += boom(13.15, .16)
for a, f, g in [(13.25, 587.33, .05), (13.3, 880.0, .04), (13.36, 1174.66, .035), (13.9, 1479.98, .03), (14.3, 1760.0, .02)]: fx += bell(a, f, g, 2)

mono = dr + pul + pad + fx + clat
L = mono.copy(); Rr = mono.copy()
for dl, g in [(0.029, .28), (0.043, .24), (0.067, .2), (0.109, .15), (0.167, .1), (0.241, .07)]:
    d = int(dl * SR); L[d:] += mono[:-d] * g; d2 = int(d * 1.11); Rr[d2:] += mono[:-d2] * g
out = np.stack([L, Rr], 1)
out *= np.clip((D - t) / .5, 0, 1)[:, None]
out = out / np.abs(out).max() * 0.89
w = wave.open(sys.argv[2], 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
w.writeframes((out * 32767).astype(np.int16).tobytes()); w.close(); print('ok', len(flips), 'flips')
