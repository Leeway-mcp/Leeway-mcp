// Leeway Mini App music: a generative ambient bed. Nothing loops: chords walk a weighted graph, each lasting two or
// three bars, voicings vary, a sparse bell line wanders the scale, and the filter and the air drift on slow LFOs with
// unrelated rates. Calm confidence, not a tune: it should sit under the app for minutes without being noticed.
//
// The player schedules a few seconds ahead (scheduleUntil). Live, the controller calls it on a timer; an offline render
// calls it once for the whole length. Per chord: 10 oscillators and 2 gains; the rest is shared per mood.

import { midiHz, bell, tone, hiss } from './engine.js';

// Chords: semitones above the mood's root. next: [index, weight] pairs.
export const MOODS = Object.freeze({
  night: Object.freeze({
    id: 'night', title: 'Night shift', sub: 'Warm pads, slow and soft',
    root: 50, bpm: 54, bars: [2, 3],
    chords: [
      { n: [0, 7, 14, 16, 23], next: [[1, 3], [2, 3], [4, 2]] },    // Dmaj9
      { n: [-3, 4, 7, 12, 14], next: [[2, 3], [3, 2], [0, 1]] },    // Bm11
      { n: [-7, 0, 4, 7, 11], next: [[0, 3], [4, 2], [3, 1]] },     // Gmaj7#11
      { n: [2, 9, 12, 16, 19], next: [[4, 3], [2, 2]] },            // Em9
      { n: [-5, 2, 9, 11, 14], next: [[0, 4], [1, 2]] },            // A6/9sus
    ],
    scale: [0, 2, 4, 7, 9], melody: { base: 74, span: [0, 9], prob: 0.16, ratio: 2, index: 0.9, tau: 1.1, level: 0.05, send: 0.6 },
    pad: { wave: 'soft', level: 0.05, attack: 3.6, release: 5.5, detune: 7, cutoff: 950, lfo: 420, lfoRate: 0.031, q: 0.6 },
    bass: { level: 0.06 },
    pulse: null, // no heartbeat: a steady low thump every other beat read as a notification ("tu-dum") to owners
    air: { level: 0.014, lo: 500, hi: 1700, rate: 0.021, q: 0.8 },
    drone: null, echo: null,
  }),
  glass: Object.freeze({
    id: 'glass', title: 'Glass', sub: 'Bright, airy, crystalline',
    root: 52, bpm: 66, bars: [2, 3],
    chords: [
      { n: [0, 7, 14, 16, 23], next: [[1, 3], [2, 2], [3, 2]] },    // Emaj9
      { n: [-3, 4, 7, 12, 14], next: [[2, 3], [3, 2]] },            // C#m11
      { n: [-7, 0, 4, 7, 11], next: [[3, 3], [0, 2]] },             // Amaj7#11
      { n: [-5, 2, 9, 12, 16], next: [[0, 3], [1, 2], [2, 1]] },    // B6sus
    ],
    scale: [0, 2, 4, 7, 9], melody: { base: 88, span: [0, 12], prob: 0.26, ratio: 3.5, index: 0.55, tau: 1.5, level: 0.032, send: 0.7 },
    pad: { wave: 'glass', level: 0.038, attack: 3, release: 5, detune: 9, cutoff: 1700, lfo: 700, lfoRate: 0.043, q: 0.8 },
    bass: { level: 0.035 },
    pulse: null,
    air: { level: 0.008, lo: 2600, hi: 6200, rate: 0.017, q: 0.9 },
    drone: null,
    echo: { time: 0.75 * (60 / 66), feedback: 0.36, cutoff: 3200, send: 0.45 },
  }),
  deep: Object.freeze({
    id: 'deep', title: 'Deep', sub: 'Low drone, slow tide',
    root: 42, bpm: 46, bars: [2, 3],
    chords: [
      { n: [12, 19, 26, 27, 34], next: [[1, 3], [2, 2], [3, 1]] },  // F#m9
      { n: [8, 15, 19, 24, 31], next: [[2, 2], [0, 3]] },           // Dmaj7(9)
      { n: [10, 17, 24, 26, 31], next: [[0, 3], [3, 2]] },          // E6/9
      { n: [15, 22, 27, 29, 34], next: [[0, 2], [1, 3]] },          // A add9
    ],
    scale: [0, 3, 5, 7, 10], melody: { base: 66, span: [0, 10], prob: 0.07, ratio: 1.5, index: 0.7, tau: 2, level: 0.05, send: 0.75 },
    pad: { wave: 'hollow', level: 0.038, attack: 5, release: 7.5, detune: 6, cutoff: 620, lfo: 320, lfoRate: 0.023, q: 0.9 },
    bass: null,
    pulse: null,
    air: { level: 0.022, lo: 220, hi: 900, rate: 0.013, q: 0.7, swell: 0.07 },
    drone: { level: 0.032, cutoff: 420 },
    echo: null,
  }),
});
export const MOOD_IDS = Object.freeze(Object.keys(MOODS));
export const isMood = (id) => typeof id === 'string' && Object.prototype.hasOwnProperty.call(MOODS, id);

