// The sound board: every effect, the hold-to-approve voice, the settings panel and preview renders, outside the app.
// Open /app/core/sound/dev/ on the local static server.
import { createSound } from '../index.js';
import { muteButton, settingsPanel } from '../ui.js';
import { PLANS, renderOffline, renderRealtime, stats, encodeWav } from '../render.js';

const $ = (s) => document.querySelector(s);
const sound = createSound({ win: window });
window.__lwSound = sound;
window.__lwRender = { PLANS, renderOffline, renderRealtime, stats, encodeWav };

$('#mute').append(muteButton(sound));
for (const n of sound.names) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'sb-btn'; b.textContent = n; b.dataset.sound = n;
  b.addEventListener('click', () => sound.play(n, n === 'tick' ? { urgent: Math.random() < 0.3 } : {}));
  $('#sfx').append(b);
}

// hold to approve: 1.2 s of holding completes it, letting go early cancels
const hb = $('#hold');
let hold = null, t0 = 0, raf = 0;
const HOLD_MS = 1200;
const frame = () => {
  const p = Math.min(1, (performance.now() - t0) / HOLD_MS);
  hb.style.setProperty('--p', String(p));
  hold?.progress(p);
  if (p >= 1) { hold?.complete(); hold = null; hb.querySelector('span').textContent = 'Approved'; setTimeout(() => { hb.style.setProperty('--p', '0'); hb.querySelector('span').textContent = 'Hold to approve'; }, 900); return; }
  raf = requestAnimationFrame(frame);
};
hb.addEventListener('pointerdown', (e) => { hb.setPointerCapture?.(e.pointerId); sound.unlock(); hold = sound.hold('approve'); t0 = performance.now(); raf = requestAnimationFrame(frame); });
const letGo = () => { if (!hold) return; cancelAnimationFrame(raf); hold.cancel(); hold = null; hb.style.setProperty('--p', '0'); };
hb.addEventListener('pointerup', letGo); hb.addEventListener('pointercancel', letGo);

$('#panel').append(settingsPanel(sound).el);

const jobs = [
  // recorded in real time from the synth's output (you hear it while it records); mute the board's own music first
  ['night (30 s)', () => renderRealtime(PLANS.mood({ mood: 'night', seconds: 30 })), 'leeway-night-shift.wav'],
  ['glass (30 s)', () => renderRealtime(PLANS.mood({ mood: 'glass', seconds: 30 })), 'leeway-glass.wav'],
  ['deep (30 s)', () => renderRealtime(PLANS.mood({ mood: 'deep', seconds: 30 })), 'leeway-deep.wav'],
  ['effects reel', () => renderRealtime(PLANS.reel()), 'leeway-sfx-reel.wav'],
  ['app mix', () => renderRealtime(PLANS.mix()), 'leeway-app-mix.wav'],
];
for (const [label, run, file] of jobs) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'sb-btn sb-btn--gold'; b.textContent = label;
  b.addEventListener('click', async () => {
    sound.mute(true);
    $('#rstat').textContent = `recording ${label} in real time…`;
    const t = performance.now();
    const { buffer } = await run();
    const s = stats(buffer);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([encodeWav(buffer)], { type: 'audio/wav' })); a.download = file; a.textContent = `download ${file}`;
    $('#rstat').replaceChildren(document.createTextNode(`${label}: ${(buffer.duration).toFixed(1)} s in ${Math.round(performance.now() - t)} ms · peak ${s.peakDb} dBFS · rms ${s.rmsDb} dBFS\n`), a);
  });
  $('#render').append(b);
}

const paint = () => { $('#state').textContent = JSON.stringify({ prefs: sound.get(), state: sound.state() }, null, 1); };
setInterval(paint, 500); paint();
