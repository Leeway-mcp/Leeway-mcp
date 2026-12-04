# place tightened VO clips (vt_i.wav in DIR) on the timeline (48k mono), write vo_raw.wav + vo.srt + cues.json
#   python build_vo.py <config.json>
import numpy as np, wave, json, sys, os
cfg = json.load(open(sys.argv[1], encoding='utf-8'))
SR = 48000; D = cfg['D']; DIR = cfg['dir']
vo = np.zeros(int(SR * D)); cues = []
for i, st in enumerate(cfg['start']):
    w = wave.open(os.path.join(DIR, f'vt_{i}.wav')); x = np.frombuffer(w.readframes(w.getnframes()), np.int16) / 32768; w.close()
    a = int(st * SR); vo[a:a + len(x)] += x; dur = len(x) / SR
    print(i, 'start', st, 'end', round(st + dur, 2))
    for c0, c1, txt in cfg['cues'][i]:
        cues.append([st + c0, st + (dur if c1 is None else min(c1, dur)), txt])
w = wave.open(os.path.join(DIR, 'vo_raw.wav'), 'wb'); w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
w.writeframes((np.clip(vo, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
for j in range(len(cues)):
    nxt = cues[j + 1][0] - 0.05 if j + 1 < len(cues) else D
    cues[j][1] = min(cues[j][1] + 0.35, nxt)
fmt = lambda s: f"{int(s // 3600):02d}:{int(s % 3600 // 60):02d}:{int(s % 60):02d},{int(round((s % 1) * 1000)) % 1000:03d}"
open(os.path.join(DIR, 'vo.srt'), 'w', encoding='utf-8').write(''.join(f"{k + 1}\n{fmt(a)} --> {fmt(b)}\n{t}\n\n" for k, (a, b, t) in enumerate(cues)))
json.dump(cues, open(os.path.join(DIR, 'cues.json'), 'w'), indent=0); print(len(cues), 'cues')