function pick(rand, pairs) {
  const total = pairs.reduce((s, [, w]) => s + w, 0);
  let r = rand() * total;
  for (const [i, w] of pairs) { r -= w; if (r <= 0) return i; }
  return pairs[pairs.length - 1][0];
}

/**
 * One mood playing into `dest` (the engine's music bus). start(t), scheduleUntil(t), stop(t, fade).
 * `rand`: a seeded generator (engine.rng) so offline previews repeat; live play passes a fresh seed.
 */
export class MusicPlayer {
  constructor(eng, mood, { rand = eng.rand, dest = eng.musicBus } = {}) {
    this.e = eng; this.m = typeof mood === 'string' ? MOODS[mood] : mood; this.rand = rand;
    if (!this.m) throw new TypeError('unknown mood');
    this.dest = dest;
    this.beat = 60 / this.m.bpm;
    this.persist = []; // oscillators and sources that run as long as the mood does
    this.started = false; this.stopped = false;
    this.chord = 0; this.deg = 2; this.beatN = 0;
    this.nextChordAt = 0; this.nextBeatAt = 0; this.stopAt = Infinity;
    this.scheduled = { chords: 0, notes: 0, pulses: 0 };
  }

  start(t, { fadeIn = 5 } = {}) {
    if (this.started) return;
    this.started = true;
    const { ac } = this.e, m = this.m;
    this.out = ac.createGain();
    this.out.gain.setValueAtTime(0, t);
    this.out.gain.setTargetAtTime(1, t, Math.max(0.05, fadeIn / 3));
    this.out.connect(this.dest);
    this.send = ac.createGain(); this.send.gain.value = 0.5; this.send.connect(this.e.verbIn);

    // pads: two panned sides into a dark and a bright lowpass, cross-faded by a slow LFO. (An LFO on a filter's
    // frequency would make the browser recompute its coefficients every sample; a cross-fade of two fixed filters
    // drifts the same way for a fraction of the CPU.)
    this.padF = ac.createGain();
    this.padL = this.e.pan(this.padF, -0.45); this.padR = this.e.pan(this.padF, 0.45);
    this.blend(this.padF, 'lowpass', m.pad.cutoff - m.pad.lfo * 0.7, m.pad.cutoff + m.pad.lfo, m.pad.q, m.pad.lfoRate, t, [this.out, this.send]);

    // the melody bus (with the glass echo)
    this.mel = ac.createGain(); this.mel.connect(this.out);
    if (m.echo) {
      const dl = ac.createDelay(2); dl.delayTime.value = m.echo.time;
      const fb = ac.createGain(); fb.gain.value = m.echo.feedback;
      const lp = ac.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = m.echo.cutoff;
      const snd = ac.createGain(); snd.gain.value = m.echo.send;
      this.mel.connect(snd); snd.connect(dl); dl.connect(lp); lp.connect(fb); fb.connect(dl); lp.connect(this.out);
    }

    // air: looped pink noise through a wandering bandpass
    if (m.air) {
      const src = ac.createBufferSource(); src.buffer = this.e.pink(); src.loop = true;
      const g = ac.createGain(); g.gain.value = m.air.level;
      g.connect(this.out); g.connect(this.send);
      this.blend(src, 'bandpass', m.air.lo, m.air.hi, m.air.q, m.air.rate, t, [g]);
      if (m.air.swell) this.lfo(m.air.rate * 0.61, m.air.level * 0.8, g.gain, t);
      src.start(t, this.rand() * 4); this.persist.push(src);
    }

    // drone: root and fifth, slow beating, under a dark filter
    if (m.drone) {
      const lp = ac.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = m.drone.cutoff; lp.Q.value = 0.5;
      const g = ac.createGain(); g.gain.value = m.drone.level;
      lp.connect(g); g.connect(this.out); g.connect(this.send);
      for (const [semi, det] of [[0, -4], [0, 4], [7, 2], [12, -3]]) {
        const o = ac.createOscillator(); o.setPeriodicWave(this.e.wave('soft'));
        o.frequency.value = midiHz(m.root + semi); o.detune.value = det;
        o.connect(lp); o.start(t); this.persist.push(o);
      }
      this.lfo(0.019, m.drone.level * 0.45, g.gain, t);
    }

    this.nextChordAt = t + 0.05;
    this.nextBeatAt = t + this.beat * 2; // the first bell or pulse waits a little
    this.chord = Math.floor(this.rand() * m.chords.length);
  }

