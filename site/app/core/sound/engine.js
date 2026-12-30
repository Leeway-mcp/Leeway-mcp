// Leeway Mini App sound: the shared audio graph and the synthesis helpers every sound is built from.
// Everything is synthesized with the Web Audio API: no audio file is fetched, from any host. The reverb's impulse
// response and the noise are computed here from a seeded generator, so a render is the same every time.
//
//   sources ─┬─> sfxBus ──────────────┐
//            ├─> musicBus ─> duck ────┼─> master ─> limiter ─> destination
//            └─> verbIn ─> convolver ─┘ (verbOut)
//
// Works with an AudioContext, an OfflineAudioContext (preview renders) and the fake one in core/test/sound.fake-audio.mjs.
// Times are always explicit (`t`), never "now", so the same code schedules live and offline.

export const MIN_GAIN = 0.0001;
export const TAIL = 6; // a voice lives attack + TAIL time constants

/** mulberry32: a small seeded generator, so previews and tests are reproducible. Returns floats in [0, 1). */
export function rng(seed = 0x1ee3a7) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const midiHz = (m) => 440 * 2 ** ((m - 69) / 12);
/** Slider value 0..1 to a gain: a squared curve, close to how loud it sounds. */
export const volGain = (v) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? Math.min(1, x) ** 2 : 0; };

function impulse(ac, seconds, rand) {
  const sr = ac.sampleRate, len = Math.max(1, Math.floor(sr * seconds));
  const buf = ac.createBuffer(2, len, sr);
  const pre = Math.floor(sr * 0.012);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = pre; i < len; i++) {
      const x = (i - pre) / (len - pre);
      // 60 dB down at the end; the tail darkens as it goes (a one-pole lowpass that closes over time)
      const amp = Math.exp(-6.9 * x) * (1 - x) ** 0.5;
      const k = 0.55 - 0.45 * x;
      lp += k * ((rand() * 2 - 1) - lp);
      d[i] = lp * amp * 0.6;
    }
  }
  return buf;
}

function noise(ac, seconds, rand, pink = false) {
  const sr = ac.sampleRate, len = Math.max(1, Math.floor(sr * seconds));
  const buf = ac.createBuffer(1, len, sr);
  const d = buf.getChannelData(0);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < len; i++) {
    const w = rand() * 2 - 1;
    if (!pink) { d[i] = w; continue; }
    // Paul Kellet's pink filter
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  // a seamless loop: cross-fade the last 50 ms into the start
  const xf = Math.min(Math.floor(sr * 0.05), Math.floor(len / 4));
  for (let i = 0; i < xf; i++) { const k = i / xf; d[i] = d[i] * k + d[len - xf + i] * (1 - k); }
  return buf;
}

// a soft, warm pad timbre (few harmonics, falling fast) and a hollow, glassy one (odd harmonics)
const WAVES = {
  soft: [0, 1, 0.42, 0.2, 0.11, 0.06, 0.035, 0.02, 0.012],
  glass: [0, 1, 0.08, 0.3, 0.04, 0.14, 0.02, 0.07, 0.01, 0.035],
  hollow: [0, 1, 0, 0.22, 0, 0.09, 0, 0.04],
};

/**
 * Builds the graph on `ac`. Returns the engine every sound and the music player use.
 * Options: seed (noise and impulse), reverbSeconds.
 */
export function createEngine(ac, { seed = 0x5eed, reverbSeconds = 2.2 } = {}) {
  const rand = rng(seed);
  const master = ac.createGain();
  master.gain.value = 1;
  const limiter = ac.createDynamicsCompressor();
  limiter.threshold.value = -9; limiter.knee.value = 6; limiter.ratio.value = 8; limiter.attack.value = 0.003; limiter.release.value = 0.2;
  master.connect(limiter); limiter.connect(ac.destination);

  const sfxBus = ac.createGain(); sfxBus.connect(master);
  const musicBus = ac.createGain(); const duck = ac.createGain();
  musicBus.connect(duck); duck.connect(master);
  const verbIn = ac.createGain();
  const verb = ac.createConvolver();
  verb.normalize = true;
  verb.buffer = impulse(ac, reverbSeconds, rand);
  const verbOut = ac.createGain(); verbOut.gain.value = 0.55;
  verbIn.connect(verb); verb.connect(verbOut); verbOut.connect(master);

  const buffers = {};
  const waves = {};
  const hasPanner = typeof ac.createStereoPanner === 'function';
  const live = []; // end times of the voices still sounding (a cap on how many run at once)

  const eng = {
    ac, master, limiter, sfxBus, musicBus, duck, verbIn, verbOut, rand,
    get now() { return ac.currentTime; },
    noise() { return (buffers.white ??= noise(ac, 2, rand)); },
    pink() { return (buffers.pink ??= noise(ac, 6, rand, true)); },
    wave(name) {
      if (waves[name]) return waves[name];
      const h = WAVES[name] || WAVES.soft;
      const real = new Float32Array(h.length), imag = new Float32Array(h.length);
      for (let i = 1; i < h.length; i++) imag[i] = h[i];
      return (waves[name] = ac.createPeriodicWave(real, imag, { disableNormalization: false }));
    },
    /** A panner to `dest` (pan -1..1), or `dest` itself when the browser has no StereoPannerNode or pan is 0. */
    pan(dest, p = 0) {
      if (!hasPanner || !p) return dest;
      const n = ac.createStereoPanner(); n.pan.value = Math.max(-1, Math.min(1, p)); n.connect(dest); return n;
    },
    /** Route `node` to `dest` (through a panner) plus a reverb send. */
    route(node, dest, { pan = 0, send = 0 } = {}) {
      node.connect(eng.pan(dest, pan));
      if (send > 0) { const s = ac.createGain(); s.gain.value = send; node.connect(s); s.connect(verbIn); }
    },
    /** Counts a voice until `end`; false when too many already sound at `t` (the caller then skips it). */
    voice(t, end, max = 24) {
      for (let i = live.length - 1; i >= 0; i--) if (live[i] <= t) live.splice(i, 1);
      if (live.length >= max) return false;
      live.push(end);
      return true;
    },
    get voices() { return live.length; },
    /** Dips the music under a sound effect: down to `depth` fast, back up gently. */
    duckFor(t, { depth = 0.6, hold = 0.12, release = 0.7 } = {}) {
      const g = duck.gain;
      g.cancelScheduledValues(t);
      g.setTargetAtTime(depth, t, 0.012);
      g.setTargetAtTime(1, t + hold, release / 3);
    },
    /** Glides a gain to `v` (setTargetAtTime, never a jump, so no click). */
    glide(param, v, t, tau = 0.08) { param.cancelScheduledValues(t); param.setTargetAtTime(v, t, Math.max(0.001, tau)); },
  };
  return eng;
}

