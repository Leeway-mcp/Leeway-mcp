# Leeway December update ("Harbour lights"): synthesized sound design, numpy only. Key: B-flat major, 90 bpm.
# Event times mirror T / MOVES / ARR in update-motion.html (output seconds, no warp).
# Usage: python update-audio.py out.wav
import numpy as np, wave, sys
SR = 48000; D = 34.5; N = int(SR * D); t = np.arange(N) / SR
rng = np.random.default_rng(1204)
nz = rng.standard_normal(N)
T = dict(l0=.6, open=2.0, s1=4.8, s2=13.4, s3=17.1, s3b=18.4, s4=21.5, s5=25.7, pull=29.55, lock=30.2)
MOVES = [(4.25, 5.0), (12.85, 13.6), (16.55, 17.3), (20.95, 21.7), (25.15, 25.9)]
ARR = [4.85, 13.45, 17.15, 21.55, 25.75]
BB = [233.08, 261.63, 293.66, 349.23, 392.0]  # B-flat pentatonic (Bb C D F G)

def at(a): x = (t - a).clip(0); return x, (t >= a)
def lp(x, n): return np.convolve(x, np.ones(n) / n, 'same')
def bell(a, f0, g, d=1.6):
    x, on = at(a)
    y = sum(m2 * np.sin(2 * np.pi * f0 * m * x) * np.exp(-x / (d * dc)) for m, m2, dc in [(1, 1, 1), (2.0, .34, .6), (2.76, .18, .45), (5.4, .05, .2)])
    return y * on * np.minimum(1, x / .004) * g
def pluck(a, f0, g, d=.45):
    x, on = at(a); return (np.sin(2 * np.pi * f0 * x) + .35 * np.sin(4 * np.pi * f0 * x) + .1 * np.sin(6 * np.pi * f0 * x)) * np.exp(-x / d) * on * np.minimum(1, x / .003) * g
def tick(a, g=.05, f=3200):
    x, on = at(a); return (np.sin(2 * np.pi * f * x) * np.exp(-x * 300) + lp(nz, 2) * np.exp(-x * 500) * .4) * on * (x < .04) * g
def whoosh(a, dur, g, n=24):
    x, on = at(a); u = np.clip(x / dur, 0, 1); return lp(nz, n) * np.sin(np.pi * u) ** 2 * on * (x < dur) * g
def boom(a, g, f=36):
    x, on = at(a); return (np.sin(2 * np.pi * (f + 38 * np.exp(-x * 8)) * x) * np.exp(-x * 1.8) + lp(nz, 40) * np.exp(-x * 6) * .3) * on * g
def thud(a, g):
    x, on = at(a); return (np.sin(2 * np.pi * (66 + 60 * np.exp(-x * 30)) * x) * np.exp(-x * 9) + (np.sin(2 * np.pi * 116.5 * x) + .6 * np.sin(2 * np.pi * 123 * x)) * np.exp(-x * 4) * .3 * (x < .6)) * on * g
def whump(a, g):  # lantern catching: soft low puff + airy flare
    x, on = at(a); return (np.sin(2 * np.pi * (90 + 50 * np.exp(-x * 14)) * x) * np.exp(-x * 7) * .8 + lp(nz, 14) * np.exp(-x * 9) * .5) * on * np.minimum(1, x / .02) * g
def click(a, g):
    x, on = at(a); return (lp(nz, 1) * np.exp(-x * 900) + np.sin(2 * np.pi * 1800 * x) * np.exp(-x * 400) * .5) * on * (x < .03) * g

L = np.zeros(N); R = np.zeros(N)
def add(sig, pan=0.0):
    global L, R
    L += sig * np.sqrt((1 - pan) / 2); R += sig * np.sqrt((1 + pan) / 2)
def addpan(sig, p0, p1, a, dur):
    global L, R
    u = np.clip((t - a) / dur, 0, 1); p = p0 + (p1 - p0) * u
    L += sig * np.sqrt((1 - p) / 2); R += sig * np.sqrt((1 + p) / 2)