  /** `src` through two fixed filters (`lo` and `hi` Hz), their mix swept by a slow LFO (0 = all lo, 1 = all hi). */
  blend(src, type, lo, hi, q, rate, t, outs) {
    const { ac } = this.e;
    const mk = (f) => { const b = ac.createBiquadFilter(); b.type = type; b.frequency.value = Math.max(40, f); b.Q.value = q; src.connect(b); return b; };
    const fl = mk(lo), fh = mk(hi);
    const gl = ac.createGain(), gh = ac.createGain();
    gl.gain.value = 0.5; gh.gain.value = 0.5;
    fl.connect(gl); fh.connect(gh);
    for (const o of outs) { gl.connect(o); gh.connect(o); }
    // one LFO, opposite signs: gl = 0.5 - x, gh = 0.5 + x
    const o = ac.createOscillator(); o.frequency.value = rate * (0.85 + this.rand() * 0.3);
    const up = ac.createGain(), down = ac.createGain();
    up.gain.value = 0.45; down.gain.value = -0.45;
    o.connect(up); o.connect(down); up.connect(gh.gain); down.connect(gl.gain);
    o.start(t + this.rand() * 0.5); this.persist.push(o);
  }

  /** A sine LFO of `rate` Hz and `depth` on `param`, with a random phase (a random start delay). */
  lfo(rate, depth, param, t) {
    const { ac } = this.e;
    const o = ac.createOscillator(); o.frequency.value = rate * (0.85 + this.rand() * 0.3);
    const g = ac.createGain(); g.gain.value = depth;
    o.connect(g); g.connect(param);
    o.start(t + this.rand() * 0.5); this.persist.push(o);
  }

  /** Schedules everything that starts before `until` (s, context time). Catches up after a stall without a burst. */
  scheduleUntil(until) {
    if (!this.started || this.stopped) return;
    const now = this.e.now;
    const end = Math.min(until, this.stopAt);
    if (this.nextChordAt < now - 0.25) this.nextChordAt = now + 0.05;
    if (this.nextBeatAt < now - 0.25) this.nextBeatAt = now + 0.05;
    while (this.nextChordAt < end) this.playChord(this.nextChordAt);
    while (this.nextBeatAt < end) { this.playBeat(this.nextBeatAt); this.nextBeatAt += this.beat; this.beatN++; }
  }

  playChord(t) {
    const { ac } = this.e, m = this.m, r = this.rand;
    const bars = m.bars[Math.floor(r() * m.bars.length)];
    const dur = bars * 4 * this.beat;
    const c = m.chords[this.chord];
    const A = m.pad.attack * (0.85 + r() * 0.3), R = m.pad.release;
    const end = t + dur + R * 1.6;
    // voicing: sometimes drop the 2nd note, sometimes lift the top one an octave (softly)
    let notes = c.n.slice();
    if (r() < 0.3) notes.splice(1, 1);
    if (r() < 0.25) notes[notes.length - 1] += 12;
    const level = m.pad.level * (0.85 + r() * 0.25) / Math.sqrt(notes.length / 4);
    const gl = ac.createGain(), gr = ac.createGain();
    for (const g of [gl, gr]) {
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(level, t + A);
      g.gain.setValueAtTime(level, t + dur);
      g.gain.setTargetAtTime(0, t + dur, R / 4);
    }
    gl.connect(this.padL); gr.connect(this.padR);
    for (const n of notes) {
      const f = midiHz(m.root + n);
      for (const [g, det] of [[gl, -m.pad.detune], [gr, m.pad.detune]]) {
        const o = ac.createOscillator(); o.setPeriodicWave(this.e.wave(m.pad.wave));
        o.frequency.value = f; o.detune.value = det + (r() * 4 - 2);
        o.connect(g); o.start(t); o.stop(end);
      }
    }
    if (m.bass) tone(this.e, this.out, t, midiHz(m.root + c.n[0] - 12), { peak: m.bass.level, a: A * 0.8, tau: (dur + R * 0.5) / 4 });
    this.scheduled.chords++;
    this.cur = c;
    // a new chord points the melody at one of its tones
    this.target = (m.root + c.n[2 + Math.floor(r() * 3)]) % 12;
    this.chord = pick(r, c.next);
    this.nextChordAt = t + dur;
  }

