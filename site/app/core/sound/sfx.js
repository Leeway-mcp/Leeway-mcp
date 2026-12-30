// Leeway Mini App sound effects. One soft, consistent palette: rounded sines and triangles, warm FM bells, filtered
// air, a little room. Nothing harsh: refusals and errors are low and muted, never an alarm.
//
// Each entry: { haptic, essential, duck, fn(eng, dest, t, opts) -> end time }.
//   haptic     the Telegram haptic paired with it (core/tg.js kinds), or null
//   essential  still plays with "Reduce sounds" on (verdicts, STOP, errors)
//   duck       how far the music dips under it (1 = not at all)

import { tone, bell, hiss, midiHz } from './engine.js';

// D major pentatonic, the key of the default mood (Night shift)
const PENTA = [74, 76, 78, 81, 83].map(midiHz); // D5 E5 F#5 A5 B5

export const SFX = {
  tap: {
    haptic: 'light', essential: false, duck: 1,
    fn(e, d, t, o) {
      const p = o.pan ?? 0;
      tone(e, d, t, 1650, { to: 1100, glide: 0.03, peak: 0.11, a: 0.002, tau: 0.018, pan: p });
      return hiss(e, d, t, { from: 3200, q: 1.2, peak: 0.035, a: 0.001, tau: 0.008, pan: p });
    },
  },
  tab: {
    haptic: 'select', essential: false, duck: 0.9,
    fn(e, d, t, o) {
      const i = Number.isInteger(o.index) ? Math.abs(o.index) % PENTA.length : 2;
      const f = PENTA[i];
      tone(e, d, t, f, { type: 'triangle', peak: 0.1, a: 0.003, tau: 0.06, send: 0.12 });
      return tone(e, d, t, f * 2, { peak: 0.03, a: 0.002, tau: 0.03, send: 0.12 });
    },
  },
  sheetOpen: {
    haptic: 'light', essential: false, duck: 0.85,
    fn(e, d, t) {
      hiss(e, d, t, { from: 500, to: 2400, sweep: 0.22, q: 2, peak: 0.07, a: 0.12, tau: 0.06, send: 0.2, pink: true });
      return tone(e, d, t + 0.02, 523.25, { to: 783.99, glide: 0.18, peak: 0.035, a: 0.06, tau: 0.08, send: 0.2 });
    },
  },
  sheetClose: {
    haptic: null, essential: false, duck: 0.9,
    fn(e, d, t) {
      hiss(e, d, t, { from: 2200, to: 600, sweep: 0.16, q: 2, peak: 0.055, a: 0.03, tau: 0.05, send: 0.15, pink: true });
      return tone(e, d, t, 700, { to: 480, glide: 0.12, peak: 0.028, a: 0.02, tau: 0.05, send: 0.15 });
    },
  },
  toggleOn: {
    haptic: 'select', essential: false, duck: 1,
    fn(e, d, t) {
      tone(e, d, t, 880, { type: 'triangle', peak: 0.08, a: 0.002, tau: 0.03 });
      return tone(e, d, t + 0.06, 1318.5, { type: 'triangle', peak: 0.075, a: 0.002, tau: 0.04, send: 0.1 });
    },
  },
  toggleOff: {
    haptic: 'select', essential: false, duck: 1,
    fn(e, d, t) {
      tone(e, d, t, 1174.7, { type: 'triangle', peak: 0.07, a: 0.002, tau: 0.03 });
      return tone(e, d, t + 0.06, 784, { type: 'triangle', peak: 0.07, a: 0.002, tau: 0.04, send: 0.1 });
    },
  },
  // Paid: a warm, rising three-note chime over a soft body
  paid: {
    haptic: 'success', essential: true, duck: 0.5,
    fn(e, d, t) {
      tone(e, d, t, 293.66, { peak: 0.05, a: 0.02, tau: 0.4, send: 0.3 });
      bell(e, d, t, 739.99, { peak: 0.14, tau: 0.45, ratio: 2, index: 1.1, pan: -0.15, send: 0.35 });
      bell(e, d, t + 0.075, 880, { peak: 0.12, tau: 0.5, ratio: 2, index: 1, pan: 0.05, send: 0.35 });
      return bell(e, d, t + 0.15, 1174.7, { peak: 0.1, tau: 0.65, ratio: 2, index: 0.8, pan: 0.2, send: 0.4 });
    },
  },
  // Held: a soft two-tone, falling a fourth, unresolved: "wait for a human"
  held: {
    haptic: 'warning', essential: true, duck: 0.6,
    fn(e, d, t) {
      tone(e, d, t, 659.25, { peak: 0.09, a: 0.012, tau: 0.16, send: 0.25, pan: -0.1 });
      tone(e, d, t, 659.25, { type: 'triangle', peak: 0.04, a: 0.012, tau: 0.12, lp: 2000 });
      tone(e, d, t + 0.17, 493.88, { peak: 0.09, a: 0.014, tau: 0.22, send: 0.3, pan: 0.1 });
      return tone(e, d, t + 0.17, 493.88, { type: 'triangle', peak: 0.04, a: 0.014, tau: 0.16, lp: 2000 });
    },
  },
  // Refused: a low, muted thud and a dark tone. Firm, not an alarm.
  refused: {
    haptic: 'error', essential: true, duck: 0.55,
    fn(e, d, t) {
      tone(e, d, t, 150, { to: 58, glide: 0.14, peak: 0.3, a: 0.003, tau: 0.09 });
      hiss(e, d, t, { type: 'lowpass', from: 420, q: 0.7, peak: 0.07, a: 0.002, tau: 0.03 });
      tone(e, d, t + 0.01, 146.83, { type: 'triangle', peak: 0.06, a: 0.01, tau: 0.18, lp: 650, send: 0.2 });
      return tone(e, d, t + 0.05, 174.61, { type: 'triangle', peak: 0.04, a: 0.012, tau: 0.16, lp: 650, send: 0.2 });
    },
  },
  // STOP armed: a safety catch (two clicks) over a low swell
  stopArm: {
    haptic: 'heavy', essential: true, duck: 0.5,
    fn(e, d, t) {
      hiss(e, d, t, { from: 1800, q: 3, peak: 0.1, a: 0.001, tau: 0.01 });
      hiss(e, d, t + 0.045, { from: 1150, q: 3, peak: 0.07, a: 0.001, tau: 0.012 });
      tone(e, d, t, 55, { peak: 0.2, a: 0.05, tau: 0.25, lp: 300 });
      tone(e, d, t, 82.4, { type: 'triangle', peak: 0.08, a: 0.06, tau: 0.25, lp: 400 });
      return tone(e, d, t + 0.02, 110, { type: 'triangle', peak: 0.05, a: 0.2, tau: 0.28, lp: 900, send: 0.2 });
    },
  },
  // STOP confirmed: a heavy seal. Sub thud, an open fifth low down, a dark metal ping as the lock closes.
  stopConfirm: {
    haptic: 'heavy', essential: true, duck: 0.3,
    fn(e, d, t) {
      tone(e, d, t, 90, { to: 38, glide: 0.3, peak: 0.42, a: 0.004, tau: 0.22 });
      hiss(e, d, t, { type: 'lowpass', from: 260, q: 0.7, peak: 0.14, a: 0.002, tau: 0.06 });
      hiss(e, d, t, { from: 2400, q: 4, peak: 0.06, a: 0.001, tau: 0.012 });
      for (const [f, p] of [[73.42, 0.08], [110, 0.07], [146.83, 0.06]]) tone(e, d, t + 0.01, f, { type: 'triangle', peak: p, a: 0.02, tau: 0.7, lp: 700, send: 0.4 });
      return bell(e, d, t + 0.03, 1318.5, { peak: 0.045, tau: 0.35, ratio: 1.41, index: 2, send: 0.45 });
    },
  },
  // Approve, scripted: the hold-to-confirm rise (o.duration s), then the confirm chime. Live holds use sound.hold().
  approve: {
    haptic: null, essential: true, duck: 0.6,
    fn(e, d, t, o) {
      const dur = Math.min(3, Math.max(0.3, Number(o.duration) || 1.1));
      riseVoice(e, d, t, dur);
      return SFX.approved.fn(e, d, t + dur, o);
    },
  },
  approved: {
    haptic: 'success', essential: true, duck: 0.5,
    fn(e, d, t) {
      tone(e, d, t, 293.66, { peak: 0.045, a: 0.03, tau: 0.45, send: 0.3 });
      bell(e, d, t, 880, { peak: 0.13, tau: 0.55, ratio: 2, index: 0.9, pan: -0.1, send: 0.35 });
      bell(e, d, t + 0.09, 1318.5, { peak: 0.1, tau: 0.7, ratio: 2, index: 0.7, pan: 0.15, send: 0.45 });
      return bell(e, d, t + 0.09, 2637, { peak: 0.018, tau: 0.5, ratio: 3.5, index: 0.4, pan: 0.3, send: 0.5 });
    },
  },
  // Something needs the owner (a new approval request): two glassy bells, rising
  incoming: {
    haptic: 'medium', essential: true, duck: 0.6,
    fn(e, d, t) {
      bell(e, d, t, 587.33, { peak: 0.1, tau: 0.4, ratio: 3, index: 0.6, pan: -0.1, send: 0.4 });
      return bell(e, d, t + 0.14, 880, { peak: 0.1, tau: 0.55, ratio: 3, index: 0.6, pan: 0.1, send: 0.45 });
    },
  },
  error: {
    haptic: 'error', essential: true, duck: 0.7,
    fn(e, d, t) {
      tone(e, d, t, 392, { type: 'triangle', peak: 0.09, a: 0.006, tau: 0.09, lp: 1500, send: 0.15 });
      return tone(e, d, t + 0.13, 311.13, { type: 'triangle', peak: 0.09, a: 0.006, tau: 0.13, lp: 1300, send: 0.2 });
    },
  },
  // Streak / achievement: a quick climb of soft bells with a little air on top
  sparkle: {
    haptic: 'success', essential: false, duck: 0.7,
    fn(e, d, t) {
      const notes = [86, 88, 90, 93, 95, 98, 100].map(midiHz);
      let end = t;
      notes.forEach((f, i) => {
        end = Math.max(end, bell(e, d, t + i * 0.045, f, { peak: 0.05 - i * 0.004, tau: 0.32, ratio: 2, index: 0.5, pan: i % 2 ? 0.35 : -0.35, send: 0.5 }));
      });
      hiss(e, d, t, { type: 'highpass', from: 6000, q: 0.7, peak: 0.012, a: 0.08, tau: 0.12, send: 0.4 });
      return end;
    },
  },
  // Countdown: a very soft tick; urgent (the last seconds) a little lower and fuller
  tick: {
    haptic: null, essential: false, duck: 1,
    fn(e, d, t, o) {
      if (o.urgent) {
        tone(e, d, t, 1760, { peak: 0.06, a: 0.001, tau: 0.012 });
        return tone(e, d, t, 880, { type: 'triangle', peak: 0.03, a: 0.001, tau: 0.02 });
      }
      return tone(e, d, t, 2200, { peak: 0.04, a: 0.001, tau: 0.006 });
    },
  },
};

