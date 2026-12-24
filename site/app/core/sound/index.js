// Leeway Mini App sound: the controller screens talk to (as ctx.sound). See D:/leeway-review/miniapp-next/SOUND.md.
//
//   sound.play('paid')                         a sound effect (+ its paired Telegram haptic); false when silent
//   sound.hold('approve') -> { progress(p), complete(), cancel() }   hold-to-confirm, a rising tone that follows p
//   sound.music.set({ on, mood, volume })      the ambient bed; sound.music.get(), sound.music.moods
//   sound.set({ sfx, sfxVolume, reduce, haptics }), sound.get(), sound.mute(bool), sound.toggleMute()
//   sound.onChange(fn) -> unsubscribe          prefs changed (settings UI, mute buttons)
//
// Rules it keeps by itself:
//   - no AudioContext before the first user gesture (webview autoplay rules); the first tap unlocks it and the music
//     (if on) fades in over a few seconds;
//   - hidden page, backgrounded webview (visibilitychange, pagehide, Telegram's activated/deactivated) or an OS
//     interruption (a phone call: the context leaves 'running'): everything fades out and the context is suspended;
//     on return it resumes and fades back in gently;
//   - music dips under sound effects; muted, or music off with no sound for a while, the context is suspended
//     (no battery spent on silence);
//   - everything is synthesized (engine.js): no audio request to any host.

import { createEngine, rng, volGain } from './engine.js';
import { SFX, SOUND_NAMES, resolveName, holdVoice } from './sfx.js';
import { MOODS, MOOD_IDS, MusicPlayer, isMood } from './music.js';
import { createPrefs, telegramStore, sanitize, DEFAULTS } from './prefs.js';

export { SOUND_NAMES, MOOD_IDS, DEFAULTS };
export const MOOD_LIST = Object.freeze(MOOD_IDS.map((id) => Object.freeze({ id, title: MOODS[id].title, sub: MOODS[id].sub })));

const GESTURES = ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown'];
const LOOKAHEAD = 2.5;     // s of music scheduled ahead
const TICK_MS = 400;
const IDLE_MS = 12000;     // music off and no sound for this long: suspend the context
const HIDE_FADE_MS = 260;
const THROTTLE = 0.035;    // the same sound again within 35 ms is skipped

/**
 * createSound({ win, tg, AudioContext, local, remote, seed })
 *   win    the window (tests pass a fake); default globalThis.window
 *   tg     core/tg.js's bridge or the shell's ctx.tg: haptic(kind), inTelegram|isTelegram, supports(v)
 *   AudioContext   constructor override (tests); default win.AudioContext || win.webkitAudioContext
 *   local / remote  prefs storage overrides (tests); default localStorage and Telegram Device/CloudStorage
 */
