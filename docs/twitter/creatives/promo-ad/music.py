# Leeway promo: synthesized music bed + sound design (numpy only). F minor, 110 bpm, i-VI-III-VII (Fm Db Ab Eb).
#   python music.py 16 out.wav   |   python music.py 9 out.wav
# Event times mirror the T timelines in promo-16x9.html / promo-9x16.html.
import numpy as np, wave, sys
SR = 48000
V = sys.argv[1] if len(sys.argv) > 1 else '16'
if V == '16':
    D = 34.4
    E = dict(groove=7.55, stop=29.15, lock=29.35, s2=5.92, erase=4.98, inj=4.15, prompt=2.25,
             whoosh=[(7.45, 1.1), (16.0, .55), (17.85, .55), (20.2, .55), (21.6, .55)], pull=(22.95, 1.4),
             clicks=[16.35, 18.75, 20.8, 21.45], ticks=[(6.62, 7.2, 24), (4.2, 4.75, 18), (27.8, 28.5, 16)],
             slams=[23.3, 24.95, 27.0], count=(24.95, 25.95), deny=18.2, verdict=16.88, guard=22.3, rows=[10.45, 12.95, 14.8, 15.45],
             tg=14.75, logo=6.2, riser=(27.9, 29.3), hook=[0.2, 0.78])
else:
    D = 17.6
    E = dict(groove=4.0, stop=13.15, lock=13.35, s2=3.95, erase=3.32, inj=2.45, prompt=1.75,
             whoosh=[(5.25, .55), (7.85, .55), (9.8, .55)], pull=None,
             clicks=[5.95, 8.85], ticks=[(4.5, 5.0, 16), (2.5, 3.0, 14)],
             slams=[11.62, 11.8, 11.98], count=None, deny=8.35, verdict=6.75, guard=None, rows=[], tg=9.95, logo=4.15, riser=(12.0, 13.35), hook=[0.15, .55, .95])
N = int(SR * D); t = np.arange(N) / SR
rng = np.random.default_rng(110); nz = rng.standard_normal(N)
L = np.zeros(N); R = np.zeros(N)
def add(sig, pan=0.0):
    global L, R
    L += sig * np.sqrt((1 - pan) / 2); R += sig * np.sqrt((1 + pan) / 2)
def at(a): x = (t - a).clip(0); return x, (t >= a)
def lp(x, n): return np.convolve(x, np.ones(n) / n, 'same')
def hp(x, n): return x - lp(x, n)
def whoosh(a, dur, g, n=24):
    x, on = at(a); u = np.clip(x / dur, 0, 1); return lp(nz, n) * np.sin(np.pi * u) ** 2 * on * (x < dur) * g
def boom(a, g, f=40):
    x, on = at(a); return (np.sin(2 * np.pi * (f + 50 * np.exp(-x * 9)) * x) * np.exp(-x * 2.2) + lp(nz, 40) * np.exp(-x * 7) * .35) * on * g
def thud(a, g, f=62):
    x, on = at(a); return np.sin(2 * np.pi * (f + 70 * np.exp(-x * 30)) * x) * np.exp(-x * 10) * on * g
def tick(a, g=.04, f=3000):
    x, on = at(a); return (np.sin(2 * np.pi * f * x) * np.exp(-x * 320) + hp(nz, 3) * np.exp(-x * 600) * .5) * on * (x < .04) * g
def bell(a, f0, g, d=1.6):
    x, on = at(a)
    y = sum(m2 * np.sin(2 * np.pi * f0 * m * x) * np.exp(-x / (d * dc)) for m, m2, dc in [(1, 1, 1), (2.0, .35, .6), (3.0, .14, .4), (4.16, .06, .25)])
    return y * on * np.minimum(1, x / .004) * g
def pluck(a, f0, g, d=.28):
    x, on = at(a); return (np.sin(2 * np.pi * f0 * x) + .35 * np.sin(4 * np.pi * f0 * x) + .12 * np.sin(6 * np.pi * f0 * x)) * np.exp(-x / d) * on * np.minimum(1, x / .003) * g
mf = lambda n: 440 * 2 ** ((n - 69) / 12)   # midi -> Hz
# chords (midi roots): Fm, Db, Ab, Eb
CH = [(41, [53, 56, 60, 65]), (37, [53, 56, 61, 65]), (44, [51, 56, 60, 63]), (39, [51, 55, 58, 63])]
BEAT = 60 / 110; BAR = BEAT * 4
g0, g1 = E['groove'], E['stop']