export const ALIASES = Object.freeze({
  success: 'paid', pending: 'held', pending_approval: 'held', blocked: 'refused', stop: 'stopConfirm',
  achievement: 'sparkle', streak: 'sparkle', countdown: 'tick', select: 'tab', open: 'sheetOpen', close: 'sheetClose',
});

export const SOUND_NAMES = Object.freeze(Object.keys(SFX));

/** A known sound name (aliases resolved) or null. Own properties only (no Object.prototype names). */
export function resolveName(name, opts = {}) {
  if (typeof name !== 'string') return null;
  if (name === 'toggle') return opts.on === false ? 'toggleOff' : 'toggleOn';
  const n = Object.prototype.hasOwnProperty.call(ALIASES, name) ? ALIASES[name] : name;
  return Object.prototype.hasOwnProperty.call(SFX, n) ? n : null;
}

/** The hold-to-confirm voice, scripted over `dur` s (offline renders and play('approve')). */
function riseVoice(e, d, t, dur) {
  const v = holdVoice(e, d, t);
  if (!v) return;
  v.to(1, t, dur);
  v.end(t + dur);
}

/**
 * The live hold voice: a sine with a soft octave, rising 220 → 660 Hz as `p` goes 0 → 1, its filter opening.
 * Returns { to(p, t, glide), end(t), drop(t) } or null when the voice cap is hit.
 */