# --- bed: harbour water, B-flat drone, slow pad, soft pulse ---
wash = lp(nz, 90) * (0.55 + .45 * np.sin(2 * np.pi * t / 5.3) ** 2) * .5
wash2 = lp(np.roll(nz, 7919), 70) * (0.55 + .45 * np.sin(2 * np.pi * t / 4.1 + 1.3) ** 2) * .5
endfade = np.clip((T['lock'] + .6 - t) / 1.0, .25, 1)
L += wash * np.clip(t / 1.2, 0, 1) * endfade * .5; R += wash2 * np.clip(t / 1.2, 0, 1) * endfade * .5
B1 = 58.27
dr = sum(g * np.sin(2 * np.pi * f * t + rng.random() * 6) for f, g in [(B1, .55), (B1 * 1.5, .3), (B1 * 2, .26), (B1 * 3, .08)])
dr *= np.clip(t / 2.0, 0, 1) * (0.85 + .15 * np.sin(2 * np.pi * t / 7)) * .07 * np.clip((T['lock'] + .2 - t) / .7, 0, 1)
add(dr)
pad_f = [233.08, 293.66, 349.23, 523.25]  # Bb D F C (add9)
pad = sum(g * (np.sin(2 * np.pi * f * t) + np.sin(2 * np.pi * f * 1.0028 * t + 1)) for f, g in zip(pad_f, [.3, .24, .18, .1]))
pad *= np.clip((t - 1.8) / 2.5, 0, 1) * np.clip((T['lock'] - t) / 1.0, 0, 1) * .026
add(pad)
beat = 60 / 90; ph = (t % beat) / beat
pul = (np.sin(2 * np.pi * B1 * t) + .3 * np.sin(2 * np.pi * B1 * 2 * t)) * np.exp(-ph * 9) * (t > T['s1']) * (t < T['pull']) * .045
add(pul)
# a bell buoy far out, twice
add(bell(3.1, 116.54, .05, 3.0), -.6); add(bell(15.0, 116.54, .035, 3.0), .6)

# --- hero: lighthouse lamps, headline, the chain drops ---
add(whump(.05, .10), -.7); add(whump(.17, .10), .7)
add(bell(.1, 698.46, .03, 2.0), -.5); add(bell(.22, 932.33, .025, 2.0), .5)
add(pluck(T['l0'], 466.16, .045), -.1); add(pluck(T['l0'] + 1.25, 587.33, .05), .1)
sh = sum(np.sin(2 * np.pi * f * t) for f in [1864.66, 2349.3, 2793.8]) * np.sin(np.pi * np.clip((t - .3) / 2.0, 0, 1)) ** 2 * (t > .3) * (t < 2.3) * .005
add(sh, .2)
for i in range(16):  # chain links running out, slowing
    a = T['open'] + .55 * (i / 16) ** 1.4
    add(tick(a, .03 * (1 - i / 20), 2400 + rng.random() * 1600), -.5 + i / 16)
add(lp(nz, 6) * np.exp(-np.clip(t - T['open'] - .55, 0, None) * 5) * (t > T['open'] + .55) * .09, 0)  # splash
add(boom(T['open'] + .05, .22, 40))
sw = sum(g * (np.sin(2 * np.pi * f * t) + .5 * np.sin(2 * np.pi * f * 1.004 * t)) for f, g in [(116.54, .4), (233.08, .35), (293.66, .28), (349.23, .22), (466.16, .14)])
add(sw * np.clip((t - T['open']) / .35, 0, 1) * np.exp(-np.clip(t - T['open'], 0, None) / 2.4) * (t > T['open']) * .05)
add(bell(T['open'] + .15, 932.33, .05, 2.2), -.15); add(bell(T['open'] + .22, 1396.9, .03, 2.0), .2)
add(pluck(T['open'] + .7, 1174.66, .04, .35), .25)   # OPEN pill
add(pluck(2.95, 932.33, .04, .3), -.05); add(bell(3.0, 1396.9, .02, 1.0), .05)  # JOIN press
add(tick(T['open'] + 1.0, .03, 2600), -.2); add(tick(T['open'] + 1.12, .03, 3000), .2)  # link chips

# --- camera moves along the quay and lanterns catching ---
for i, (a, b) in enumerate(MOVES):
    addpan(whoosh(a, b - a + .1, .17, 30), -.7, .7, a, b - a)
for i, a in enumerate(ARR):
    add(whump(a - .35, .12), .1); add(pluck(a - .3, BB[i % 5] * 2, .04, .6), .15); add(bell(a - .28, BB[(i + 2) % 5] * 2, .018, 1.3), -.1)

# --- 02 security ---
add(pluck(5.55, 1046.5, .04, .3), .3)                       # npm stamp
for j in range(14): add(tick(6.45 + j * .045 + rng.random() * .02, .022, 2400 + rng.random() * 1200), .25)  # terminal types
add(thud(8.15, .2), .15); add(bell(8.18, 466.16, .03, 1.2), .15)  # NEEDS OWNER
for a, f in [(8.3, 698.46), (9.2, 783.99), (10.4, 932.33)]: add(pluck(a, f, .03, .35), -.3)
add(tick(10.45, .03, 2200), .25)
add(bell(11.35, 1174.66, .025, 1.4), -.2)                    # next-release chip

