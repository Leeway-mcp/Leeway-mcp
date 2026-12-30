// Owner safety (1.15): the delayed loosening setting (docs/LOOSEN_DELAY.md) and its time rules, with no imports, so the
// config file merge (configfile.js), the owner state (ownerstate.js) and the CLI read them the same way.
//
// LEEWAY_LOOSEN_DELAY: off (the default) or <N>m, <N>h, <N>d, from 1 minute to 30 days. While it is on, a loosening the
// owner confirms takes effect only after the delay (the old delay, when the change lowers the delay itself); a tightening
// applies at once. The owner state anchors it as `limits.loosenDelaySeconds` (present only when on).

export const DELAY_ENV = 'LEEWAY_LOOSEN_DELAY';
export const DELAY_MIN_SECONDS = 60;
export const DELAY_MAX_SECONDS = 30 * 86400;
/** Ledger entries dated further ahead than this, when read, do not move the ledger clock (policy.js noteOwnerSafety). */
export const CLOCK_SKEW_MS = 5 * 60_000;

/** LEEWAY_LOOSEN_DELAY: {set, seconds (0: off), error}. Unset: not set (off). */
export function parseDelay(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return { set: false, seconds: 0, error: null };
  if (s === 'off' || s === '0') return { set: true, seconds: 0, error: null };
  const m = /^(\d{1,6})(m|h|d)$/.exec(s);
  if (!m) return { set: true, seconds: 0, error: `${DELAY_ENV}=${String(v).slice(0, 40)} is not a delay: use off, <N>m, <N>h or <N>d (at most 30d)` };
  const seconds = Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2]];
  if (seconds < DELAY_MIN_SECONDS || seconds > DELAY_MAX_SECONDS) return { set: true, seconds: 0, error: `${DELAY_ENV}=${String(v).slice(0, 40)} is out of range: from 1m to 30d, or off` };
  return { set: true, seconds, error: null };
}
/** The delay in its shortest exact form: 6h, 90m, 2d; "off" for 0. */
export function formatDelay(sec) {
  const s = Number(sec) || 0;
  if (s <= 0) return 'off';
  if (s % 86400 === 0) return `${s / 86400}d`;
  if (s % 3600 === 0) return `${s / 3600}h`;
  return `${Math.round(s / 60)}m`;
}
/** Why `v` (a record's `limits.loosenDelaySeconds`) is not a value Leeway writes, or null. */
export const delayStateInvalid = (v) => (Number.isInteger(v) && v >= DELAY_MIN_SECONDS && v <= DELAY_MAX_SECONDS ? null : 'not a delay in seconds from 60 to 30 days');
/** The delay a state's limits carry, in seconds (0: off, or a value Leeway never writes: read as off by the caller's rule). */
export const delayOf = (limits) => (limits && typeof limits === 'object' && !delayStateInvalid(limits.loosenDelaySeconds) ? limits.loosenDelaySeconds : 0);
/** The time `ms` as the owner reads it: 2026-12-30 18:00 UTC. */
export const whenText = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
