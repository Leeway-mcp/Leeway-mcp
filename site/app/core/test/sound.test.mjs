// Sound module: synth graph, music scheduler and the controller's rules, against a fake Web Audio API (no browser).
// Run: node site/app/core/test/sound.test.mjs
import { FakeAudioContext, fakeWindow, fakeTimers, flush } from './sound.fake-audio.mjs';
import { createEngine, rng } from '../sound/engine.js';
import { SFX, SOUND_NAMES, resolveName, holdVoice } from '../sound/sfx.js';
import { MOODS, MOOD_IDS, MusicPlayer } from '../sound/music.js';
import { createSound, silentSound, MOOD_LIST } from '../sound/index.js';
import { sanitize, createPrefs, telegramStore, PREFS_KEY, DEFAULTS } from '../sound/prefs.js';
import { PLANS, renderOffline, REEL, stats, encodeWav } from '../sound/render.js';

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const tryRun = (fn) => { try { fn(); return null; } catch (e) { return e; } };

// every source must be started, stopped after it starts (or be a known long-runner), and reach the speakers
function audit(ac, { allowRunning = 0 } = {}) {
  const reaches = ac.reachable();
  const bad = [];
  let running = 0;
  for (const s of ac.sources) {
    if (s.started == null) bad.push(`${s.kind}#${s.id} never started`);
    else if (s.stopped == null) running++;
    else if (s.stopped < s.started) bad.push(`${s.kind}#${s.id} stops before it starts`);
    if (!reaches(s)) bad.push(`${s.kind}#${s.id} does not reach the destination`);
  }
  if (running > allowRunning) bad.push(`${running} sources never stopped`);
  const nyq = ac.sampleRate / 2;
  for (const n of ac.nodes) if (n.frequency) for (const e of n.frequency.events) if (e.v > nyq && n.kind !== 'gain') bad.push(`${n.kind} frequency ${e.v} over Nyquist`);
  return bad;
}
function maxConcurrent(ac, kind = 'osc') {
  const ev = [];
  for (const s of ac.sources) if (s.kind === kind && s.started != null) { ev.push([s.started, 1]); ev.push([s.stopped ?? Infinity, -1]); }
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let c = 0, m = 0; for (const [, d] of ev) { c += d; m = Math.max(m, c); }
  return m;
}

/* ── sound effects ─────────────────────────────────────────────────────────────────────────────────────────── */
{
  check('17 named sounds, each with a fn, a haptic (or null), essential and duck', SOUND_NAMES.length === 17
    && SOUND_NAMES.every((n) => typeof SFX[n].fn === 'function' && 'haptic' in SFX[n] && typeof SFX[n].essential === 'boolean' && SFX[n].duck > 0 && SFX[n].duck <= 1));
  for (const n of SOUND_NAMES) {
    const ac = new FakeAudioContext();
    const e = createEngine(ac, { seed: 1 });
    let end = 0;
    const err = tryRun(() => { end = SFX[n].fn(e, e.sfxBus, 0.1, n === 'tick' ? { urgent: true } : {}); });
    const bad = err ? [String(err.message)] : audit(ac);
    const len = Math.max(...ac.sources.map((s) => s.stopped ?? 0)) - 0.1;
    check(`sfx ${n}: builds, every voice starts, stops and reaches the speakers; ${len.toFixed(2)} s`, !bad.length && ac.sources.length > 0 && len > 0.02 && len < (n === 'approve' ? 6 : 4.5) && end > 0.1, bad.slice(0, 3).join('; '));
  }
  // the haptics match the game's (ui/play.js): paid success, held warning, refused error
  check('haptics: paid success, held warning, refused error, stopConfirm heavy, tick none', SFX.paid.haptic === 'success' && SFX.held.haptic === 'warning' && SFX.refused.haptic === 'error' && SFX.stopConfirm.haptic === 'heavy' && SFX.tick.haptic === null);
  check('essential = verdicts, STOP, approvals, incoming, errors', ['paid', 'held', 'refused', 'stopArm', 'stopConfirm', 'approve', 'approved', 'incoming', 'error'].every((n) => SFX[n].essential)
    && ['tap', 'tab', 'sheetOpen', 'sheetClose', 'toggleOn', 'toggleOff', 'sparkle', 'tick'].every((n) => !SFX[n].essential));
  check('names: aliases resolve, toggle follows {on}, prototype names do not', resolveName('success') === 'paid' && resolveName('pending_approval') === 'held' && resolveName('blocked') === 'refused'
    && resolveName('toggle', { on: false }) === 'toggleOff' && resolveName('toggle') === 'toggleOn'
    && ['constructor', '__proto__', 'toString', 'hasOwnProperty', '', null, 7].every((x) => resolveName(x) === null));
  // the voice cap: a burst of 200 taps at one instant keeps at most 24 voices
  const ac = new FakeAudioContext(); const e = createEngine(ac, { seed: 2 });
  for (let i = 0; i < 200; i++) SFX.tap.fn(e, e.sfxBus, 0.1, {});
  check('voice cap: 200 taps at once make at most 24 voices', e.voices <= 24 && maxConcurrent(ac) <= 24, `voices ${e.voices}`);
  // hold voice
  const ac2 = new FakeAudioContext(); const e2 = createEngine(ac2, { seed: 3 });
  const v = holdVoice(e2, e2.sfxBus, 0.1);
  const herr = tryRun(() => { for (let p = 0; p <= 1; p += 0.1) v.to(p, 0.1 + p, 0.04); v.end(1.2); v.drop(1.3); });
  check('hold voice: progress, end and a late drop do not throw; it stops', !herr && !audit(ac2).length, herr?.message || audit(ac2).join('; '));
}

