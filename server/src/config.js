import { domainToASCII } from 'node:url';
// Numeric settings from the environment, validated. A value that is not a finite number inside its range
// is a configuration error: the module that reads it gets a fail-closed fallback (it can never widen a
// limit), and the entry point refuses to start, naming the variable (see index.js).
// An empty string counts as unset (MCP Bundle forms send "" for untouched fields).
export const configErrors = [];

/** LEEWAY_MCP_APPS (card.js): on | off, default off. Anything else is a configuration error (the server refuses to start) and reads as off. */
export function mcpAppsSetting(env = process.env) {
  const v = String(env.LEEWAY_MCP_APPS ?? '').trim().toLowerCase();
  if (['on', 'true', '1', 'yes'].includes(v)) return { on: true, error: null };
  if (['', 'off', 'false', '0', 'no'].includes(v)) return { on: false, error: null };
  return { on: false, error: `LEEWAY_MCP_APPS="${env.LEEWAY_MCP_APPS}" is invalid: expected on or off` };
}

/**
 * LEEWAY_UNATTENDED: `deny` or `off` (default; unset or empty is off). With `deny`, nothing ever waits for a human:
 * every action the policy would park for an approval is refused at once with a clear reason (benchmarks, headless
 * agents, CI). It only turns a would-be approval into a refusal: it never turns a deny or a refusal into anything
 * else, and an allow stays an allow. Any other value is a configuration error (the server refuses to start) and reads
 * as `deny`, the stricter reading.
 */
export const UNATTENDED_REASON = 'unattended mode (LEEWAY_UNATTENDED=deny): this action needs a human approval and no human is available, so it is refused';
export function unattendedSetting(env = process.env) {
  const raw = env.LEEWAY_UNATTENDED;
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'deny') return { deny: true, error: null };
  if (v === '' || v === 'off') return { deny: false, error: null };
  return { deny: true, error: `LEEWAY_UNATTENDED="${raw}" is invalid: expected deny or off` };
}

/**
 * LEEWAY_NEW_RECIPIENT: `off` (default; unset or empty is off), `approve` or `deny`. A value transfer or x402 / MPP
 * payment to a counterparty the owner never dealt with (not on the allowlist or in the counterparty budgets, not owner
 * approved before, not named by an owner grant, session or intent mandate: policy.js recipientKnown) is parked for the
 * owner (`approve`) or refused (`deny`), the micro-allowance included. With LEEWAY_UNATTENDED=deny, `approve` reads as
 * `deny` (no human will ever decide). Any other value is a configuration error (the server refuses to start) and
 * reads as `deny`, the strictest reading.
 */
