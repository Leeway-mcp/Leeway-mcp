# Leeway roadmap motion, VO cut (time-warped to roadmap-warp.json): synthesized sound design (numpy only). Key: A (Lydian colour), 84 bpm.
# Event times mirror the T timeline in roadmap-motion.html.
import numpy as np, wave, sys
SR = 48000
# time warp for the VO cut: knots [output s, source s]; must match roadmap-render-warp.mjs / roadmap-warp.json
import json, os
KN = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'roadmap-warp.json')))
D = KN[-1][0]; N = int(SR * D); t = np.arange(N) / SR
def _mono(K):
    xs = np.array([r[0] for r in K], float); ys = np.array([r[1] for r in K], float); n = len(xs)
    d = np.diff(ys) / np.diff(xs); m = np.zeros(n); m[0] = d[0]; m[-1] = d[-1]
    for i in range(1, n - 1):
        m[i] = 0 if d[i-1] * d[i] <= 0 else 3 * (xs[i+1] - xs[i-1]) / ((2*xs[i+1] - xs[i] - xs[i-1]) / d[i-1] + (xs[i+1] + xs[i] - 2*xs[i-1]) / d[i])
    def f(tt):
        tt = np.clip(tt, xs[0], xs[-1]); i = np.clip(np.searchsorted(xs, tt, 'left') - 1, 0, n - 2)
        h = xs[i+1] - xs[i]; s = (tt - xs[i]) / h
        return (2*s**3 - 3*s**2 + 1) * ys[i] + (s**3 - 2*s**2 + s) * h * m[i] + (-2*s**3 + 3*s**2) * ys[i+1] + (s**3 - s**2) * h * m[i+1]
    return f
ts = _mono(KN)(t)                       # source time for every output sample
W = lambda a: float(np.interp(a, ts, t))  # source event time -> output time
rng = np.random.default_rng(84)
nz = rng.standard_normal(N)
T = dict(swoop=2.6, now=4.0, toA=7.3, a=8.8, toB=12.0, b=13.2, toThen=15.6, then=16.8, pull=19.2, lock=20.4)

def at(a): a = W(a); x = (t - a).clip(0); return x, (t >= a)
def lp(x, n): return np.convolve(x, np.ones(n) / n, 'same')
def env(a, d, atk=.006): x, on = at(a); return on * np.minimum(1, x / atk) * np.exp(-x / d)
def bell(a, f0, g, d=1.6):
    x, on = at(a)
    y = sum(m2 * np.sin(2 * np.pi * f0 * m * x) * np.exp(-x / (d * dc)) for m, m2, dc in [(1, 1, 1), (2.0, .38, .6), (3.0, .16, .4), (4.2, .06, .25)])
    return y * on * np.minimum(1, x / .004) * g
def pluck(a, f0, g, d=.5):
    x, on = at(a); return (np.sin(2 * np.pi * f0 * x) + .3 * np.sin(4 * np.pi * f0 * x)) * np.exp(-x / d) * on * np.minimum(1, x / .003) * g
def tick(a, g=.05, f=3200):
    x, on = at(a); return (np.sin(2 * np.pi * f * x) * np.exp(-x * 300) + lp(nz, 2) * np.exp(-x * 500) * .4) * on * (x < .04) * g
def key(a, g=.03):
    x, on = at(a); f = 2400 + rng.random() * 1100
    return (np.sin(2 * np.pi * f * x) * np.exp(-x * 280) + lp(nz, 3) * np.exp(-x * 420) * .5) * on * (x < .05) * g
def whoosh(a, dur, g, n=24):
    x, on = at(a); u = np.clip(x / dur, 0, 1); return lp(nz, n) * np.sin(np.pi * u) ** 2 * on * (x < dur) * g
def boom(a, g, f=38):
    x, on = at(a); return (np.sin(2 * np.pi * (f + 40 * np.exp(-x * 8)) * x) * np.exp(-x * 1.8) + lp(nz, 40) * np.exp(-x * 6) * .3) * on * g
def thud(a, g):
    x, on = at(a); return (np.sin(2 * np.pi * (70 + 60 * np.exp(-x * 30)) * x) * np.exp(-x * 9) + (np.sin(2 * np.pi * 110 * x) + .6 * np.sin(2 * np.pi * 116.5 * x)) * np.exp(-x * 4) * .35 * (x < .6)) * on * g