# --- tension intro: low F drone + heartbeat, glassy shimmer ---
dr = sum(a * np.sin(2 * np.pi * f * t + i) for i, (f, a) in enumerate([(43.65, .6), (87.3, .3), (130.8, .12)]))
dr *= np.clip(t / 1.0, 0, 1) * np.clip((E['s2'] + .2 - t) / .3, 0, 1) * .10
add(dr)
for k in range(int(E['s2'] / (BEAT * 2)) + 1):
    a = k * BEAT * 2 + .05
    if a < E['s2'] - .3: add(thud(a, .32, 52) + thud(a + .22, .18, 50))
shim = sum(np.sin(2 * np.pi * f * t) for f in [1396.9, 2093, 2637]) * np.sin(np.pi * np.clip(t / E['s2'], 0, 1)) ** 2 * (t < E['s2']) * .004
add(shim, .25)
for h in E['hook']: add(bell(h, mf(77), .03, 1.2), -.2)
# prompt card appears: soft glass ping; injection: red buzz; erase: glitch stutter
add(bell(E['prompt'] + .15, mf(84), .025, 1.0), .3)
x, on = at(E['inj']); buzz = np.sign(np.sin(2 * np.pi * 110 * x)) * np.exp(-x * 2) * on * (x < .9) * .022
add(lp(buzz, 6), .2)
for k in range(9):
    a = E['erase'] + k * .045 + (k % 3) * .01
    add(hp(nz, 2) * (t >= a) * (t < a + .025) * (.09 - k * .007), -.6 + (k % 4) * .4)
add(boom(E['erase'] + .1, .18, 55))
# reverse swell into the logo flash, then impact
u = np.clip((t - (E['s2'] - .7)) / .7, 0, 1)
add(lp(nz, 10) * u ** 3 * (t < E['s2']) * (t > E['s2'] - .7) * .2)
add(boom(E['s2'], .55, 36))
# logo bloom chord (Db add9 colour over F)
blm = sum(g * (np.sin(2 * np.pi * f * t) + .5 * np.sin(2 * np.pi * f * 1.004 * t)) for f, g in [(87.3, .5), (174.6, .4), (261.6, .3), (349.2, .22), (415.3, .18), (523.3, .12)])
blm *= np.clip((t - E['s2']) / .2, 0, 1) * np.exp(-np.clip(t - E['s2'], 0, None) / 1.8) * (t > E['s2']) * .05
add(blm)
add(bell(E['logo'], mf(80), .05, 2.2), -.1); add(bell(E['logo'] + .07, mf(87), .03, 2), .2)

# --- groove: kick, hats, sub, plucked arps, pad (g0..g1) ---
gate = np.clip((t - g0) / .05, 0, 1) * np.clip((g1 - t) / .08, 0, 1)
nb = int((g1 - g0) / BEAT) + 1
for b in range(nb):
    a = g0 + b * BEAT
    if a >= g1 - .02: break
    add(thud(a, .55, 48) * 1.0)
    add(tick(a + BEAT / 2, .028, 7000) + hp(nz, 2) * (t >= a + BEAT / 2) * np.exp(-np.clip(t - a - BEAT / 2, 0, None) * 60) * .02, .3)
    if b % 2 == 1: add(hp(nz, 3) * (t >= a) * np.exp(-np.clip(t - a, 0, None) * 18) * .045, -.1)   # soft clap/snare on 2 and 4
sub = np.zeros(N); pad = np.zeros(N)
nbar = int((g1 - g0) / BAR) + 2
for k in range(nbar):
    a = g0 + k * BAR; root, notes = CH[k % 4]
    m = (t >= a) & (t < a + BAR)
    ph = 2 * np.pi * mf(root - 12 + 12) * (t - a)
    sub += np.sin(ph) * m * (.8 + .2 * np.sin(2 * np.pi * (t - a) / BEAT))
    for j, n in enumerate(notes):
        pad += (np.sin(2 * np.pi * mf(n) * t) + np.sin(2 * np.pi * mf(n) * 1.003 * t + 1)) * m * (.3 - j * .05)
    for s in range(16):   # 16th arps
        aa = a + s * BEAT / 4
        if aa >= g1: break
        n = notes[[0, 2, 1, 3, 2, 0, 3, 1][s % 8]] + 12
        add(pluck(aa, mf(n), .018 if s % 4 else .026, .16), -.35 + .7 * ((s * 5) % 8) / 7)
