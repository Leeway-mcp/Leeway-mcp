import { domainToASCII } from 'node:url';
import { createCanon } from './hosts-core.js';
// Numeric settings from the environment, validated. A value that is not a finite number inside its range
// is a configuration error: the module that reads it gets a fail-closed fallback (it can never widen a
// limit), and the entry point refuses to start, naming the variable (see index.js).
// An empty string counts as unset (MCP Bundle forms send "" for untouched fields).
export const configErrors = [];

/**
 * LEEWAY_MCP_APPS (card.js): on | preview | off, default off. `on` is the read-only card (1.0.0). `preview` (1.5.0)
 * is the same card plus a button to the owner's own decision page for a pending approval; that page approves only with
 * the owner passphrase (docs/design/mcp-apps-cards.md). `preview` implies `on`. Anything else is a configuration error
 * (the server refuses to start) and reads as off.
 */
export function mcpAppsSetting(env = process.env) {
  const v = String(env.LEEWAY_MCP_APPS ?? '').trim().toLowerCase();
  if (v === 'preview') return { on: true, preview: true, error: null };
  if (['on', 'true', '1', 'yes'].includes(v)) return { on: true, preview: false, error: null };
  if (['', 'off', 'false', '0', 'no'].includes(v)) return { on: false, preview: false, error: null };
  return { on: false, preview: false, error: `LEEWAY_MCP_APPS="${env.LEEWAY_MCP_APPS}" is invalid: expected on, preview or off` };
}

/**
 * LEEWAY_PASSPORT_HEADER (passport.js, environment only): `on` adds the stored Agent Passport to every paid x402 request
 * (X-Leeway-Passport), so a merchant can see the agent is spend-limited; it shows the merchant the wallet addresses and
 * the limits. Unset or `off`: no header (the default). Anything else is a configuration error and reads as off.
 */
export function passportHeaderSetting(env = process.env) {
  const v = String(env.LEEWAY_PASSPORT_HEADER ?? '').trim().toLowerCase();
  if (v === 'on') return { mode: 'on', error: null };
  if (v === '' || v === 'off') return { mode: 'off', error: null };
  return { mode: 'off', error: `LEEWAY_PASSPORT_HEADER="${String(env.LEEWAY_PASSPORT_HEADER).slice(0, 40)}" is invalid: expected on or off (on shows the merchants you pay the wallet addresses and limits on your Agent Passport)` };
}
{ const s = passportHeaderSetting(); if (s.error) configErrors.push(s.error); }

/**
 * LEEWAY_ELICIT (elicit.js, preview): `preview` turns on approvals opened from the chat client (MCP URL-mode
 * elicitation); unset or `off` keeps it off (the default). Anything else is a configuration error (the server refuses to
 * start) and reads as off. Deliberately not `on`: the feature is a preview (one internal red team so far).
 */
export function elicitSetting(env = process.env) {
  const v = String(env.LEEWAY_ELICIT ?? '').trim().toLowerCase();
  if (v === 'preview') return { on: true, error: null };
  if (['', 'off', 'false', '0', 'no'].includes(v)) return { on: false, error: null };
  return { on: false, error: `LEEWAY_ELICIT="${env.LEEWAY_ELICIT}" is invalid: expected preview or off` };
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
 * LEEWAY_ALLOWLIST_PARTIES (1.11, opt-in): `off` (default; unset or empty is off) or `on`. On, LEEWAY_ALLOWLIST (and an
 * agent's own allowlist) binds every party of a spend, not only its counterparty (policy.js allowlistPartiesOf: the x402 /
 * MPP pay-to, the recipients and granted spenders a simulation traces, the spenders of a signed permit, an MCP gateway
 * payee). Any other value is a configuration error (the server refuses to start) and reads as `on`, the strictest reading.
 */
export function allowlistPartiesSetting(env = process.env) {
  const raw = env.LEEWAY_ALLOWLIST_PARTIES;
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'off') return { on: false, error: null };
  if (v === 'on') return { on: true, error: null };
  return { on: true, error: `LEEWAY_ALLOWLIST_PARTIES="${raw}" is invalid: expected on or off` };
}

/**
 * LEEWAY_X402_PAYTO_CHECK (policy.js payToCheckOf): what happens to an x402 / MPP payment whose pay-to imitates an
 * address this ledger paid (an x402 / MPP pay-to or an on-chain counterparty), a pay-to the same host was paid at, or a
 * configured counterparty (same first and last characters, a different address), and to one whose host was paid at
 * other pay-tos before ("seller changed pay-to"):
 *   `approve` (default; unset or empty): both need the owner (no micro-allowance, grant, session or mandate covers them);
 *   `deny`: a look-alike pay-to is refused, a changed pay-to still needs the owner;
 *   `off`: neither (the look-alike check on owner-known addresses, policy.js lookalikesOf, runs as before).
 * Environment only (configfile.js ENV_ONLY). Any other value is a configuration error and reads as `deny`.
 */
export const X402_PAYTO_MODES = ['approve', 'deny', 'off'];
export function x402PayToSetting(env = process.env) {
  const raw = env.LEEWAY_X402_PAYTO_CHECK;
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'approve') return { mode: 'approve', error: null };
  if (v === 'deny' || v === 'off') return { mode: v, error: null };
  return { mode: 'deny', error: `LEEWAY_X402_PAYTO_CHECK="${raw}" is invalid: expected approve, deny or off` };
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
 * LEEWAY_LEDGER_ROTATE_MB (policy.js ROTATE_BYTES, docs/LEDGER-SCALE.md): the size in MB at which the active ledger file is
 * rotated into a segment; 0 or unset: never (the default). A value that is not a number from 0 up to 1048576 is a
 * configuration error, as before. A value above 0 and below 1 MB is ignored with a warning (hands-on review 1.10, F7:
 * 0.0001 turned 300 appends into 194 segments, and config.env, which the agent can write, could set it): rotation stays
 * off, the default. `warning` is said at server start and in doctor.
 * @returns {{mb: number, error: string|null, warning: string|null}}
 */
export const LEDGER_ROTATE_MIN_MB = 1;
export function ledgerRotateSetting(env = process.env) {
  const r = readNumEnv('LEEWAY_LEDGER_ROTATE_MB', 0, { min: 0, max: 1 << 20, failClosed: 0 }, env);
  if (r.error) return { mb: 0, error: r.error, warning: null };
  if (r.value > 0 && r.value < LEDGER_ROTATE_MIN_MB) return { mb: 0, error: null, warning: `LEEWAY_LEDGER_ROTATE_MB=${String(env.LEEWAY_LEDGER_ROTATE_MB).trim().slice(0, 24)} is below the minimum of ${LEDGER_ROTATE_MIN_MB} MB: ignored, the ledger is not rotated (the default)` };
  return { mb: r.value, error: null, warning: null };
}
export const LEDGER_ROTATE_FIX = `set LEEWAY_LEDGER_ROTATE_MB to ${LEDGER_ROTATE_MIN_MB} or more (rotation at that size), or to 0 or unset it (no rotation)`;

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
