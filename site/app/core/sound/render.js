// Renders of the same synth for the owner's preview files and the browser test's level checks. Not loaded by the app.
//
// Each piece (a mood, the effects reel, the in-app mix) is a plan: a length plus a step(t, until) that schedules
// what starts before `until`, the way the app's own scheduler does. Two runners play a plan:
//   offline   OfflineAudioContext, scheduling in chunks via suspend(): faster than real time where the browser renders
//             offline well (short checks in the test, the dev board)
//   realtime  a real AudioContext (after a user gesture) whose output is captured sample for sample from the limiter
//             (ScriptProcessor tap): exactly what the app plays, in real time. Used for the preview files.

import { createEngine, rng, volGain } from './engine.js';
import { SFX, resolveName } from './sfx.js';
import { MOODS, MusicPlayer } from './music.js';
import { DEFAULTS } from './prefs.js';

const AHEAD = 3;

/** The reel: every sound effect in turn. */
export const REEL = [
  ['tap'], ['tap', { pan: 0.2 }], ['tab', { index: 0 }], ['tab', { index: 2 }], ['tab', { index: 4 }],
  ['sheetOpen'], ['sheetClose'], ['toggleOn'], ['toggleOff'],
  ['paid'], ['held'], ['refused'], ['incoming'],
  ['stopArm'], ['stopConfirm'],
  ['approve', { duration: 1.2 }], ['error'], ['sparkle'],
  ['tick'], ['tick'], ['tick'], ['tick', { urgent: true }], ['tick', { urgent: true }],
];
const GAP = { tap: 0.55, tab: 0.6, tick: 1, toggleOn: 0.7, toggleOff: 0.9, approve: 2.6, stopConfirm: 2.2, sparkle: 1.6 };
const reelLength = () => REEL.reduce((s, [name, o = {}]) => s + (GAP[resolveName(name, o)] ?? 1.4), 0);

function bed(eng, mood, seconds, seed, { fadeIn = 4, tail = 3.5 } = {}) {
  const p = new MusicPlayer(eng, MOODS[mood], { rand: rng(seed) });
  let started = false;
  const stopAt = seconds - tail;
  return {
    p,
    step(t, until) {
      if (!started) { started = true; p.start(t, { fadeIn }); }
      if (p.stopped) return;
      p.scheduleUntil(Math.min(until, stopAt));
      if (until >= stopAt) p.stop(stopAt, tail * 0.7);
    },
  };
}

function reel(eng, dest, start) {
  const cues = [];
  let t = start;
  for (const [name, opts = {}] of REEL) {
    const n = resolveName(name, opts);
    cues.push({ at: Math.round(t * 100) / 100, name: n, opts });
    t += GAP[n] ?? 1.4;
  }
  let i = 0;
  return {
    cues,
    step(_t, until) {
      for (; i < cues.length && cues[i].at < until; i++) {
        const { at, name, opts } = cues[i];
        SFX[name].fn(eng, dest, at, opts);
        if (SFX[name].duck < 1) eng.duckFor(at, { depth: SFX[name].duck, hold: SFX[name].essential ? 0.25 : 0.1 });
      }
    },
  };
}

/** Plans. Times inside a plan are relative to its start (`t0`, added by the runner). */
export const PLANS = {
  /** One mood, at slider `volume` (1 = the loudest the app plays it). */
  mood: ({ mood = 'night', seconds = 45, seed = 7, volume = 1 } = {}) => ({
    seconds,
    setup(eng, t0) {
      eng.musicBus.gain.value = volGain(volume);
      const b = bed(eng, mood, seconds + t0, seed);
      return { step: (t, u) => b.step(t, u), info: () => ({ scheduled: { ...b.p.scheduled } }) };
    },
  }),
  /** Every sound effect in turn, at slider `volume`. */
  reel: ({ seed = 7, volume = 1 } = {}) => ({
    seconds: 0.4 + reelLength() + 1.5,
    setup(eng, t0) {
      eng.sfxBus.gain.value = volGain(volume);
      const r = reel(eng, eng.sfxBus, t0 + 0.4);
      return { step: (t, u) => r.step(t, u), info: () => ({ cues: r.cues.map((c) => ({ ...c, at: Math.round((c.at - t0) * 100) / 100 })) }) };
    },
  }),
  /** The real balance: a mood at the default music volume, the reel over it at the default effects volume. */
  mix: ({ mood = 'night', seed = 11, sfxVolume = DEFAULTS.sfxVolume, musicVolume = DEFAULTS.musicVolume } = {}) => {
    const lead = 8, seconds = lead + reelLength() + 6;
    return {
      seconds,
      setup(eng, t0) {
        eng.sfxBus.gain.value = volGain(sfxVolume);
        eng.musicBus.gain.value = volGain(musicVolume);
        const b = bed(eng, mood, seconds + t0, seed, { fadeIn: 3 });
        const r = reel(eng, eng.sfxBus, t0 + lead);
        return { step: (t, u) => { b.step(t, u); r.step(t, u); }, info: () => ({ cues: r.cues.map((c) => ({ ...c, at: Math.round((c.at - t0) * 100) / 100 })) }) };
      },
    };
  },
};

