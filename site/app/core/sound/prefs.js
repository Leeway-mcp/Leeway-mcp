// Sound settings, remembered per device: localStorage always (instant at boot), and inside Telegram also the
// client's DeviceStorage (Bot API 9.0+, per device) or, on older clients, CloudStorage (6.9+). The newer copy wins.
// Values are validated on every read: a stored blob can never set anything but these keys within their ranges.

import { isMood } from './music.js';

export const PREFS_KEY = 'lw_sound_v1'; // also a valid Telegram storage key: [A-Za-z0-9_-]{1,128}

export const DEFAULTS = Object.freeze({
  muted: false,       // the header mute: everything off
  sfx: true,
  sfxVolume: 0.6,     // quiet: gain 0.36 (volGain)
  music: false,       // off until the owner turns it on (Settings offers it once: "Play calm music?")
  musicVolume: 0.35,  // very low: gain 0.12, and the bed itself peaks well under -18 dBFS
  mood: 'night',
  reduce: false,      // "Reduce sounds": only verdicts, STOP, approvals and errors, a little quieter
  haptics: true,
});

const num01 = (v, d) => { const x = Number(v); return Number.isFinite(x) ? Math.min(1, Math.max(0, Math.round(x * 100) / 100)) : d; };
const bool = (v, d) => (typeof v === 'boolean' ? v : d);

/** Any value to valid prefs (unknown keys dropped, ranges clamped, defaults filled). */
export function sanitize(raw) {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    muted: bool(o.muted, DEFAULTS.muted),
    sfx: bool(o.sfx, DEFAULTS.sfx),
    sfxVolume: num01(o.sfxVolume, DEFAULTS.sfxVolume),
    music: bool(o.music, DEFAULTS.music),
    musicVolume: num01(o.musicVolume, DEFAULTS.musicVolume),
    mood: isMood(o.mood) ? o.mood : DEFAULTS.mood,
    reduce: bool(o.reduce, DEFAULTS.reduce),
    haptics: bool(o.haptics, DEFAULTS.haptics),
  };
}

const parse = (s) => {
  if (typeof s !== 'string' || !s || s.length > 2048) return null;
  try { const j = JSON.parse(s); return j && typeof j === 'object' ? { at: Number.isFinite(j.at) ? j.at : 0, prefs: sanitize(j.p) } : null; } catch { return null; }
};

/** Telegram's per-device store, else its cloud store, else null. Both have getItem(key, cb(err, value)) / setItem(key, value, cb). */
export function telegramStore(win, { inTelegram = false, supports = () => false } = {}) {
  if (!inTelegram) return null;
  const W = win?.Telegram?.WebApp;
  if (!W) return null;
  const ok = (s) => s && typeof s.getItem === 'function' && typeof s.setItem === 'function';
  try {
    if (supports('9.0') && ok(W.DeviceStorage)) return { kind: 'device', s: W.DeviceStorage };
    if (supports('6.9') && ok(W.CloudStorage)) return { kind: 'cloud', s: W.CloudStorage };
  } catch { /* old client */ }
  return null;
}

/**
 * The settings store. load() is synchronous (localStorage); loadRemote() resolves to newer prefs from Telegram or null.
 * save() writes localStorage now and Telegram after a short pause (its storage is rate limited).
 */
export function createPrefs({ local = null, remote = null, now = () => Date.now(), debounceMs = 900, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let at = 0, timer = null, last = null;
  const read = () => { try { return parse(local?.getItem?.(PREFS_KEY)); } catch { return null; } };
  return {
    remoteKind: remote?.kind || null,
    load() {
      const r = read();
      at = r?.at || 0;
      return r ? r.prefs : { ...DEFAULTS };
    },
    loadRemote(timeoutMs = 1500) {
      if (!remote) return Promise.resolve(null);
      return new Promise((resolve) => {
        const t = setTimer(() => resolve(null), timeoutMs);
        try {
          remote.s.getItem(PREFS_KEY, (err, value) => {
            clearTimer(t);
            const r = !err ? parse(value) : null;
            if (r && r.at > at) { at = r.at; try { local?.setItem?.(PREFS_KEY, JSON.stringify({ at: r.at, p: r.prefs })); } catch { /* quota */ } resolve(r.prefs); }
            else resolve(null);
          });
        } catch { clearTimer(t); resolve(null); }
      });
    },
    save(prefs) {
      at = Math.max(now(), at + 1);
      const blob = JSON.stringify({ at, p: sanitize(prefs) });
      try { local?.setItem?.(PREFS_KEY, blob); } catch { /* private mode: memory only */ }
      if (!remote) return;
      last = blob;
      if (timer) clearTimer(timer);
      timer = setTimer(() => { timer = null; try { remote.s.setItem(PREFS_KEY, last, () => {}); } catch { /* offline client */ } }, debounceMs);
    },
    flush() {
      if (!timer || !remote) return;
      clearTimer(timer); timer = null;
      try { remote.s.setItem(PREFS_KEY, last, () => {}); } catch { /* ignore */ }
    },
  };
}