/* ── music ─────────────────────────────────────────────────────────────────────────────────────────────────── */
for (const id of MOOD_IDS) {
  const ac = new FakeAudioContext({ sampleRate: 44100 });
  const e = createEngine(ac, { seed: 4 });
  const p = new MusicPlayer(e, MOODS[id], { rand: rng(42) });
  const err = tryRun(() => { p.start(0); p.scheduleUntil(300); p.stop(300, 3); });
  const bad = err ? [err.message] : audit(ac);
  const conc = maxConcurrent(ac);
  check(`mood ${id}: 5 minutes schedule cleanly (${p.scheduled.chords} chords, ${p.scheduled.notes} bell notes, ${p.scheduled.pulses} pulses)`, !bad.length && p.scheduled.chords >= 18 && p.scheduled.chords <= 45, bad.slice(0, 3).join('; '));
  check(`mood ${id}: at most ${conc} oscillators at once (CPU bound: <= 48)`, conc <= 48);
  const persist = p.persist.every((n) => n.stopped != null && n.stopped <= 300 + 3 * 1.6 + 0.1);
  check(`mood ${id}: stop() stops every long-running node`, persist);
}
{
  // the walk: same seed, same music; other seed, other music; never a short loop
  const seq = (seed, secs = 600) => {
    const ac = new FakeAudioContext(); const e = createEngine(ac, { seed: 1 });
    const p = new MusicPlayer(e, MOODS.night, { rand: rng(seed) });
    const out = []; const orig = p.playChord.bind(p);
    p.playChord = (t) => { out.push(p.chord); orig(t); };
    p.start(0); p.scheduleUntil(secs);
    return out;
  };
  const a = seq(1), b = seq(1), c = seq(2);
  check('music: deterministic for a seed (offline previews repeat)', a.join() === b.join());
  check('music: another seed walks another way', a.join() !== c.join());
  let periodic = false;
  for (let per = 2; per <= 12 && !periodic; per++) { let same = true; for (let i = per; i < a.length; i++) if (a[i] !== a[i - per]) { same = false; break; } periodic = same; }
  check(`music: no chord loop of period 2..12 over 10 minutes (${a.length} chords)`, !periodic && a.length > 30);
  const allUsed = MOODS.night.chords.every((_, i) => a.includes(i));
  check('music: every chord of the mood is visited', allUsed);
  // a stall (tab throttled, then back): no burst of notes in the past
  const ac = new FakeAudioContext(); const e = createEngine(ac, { seed: 1 });
  const p = new MusicPlayer(e, MOODS.glass, { rand: rng(5) });
  p.start(0); p.scheduleUntil(3);
  ac.currentTime = 40;
  const before = ac.sources.length;
  p.scheduleUntil(43);
  const past = ac.sources.slice(before).filter((s) => s.started < 40 - 0.01).length;
  check('music: after a 37 s stall it resumes from now, nothing scheduled in the past', past === 0, `${past} in the past`);
}