/** Offline runner. Returns { buffer, ...info }. */
export async function renderOffline(plan, { OfflineAudioContext: OAC, sampleRate = 44100, seed = 7 } = {}) {
  const C = OAC || globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!C) throw new Error('no OfflineAudioContext');
  const ac = new C({ numberOfChannels: 2, length: Math.ceil(plan.seconds * sampleRate), sampleRate });
  const eng = createEngine(ac, { seed });
  const run = plan.setup(eng, 0);
  const STEP = 2;
  const at = (t) => {
    try { run.step(t, t + AHEAD); } finally {
      const next = t + STEP;
      if (next < plan.seconds - 0.05) ac.suspend(next).then(() => { at(next); ac.resume(); });
    }
  };
  at(0);
  const buffer = await ac.startRendering();
  return { buffer, ...run.info() };
}

/**
 * Realtime runner: plays the plan through a real AudioContext and captures the limiter's output. Needs a user gesture
 * first (the page's). Returns { buffer } with an AudioBuffer-shaped object, plus the plan's info.
 */
export async function renderRealtime(plan, { AudioContext: AC, seed = 7 } = {}) {
  const C = AC || globalThis.AudioContext || globalThis.webkitAudioContext;
  const ac = new C({ latencyHint: 'playback' });
  await ac.resume();
  const eng = createEngine(ac, { seed });
  const frames = Math.ceil(plan.seconds * ac.sampleRate);
  const L = new Float32Array(frames), R = new Float32Array(frames);
  let n = 0, startFrame = -1;
  const t0 = ac.currentTime + 0.3;
  const tap = ac.createScriptProcessor(4096, 2, 2);
  const sink = ac.createGain(); sink.gain.value = 0;
  eng.limiter.connect(tap); tap.connect(sink); sink.connect(ac.destination);
  const done = new Promise((resolve) => {
    tap.onaudioprocess = (e) => {
      const t = e.playbackTime;
      if (t + e.inputBuffer.duration <= t0 || n >= frames) { if (n >= frames) resolve(); return; }
      const a = e.inputBuffer.getChannelData(0), b = e.inputBuffer.getChannelData(1);
      let i = 0;
      if (startFrame < 0) { startFrame = 0; i = Math.max(0, Math.round((t0 - t) * ac.sampleRate)); }
      for (; i < a.length && n < frames; i++, n++) { L[n] = a[i]; R[n] = b[i]; }
      if (n >= frames) resolve();
    };
  });
  const run = plan.setup(eng, t0);
  run.step(t0, t0 + AHEAD);
  const timer = setInterval(() => run.step(ac.currentTime, ac.currentTime + AHEAD), 400);
  await done;
  clearInterval(timer);
  tap.onaudioprocess = null;
  try { await ac.close(); } catch { /* fine */ }
  const ch = [L, R];
  const buffer = { numberOfChannels: 2, sampleRate: ac.sampleRate, length: frames, duration: frames / ac.sampleRate, getChannelData: (c) => ch[c] };
  return { buffer, ...run.info() };
}

export const renderMood = (o = {}) => renderOffline(PLANS.mood(o), o);
export const renderReel = (o = {}) => renderOffline(PLANS.reel(o), o);
export const renderMix = (o = {}) => renderOffline(PLANS.mix(o), o);

/** Peak / RMS (dBFS), NaN count and clipped samples of an AudioBuffer, plus RMS per 5 s window (to spot gaps). */
export function stats(buffer, windowS = 5) {
  let peak = 0, sum = 0, n = 0, nan = 0, clip = 0;
  const win = Math.floor(buffer.sampleRate * windowS);
  const windows = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const d = buffer.getChannelData(ch);
    for (let i = 0; i < d.length; i++) {
      const x = d[i];
      if (!Number.isFinite(x)) { nan++; continue; }
      const a = Math.abs(x);
      if (a > peak) peak = a;
      if (a >= 0.999) clip++;
      sum += x * x; n++;
      const w = Math.floor(i / win);
      windows[w] = (windows[w] || 0) + x * x;
    }
  }
  // -200 stands for silence (JSON has no -Infinity)
  const db = (v) => (v > 0 ? Math.round(20 * Math.log10(v) * 10) / 10 : -200);
  const perWin = win * buffer.numberOfChannels;
  return { peak, peakDb: db(peak), rmsDb: db(Math.sqrt(sum / Math.max(1, n))), nan, clip, windowsDb: windows.map((s) => db(Math.sqrt(s / perWin))) };
}

/** 16-bit PCM WAV (TPDF dither) of an AudioBuffer. */
export function encodeWav(buffer) {
  const ch = buffer.numberOfChannels, len = buffer.length, sr = buffer.sampleRate;
  const out = new DataView(new ArrayBuffer(44 + len * ch * 2));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) out.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); out.setUint32(4, 36 + len * ch * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, ch, true);
  out.setUint32(24, sr, true); out.setUint32(28, sr * ch * 2, true); out.setUint16(32, ch * 2, true); out.setUint16(34, 16, true);
  str(36, 'data'); out.setUint32(40, len * ch * 2, true);
  const data = []; for (let c = 0; c < ch; c++) data.push(buffer.getChannelData(c));
  const r = rng(99);
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < ch; c++) {
      const x = Number.isFinite(data[c][i]) ? data[c][i] : 0;
      const v = Math.max(-1, Math.min(1, x + (r() - r()) / 32768));
      out.setInt16(o, Math.round(v * 32767), true); o += 2;
    }
  }
  return new Uint8Array(out.buffer);
}
