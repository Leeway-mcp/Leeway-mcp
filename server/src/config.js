import { domainToASCII } from 'node:url';
import { createCanon } from './hosts-core.js';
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
 * LEEWAY_ELICIT (elicit.js, preview): `preview` turns on approvals opened from the chat client (MCP URL-mode
 * elicitation); unset or `off` keeps it off (the default). Anything else is a configuration error (the server refuses to
 * start) and reads as off. Deliberately not `on`: the feature has not had a red team yet.
 */
export function elicitSetting(env = process.env) {
  const v = String(env.LEEWAY_ELICIT ?? '').trim().toLowerCase();
  if (v === 'preview') return { on: true, error: null };
  if (['', 'off', 'false', '0', 'no'].includes(v)) return { on: false, error: null };
  return { on: false, error: `LEEWAY_ELICIT="${env.LEEWAY_ELICIT}" is invalid: expected preview or off` };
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

// canonCounterparty, normCounterparty and counterpartyEntryError: the rules are in hosts-core.js (isomorphic, also run by
// the site's policy playground), here over node:url's domainToASCII. Pure (no environment): the config-file merge
// (configfile.js) uses them before any other module loads.
export const { canonCounterparty, normCounterparty, counterpartyEntryError } = createCanon(domainToASCII);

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