export const NEW_RECIPIENT_MODES = ['off', 'approve', 'deny'];
export function newRecipientSetting(env = process.env) {
  const raw = env.LEEWAY_NEW_RECIPIENT;
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'off') return { mode: 'off', error: null };
  if (v === 'approve' || v === 'deny') return { mode: v, error: null };
  return { mode: 'deny', error: `LEEWAY_NEW_RECIPIENT="${raw}" is invalid: expected off, approve or deny` };
}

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
export function readNumEnv(name, def, { min = 0, max = Number.MAX_SAFE_INTEGER, minExclusive = false, failClosed }, source = process.env) {
  const raw = source[name];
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
 * IPv6 keeps its brackets ("2001:db8::1" and "[2001:DB8:0::1]:443" are "[2001:db8::1]"), except the forms that carry
 * an IPv4 address and reach that IPv4 host: IPv4-mapped (::ffff:1.2.3.4), NAT64 (64:ff9b::1.2.3.4) and IPv4-compatible
 * (::1.2.3.4, not :: or ::1) are "1.2.3.4". 0x addresses and grant scopes pass unchanged. Returns null when the value
 * is not a host the URL parser accepts as it is (a path, a space, a wildcard, an invalid IPv4 address or IDN label),
 * or when a label is empty or starts or ends with a hyphen.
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
  if (!h) return null;
  if (h.startsWith('[')) return embeddedIPv4(h) ?? h;
  if (h.split('.').some((l) => !l || l.startsWith('-') || l.endsWith('-'))) return null;
  return h;
}
// The IPv4 address an IPv6 address (canonical, bracketed) carries, or null: ::ffff:0:0/96 (IPv4-mapped),
// 64:ff9b::/96 (NAT64) and ::/96 except :: and ::1 (IPv4-compatible).
function embeddedIPv4(h) {
  const parts = h.slice(1, -1).split('::');
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(':') : [], tail = parts.length === 2 ? (parts[1] ? parts[1].split(':') : []) : null;
  const g = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  if (g.length !== 8 || g.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  const n = g.map((x) => parseInt(x, 16));
  const zeros = (a, b) => n.slice(a, b).every((x) => x === 0);
  const mapped = zeros(0, 5) && n[5] === 0xffff;
  const nat64 = n[0] === 0x64 && n[1] === 0xff9b && zeros(2, 6);
  const compatible = zeros(0, 6) && (n[6] !== 0 || n[7] > 1);
  return mapped || nat64 || compatible ? `${n[6] >> 8}.${n[6] & 255}.${n[7] >> 8}.${n[7] & 255}` : null;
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
  if (/^0x[0-9a-f]*$/.test(c) && !/^0x[0-9a-f]{40}$/.test(c)) return 'a 0x address must have exactly 40 hex characters';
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
/**
 * LEEWAY_APPROVE_ALLOW (allowance pins, approvalpins.js): comma or space separated entries
 *   <chain>:<spender 0x address>:<token 0x address>:<max whole token units>   (the chain is required)
 * The same chain, spender and token given twice keep the LOWER max. Pure (no environment); chain names are checked by
 * approvalpins.js, like contracts.js checks the contract allowlist's.
 * @returns {{pins: {chain: string, spender: string, token: string, max: string}[], errors: string[]}}
 */
export function parseApprovePins(v, name = 'LEEWAY_APPROVE_ALLOW') {
  const pins = [], errors = [];
  const ADDR = /^0x[0-9a-f]{40}$/, ZERO = '0x' + '0'.repeat(40);
  for (const raw of String(v ?? '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean)) {
    const parts = raw.toLowerCase().split(':');
    const [chain, spender, token, max] = parts.length === 4 ? parts : [];
    // the chain is required (red team AL I-2): the same address on another chain may be another contract (CREATE2 /
    // CREATE3 deployers let anyone claim an address there)
    const why = parts.length === 3 ? 'name the chain: <chain>:<spender 0x address>:<token 0x address>:<max token units> (the same address can be a different contract on another chain)'
      : !spender ? 'expected <chain>:<spender 0x address>:<token 0x address>:<max token units>'
      : !/^[a-z0-9][a-z0-9-]*$/.test(chain) ? `"${chain}" is not a chain name`
      : !ADDR.test(spender) ? 'the spender is not a 0x address'
      : !ADDR.test(token) ? 'the token is not a 0x address'
      : spender === ZERO || token === ZERO ? 'the zero address cannot be pinned'
      : !/^\+?(\d+(\.\d*)?|\.\d+)$/.test(max) || !(Number(max) > 0) || !Number.isFinite(Number(max)) ? 'the max must be a positive number of token units'
      : null;
    if (why) { errors.push(`${name} entry "${raw}" is invalid: ${why}`); continue; }
    const m = max.replace(/^\+/, '');
    const same = pins.find((x) => x.chain === chain && x.spender === spender && x.token === token);
    if (same) { if (Number(m) < Number(same.max)) same.max = m; } else pins.push({ chain, spender, token, max: m });
  }
  return { pins, errors };
}
/** One allowance pin in its text form. */
export const formatPin = (x) => `${x.chain === '*' ? '' : `${x.chain}:`}${x.spender}:${x.token}:${x.max}`;
/** One allowlist entry in its canonical text form (flags joined with +, so it is one list item). */
export function formatAllowEntry(e) {
  const flags = [...(e.account ? ['account'] : []), ...(e.methods ?? [])];
  return `${e.chain === '*' ? '' : `${e.chain}:`}${e.address}${flags.length ? `#${flags.join('+')}` : ''}`;
}