sub = lp(sub, 4) * gate * .11; pad = lp(pad, 30) * gate * .018
add(sub); add(pad, 0)

# --- transitions and UI events ---
for a, d in E['whoosh']: add(whoosh(a, d, .22, 30), -.5); add(thud(a + d * .8, .14, 70))
if E['pull']:
    a, d = E['pull']; add(whoosh(a, d, .3, 50), .4); add(boom(a + d * .7, .25, 38))
for a in E['clicks']: add(tick(a, .07, 2400) + tick(a + .012, .04, 1600), .15)
for a0, a1, n in E['ticks']:
    for k in range(n): add(tick(a0 + (a1 - a0) * k / n + rng.random() * .01, .022, 2600 + rng.random() * 1400), .1)
add(thud(E['verdict'], .3, 58)); add(bell(E['verdict'] + .02, mf(65), .03, .7), .1)
add(thud(E['deny'], .4, 50)); add(bell(E['deny'] + .03, mf(60), .025, .6), -.1)
if E['guard']: add(thud(E['guard'], .3, 56)); add(bell(E['guard'] + .02, mf(65), .025, .6), .2)
for i, a in enumerate(E['rows']): add(bell(a, mf([72, 75, 77, 80][i]), .035, 1.3), -.3 + i * .2)
add(whoosh(E['tg'] - .1, .35, .07, 8), .4); add(bell(E['tg'] + .1, mf(84), .04, 1.0), .4); add(bell(E['tg'] + .18, mf(91), .025, .9), .45)
for i, a in enumerate(E['slams']): add(boom(a, .3, 44)); add(bell(a + .02, mf([80, 84, 87][i]), .04, 1.6), -.3 + .3 * i)
if E['count']:
    a0, a1 = E['count']
    for k in range(25): add(tick(a0 + (a1 - a0) * (1 - (1 - k / 25) ** 2), .025, 2000 + 60 * k), .1)
# riser into the lockup
r0, r1 = E['riser']; u = np.clip((t - r0) / (r1 - r0), 0, 1)
add(lp(nz, 8) * u ** 2.5 * (t > r0) * (t < r1) * .16)
add(np.sin(2 * np.pi * np.cumsum(180 + 520 * u ** 2) / SR) * u ** 3 * (t > r0) * (t < r1) * .025)
# lockup: impact, big Fm(add9) chord, bells, sparkle tail
LK = E['lock']
add(boom(LK, .6, 34))
ch = sum(g * (np.sin(2 * np.pi * f * t) + .5 * np.sin(2 * np.pi * f * 1.004 * t)) for f, g in [(43.65, .5), (87.3, .45), (130.8, .35), (174.6, .3), (207.7, .24), (261.6, .2), (392, .14), (523.3, .1)])
ch *= np.clip((t - LK) / .15, 0, 1) * np.exp(-np.clip(t - LK, 0, None) / 3.5) * (t > LK) * .065
add(ch)
for i, (dt, n) in enumerate([(.04, 77), (.12, 84), (.55, 80), (.95, 89), (1.6, 84)]): add(bell(LK + dt, mf(n), .045 - i * .005, 2.4), -.3 + .15 * i)
add(sum(np.sin(2 * np.pi * f * t) for f in [2793.8, 3520]) * np.sin(np.pi * np.clip((t - LK - 1.2) / 1.4, 0, 1)) ** 2 * (t > LK + 1.2) * (t < LK + 2.6) * .006, .3)

# room
out = np.stack([L, R], 1); wet = np.zeros_like(out)
for dl, g in [(.031, .26), (.047, .22), (.071, .18), (.109, .14), (.163, .1), (.241, .06), (.347, .04)]:
    d = int(dl * SR); wet[d:, 0] += out[:-d, 0] * g; d2 = int(d * 1.13); wet[d2:, 1] += out[:-d2, 1] * g
out = out + wet
out *= np.clip((D - t) / .8, 0, 1)[:, None] * np.clip(t / .03, 0, 1)[:, None]
out = out / np.abs(out).max() * .89
w = wave.open(sys.argv[2] if len(sys.argv) > 2 else f'bed{V}.wav', 'wb'); w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
w.writeframes((out * 32767).astype(np.int16).tobytes()); w.close(); print('ok', D)