L = np.zeros(N); R = np.zeros(N)
def add(sig, pan=0.0):  # pan -1..1
    global L, R
    L += sig * np.sqrt((1 - pan) / 2); R += sig * np.sqrt((1 + pan) / 2)
def addpan(sig, p0, p1, a, dur):  # moving pan
    global L, R
    a = W(a); u = np.clip((t - a) / dur, 0, 1); p = p0 + (p1 - p0) * u
    L += sig * np.sqrt((1 - p) / 2); R += sig * np.sqrt((1 + p) / 2)

# bed: A drone with a slow Lydian pad (A, E, B, D#) that opens over the piece
A1 = 55.0
dr = sum(g * np.sin(2 * np.pi * f * t + rng.random() * 6) for f, g in [(A1, .55), (A1 * 1.5, .32), (A1 * 2, .28), (A1 * 3, .1)])
dr *= np.clip(ts / 1.8, 0, 1) * (0.85 + .15 * np.sin(2 * np.pi * t / 6.5)) * .075 * np.clip((T['lock'] + .3 - ts) / .8, 0, 1)
add(dr)
pad_f = [220, 329.63, 493.88, 622.25]
pad = sum(g * (np.sin(2 * np.pi * f * t) + np.sin(2 * np.pi * f * 1.003 * t + 1)) for f, g in zip(pad_f, [.3, .24, .16, .1]))
pad *= np.clip((ts - 3.6) / 3, 0, 1) * np.clip((T['lock'] - ts) / 1.2, 0, 1) * .03
add(pad)
# soft pulse at 84 bpm while travelling the track
beat = 60 / 84; ph = (t % beat) / beat
pul = np.sin(2 * np.pi * A1 * t) * np.exp(-ph * 8) * (ts > T['now']) * (ts < T['pull']) * .05
add(pul)

# intro: horizon sweep (left to right), headline words, track pulse, station dots
addpan(whoosh(0.0, 1.5, .10, 10) + lp(nz, 3) * np.sin(np.pi * np.clip(t / 1.5, 0, 1)) ** 2 * (t < 1.5) * .02, -.8, .8, 0, 1.5)
for i, f in enumerate([440, 554.37, 659.25]): add(pluck(.25 + i * .16, f, .05), -.3 + i * .2)
add(bell(.73, 880, .06, 2.2), .2); add(bell(.78, 1318.5, .03, 2), .3)
sh = sum(np.sin(2 * np.pi * f * t) for f in [1760, 2217.5, 2637]) * np.sin(np.pi * np.clip((t - .2) / 1.9, 0, 1)) ** 2 * (t > .2) * (t < 2.1) * .006
add(sh, .2)
for i in range(4): add(tick(.8 + i * .35, .035, 2600 + i * 300), -.4 + i * .3)

# camera travels
add(boom(T['swoop'] + 1.35, .25))
addpan(whoosh(T['swoop'], 1.5, .26, 40), .5, -.3, T['swoop'], 1.5)
for a, d in [(T['toA'], 1.5), (T['toB'], 1.2), (T['toThen'], 1.2)]:
    addpan(whoosh(a, d, .2, 30), -.7, .7, a, d); add(boom(a + d - .05, .1, 46))

# NOW
for i in range(3): add(tick(T['now'] - .5 + i * .3, .03, 2000), -.2)
for i, f in enumerate([659.25, 880, 987.77, 1108.73]): add(bell(T['now'] + 1.0 + i * .45, f, .045, 1.4), -.2 + i * .12)
add(whoosh(T['now'] - .2, 1.1, .03, 6), .3)

# NEXT A: typing, meter, revert
lines = [len('SpendPermission  // EIP-712, signed once by the owner'), len('token      USDC'), len('allowance  25.00  // per period, example'), len('period     86400  // 1 day'), len('spender    agent key  // never an owner')]
for i, n in enumerate(lines):
    a0 = T['a'] + .15 + i * .36
    for j in range(0, n, 3): add(key(a0 + .34 * j / n, .028), .1)
mt = (ts > T['a'] + 1.95) * (ts < T['a'] + 2.65)
add(np.sin(2 * np.pi * np.cumsum(330 + 330 * np.clip((ts - T['a'] - 1.95) / .7, 0, 1)) / SR) * mt * np.sin(np.pi * np.clip((ts - T['a'] - 1.95) / .7, 0, 1)) * .025, .1)
add(whoosh(T['a'] + 2.25, .22, .06, 6), -.2)
add(thud(T['a'] + 2.45, .22), 0)