export function holdVoice(e, d, t) {
  const ac = e.ac;
  if (!e.voice(t, t + 10)) return null;
  const o1 = ac.createOscillator(), o2 = ac.createOscillator();
  o2.type = 'triangle';
  const f = ac.createBiquadFilter(); f.type = 'lowpass'; f.Q.value = 2;
  const g = ac.createGain(), g2 = ac.createGain();
  g2.gain.value = 0.35;
  const at = (p) => 220 * 3 ** p;
  o1.frequency.setValueAtTime(at(0), t); o2.frequency.setValueAtTime(at(0) * 2, t);
  f.frequency.setValueAtTime(500, t);
  g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.05, t + 0.08);
  o1.connect(f); o2.connect(g2); g2.connect(f); f.connect(g);
  e.route(g, d, { send: 0.25 });
  o1.start(t); o2.start(t);
  let stopped = false;
  const stopAt = (t2) => { if (stopped) return; stopped = true; o1.stop(t2); o2.stop(t2); };
  return {
    to(p, t2, glide = 0.04) {
      const q = Math.max(0, Math.min(1, Number(p) || 0));
      if (glide > 0.2) {
        // scripted: one long ramp
        o1.frequency.exponentialRampToValueAtTime(at(q), t2 + glide);
        o2.frequency.exponentialRampToValueAtTime(at(q) * 2, t2 + glide);
        f.frequency.exponentialRampToValueAtTime(500 + 2600 * q, t2 + glide);
        g.gain.linearRampToValueAtTime(0.05 + 0.05 * q, t2 + glide);
        return;
      }
      for (const [param, v] of [[o1.frequency, at(q)], [o2.frequency, at(q) * 2], [f.frequency, 500 + 2600 * q], [g.gain, 0.05 + 0.05 * q]]) {
        param.cancelScheduledValues(t2); param.setTargetAtTime(v, t2, glide);
      }
    },
    /** Completed: a quick fade (the confirm chime takes over). */
    end(t2) { const c = t2 + 0.001; g.gain.cancelScheduledValues(c); g.gain.setTargetAtTime(0, c, 0.03); stopAt(c + 0.3); },
    /** Let go early: the pitch sags and fades. */
    drop(t2) {
      o1.frequency.cancelScheduledValues(t2); o2.frequency.cancelScheduledValues(t2); g.gain.cancelScheduledValues(t2);
      o1.frequency.setTargetAtTime(150, t2, 0.08); o2.frequency.setTargetAtTime(300, t2, 0.08);
      g.gain.setTargetAtTime(0, t2, 0.06);
      stopAt(t2 + 0.5);
    },
  };
}
