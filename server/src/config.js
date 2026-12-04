import { domainToASCII } from 'node:url';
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
 * Canonical counterparty: lower case, IDN in ASCII (domainToASCII), no trailing dots, no port, then canonicalised by
 * the URL parser (new URL('https://' + host).hostname), so the owner's entry and the host of a URL the agent pays
 * are the same string: "API.Shop.:8443", "api.shop" are one merchant, "bücher.example" is "xn--bcher-kva.example".
 * IPv6 keeps its brackets ("2001:db8::1" and "[2001:DB8:0::1]:443" are "[2001:db8::1]"). 0x addresses and grant
 * scopes pass unchanged. Returns null when the value is not a host the URL parser accepts as it is (a path, a space,
 * a wildcard, an invalid IPv4 address or IDN label).
 * Pure (no environment): the config-file merge (configfile.js) uses it before any other module loads.
 */
export function canonCounterparty(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return '';
  // 0x addresses (and short 0x identifiers, which the URL parser would read as an IPv4 number) and grant scopes
  if (/^0x[0-9a-f]+$/.test(s) || s.startsWith('kyberswap:')) return s;
  let h;
  const br = /^\[([0-9a-f:.]+)\](?::\d{1,5})?$/.exec(s);
  if (br) h = `[${br[1]}]`;
  else if ((s.match(/:/g) || []).length >= 2) { // a bare IPv6 address: its last group is not a port
    if (!/^[0-9a-f:.]+$/.test(s)) return null;
    h = `[${s}]`;
  } else {
    h = s.replace(/:\d{1,5}$/, '').replace(/\.+$/, '');
    if (/^0x[0-9a-f]+$/.test(h)) return h; // "0xabc….", "0xabc…:443": the same address
    if (!h || /[^\p{L}\p{M}\p{N}._-]/u.test(h)) return null;
    h = domainToASCII(h);
    if (!h) return null;
  }
  try { h = new URL(`https://${h}`).hostname.replace(/\.+$/, ''); } catch { return null; }
  return h || null;
}
/** canonCounterparty, or (for a value that is not a host) the trimmed lower-case value, which matches no valid entry. */
export const normCounterparty = (v) => canonCounterparty(v) ?? String(v ?? '').trim().toLowerCase();
/**
 * Why a list or budget entry can never match a counterparty, or null. It must canonicalise, and its canonical form
 * must canonicalise to itself (round-trip). Used for LEEWAY_DENYLIST, LEEWAY_ALLOWLIST and LEEWAY_COUNTERPARTY_LIMITS.
 */
export function counterpartyEntryError(v) {
  const c = canonCounterparty(v);
  if (!c) return 'not a host name, IP address or 0x address';
  const again = canonCounterparty(c);
  return again === c ? null : `does not round-trip ("${c}" canonicalises to "${again}")`;
}

/**
 * LEEWAY_CONTRACT_ALLOWLIST: comma or space separated entries
 *   [<chain>:]0x<address>[#<flag>[+<flag>...]]     flag: account | 0x<4-byte selector>
 * "#account" marks a Safe or smart account: only decoded execution calls whose inner calls are plain, and pinned
 * methods, are signed without a human. Selectors pin the only methods that may be called on the contract without a
 * human. A bare selector or "account" right after an entry that has a "#" continues that entry's flags, so
 * "base:0xabc…#0xa9059cbb,0x095ea7b3" pins two methods. Pure (no environment); chain names are checked by contracts.js.
 * @returns {{entries: {chain: string, address: string, account: boolean, methods: Set<string>|null}[], errors: string[]}}
 */
export function parseContractAllowlist(v) {
  const entries = [], errors = [];
  let prev = null;
  for (const item of String(v ?? '').split(/[,\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    if (prev && /^(0x[0-9a-f]{8}|account)$/.test(item)) {
      if (item === 'account') prev.account = true; else (prev.methods ??= new Set()).add(item);
      continue;
    }
    const m = /^(?:([a-z0-9-]+):)?(0x[0-9a-f]{40})(?:#(.*))?$/.exec(item);
    const flags = m?.[3] != null ? m[3].split('+') : [];
    if (!m || flags.some((x) => x !== 'account' && !/^0x[0-9a-f]{8}$/.test(x))) {
      errors.push(`LEEWAY_CONTRACT_ALLOWLIST entry "${item}" is invalid: expected 0x<address> or <chain>:0x<address>, optionally followed by #account and / or #0x<selector> method pins joined with + (base:0xabc…#account+0xa9059cbb)`);
      prev = null;
      continue;
    }
    const sels = flags.filter((x) => x !== 'account');
    const e = { chain: m[1] ?? '*', address: m[2], account: flags.includes('account'), methods: sels.length ? new Set(sels) : null };
    entries.push(e);
    prev = m[3] != null ? e : null;
  }
  return { entries, errors };
}
/** One allowlist entry in its canonical text form (flags joined with +, so it is one list item). */
export function formatAllowEntry(e) {
  const flags = [...(e.account ? ['account'] : []), ...(e.methods ?? [])];
  return `${e.chain === '*' ? '' : `${e.chain}:`}${e.address}${flags.length ? `#${flags.join('+')}` : ''}`;
}