export function createSound({ win = globalThis.window ?? null, tg = null, AudioContext: AC = null, local, remote, seed = null, timers = null } = {}) {
  const doc = win?.document ?? null;
  const T = timers || { set: (f, ms) => setTimeout(f, ms), clear: (id) => clearTimeout(id), every: (f, ms) => setInterval(f, ms), stop: (id) => clearInterval(id) };
  const Ctor = AC || win?.AudioContext || win?.webkitAudioContext || null;
  const inTelegram = Boolean(tg?.inTelegram ?? tg?.isTelegram);
  const supports = (v) => { try { return Boolean(tg?.supports?.(v)); } catch { return false; } };
  const store = createPrefs({
    local: local !== undefined ? local : (() => { try { return win?.localStorage ?? null; } catch { return null; } })(),
    remote: remote !== undefined ? remote : telegramStore(win, { inTelegram, supports }),
    setTimer: (f, ms) => T.set(f, ms), clearTimer: (id) => T.clear(id),
  });

  let prefs = store.load();
  let ac = null, eng = null, player = null, retiring = [];
  let tick = null, idle = null, suspendT = null;
  let unlocked = false, visHidden = doc?.visibilityState === 'hidden', tgInactive = false, interrupted = false, disposed = false;
  let weSuspended = false, lastSfxAt = -1;
  const lastAt = Object.create(null);
  const listeners = new Set();
  const hidden = () => visHidden || tgInactive;
  const notify = () => { const p = { ...prefs }; for (const fn of listeners) { try { fn(p); } catch { /* the listener's problem */ } } };
  const haptic = (kind) => { if (prefs.haptics && kind) { try { tg?.haptic?.(kind); } catch { /* old client */ } } };
  const running = () => Boolean(ac) && ac.state === 'running';
  const wantMusic = () => prefs.music && !prefs.muted && !hidden() && unlocked && !interrupted;

  /* ── context ──────────────────────────────────────────────────────────────────────────────────────────────── */
  function create() {
    if (ac || !Ctor || disposed) return ac;
    try { ac = new Ctor({ latencyHint: 'interactive' }); } catch { try { ac = new Ctor(); } catch { ac = null; return null; } }
    // iOS 17+: mix with whatever else plays (the owner's own music) and respect the silent switch
    try { if (win?.navigator?.audioSession && 'type' in win.navigator.audioSession) win.navigator.audioSession.type = 'ambient'; } catch { /* not there */ }
    eng = createEngine(ac, { seed: seed ?? ((Math.random() * 2 ** 31) >>> 0) });
    eng.master.gain.value = prefs.muted || hidden() ? 0 : 1;
    levels(0);
    ac.onstatechange = onState;
    return ac;
  }

  function levels(tau = 0.08) {
    if (!eng) return;
    const t = ac.currentTime;
    const sfxG = prefs.sfx ? volGain(prefs.sfxVolume) * (prefs.reduce ? 0.7 : 1) : 0;
    if (tau) { eng.glide(eng.sfxBus.gain, sfxG, t, tau); eng.glide(eng.musicBus.gain, volGain(prefs.musicVolume), t, tau * 1.5); }
    else { eng.sfxBus.gain.value = sfxG; eng.musicBus.gain.value = volGain(prefs.musicVolume); }
  }

  function onState() {
    if (!ac) return;
    const s = ac.state;
    if (s === 'running') { interrupted = false; weSuspended = false; syncMusic(); return; }
    // 'interrupted' (Safari: a call, Siri, another app's audio) or a suspension we did not ask for
    if (s === 'interrupted' || (s === 'suspended' && !weSuspended)) { interrupted = true; stopTick(); }
  }

  function resume() {
    if (!ac || disposed || hidden() || prefs.muted) return Promise.resolve(false);
    if (ac.state === 'running') return Promise.resolve(true);
    if (ac.state === 'closed') return Promise.resolve(false);
    T.clear(suspendT); suspendT = null;
    weSuspended = false;
    let p;
    try { p = ac.resume(); } catch { return Promise.resolve(false); }
    return Promise.resolve(p).then(() => { if (running()) { interrupted = false; unlocked = true; fadeIn(); syncMusic(); } return running(); }, () => false);
  }

  function suspendSoon(ms = HIDE_FADE_MS) {
    if (!ac || ac.state !== 'running') return;
    T.clear(suspendT);
    suspendT = T.set(() => {
      suspendT = null;
      if (!ac || ac.state !== 'running') return;
      if (!hidden() && !prefs.muted && (wantMusic() || (prefs.sfx && now() - lastSfxAt < IDLE_MS / 1000))) return;
      weSuspended = true; stopTick();
      try { Promise.resolve(ac.suspend()).catch(() => {}); } catch { /* closed */ }
    }, ms);
  }

  function fadeIn() {
    if (!eng) return;
    eng.glide(eng.master.gain, prefs.muted || hidden() ? 0 : 1, ac.currentTime, 0.45);
  }
  function fadeOut() { if (eng) eng.glide(eng.master.gain, 0, ac.currentTime, 0.06); }
  const now = () => (ac ? ac.currentTime : 0);

  /* ── gestures: the unlock, and a resume after an interruption ─────────────────────────────────────────────── */
  function onGesture() {
    if (disposed || prefs.muted || hidden()) return;
    if (!prefs.sfx && !prefs.music) return;
    if (!create()) return;
    if (!unlocked) {
      // iOS: a one-sample silent buffer started inside the gesture opens the output
      try { const b = ac.createBuffer(1, 1, ac.sampleRate); const s = ac.createBufferSource(); s.buffer = b; s.connect(ac.destination); s.start(0); } catch { /* fine */ }
    }
    if (ac.state !== 'running') resume();
    else if (!unlocked) { unlocked = true; syncMusic(); }
    bumpIdle();
  }

  /* ── visibility ───────────────────────────────────────────────────────────────────────────────────────────── */
  function onHiddenChange() {
    if (!ac) return;
    if (hidden()) { fadeOut(); stopTick(); suspendSoon(); }
    else if (unlocked) resume().then((ok) => { if (ok) { fadeIn(); syncMusic(); } });
  }
  const onVis = () => { visHidden = doc?.visibilityState === 'hidden'; onHiddenChange(); };
  const onPageHide = () => { visHidden = true; onHiddenChange(); };
  const onPageShow = () => { visHidden = doc?.visibilityState === 'hidden'; onHiddenChange(); };
  const onTgOff = () => { tgInactive = true; onHiddenChange(); };
  const onTgOn = () => { tgInactive = false; onHiddenChange(); };

  if (win?.addEventListener) {
    for (const g of GESTURES) win.addEventListener(g, onGesture, { capture: true, passive: true });
    win.addEventListener('pagehide', onPageHide);
    win.addEventListener('pageshow', onPageShow);
  }
  doc?.addEventListener?.('visibilitychange', onVis);
  const W = inTelegram ? win?.Telegram?.WebApp : null;
  if (W && typeof W.onEvent === 'function' && supports('8.0')) {
    try { W.onEvent('deactivated', onTgOff); W.onEvent('activated', onTgOn); } catch { /* old client */ }
  }

  /* ── music ────────────────────────────────────────────────────────────────────────────────────────────────── */
  function startTick() { if (!tick && !disposed) tick = T.every(runTick, TICK_MS); runTick(); }
  function stopTick() { if (tick) { T.stop(tick); tick = null; } }
  function runTick() {
    if (!running()) return;
    const t = ac.currentTime;
    if (player) player.scheduleUntil(t + LOOKAHEAD);
    retiring = retiring.filter((p) => { if (p.endsAt <= t) { p.detach(); return false; } return true; });
    if (!player && !retiring.length) { stopTick(); bumpIdle(); }
  }

  function syncMusic() {
    if (!eng || !running()) return;
    const t = ac.currentTime;
    if (wantMusic()) {
      if (player && player.m.id === prefs.mood) { startTick(); return; }
      if (player) { player.stop(t, 3); retiring.push(player); }
      player = new MusicPlayer(eng, MOODS[prefs.mood], { rand: rng((Math.random() * 2 ** 31) >>> 0) });
      player.start(t + 0.05, { fadeIn: retiring.length ? 4 : 6 });
      startTick();
    } else if (player) {
      player.stop(t, prefs.muted ? 0.3 : 2.5); retiring.push(player); player = null;
      startTick();
    }
    T.clear(idle); idle = null;
    if (!player) bumpIdle();
  }

  function bumpIdle() {
    if (!ac) return;
    T.clear(idle);
    idle = T.set(() => { idle = null; if (!player && !retiring.length) suspendSoon(0); }, IDLE_MS);
  }

  /* ── sound effects ────────────────────────────────────────────────────────────────────────────────────────── */
  function fire(name, opts) {
    const def = SFX[name];
    const t = ac.currentTime + 0.005;
    if (lastAt[name] != null && t - lastAt[name] < THROTTLE && t >= lastAt[name]) return false;
    lastAt[name] = t; lastSfxAt = t;
    let dest = eng.sfxBus;
    const v = opts.volume;
    if (v != null && Number.isFinite(Number(v))) { dest = ac.createGain(); dest.gain.value = Math.max(0, Math.min(1.5, Number(v))); dest.connect(eng.sfxBus); }
    try { def.fn(eng, dest, t, opts); } catch { return false; }
    if (def.duck < 1 && (player || retiring.length)) eng.duckFor(t, { depth: def.duck, hold: def.essential ? 0.25 : 0.1 });
    bumpIdle();
    return true;
  }

  function audible(def) {
    return prefs.sfx && !prefs.muted && !hidden() && !interrupted && !(prefs.reduce && !def.essential);
  }

  function play(name, opts = {}) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const n = resolveName(name, o);
    if (!n || disposed) return false;
    const def = SFX[n];
    if (o.haptic !== false) haptic(typeof o.haptic === 'string' ? o.haptic : def.haptic);
    if (!audible(def)) return false;
    // play() inside a tap that the capture listener has not seen (a synthetic click): that gesture unlocks too
    if (!ac && win?.navigator?.userActivation?.isActive) onGesture();
    if (!ac) return false;
    if (running()) return fire(n, o);
    if (unlocked && !interrupted) { resume().then((ok) => { if (ok) fire(n, o); }); return true; }
    return false;
  }

  function hold(name = 'approve', opts = {}) {
    const o = opts && typeof opts === 'object' ? opts : {};
    let done = false, q = 0, v = null, safety = null;
    const def = SFX.approve;
    if (audible(def) && running()) {
      v = holdVoice(eng, eng.sfxBus, ac.currentTime + 0.005);
      if (player) eng.glide(eng.duck.gain, 0.7, ac.currentTime, 0.1);
    }
    const undock = () => { if (eng) eng.glide(eng.duck.gain, 1, ac.currentTime, 0.25); };
    const finish = () => { done = true; T.clear(safety); };
    const handle = {
      progress(p) {
        if (done) return;
        const nq = Math.max(0, Math.min(1, Number(p) || 0));
        for (const mark of [0.25, 0.5, 0.75]) if (q < mark && nq >= mark && o.haptic !== false) haptic('light');
        q = nq;
        if (v && running()) v.to(q, ac.currentTime, 0.04);
      },
      complete() {
        if (done) return; finish();
        if (v && running()) v.end(ac.currentTime);
        undock();
        play(name === 'approve' ? 'approved' : name, o);
      },
      cancel() {
        if (done) return; finish();
        if (v && running()) v.drop(ac.currentTime);
        undock();
      },
      get done() { return done; },
    };
    safety = T.set(() => handle.cancel(), 12000);
    return handle;
  }

  /* ── settings ─────────────────────────────────────────────────────────────────────────────────────────────── */
  function apply(next, { save = true } = {}) {
    const before = prefs;
    prefs = sanitize({ ...prefs, ...next });
    if (save) store.save(prefs);
    if (eng) {
      levels();
      if (prefs.muted !== before.muted) { if (prefs.muted) { fadeOut(); syncMusic(); suspendSoon(400); } else if (unlocked) resume().then(() => { fadeIn(); syncMusic(); }); else onGesture(); }
      else syncMusic();
    } else if (!prefs.muted && (prefs.music || prefs.sfx) && win?.navigator?.userActivation?.isActive) onGesture();
    notify();
    return { ...prefs };
  }

  store.loadRemote().then((p) => { if (p && !disposed) apply(p, { save: false }); });

  const music = Object.freeze({
    moods: MOOD_LIST,
    set({ on, mood, volume } = {}) {
      const next = {};
      if (typeof on === 'boolean') next.music = on;
      if (isMood(mood)) next.mood = mood;
      if (volume != null) next.musicVolume = volume;
      return apply(next);
    },
    get() { return { on: prefs.music, mood: prefs.mood, volume: prefs.musicVolume, playing: Boolean(player) && running() }; },
    get playing() { return Boolean(player) && running(); },
  });

  const api = {
    play, hold, music,
    names: SOUND_NAMES,
    get: () => ({ ...prefs }),
    set: (p) => apply(p && typeof p === 'object' ? p : {}),
    get muted() { return prefs.muted; },
    mute: (on = true) => apply({ muted: Boolean(on) }),
    toggleMute: () => apply({ muted: !prefs.muted }),
    onChange(fn) { if (typeof fn !== 'function') return () => {}; listeners.add(fn); return () => listeners.delete(fn); },
    /** Call from a gesture handler when the page swallows events before the window sees them. */
    unlock: onGesture,
    state: () => ({
      unlocked, context: ac ? ac.state : 'none', hidden: hidden(), interrupted,
      music: player ? player.m.id : null, retiring: retiring.length, voices: eng ? eng.voices : 0, storage: store.remoteKind || 'local',
    }),
    dispose() {
      if (disposed) return;
      disposed = true;
      stopTick(); T.clear(idle); T.clear(suspendT); store.flush();
      if (win?.removeEventListener) {
        for (const g of GESTURES) win.removeEventListener(g, onGesture, { capture: true });
        win.removeEventListener('pagehide', onPageHide); win.removeEventListener('pageshow', onPageShow);
      }
      doc?.removeEventListener?.('visibilitychange', onVis);
      try { W?.offEvent?.('deactivated', onTgOff); W?.offEvent?.('activated', onTgOn); } catch { /* ignore */ }
      listeners.clear();
      try { ac?.close?.(); } catch { /* ignore */ }
    },
  };
  return Object.freeze(api);
}

/** A no-op sound for contexts without one (node tests of screens, very old webviews). Same shape. */
export function silentSound() {
  const music = Object.freeze({ moods: MOOD_LIST, set: () => ({ ...DEFAULTS }), get: () => ({ on: false, mood: DEFAULTS.mood, volume: 0, playing: false }), playing: false });
  const handle = Object.freeze({ progress() {}, complete() {}, cancel() {}, done: true });
  return Object.freeze({ play: () => false, hold: () => handle, music, names: SOUND_NAMES, get: () => ({ ...DEFAULTS }), set: () => ({ ...DEFAULTS }), muted: true, mute: () => ({ ...DEFAULTS }), toggleMute: () => ({ ...DEFAULTS }), onChange: () => () => {}, unlock() {}, state: () => ({ unlocked: false, context: 'none' }), dispose() {} });
}
