// Numeric settings from the environment, validated. A value that is not a finite number inside its range
// is a configuration error: the module that reads it gets a fail-closed fallback (it can never widen a
// limit), and the entry point refuses to start, naming the variable (see index.js).
// An empty string counts as unset (MCP Bundle forms send "" for untouched fields).
export const configErrors = [];

/**
 * @param {string} name   environment variable
 * @param {number} def    default when unset
 * @param {{min?: number, max?: number, minExclusive?: boolean, failClosed: number}} opts
 *   failClosed: the value used when the setting is invalid (the most restrictive one)
 */
export function numEnv(name, def, opts) {
  const r = readNumEnv(name, def, opts);
  if (r.error) configErrors.push(r.error);
  return r.value;
}
/**
 * The same validation without recording an error: for settings read again at call time (they may change in
 * tests), so an invalid value can never turn into NaN (which passes every comparison) after start-up.
 * @returns {{value: number|null, error: string|null}}
 */
export function readNumEnv(name, def, { min = 0, max = Number.MAX_SAFE_INTEGER, minExclusive = false, failClosed }) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return { value: def, error: null };
  const s = String(raw).trim();
  const n = /^[+]?(\d+(\.\d*)?|\.\d+)$/.test(s) ? Number(s) : NaN;
  const low = minExclusive ? n > min : n >= min;
  if (!Number.isFinite(n) || !low || n > max) {
    return { value: failClosed, error: `${name}="${raw}" is invalid: expected a number ${minExclusive ? 'above' : 'from'} ${min}${max < Number.MAX_SAFE_INTEGER ? ` up to ${max}` : ''}` };
  }
  return { value: n, error: null };
}

/**
 * Canonical counterparty: lower case, no trailing dots, no port. "API.Shop.:8443" and "api.shop" are the
 * same merchant for budgets, lists, grants and the ledger. 0x addresses and grant scopes pass unchanged.
 * Pure (no environment): the config-file merge (configfile.js) uses it before any other module loads.
 */
export const normCounterparty = (v) => {
  const s = String(v ?? '').trim().toLowerCase();
  if (/^0x[0-9a-f]{40}$/.test(s) || s.startsWith('kyberswap:')) return s;
  return s.replace(/:\d{1,5}$/, '').replace(/\.+$/, '');
};