# NEXT B: price ticker, parity chime, rows
for i in range(18):
    a = T['b'] - .1 + 1.0 * (1 - (1 - i / 18) ** 2)
    add(tick(a, .03, 3600 - i * 40), .2)
add(bell(T['b'] + 1.0, 1318.5, .05, 1.6), .2); add(bell(T['b'] + 1.08, 1760, .04, 1.6), .25)
for i in range(4): add(tick(T['b'] + 1.15 + i * .18, .025, 2200), .1)

# THEN: tiles
for i, f in enumerate([587.33 * 1.5, 987.77, 1108.73, 1318.5]): add(pluck(T['then'] - .3 + i * .3, f, .05, .7) + bell(T['then'] - .3 + i * .3, f, .02, 1.2), -.4 + i * .27)
add(tick(T['then'] + 1.15, .04, 2800), .3)

# pull back riser into the lockup
u = np.clip((ts - T['pull']) / (T['lock'] - T['pull']), 0, 1)
ris = lp(nz, 8) * u ** 2 * (ts > T['pull']) * (ts < T['lock']) * .14
ris += np.sin(2 * np.pi * np.cumsum(220 + 440 * u ** 2) / SR) * u ** 3 * (ts < T['lock']) * (ts > T['pull']) * .02
add(ris)

# lockup: impact, chord, bells, sheen
add(boom(T['lock'], .55, 34))
ch = sum(g * (np.sin(2 * np.pi * f * t) + .5 * np.sin(2 * np.pi * f * 1.004 * t)) for f, g in [(110, .5), (220, .4), (329.63, .32), (493.88, .22), (554.37, .18), (659.25, .14)])
LK = W(T['lock'])
ch *= np.clip((t - LK) / .25, 0, 1) * np.exp(-np.clip(t - LK, 0, None) / 3.2) * (t > LK) * .06
add(ch)
add(bell(T['lock'] + .05, 880, .06, 2.4), -.2); add(bell(T['lock'] + .12, 1318.5, .045, 2.4), .2)
add(bell(T['lock'] + .55, 1108.73, .035, 2), .1); add(bell(T['lock'] + .95, 1760, .03, 2), -.1)
add(sum(np.sin(2 * np.pi * f * t) for f in [2637, 3520]) * np.sin(np.pi * np.clip((t - W(T['lock'] + 1.4)) / 1.0, 0, 1)) ** 2 * (t > W(T['lock'] + 1.4)) * (t < W(T['lock'] + 1.4) + 1.0) * .006, .3)

# $LEEWAY burn beat (output-time events; keep in sync with BU in roadmap-motion.html)
O = lambda o: float(np.interp(o, t, ts))   # output time -> source time, so at() lands exactly on o
BU = dict(at=33.1, roll=33.5, stamp=37.05, out=38.5)
addpan(whoosh(O(BU['at'] - .25), .9, .07, 20), .4, -.4, O(BU['at'] - .25), .9)
add(boom(O(BU['at'] + .15), .2, 40))
emb = lp(nz, 60) * np.clip((t - BU['at']) / .6, 0, 1) * np.clip((BU['out'] + .4 - t) / .6, 0, 1) * (t > BU['at']) * .035
add(emb)
for i in range(26):
    a = BU['roll'] + 2.0 * (1 - (1 - i / 26) ** 2.2)
    add(tick(O(a), .022, 1700 + rng.random() * 1500), -.3 + .6 * rng.random())
add(thud(O(BU['stamp']), .26), .1)
add(bell(O(BU['stamp'] + .03), 880, .035, 1.6), .15); add(bell(O(BU['stamp'] + .09), 1318.5, .022, 1.4), .2)

# room: short synthetic early reflections, decorrelated per side
out = np.stack([L, R], 1); wet = np.zeros_like(out)
for dl, g in [(.029, .28), (.043, .24), (.067, .2), (.101, .16), (.157, .11), (.233, .07), (.331, .045)]:
    d = int(dl * SR); wet[d:, 0] += out[:-d, 0] * g; d2 = int(d * 1.11); wet[d2:, 1] += out[:-d2, 1] * g
out = out + wet
fade = np.clip((D - t) / .6, 0, 1); out *= fade[:, None]
out = out / np.abs(out).max() * .89
w = wave.open(sys.argv[1] if len(sys.argv) > 1 else 'roadmap-vo-bed.wav', 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
w.writeframes((out * 32767).astype(np.int16).tobytes()); w.close(); print('ok')