  playBeat(t) {
    const m = this.m, r = this.rand;
    if (m.pulse && this.beatN % m.pulse.every === 0 && r() < m.pulse.prob) {
      const f = midiHz(m.root - 12 + ((this.cur ?? m.chords[this.chord]).n[0] % 12));
      tone(this.e, this.out, t, f, { peak: m.pulse.level, a: 0.05, tau: 0.22, lp: 500 });
      tone(this.e, this.out, t, f * 2, { type: 'triangle', peak: m.pulse.level * 0.35, a: 0.04, tau: 0.16, lp: 700 });
      this.scheduled.pulses++;
    }
    const mel = m.melody;
    if (r() < mel.prob) {
      // a gentle random walk on the scale, leaning towards the chord's colour tone
      const steps = mel.span[1] - mel.span[0] + 1;
      const degrees = [];
      for (let o = 0; o < 3; o++) for (const s of m.scale) { const v = s + o * 12; if (v >= mel.span[0] && v <= mel.span[0] + steps + 12) degrees.push(v); }
      const step = [-2, -1, -1, 1, 1, 2][Math.floor(r() * 6)];
      this.deg = Math.max(0, Math.min(degrees.length - 1, this.deg + step));
      if (this.target != null && r() < 0.35) {
        const near = degrees.findIndex((d) => (mel.base + d) % 12 === this.target);
        if (near >= 0) this.deg = near;
      }
      const midi = mel.base + degrees[this.deg];
      const jitter = r() * 0.03;
      const vel = 0.55 + r() * 0.45;
      bell(this.e, this.mel, t + jitter, midiHz(midi), { peak: mel.level * vel, tau: mel.tau * (0.8 + r() * 0.4), ratio: mel.ratio, index: mel.index, pan: r() * 1.2 - 0.6, send: mel.send, a: 0.006 });
      if (r() < 0.12) bell(this.e, this.mel, t + jitter + this.beat / 2, midiHz(midi + (r() < 0.5 ? 7 : 12)), { peak: mel.level * vel * 0.5, tau: mel.tau, ratio: mel.ratio, index: mel.index * 0.7, pan: r() - 0.5, send: mel.send });
      this.scheduled.notes++;
    }
    if (m.id === 'deep' && this.beatN % 8 === 4 && r() < 0.5) {
      // the tide: a slow swell of dark air every couple of bars
      hiss(this.e, this.out, t, { type: 'lowpass', from: 300, to: 700, sweep: this.beat * 3, q: 0.6, peak: 0.018, a: this.beat * 2, tau: this.beat, pink: true, send: 0.5 });
    }
  }

  /** Fades out over `fade` s from `t`, then stops the long-running nodes. */
  stop(t, fade = 2.5) {
    if (!this.started || this.stopped) return;
    this.stopped = true;
    this.stopAt = t;
    this.out.gain.cancelScheduledValues(t);
    this.out.gain.setTargetAtTime(0, t, Math.max(0.02, fade / 4));
    const end = t + fade * 1.6 + 0.05;
    for (const n of this.persist) { try { n.stop(end); } catch { /* already stopped */ } }
    this.endsAt = end;
  }

  /** Disconnects the mood's bus (live, after the fade): any note still scheduled then plays into nothing. */
  detach() { try { this.out?.disconnect(); this.send?.disconnect(); } catch { /* fine */ } }
}