/* ── building blocks ──────────────────────────────────────────────────────────────────────────────────────────── */

const nyq = (ac, f) => Math.max(1, Math.min(f, ac.sampleRate * 0.45));

/** Percussive envelope on gain `g`: 0 → peak in `a` s, then an exponential fall with time constant `tau`. Returns the end time
 * (6 time constants: -52 dB, under everything else by then). */
export function perc(g, t, peak, a, tau) {
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(peak, t + a);
  g.gain.setTargetAtTime(0, t + a, tau);
  return t + a + tau * TAIL;
}

/** A plain oscillator voice: type 'sine' | 'triangle' | … or a PeriodicWave name from the engine. */
export function tone(eng, dest, t, f, { type = 'sine', peak = 0.1, a = 0.004, tau = 0.1, to = null, glide = 0.05, detune = 0, pan = 0, send = 0, lp = 0, q = 0.7 } = {}) {
  const ac = eng.ac;
  const end = t + a + tau * TAIL;
  if (!eng.voice(t, end)) return end;
  const o = ac.createOscillator();
  if (type === 'sine' || type === 'triangle' || type === 'square' || type === 'sawtooth') o.type = type; else o.setPeriodicWave(eng.wave(type));
  o.frequency.setValueAtTime(nyq(ac, f), t);
  if (to) o.frequency.exponentialRampToValueAtTime(nyq(ac, to), t + glide);
  if (detune) o.detune.setValueAtTime(detune, t);
  const g = ac.createGain();
  perc(g, t, peak, a, tau);
  let src = o;
  if (lp) { const f2 = ac.createBiquadFilter(); f2.type = 'lowpass'; f2.frequency.setValueAtTime(nyq(ac, lp), t); f2.Q.value = q; o.connect(f2); src = f2; }
  src.connect(g);
  eng.route(g, dest, { pan, send });
  o.start(t); o.stop(end);
  return end;
}

/** A two-operator FM bell (ratio 2 warm, ~3.5 glassy). */
export function bell(eng, dest, t, f, { peak = 0.1, tau = 0.6, ratio = 2, index = 1.2, indexTau = 0.15, pan = 0, send = 0.3, a = 0.004 } = {}) {
  const ac = eng.ac;
  const end = t + a + tau * TAIL;
  if (!eng.voice(t, end)) return end;
  const car = ac.createOscillator();
  car.frequency.setValueAtTime(nyq(ac, f), t);
  const mod = ac.createOscillator();
  mod.frequency.setValueAtTime(nyq(ac, f * ratio), t);
  const mg = ac.createGain();
  mg.gain.setValueAtTime(f * index, t);
  mg.gain.setTargetAtTime(0, t, indexTau);
  mod.connect(mg); mg.connect(car.frequency);
  const g = ac.createGain();
  perc(g, t, peak, a, tau);
  car.connect(g);
  eng.route(g, dest, { pan, send });
  car.start(t); mod.start(t); car.stop(end); mod.stop(end);
  return end;
}

/** Filtered noise: a burst, or a sweep (from → to Hz) through a bandpass/lowpass/highpass. */
export function hiss(eng, dest, t, { type = 'bandpass', from = 1000, to = null, sweep = 0.2, q = 1, peak = 0.05, a = 0.003, tau = 0.03, pan = 0, send = 0, pink = false } = {}) {
  const ac = eng.ac;
  const end = t + a + tau * TAIL;
  if (!eng.voice(t, end)) return end;
  const s = ac.createBufferSource();
  s.buffer = pink ? eng.pink() : eng.noise();
  const f = ac.createBiquadFilter();
  f.type = type; f.Q.value = q;
  f.frequency.setValueAtTime(nyq(ac, from), t);
  if (to) f.frequency.exponentialRampToValueAtTime(nyq(ac, to), t + sweep);
  const g = ac.createGain();
  perc(g, t, peak, a, tau);
  s.connect(f); f.connect(g);
  eng.route(g, dest, { pan, send });
  // a random start inside the buffer, so two bursts are never the same
  const off = eng.rand() * Math.max(0, s.buffer.duration - (end - t) - 0.01);
  s.start(t, Math.max(0, off)); s.stop(end);
  return end;
}
