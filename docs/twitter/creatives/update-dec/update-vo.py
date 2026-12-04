# Place the tightened VO clips (vt_0..7.wav from tts + tighten) on the timeline, write vo_raw.wav and the .srt.
# Usage: python update-vo.py <workdir> <out.srt>
import numpy as np, wave, json, sys, os
SR = 48000; D = 34.5
W = sys.argv[1]
START = [0.60, 2.85, 4.80, 13.40, 17.10, 21.50, 25.70, 30.30]
CUES = [
 [(0, None, "The Leeway community chat is open.")],
 [(0, None, "Join our Telegram community.")],
 [(0, 3.13, "Security: 0.7.2 is on npm."), (3.38, 6.30, "Token approvals always need a human, and expire."), (6.54, None, "More hardening in the next release.")],
 [(0, None, "Next release: Robinhood stock tokens, under Parity Guard.")],
 [(0, 1.10, "One-click installs,"), (1.33, None, "and a live burn ledger, on leeway.icu.")],
 [(0, None, "Coming soon: activity seasons, bounties, and a holders chat.")],
 [(0, None, "Leeway Guard 0.3.2 is rolling out to the stores.")],
 [(0, None, "Give your agents leeway, not a private key.")],
]
vo = np.zeros(int(SR * D)); cues = []
for i, st in enumerate(START):
    w = wave.open(os.path.join(W, f'vt_{i}.wav')); x = np.frombuffer(w.readframes(w.getnframes()), np.int16) / 32768; w.close()
    a = int(st * SR); vo[a:a + len(x)] += x; dur = len(x) / SR
    for c0, c1, txt in CUES[i]: cues.append([st + c0, st + (dur if c1 is None else c1), txt])
w = wave.open(os.path.join(W, 'vo_raw.wav'), 'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
w.writeframes((np.clip(vo, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
for j in range(len(cues)):
    nxt = cues[j + 1][0] - 0.05 if j + 1 < len(cues) else D
    cues[j][1] = min(cues[j][1] + 0.35, nxt)
fmt = lambda s: f"{int(s // 3600):02d}:{int(s % 3600 // 60):02d}:{int(s % 60):02d},{int(round((s % 1) * 1000)) % 1000:03d}"
open(sys.argv[2], 'w', encoding='utf-8').write(''.join(f"{k + 1}\n{fmt(a)} --> {fmt(b)}\n{t}\n\n" for k, (a, b, t) in enumerate(cues)))
print(len(cues), 'cues; vo end', round(max(c[1] for c in cues), 2))