# --- 03 robinhood ---
for i in range(5): add(pluck(14.3 + i * .16, BB[i] * 2, .04, .4), -.5 + i * .25)
add(tick(15.4, .03, 2800), 0)
for i in range(4): add(tick(15.95 + i * .07, .025, 1500), .2)

# --- 04 installs + burn ---
for i, a in enumerate([17.3, 17.5, 17.7]): add(tick(a, .03, 2600 + i * 300), -.4)
add(click(18.0, .09), -.35); add(bell(18.1, 1396.9, .02, 1.0), -.3)
emb = lp(nz, 50) * np.clip((t - 18.4) / .5, 0, 1) * np.clip((21.0 - t) / .6, 0, 1) * (t > 18.4) * .03
add(emb, .4)
for i in range(26):
    a = 18.6 + 1.6 * (1 - (1 - i / 26) ** 2.2)
    add(tick(a, .02, 1700 + rng.random() * 1500), .2 + .4 * rng.random())
for i in range(8): add(pluck(18.7 + i * .14, BB[i % 5], .025, .3), .4)
add(bell(20.25, 698.46, .03, 1.4), .4)

# --- 06 coming soon ---
for a, f in [(22.45, 587.33), (23.65, 698.46), (24.45, 783.99)]: add(bell(a, f, .035, 1.5), -.3 + (a - 22.45) * .3)

# --- 07 guard ---
add(whoosh(25.95, .4, .04, 8), .3)
for i in range(5): add(tick(26.2 + i * .1, .022, 2000 + i * 250), .3)
add(bell(27.2, 932.33, .035, 1.4), .3); add(bell(27.26, 1174.66, .02, 1.2), .35)
x, on = at(27.6); add(lp(nz, 3) * on * (x < .35) * np.sin(np.pi * np.clip(x / .35, 0, 1)) * .03, -.3)  # strike
add(tick(28.1, .03, 2400), -.2); add(tick(28.2, .03, 2700), .2)

# --- pull back and lockup ---
u = np.clip((t - T['pull']) / (T['lock'] - T['pull']), 0, 1)
ris = lp(nz, 8) * u ** 2 * (t > T['pull'] - .2) * (t < T['lock']) * .12
ris += np.sin(2 * np.pi * np.cumsum(233 + 466 * u ** 2) / SR) * u ** 3 * (t < T['lock']) * (t > T['pull']) * .02
add(ris)
addpan(whoosh(T['pull'] - .1, .8, .14, 40), .6, -.6, T['pull'] - .1, .8)
add(boom(T['lock'], .45, 34))
ch = sum(g * (np.sin(2 * np.pi * f * t) + .5 * np.sin(2 * np.pi * f * 1.004 * t)) for f, g in [(116.54, .5), (233.08, .4), (349.23, .3), (466.16, .22), (587.33, .18), (698.46, .12), (1046.5, .06)])
ch *= np.clip((t - T['lock']) / .25, 0, 1) * np.exp(-np.clip(t - T['lock'], 0, None) / 3.4) * (t > T['lock']) * .055
add(ch)
add(bell(T['lock'] + .05, 932.33, .05, 2.4), -.2); add(bell(T['lock'] + .2, 1396.9, .035, 2.4), .2)
add(bell(T['lock'] + 1.0, 1174.66, .03, 2.0), .1); add(bell(T['lock'] + 1.4, 1864.66, .02, 2.0), -.1)
add(sum(np.sin(2 * np.pi * f * t) for f in [2793.8, 3729.3]) * np.sin(np.pi * np.clip((t - T['lock'] - 2.0) / 1.2, 0, 1)) ** 2 * (t > T['lock'] + 2.0) * (t < T['lock'] + 3.2) * .005, .3)

# room: short early reflections, decorrelated per side
out = np.stack([L, R], 1); wet = np.zeros_like(out)
for dl, g in [(.031, .27), (.047, .23), (.071, .19), (.109, .15), (.163, .1), (.241, .065), (.347, .04)]:
    d = int(dl * SR); wet[d:, 0] += out[:-d, 0] * g; d2 = int(d * 1.13); wet[d2:, 1] += out[:-d2, 1] * g
out = out + wet
out *= np.clip((D - t) / .7, 0, 1)[:, None]
out = out / np.abs(out).max() * .89
w = wave.open(sys.argv[1] if len(sys.argv) > 1 else 'update-bed.wav', 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
w.writeframes((out * 32767).astype(np.int16).tobytes()); w.close(); print('ok')