/* ── prefs ─────────────────────────────────────────────────────────────────────────────────────────────────── */
{
  const s = sanitize({ muted: 'yes', sfxVolume: 5, musicVolume: -1, mood: '__proto__', reduce: true, extra: 1, haptics: false });
  check('prefs: sanitize clamps, drops junk, keeps valid', s.muted === false && s.sfxVolume === 1 && s.musicVolume === 0 && s.mood === 'night' && s.reduce === true && s.haptics === false && !('extra' in s));
  check('prefs: defaults are quiet (effects on at 0.6, music off at 0.35 until turned on, not muted)', DEFAULTS.sfx && DEFAULTS.music === false && !DEFAULTS.muted && DEFAULTS.sfxVolume === 0.6 && DEFAULTS.musicVolume === 0.35);
  check('music: no mood has a heartbeat pulse (it read as a notification)', MOOD_IDS.every((id) => MOODS[id].pulse === null));
  check('prefs: the key is valid for Telegram storage', /^[A-Za-z0-9_-]{1,128}$/.test(PREFS_KEY));
  const mk = () => { const m = new Map(); return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
  const tgStore = () => { const m = new Map(); const calls = []; return { m, calls, getItem: (k, cb) => { calls.push(['get', k]); cb(null, m.get(k) ?? ''); }, setItem: (k, v, cb) => { calls.push(['set', k]); m.set(k, v); cb?.(null, true); } }; };
  const W = { DeviceStorage: tgStore(), CloudStorage: tgStore() };
  check('prefs: DeviceStorage on Bot API 9.0+', telegramStore({ Telegram: { WebApp: W } }, { inTelegram: true, supports: (v) => v <= '9.0' })?.kind === 'device');
  check('prefs: CloudStorage on 6.9..8.x', telegramStore({ Telegram: { WebApp: W } }, { inTelegram: true, supports: (v) => v === '6.9' })?.kind === 'cloud');
  check('prefs: no Telegram store outside Telegram', telegramStore({ Telegram: { WebApp: W } }, { inTelegram: false, supports: () => true }) === null);
  const timers = fakeTimers();
  const local = mk(); const remote = { kind: 'device', s: tgStore() };
  let clock = 1000;
  const p = createPrefs({ local, remote, now: () => clock, setTimer: (f, ms) => timers.set(f, ms), clearTimer: (i) => timers.clear(i) });
  p.load();
  p.save({ ...DEFAULTS, mood: 'deep' }); p.save({ ...DEFAULTS, mood: 'glass' }); p.save({ ...DEFAULTS, mood: 'glass', musicVolume: 0.5 });
  check('prefs: localStorage written at once', JSON.parse(local.m.get(PREFS_KEY)).p.musicVolume === 0.5);
  check('prefs: Telegram written once after the pause (rate limit)', remote.s.calls.filter((c) => c[0] === 'set').length === 0);
  timers.advance(1000);
  check('prefs: … then exactly one write', remote.s.calls.filter((c) => c[0] === 'set').length === 1 && JSON.parse(remote.s.m.get(PREFS_KEY)).p.mood === 'glass');
  // a newer copy in Telegram (another session on this device) wins over localStorage
  remote.s.m.set(PREFS_KEY, JSON.stringify({ at: 99999, p: { ...DEFAULTS, mood: 'deep', muted: true } }));
  const p2 = createPrefs({ local, remote, setTimer: (f, ms) => timers.set(f, ms), clearTimer: (i) => timers.clear(i) });
  p2.load();
  const got = await p2.loadRemote();
  check('prefs: newer Telegram copy wins and is mirrored locally', got?.mood === 'deep' && got.muted === true && JSON.parse(local.m.get(PREFS_KEY)).p.mood === 'deep');
  remote.s.m.set(PREFS_KEY, '{"at":1,"p":{"mood":"glass"}}');
  check('prefs: an older Telegram copy is ignored', (await p2.loadRemote()) === null);
  remote.s.m.set(PREFS_KEY, 'x'.repeat(5000));
  check('prefs: an oversized or broken blob is ignored', (await p2.loadRemote()) === null);
}


/* ── preview plans (render.js), on a fake OfflineAudioContext that honours suspend() ───────────────────────────── */
{
  class FakeOffline extends FakeAudioContext {
    constructor(o) { super({ sampleRate: o.sampleRate }); this.len = o.length; this.susp = []; this.stuck = null; }
    suspend(t) { return new Promise((res) => { this.susp.push([t, res]); }); }
    resume() { this.resumed = true; return Promise.resolve(); }
    async startRendering() {
      while (this.susp.length) {
        this.susp.sort((a, b) => a[0] - b[0]);
        const [t, res] = this.susp.shift();
        this.currentTime = t; this.resumed = false; res();
        await flush();
        if (!this.resumed) { this.stuck = t; break; }
      }
      return this.createBuffer(2, this.len, this.sampleRate);
    }
  }
  for (const [name, plan] of [['mood night 45 s', PLANS.mood({ mood: 'night', seconds: 45 })], ['mood deep 45 s', PLANS.mood({ mood: 'deep', seconds: 45 })], ['reel', PLANS.reel()], ['mix', PLANS.mix()]]) {
    let ac = null;
    const r = await renderOffline(plan, { OfflineAudioContext: class extends FakeOffline { constructor(o) { super(o); ac = this; } } });
    const bad = audit(ac, { allowRunning: 0 });
    check(`render plan ${name}: every chunk resumes, the graph is sound`, ac.stuck == null && !bad.length && r.buffer.length > 0, bad.slice(0, 3).join('; ') || `stuck at ${ac.stuck}`);
    if (r.cues) check(`render plan ${name}: all ${REEL.length} cues scheduled`, r.cues.length === REEL.length);
  }
  const buf = { numberOfChannels: 2, sampleRate: 8000, length: 8000, getChannelData: () => Float32Array.from({ length: 8000 }, (_, i) => 0.5 * Math.sin(i / 10)) };
  const st = stats(buf), wav = encodeWav(buf);
  check('stats: peak and RMS of a 0.5 sine (-6 / -9 dBFS)', Math.abs(st.peakDb + 6) < 0.2 && Math.abs(st.rmsDb + 9) < 0.3 && st.clip === 0 && st.nan === 0);
  check('encodeWav: RIFF/WAVE, 16-bit stereo, the right size', String.fromCharCode(...wav.slice(0, 4)) === 'RIFF' && String.fromCharCode(...wav.slice(8, 12)) === 'WAVE' && wav.length === 44 + 8000 * 4);
}

/* ── the controller ────────────────────────────────────────────────────────────────────────────────────────── */
function rig({ telegram = null, tgVersion = '9.1', startSuspended = false } = {}) {
  FakeAudioContext.instances = []; FakeAudioContext.startSuspended = startSuspended;
  const haptics = [];
  const win = fakeWindow({ telegram });
  const timers = fakeTimers();
  const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return (x[0] - y[0]) || ((x[1] || 0) - (y[1] || 0)); };
  const tg = { inTelegram: Boolean(telegram), haptic: (k) => { haptics.push(k); return true; }, supports: (v) => Boolean(telegram) && cmp(tgVersion, v) >= 0 };
  const sound = createSound({ win, tg, AudioContext: FakeAudioContext, timers, seed: 9 });
  const ac = () => FakeAudioContext.instances[0];
  const run = (ms) => timers.advance(ms, ac());
  return { sound, win, timers, haptics, ac, run, tg };
}
{
  const { sound, win, haptics, ac, run } = rig();
  check('before any gesture: no AudioContext', FakeAudioContext.instances.length === 0 && sound.state().context === 'none');
  check('before any gesture: play() is silent but the haptic still fires', sound.play('paid') === false && haptics.at(-1) === 'success' && FakeAudioContext.instances.length === 0);
  check('gesture listeners on pointerdown, touchend, keydown (capture)', ['pointerdown', 'touchend', 'keydown', 'click'].every((g) => win.listeners(g) === 1));
  win.dispatch('pointerdown');
  await flush();
  check('first tap: one AudioContext, running, unlocked', FakeAudioContext.instances.length === 1 && ac().state === 'running' && sound.state().unlocked);
  check('the context asks for interactive latency', ac().opts.latencyHint === 'interactive');
  check('first tap: no music (off by default)', sound.state().music === null && !sound.music.get().playing);
  sound.music.set({ on: true });
  check('one call turns the music on: Night shift', sound.state().music === 'night' && sound.music.get().playing);
  run(5000);
  const oscs = ac().sources.filter((s) => s.kind === 'osc').length;
  check('5 s later the bed has scheduled chords and is ahead of the clock', oscs >= 10);
  check('play(tap) now sounds', sound.play('tap') === true);
  check('the same sound within 35 ms is skipped', sound.play('tap') === false);
  run(100);
  // ducking under an essential sound
  sound.play('paid', { haptic: false });
  const duck = ac().nodes.find((n) => n.kind === 'gain' && n.gain.events.some((e) => e.type === 'target' && e.v === SFX.paid.duck));
  check('music dips under "paid"', Boolean(duck));
  check('{ haptic: false } skips the haptic', haptics.filter((h) => h === 'success').length === 1);
  check('unknown names: false, no throw', sound.play('nope') === false && sound.play('__proto__') === false);

  // reduce sounds
  sound.set({ reduce: true });
  run(100);
  check('reduce: taps and ticks are dropped, verdicts still play', sound.play('tap') === false && sound.play('tick') === false && sound.play('refused') === true);
  sound.set({ reduce: false });

  // mood switch: a cross-fade, then the old bed is let go
  sound.music.set({ mood: 'glass' });
  check('mood switch: glass now, the old one fading', sound.state().music === 'glass' && sound.state().retiring === 1);
  run(9000);
  check('mood switch: the old bed is detached after its fade', sound.state().retiring === 0);

  // hidden: fade out, suspend; visible: resume, gentle fade in
  win.document.visibilityState = 'hidden'; win.document.dispatch('visibilitychange');
  check('hidden: play() is silent at once', sound.play('paid') === false);
  run(400);
  check('hidden: the context is suspended after the fade', ac().state === 'suspended' && ac().calls.includes('suspend'));
  const t0 = ac().currentTime; run(5000);
  check('hidden: the clock does not run (nothing plays in the background)', ac().currentTime === t0);
  win.document.visibilityState = 'visible'; win.document.dispatch('visibilitychange');
  await flush();
  check('visible again: resumed, music still glass', ac().state === 'running' && sound.state().music === 'glass');
  const master = ac().nodes.find((n) => n.kind === 'gain' && n.gain.events.some((e) => e.type === 'target' && e.v === 1 && e.tau === 0.45));
  check('visible again: master fades back in gently (tau 0.45 s)', Boolean(master));

  // pagehide (webview going to the background on Android)
  win.dispatch('pagehide'); run(400);
  check('pagehide: suspended', ac().state === 'suspended');
  win.document.visibilityState = 'visible'; win.dispatch('pageshow'); await flush();
  check('pageshow: running again', ac().state === 'running');

  // a phone call: the OS interrupts the context
  ac().interrupt();
  check('interrupted (a call): state says so, nothing plays, no scheduling', sound.state().interrupted && sound.play('paid') === false);
  const n0 = ac().sources.length; run(3000);
  check('interrupted: no new music nodes while it lasts', ac().sources.length === n0);
  win.dispatch('pointerdown'); await flush();
  check('after the call, the next tap resumes', ac().state === 'running' && !sound.state().interrupted);

  // mute: silence, then the context sleeps; unmute brings it back
  const changes = [];
  const off = sound.onChange((p) => changes.push(p.muted));
  sound.toggleMute();
  check('mute: muted, music stops, play() silent (haptic still)', sound.muted && sound.state().music === null && sound.play('held') === false && haptics.at(-1) === 'warning');
  run(1000);
  check('mute: the context is suspended (no battery on silence)', ac().state === 'suspended');
  sound.toggleMute(); await flush();
  check('unmute: running and the music back', ac().state === 'running' && sound.state().music === 'glass');
  check('onChange told the listeners', changes.join() === 'true,false');
  off();

  // music off: the context sleeps after a quiet while; a sound wakes it
  sound.music.set({ on: false });
  run(20000);
  check('music off + 12 s without a sound: suspended', ac().state === 'suspended' && sound.state().music === null);
  check('…and a sound then resumes it (returns true, plays once running)', sound.play('paid') === true);
  await flush();
  check('…running again', ac().state === 'running');

  // prefs persisted
  const saved = JSON.parse(win.ls.get(PREFS_KEY));
  check('settings are saved to localStorage', saved.p.mood === 'glass' && saved.p.music === false);
  sound.dispose();
  check('dispose: listeners gone, context closed', win.listeners('pointerdown') === 0 && ac().state === 'closed');
}
{
  // a new session reads the saved settings
  const r1 = rig(); r1.sound.set({ mood: 'deep', musicVolume: 0.2, sfx: false }); const ls = r1.win.ls; r1.sound.dispose();
  FakeAudioContext.instances = [];
  const win = fakeWindow(); for (const [k, v] of ls) win.ls.set(k, v);
  const s = createSound({ win, tg: null, AudioContext: FakeAudioContext, timers: fakeTimers() });
  check('settings survive a restart', s.get().mood === 'deep' && s.get().musicVolume === 0.2 && s.get().sfx === false);
  s.dispose();
}
{
  // muted from the start: a tap creates no context at all
  const { sound, win } = rig(); sound.mute(true);
  win.dispatch('pointerdown'); await flush();
  check('muted at boot: taps create no AudioContext', FakeAudioContext.instances.length === 0);
  sound.dispose();
}
{
  // a webview whose context starts suspended (iOS): the tap resumes it
  const { sound, win, ac } = rig({ startSuspended: true });
  win.dispatch('touchend'); await flush();
  check('context created suspended: the gesture resumes it', ac().state === 'running' && ac().calls.includes('resume') && sound.state().unlocked);
  check('iOS unlock: a one-sample silent buffer is started in the gesture', ac().sources.some((s) => s.kind === 'buffer' && s.buffer?.length === 1));
  sound.dispose();
}
{
  // Telegram: deactivated / activated (Bot API 8.0+), settings in DeviceStorage
  const events = {};
  const store = new Map(); const sets = [];
  const W = { onEvent: (e, h) => { (events[e] ??= []).push(h); }, offEvent: () => {}, DeviceStorage: { getItem: (k, cb) => cb(null, store.get(k) ?? ''), setItem: (k, v, cb) => { sets.push(k); store.set(k, v); cb?.(null, true); } } };
  const { sound, win, ac, run, timers } = rig({ telegram: W, tgVersion: '9.1' });
  check('Telegram 9.1: settings stored in DeviceStorage', sound.state().storage === 'device');
  check('Telegram: listens to activated / deactivated', events.activated?.length === 1 && events.deactivated?.length === 1);
  win.dispatch('pointerdown'); await flush();
  events.deactivated[0](); run(400);
  check('deactivated (minimized): suspended, silent', ac().state === 'suspended' && sound.play('paid') === false);
  events.activated[0](); await flush();
  check('activated: running again', ac().state === 'running');
  sound.music.set({ mood: 'deep' }); timers.advance(1500, ac());
  check('Telegram DeviceStorage written after the pause', sets.includes(PREFS_KEY) && JSON.parse(store.get(PREFS_KEY)).p.mood === 'deep');
  sound.dispose();
}
{
  // hold to approve
  const { sound, win, haptics, ac, run } = rig();
  const pre = sound.hold('approve');
  const err0 = tryRun(() => { pre.progress(0.5); pre.complete(); });
  check('hold() before the unlock: a silent handle, no throw', !err0 && pre.done);
  win.dispatch('pointerdown'); await flush(); run(500);
  const h = sound.hold('approve');
  const n0 = haptics.length;
  for (let p = 0; p <= 1.0001; p += 0.05) { h.progress(p); run(60); }
  check('hold: light haptics at 25 / 50 / 75 %', haptics.slice(n0).filter((k) => k === 'light').length === 3);
  h.complete();
  check('hold: complete plays "approved" with a success haptic', haptics.at(-1) === 'success' && h.done);
  const h2 = sound.hold('approve'); h2.progress(0.3); const nh = haptics.length; const e2 = tryRun(() => { h2.cancel(); h2.cancel(); h2.complete(); h2.progress(1); });
  check('hold: cancel is final (a later complete or progress does nothing)', !e2 && h2.done && haptics.length === nh);
  run(13000);
  const bad = audit(ac(), { allowRunning: 40 });
  check('hold voices stop', !bad.some((b) => b.includes('stops before')), bad.join('; '));
  sound.dispose();
}
{
  const a = Object.keys(silentSound()).sort().join(), b = Object.keys(createSound({ win: fakeWindow(), AudioContext: FakeAudioContext, timers: fakeTimers() })).sort().join();
  check('silentSound() has the same shape as createSound()', a === b, `${a} vs ${b}`);
  check('MOOD_LIST: Night shift, Glass, Deep', MOOD_LIST.map((m) => m.title).join() === 'Night shift,Glass,Deep');
  check('no AudioContext in the environment: createSound still works, silently', (() => { const s = createSound({ win: fakeWindow() }); const w = s.play('paid'); s.dispose(); return w === false; })());
}

console.log(`\nsound: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
