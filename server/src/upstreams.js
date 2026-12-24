// MCP spend firewall (preview): the upstream MCP servers Leeway sits in front of, and how each of their tools is treated.
// Design and threat notes: docs/design/mcp-spend-firewall.md.
//
//   LEEWAY_UPSTREAMS_FILE=/path/upstreams.json   (default ~/.leeway-mcp/upstreams.json; environment only)
//
// The file lists upstream MCP servers (a stdio command or a Streamable HTTP URL) and, per upstream, a small mapping of
// its tools: `read` (forwarded untouched), `spend` (decided by the policy, then forwarded and recorded; the mapping says
// where the amount, asset, payee and chain are in the arguments), `hold` (since 1.8: known, but every call waits for the
// owner, as for a tool nobody mapped) or `deny` (never forwarded). A tool the mapping does not name is `unmapped`: every
// call needs the owner. The upstream's own `readOnlyHint` annotation counts only when the
// owner opted in for that upstream (`trust_read_only_hint`), only for unmapped tools, never over a mapping.
//
// With an owner key, each entry carries the owner's signature over all its fields (`leeway-mcp upstream add` signs it);
// an entry added or edited without the key is refused. Without an owner key and without the opt-out
// (LEEWAY_UNKEYED_OWNER=agent-can-approve) no entry counts, exactly like the agent registry (agents.js): anything running
// as this OS user, the agent included, could have rewritten the mapping. Secrets never live in the file: `env_from`
// and `bearer_env` name environment variables of Leeway's own environment.
//
// Every add, replace and remove is also recorded in the hash-chained ledger (`upstream_changed`: the entry's SHA-256 or
// `removed`, a version per name, the owner's signature over both), so an older signed copy of an entry is refused at
// load: one the owner replaced since (a tightened mapping), or one whose name the owner removed. Entries that existed
// before these records are adopted once, at the first gateway start after the upgrade (`upstreams_adopted`).
//
// This module is configuration and argument reading (plus those ledger records); mcpgateway.js does the connecting and
// deciding.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readConfigFile, writeConfigFile, MAX_CONFIG_BYTES } from './configfile.js';
import { ownerKeyConfigured, ownerProofRequired, requireOwnerKey, proofFor, verifyProof, verifyOwnerSigBy, ownerKeyRefusedWhy } from './owner.js';
import { loadPresetDoc, presetMetaErrors, presetSummary } from './presets.js';
import { probationBinds } from './probation.js';
import { ledgerUpstreams, recordUpstreamChange } from './policy.js';
import { isSolanaAddress } from './hosts-core.js';
import { X402_USDC } from './data.js';

export const DEFAULT_UPSTREAMS_FILE = path.join(os.homedir(), '.leeway-mcp', 'upstreams.json');
/** Upstream names: no underscore, so `<upstream>__<tool>` splits one way only. */
export const UPSTREAM_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Tool names Leeway proxies (MCP tool-name characters, bounded so the namespaced name stays under 128). */
export const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
// a field name or value from upstreams.json (or a preset file) inside an error line: quoted as JSON, so a line break or a
// control code in it is written as an escape and cannot start a line of its own in the error list (review 180d, P3-A)
const quoted = (v, n) => JSON.stringify(String(v).slice(0, n));
export const SEP = '__';
export const RESERVED_NAMES = ['leeway'];
/** USD stablecoins valued 1:1. Every other asset is unpriced: a human decides. USDG: Paxos's Global Dollar, the dollar
 *  of Robinhood Chain (6 decimals), named by Oak Agent Kit's swap tool (preset oak-agent-kit-mcp). */
export const STABLES = ['USD', 'USDC', 'USDT', 'DAI', 'PYUSD', 'USDS', 'USDG'];
export const CLASSES = ['read', 'spend', 'hold', 'deny', 'execute'];
/** What an entry does with a tool its mapping does not name (`unmapped`): hold it for the owner (the default) or refuse it. */
export const UNMAPPED_MODES = ['hold', 'deny'];
export const MAX_AMOUNT = 1e15;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const SEG_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BAD_SEGS = new Set(['__proto__', 'prototype', 'constructor']);
const ASSET_RE = /^[A-Za-z0-9._-]{1,16}$/;
const CHAIN_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CTRL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const ENTRY_KEYS = new Set(['name', 'description', 'command', 'args', 'url', 'env_from', 'bearer_env', 'trust_read_only_hint', 'timeout_ms', 'tools', 'schemas', 'require_idempotency_key', 'agents', 'unmapped', 'createdAt', 'updatedAt', 'proof']);
const SPEC_KEYS = { read: new Set(['class', 'note']), hold: new Set(['class', 'note']), deny: new Set(['class', 'note']), spend: new Set(['class', 'note', 'amount', 'unit', 'decimals', 'asset', 'asset_path', 'asset_out_path', 'asset_out_tokens', 'hold_if_present', 'unread_ok', 'slippage_path', 'max_slippage_bps', 'payee', 'payee_format', 'chain', 'chain_path', 'action']), execute: new Set(['class', 'note', 'id_path', 'issued_by', 'result_id_path', 'ttl_sec', 'shared_issued_by']) };
/** An action ID an `execute` tool signs (Oak's actionId): what the gateway stores from a prepare answer and compares. */
export const ACTION_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
/** How long an action ID from a decided prepare call may be executed by default (`ttl_sec`), and the bounds. */
export const EXECUTE_TTL_DEFAULT_SEC = 900, EXECUTE_TTL_MIN_SEC = 10, EXECUTE_TTL_MAX_SEC = 86400;
const MAX_TOOLS = 256, MAX_UPSTREAMS = 16;
/** What a mapped payee may be (`payee_format`): `address` (the default) is either an EVM or a Solana address. */
export const PAYEE_FORMATS = ['address', 'evm', 'solana'];
const EVM_ADDR_RE = /^0[xX][0-9a-fA-F]{40}$/;
// isSolanaAddress lives in hosts-core.js (pure): the ledger (policy.js) keeps a Solana payee's case with it
export { isSolanaAddress };
/**
 * What a payee string is: `evm` (0x and 40 hex digits), `solana` (base58, 32 bytes) or `name` (anything else: an ENS
 * name, a basename, a cb.id name, an e-mail address, a provider's id). Leeway screens addresses only: the denylist,
 * the sanctions list and the malicious-address list cannot see where a name resolves.
 */
export function payeeKind(v) {
  const s = String(v ?? '').trim();
  if (EVM_ADDR_RE.test(s)) return 'evm';
  if (isSolanaAddress(s)) return 'solana';
  return 'name';
}

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** Whether `v` is an ISO-8601 date and time: a strict pattern, then a real date. */
export const isoTime = (v) => typeof v === 'string' && ISO_TIME_RE.test(v) && Number.isFinite(Date.parse(v));
/** A ledger or file time as the owner reads it: normalised to UTC ISO, never the text as it was written (review 180c). */
export const timeText = (v) => (isoTime(v) ? new Date(v).toISOString() : '(no valid time)');
const isLoopback = (h) => { const x = String(h).toLowerCase().replace(/^\[|\]$/g, ''); return x === 'localhost' || x === '::1' || /^127(\.\d{1,3}){3}$/.test(x); };

/** A path into tool arguments: dot-separated segments (`amount`, `payment.value`, `legs.0.amount`), at most 8. */
export function pathError(p) {
  if (typeof p !== 'string' || !p) return 'must be a non-empty string';
  const segs = p.split('.');
  if (segs.length > 8) return 'has more than 8 segments';
  for (const s of segs) {
    if (!SEG_RE.test(s)) return `segment ${quoted(s, 40)} is not letters, digits, _ or -`;
    if (BAD_SEGS.has(s)) return `segment "${s}" is not allowed`;
  }
  return null;
}
/**
 * The value at `p` in `obj` (own properties only, arrays by index only) and every array the path crossed (`arrays`:
 * where it is and how many elements it has). A path through an array reads one element: extractSpend refuses a call
 * whose array holds more than one (red team 1.8.0, P2-1). A digit segment indexes an array only: on an object (keys "0",
 * "1") the value is undefined and `notArray` names where (red team 1.8.0 re-test, N4).
 */
export function readPath(obj, p) {
  let cur = obj;
  const arrays = [];
  const segs = String(p).split('.');
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (Array.isArray(cur)) {
      arrays.push({ at: segs.slice(0, i).join('.') || '(arguments)', length: cur.length });
      if (!/^\d+$/.test(s)) return { value: undefined, arrays }; // never `length` or another array property
    } else if (/^\d+$/.test(s) && cur != null && typeof cur === 'object') return { value: undefined, arrays, notArray: segs.slice(0, i).join('.') || '(arguments)' };
    // a string, number or boolean where the path goes on: the mapping expected an object or an array there (round 3, R3-3)
    if (cur != null && typeof cur !== 'object') return { value: undefined, arrays, notContainer: { at: segs.slice(0, i).join('.'), type: typeof cur } };
    if (cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, s)) return { value: undefined, arrays };
    cur = cur[s];
  }
  return { value: cur, arrays };
}
/** The value at `p` in `obj` (own properties only, arrays by index), or undefined. */
export const getPath = (obj, p) => readPath(obj, p).value;

/** Why a stdio env name or bearer variable cannot be used, or null. Leeway's own settings never reach an upstream. */
const envNameError = (n) => (typeof n !== 'string' || !ENV_NAME_RE.test(n) ? 'is not an environment variable name'
  : /^LEEWAY_/i.test(n) ? 'is a Leeway setting: Leeway\'s own settings, keys and tokens are never passed to an upstream' : null);

/** Why `u` cannot be an upstream URL, or null: https, or plain http on loopback; no credentials, no fragment. */
export function upstreamUrlError(u) {
  let x;
  try { x = new URL(String(u)); } catch { return 'is not a URL'; }
  if (x.protocol !== 'https:' && x.protocol !== 'http:') return `must be https, not ${x.protocol}`;
  if (x.protocol === 'http:' && !isLoopback(x.hostname)) return 'plain http is allowed on loopback only (use https)';
  if (x.username || x.password) return 'must not carry credentials (use bearer_env)';
  if (x.hash) return 'must not have a fragment';
  return null;
}

/** Validation errors of one tool spec (`where` names it). */
function specErrors(spec, where) {
  const errs = [];
  if (!isObj(spec)) return [`${where}: must be an object with a "class"`];
  if (!CLASSES.includes(spec.class)) return [`${where}: class must be one of ${CLASSES.join(', ')}`];
  for (const k of Object.keys(spec)) if (!SPEC_KEYS[spec.class].has(k)) errs.push(`${where}: unknown field ${quoted(k, 40)} for class ${spec.class}`);
  if (spec.note != null && (typeof spec.note !== 'string' || spec.note.length > 200 || CTRL.test(spec.note))) errs.push(`${where}: note must be a short single-line string`);
  // execute (red team presets R1, H1): a tool that signs an action a prepare tool of the same upstream made (Oak's
  // oak_execute). Forwarded only for an action ID the gateway itself saw returned by a call of an `issued_by` tool it
  // decided (once, before `ttl_sec` runs out) and only with that one argument; any other call waits for the owner
  if (spec.class === 'execute') {
    // the ID is one top-level argument: the call may carry nothing else
    if (typeof spec.id_path !== 'string' || !SEG_RE.test(spec.id_path) || BAD_SEGS.has(spec.id_path)) errs.push(`${where}: id_path must name one top-level argument (letters, digits, _ or -)`);
    if (pathError(spec.result_id_path)) errs.push(`${where}: result_id_path (where a prepare answer names the action ID) ${pathError(spec.result_id_path)}`);
    if (!Array.isArray(spec.issued_by) || !spec.issued_by.length || spec.issued_by.length > 64 || spec.issued_by.some((t) => typeof t !== 'string' || !TOOL_NAME_RE.test(t)) || new Set(spec.issued_by).size !== spec.issued_by.length) errs.push(`${where}: issued_by must be a list of 1 to 64 distinct tool names (the tools whose answers issue the action IDs it signs)`);
    if (spec.shared_issued_by != null && typeof spec.shared_issued_by !== 'boolean') errs.push(`${where}: shared_issued_by must be true or false`);
    if (spec.ttl_sec != null && !(Number.isInteger(spec.ttl_sec) && spec.ttl_sec >= EXECUTE_TTL_MIN_SEC && spec.ttl_sec <= EXECUTE_TTL_MAX_SEC)) errs.push(`${where}: ttl_sec must be an integer from ${EXECUTE_TTL_MIN_SEC} to ${EXECUTE_TTL_MAX_SEC}`);
    return errs;
  }
  if (spec.class !== 'spend') return errs;
  const pe = pathError(spec.amount);
  if (pe) errs.push(`${where}: amount (the path of the amount in the arguments) ${pe}`);
  const unit = spec.unit ?? 'decimal';
  if (!['decimal', 'atomic'].includes(unit)) errs.push(`${where}: unit must be decimal or atomic`);
  if (unit === 'atomic' && !(Number.isInteger(spec.decimals) && spec.decimals >= 0 && spec.decimals <= 36)) errs.push(`${where}: unit atomic needs decimals (0-36)`);
  if (unit !== 'atomic' && spec.decimals != null) errs.push(`${where}: decimals applies to unit atomic only`);
  if ((spec.asset == null) === (spec.asset_path == null)) errs.push(`${where}: set exactly one of asset (a fixed symbol) or asset_path`);
  if (spec.asset != null && (typeof spec.asset !== 'string' || !ASSET_RE.test(spec.asset))) errs.push(`${where}: asset must be a symbol (letters, digits, . _ -, up to 16)`);
  if (spec.asset_path != null && pathError(spec.asset_path)) errs.push(`${where}: asset_path ${pathError(spec.asset_path)}`);
  if (spec.payee != null && pathError(spec.payee)) errs.push(`${where}: payee (a path) ${pathError(spec.payee)}`);
  if (spec.payee_format != null && !PAYEE_FORMATS.includes(spec.payee_format)) errs.push(`${where}: payee_format must be one of ${PAYEE_FORMATS.join(', ')}`);
  if (spec.payee_format != null && spec.payee == null) errs.push(`${where}: payee_format needs a payee`);
  if (spec.chain != null && spec.chain_path != null) errs.push(`${where}: set chain or chain_path, not both`);
  if (spec.chain != null && (typeof spec.chain !== 'string' || !CHAIN_RE.test(spec.chain))) errs.push(`${where}: chain must be a lower-case chain name`);
  if (spec.chain_path != null && pathError(spec.chain_path)) errs.push(`${where}: chain_path ${pathError(spec.chain_path)}`);
  if (spec.action != null && !['transfer', 'swap'].includes(spec.action)) errs.push(`${where}: action must be transfer or swap`);
  // asset_out_path: where a swap names the asset it buys (Oak's `to`, a stock ticker or token). The destination check of a
  // swap with no payee skips that one field (its name alone, `to`, reads as a destination), and nothing else
  if (spec.asset_out_path != null) {
    if (pathError(spec.asset_out_path)) errs.push(`${where}: asset_out_path ${pathError(spec.asset_out_path)}`);
    if (spec.action !== 'swap') errs.push(`${where}: asset_out_path applies to action swap only`);
    if (spec.payee != null) errs.push(`${where}: asset_out_path applies to a swap with no payee`);
    if ([spec.amount, spec.asset_path, spec.chain_path].includes(spec.asset_out_path)) errs.push(`${where}: asset_out_path must be a field of its own`);
  }
  // hold_if_present: fields whose presence means the mapped amount is not the whole order (a share quantity next to a
  // dollar amount): a call that sets any of them waits for the owner
  if (spec.hold_if_present != null) {
    if (!Array.isArray(spec.hold_if_present) || !spec.hold_if_present.length || spec.hold_if_present.length > 16 || spec.hold_if_present.some((p) => pathError(p))) errs.push(`${where}: hold_if_present must be a list of 1 to 16 argument paths`);
    else if (spec.hold_if_present.includes(spec.amount)) errs.push(`${where}: hold_if_present must not name the amount`);
  }
  // unread_ok (red team presets R3, L1): input fields the owner vouches cannot change what is bought, or who or how much is paid
  // (a client reference, the order type): the schema check does not count them as fields the mapping fails to read
  if (spec.unread_ok != null) {
    if (!Array.isArray(spec.unread_ok) || spec.unread_ok.length > 64 || spec.unread_ok.some((p) => pathError(p))) errs.push(`${where}: unread_ok must be a list of up to 64 argument paths`);
    else {
      // never a field the mapping reads or a parent of one (red team presets R4, L3: `order` over order.dollar_amount hid the
      // whole order object from the schema check), never a name that reads as an order size or a second amount (isSizeField,
      // in any segment: `share_count`, `opts.notional`): those belong in hold_if_present
      const read = mappedPaths(spec);
      const bare = (p) => String(p).split('.').filter((x) => !/^\d+$/.test(x)).join('.');
      if (spec.unread_ok.some((p) => read.has(bare(p)))) errs.push(`${where}: unread_ok must not name a field the mapping reads, or a parent of one`);
      const sized = spec.unread_ok.filter((p) => String(p).split('.').some((x) => isSizeField(x)));
      if (sized.length) errs.push(`${where}: unread_ok must not name a field that may size the order or carry another amount (${sized.slice(0, 5).join(', ')}): list it in hold_if_present`);
      // never a name that reads as who is paid (red team presets R7, L2: `beneficiary` vouched next to `to` was a second
      // recipient no list screened), nor one that switches how much is spent or received (R7, I3: use_full_balance,
      // close_position, max_spend, slippage, min_received), in any segment: those belong in the mapping or hold_if_present
      const payees = spec.unread_ok.filter((p) => !sized.includes(p) && String(p).split('.').some((x) => isPayeeField(x)));
      if (payees.length) errs.push(`${where}: unread_ok must not name a field that may say who is paid (${payees.slice(0, 5).join(', ')}): map it as the payee, or list it in hold_if_present`);
      const valued = spec.unread_ok.filter((p) => !sized.includes(p) && !payees.includes(p) && String(p).split('.').some((x) => isValueSwitchField(x)));
      if (valued.length) errs.push(`${where}: unread_ok must not name a field that may change how much is spent or received (${valued.slice(0, 5).join(', ')}): list it in hold_if_present`);
    }
  }
  // asset_out_tokens (red team presets R1, M2): the token addresses the owner lets a swap buy without asking. With the list
  // set (an empty list too), a token address in asset_out_path that is not on it waits for the owner: an unknown token may
  // be one whose only pool its deployer holds. A symbol is resolved by the upstream's own token list and is not affected
  if (spec.asset_out_tokens != null) {
    if (spec.asset_out_path == null) errs.push(`${where}: asset_out_tokens applies with an asset_out_path`);
    if (!Array.isArray(spec.asset_out_tokens) || spec.asset_out_tokens.length > 256 || spec.asset_out_tokens.some((t) => typeof t !== 'string' || !EVM_ADDR_RE.test(t))) errs.push(`${where}: asset_out_tokens must be a list of up to 256 token addresses (0x and 40 hex digits)`);
  }
  // max_slippage_bps (red team presets R1, M2): a swap whose slippage tolerance (slippage_path, in basis points) is above
  // the cap waits for the owner (a colluding sandwicher takes up to the tolerance)
  if (spec.slippage_path != null || spec.max_slippage_bps != null) {
    if (spec.slippage_path == null || spec.max_slippage_bps == null) errs.push(`${where}: set slippage_path and max_slippage_bps together`);
    if (spec.slippage_path != null && pathError(spec.slippage_path)) errs.push(`${where}: slippage_path ${pathError(spec.slippage_path)}`);
    if (spec.max_slippage_bps != null && !(Number.isInteger(spec.max_slippage_bps) && spec.max_slippage_bps >= 0 && spec.max_slippage_bps <= 10000)) errs.push(`${where}: max_slippage_bps must be an integer from 0 to 10000`);
    if (spec.action !== 'swap') errs.push(`${where}: max_slippage_bps applies to action swap only`);
    if (spec.slippage_path != null && [spec.amount, spec.asset_path, spec.chain_path, spec.asset_out_path, spec.payee].includes(spec.slippage_path)) errs.push(`${where}: slippage_path must be a field of its own`);
  }
  return errs;
}
/**
 * Errors of the `execute` tools of a mapping (`tools`: name -> spec) that only the whole mapping shows: each tool in
 * issued_by must be mapped spend or hold, so every action ID it signs comes from a call the gateway decided (a read tool's
 * answer is forwarded without a decision, an unmapped one may not exist). Two execute tools may not share an issued_by
 * tool unless both set `shared_issued_by: true` (red team presets R5, M1: a second execute tool of the same prepare signed
 * an action the owner denied through the first). The gateway keeps an action ID's held, denied and signed state per
 * upstream and ID, for every execute tool, so the flag only says the owner meant two tools to sign one prepare's IDs.
 */
export function executeErrors(tools, at) {
  const errs = [];
  if (!isObj(tools)) return errs;
  for (const [n, s] of Object.entries(tools)) {
    if (s?.class !== 'execute' || !Array.isArray(s.issued_by)) continue;
    for (const t of s.issued_by) {
      const c = typeof t === 'string' && Object.hasOwn(tools, t) ? tools[t]?.class : null;
      if (c !== 'spend' && c !== 'hold') errs.push(`${at} tool ${n}: issued_by names ${quoted(t, 64)}, which must be a tool of this mapping classed spend or hold (a call the gateway decides)`);
    }
  }
  const ex = Object.entries(tools).filter(([, s]) => s?.class === 'execute' && Array.isArray(s.issued_by));
  for (let i = 0; i < ex.length; i++) for (let j = i + 1; j < ex.length; j++) {
    const [a, sa] = ex[i], [b, sb] = ex[j];
    const both = sa.issued_by.filter((t) => sb.issued_by.includes(t));
    if (both.length && !(sa.shared_issued_by === true && sb.shared_issued_by === true)) errs.push(`${at} tools ${a} and ${b}: both are issued_by ${both.slice(0, 3).map((t) => quoted(t, 64)).join(', ')}: one prepare tool feeds one execute tool (or set "shared_issued_by": true on both, if both really sign the same actions)`);
    // shared tools sign the same action, so they read its ID at the same place of the prepare's answer (red team presets
    // R6, L2: two result paths armed two actions on one decided prepare)
    else if (both.length && sa.result_id_path !== sb.result_id_path) errs.push(`${at} tools ${a} and ${b}: shared_issued_by needs the same result_id_path on both (${quoted(sa.result_id_path, 64)} and ${quoted(sb.result_id_path, 64)}): one decided prepare is one action`);
  }
  return errs;
}

/** Validation errors of one upstream entry. */
export function entryErrors(e, where = 'upstream') {
  if (!isObj(e)) return [`${where}: must be an object`];
  const errs = [];
  const at = `${where}${typeof e.name === 'string' && UPSTREAM_NAME_RE.test(e.name) ? ` "${e.name}"` : ''}`;
  for (const k of Object.keys(e)) if (!ENTRY_KEYS.has(k)) errs.push(`${at}: unknown field ${quoted(k, 40)}`);
  if (typeof e.name !== 'string' || !UPSTREAM_NAME_RE.test(e.name)) errs.push(`${at}: name must be lower-case letters, digits and - (up to 32, no _)`);
  else if (RESERVED_NAMES.includes(e.name)) errs.push(`${at}: the name "${e.name}" is reserved`);
  if (e.description != null && (typeof e.description !== 'string' || e.description.length > 200 || CTRL.test(e.description))) errs.push(`${at}: description must be a short single-line string`);
  const hasCmd = e.command != null, hasUrl = e.url != null;
  if (hasCmd === hasUrl) errs.push(`${at}: set exactly one of command (stdio) or url (Streamable HTTP)`);
  if (hasCmd && (typeof e.command !== 'string' || !e.command.trim() || e.command.length > 512 || CTRL.test(e.command))) errs.push(`${at}: command must be a non-empty single-line string`);
  if (e.args != null) {
    if (!hasCmd) errs.push(`${at}: args applies to a stdio command only`);
    if (!Array.isArray(e.args) || e.args.length > 64 || e.args.some((a) => typeof a !== 'string' || a.length > 1024 || CTRL.test(a))) errs.push(`${at}: args must be up to 64 single-line strings`);
  }
  if (hasUrl) { const why = upstreamUrlError(e.url); if (why) errs.push(`${at}: url ${why}`); }
  if (e.env_from != null) {
    if (!hasCmd) errs.push(`${at}: env_from applies to a stdio command only`);
    if (!Array.isArray(e.env_from) || e.env_from.length > 32) errs.push(`${at}: env_from must be a list of up to 32 variable names`);
    else for (const n of e.env_from) { const why = envNameError(n); if (why) errs.push(`${at}: env_from ${quoted(n, 64)} ${why}`); }
  }
  if (e.bearer_env != null) {
    if (!hasUrl) errs.push(`${at}: bearer_env applies to a url upstream only`);
    const why = envNameError(e.bearer_env);
    if (why) errs.push(`${at}: bearer_env ${why}`);
  }
  if (e.trust_read_only_hint != null && typeof e.trust_read_only_hint !== 'boolean') errs.push(`${at}: trust_read_only_hint must be true or false`);
  if (e.timeout_ms != null && !(Number.isInteger(e.timeout_ms) && e.timeout_ms >= 1000 && e.timeout_ms <= 600000)) errs.push(`${at}: timeout_ms must be an integer from 1000 to 600000`);
  if (e.tools != null && !isObj(e.tools)) errs.push(`${at}: tools must be an object of tool name → { class, ... }`);
  else if (e.tools) {
    const names = Object.keys(e.tools);
    if (names.length > MAX_TOOLS) errs.push(`${at}: more than ${MAX_TOOLS} tools`);
    for (const t of names) {
      if (!TOOL_NAME_RE.test(t)) { errs.push(`${at}: tool name ${quoted(t, 64)} is not letters, digits, _ . - (up to 64)`); continue; }
      errs.push(...specErrors(e.tools[t], `${at} tool ${t}`));
    }
    errs.push(...executeErrors(e.tools, at));
  }
  // an ISO-8601 time as Leeway writes it (2026-12-20T10:01:00.000Z, or with an offset), never whatever Date.parse accepts:
  // V8 also takes "Dec 1 2026 (<anything>)", which carried terminal control codes into the owner's WARNINGs (review 180c)
  for (const k of ['createdAt', 'updatedAt']) if (e[k] != null && !isoTime(e[k])) errs.push(`${at}: ${k} must be an ISO time (YYYY-MM-DDTHH:MM:SS[.sss]Z)`);
  if (e.proof != null && !isObj(e.proof)) errs.push(`${at}: proof must be an object`);
  // pinned input schemas (SHA-256 of the canonical inputSchema per mapped tool), written by `upstream add` and
  // `upstream test --accept-schema`; covered by the owner signature like every other field
  if (e.schemas != null) {
    if (!isObj(e.schemas) || Object.keys(e.schemas).length > MAX_TOOLS) errs.push(`${at}: schemas must be an object of tool name → SHA-256`);
    else for (const [t, h] of Object.entries(e.schemas)) if (!TOOL_NAME_RE.test(t) || typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h)) errs.push(`${at}: schemas entry ${quoted(t, 64)} must map a tool name to a lower-case SHA-256`);
  }
  if (e.require_idempotency_key != null && typeof e.require_idempotency_key !== 'boolean') errs.push(`${at}: require_idempotency_key must be true or false`);
  if (e.unmapped != null && !UNMAPPED_MODES.includes(e.unmapped)) errs.push(`${at}: unmapped must be hold (every call of a tool the mapping does not name waits for the owner) or deny (refused)`);
  if (e.agents != null && (!Array.isArray(e.agents) || !e.agents.length || e.agents.length > 64 || e.agents.some((a) => typeof a !== 'string' || !AGENT_ID_RE.test(a)))) errs.push(`${at}: agents must be a non-empty list of agent ids (multi-agent mode: which agents may use this upstream)`);
  return errs;
}

/**
 * A stdio upstream's command and script paths as `upstream add` stores them: a relative path (`./server.js`, `..\\x`,
 * `bin/server`) is resolved against `cwd` (the owner's terminal), because the MCP client starts the gateway from a folder
 * of its own and a relative path would point elsewhere there. Notes name every script file this OS user can write: the
 * owner signature covers the path, not the file's contents, and the agent runs as the same user.
 */
export function resolveLaunch(entry, cwd = process.cwd()) {
  if (!entry || entry.command == null) return { entry, notes: [] };
  const looksRelative = (v) => typeof v === 'string' && !path.isAbsolute(v) && !v.startsWith('-') && (/^\.\.?[\\/]/.test(v) || (/[\\/]/.test(v) && !/^[a-z][a-z0-9+.-]*:/i.test(v) && fs.existsSync(path.resolve(cwd, v))));
  const fix = (v) => (looksRelative(v) ? path.resolve(cwd, v) : v);
  const out = { ...entry, command: fix(entry.command), ...(Array.isArray(entry.args) && { args: entry.args.map(fix) }) };
  const notes = [];
  for (const [was, now] of [[entry.command, out.command], ...(entry.args ?? []).map((a, i) => [a, out.args[i]])]) if (was !== now) notes.push(`${was} resolved to ${now}`);
  for (const f of [out.command, ...(out.args ?? [])]) {
    if (typeof f !== 'string' || !path.isAbsolute(f)) continue;
    let st = null; try { st = fs.statSync(f); } catch { continue; }
    if (!st.isFile()) continue;
    let writable = false; try { fs.accessSync(f, fs.constants.W_OK); writable = true; } catch { /* read-only for this user */ }
    if (writable) notes.push(`WARNING: ${f} can be changed by this OS user (and so by an agent running as it): the owner signature covers its path, not its contents. Keep the upstream's code where the agent cannot write, or run a pinned package version`);
  }
  return { entry: out, notes };
}

/** Parses upstreams.json text. Strict: any error and no upstream is used (fail closed, never a partial mapping). */
export function parseUpstreams(text, where = 'upstreams.json') {
  let doc;
  try { doc = JSON.parse(text); } catch (e) { return { upstreams: [], errors: [`${where} is not valid JSON (${String(e.message).slice(0, 120)})`] }; }
  if (!isObj(doc) || doc.version !== 1 || !Array.isArray(doc.upstreams) || Object.keys(doc).some((k) => k !== 'version' && k !== 'upstreams')) return { upstreams: [], errors: [`${where} must be {"version": 1, "upstreams": [...]}`] };
  const errors = [];
  if (doc.upstreams.length > MAX_UPSTREAMS) errors.push(`${where}: more than ${MAX_UPSTREAMS} upstreams`);
  doc.upstreams.forEach((e, i) => errors.push(...entryErrors(e, `${where} upstream #${i + 1}`)));
  const names = doc.upstreams.map((e) => e?.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) errors.push(`${where}: upstream name ${quoted(dup, 64)} appears twice`);
  return errors.length ? { upstreams: [], errors } : { upstreams: doc.upstreams, errors: [] };
}

/* ---------------- owner signature (same rule as agents.json) ---------------- */
const payloadOf = (e) => { const { proof, ...rest } = e; return { t: 'leeway-upstream', v: 1, ...rest }; };
/** True when the entry counts: a valid owner signature, or no proof required (no owner key, server opt-out). */
export const signedOk = (e) => !ownerProofRequired() || (e?.proof?.via === 'owner' && verifyProof(payloadOf(e), e.proof));
export const UPSTREAMS_NO_KEY_HINT = 'upstream entries need an owner key: without one they are not signed, and anything running as this OS user (the agent included) could have rewritten the tool mapping, so every upstream is refused. Run `leeway-mcp owner-key init` in your own terminal, then `leeway-mcp upstream add ...` again (it signs the entry); or set LEEWAY_UNKEYED_OWNER=agent-can-approve in the server environment to accept the risk';

/**
 * 1.9.0 probation (hands-on review 1.9.0, P1-5): an entry signed with an owner key on probation can only make the gateway
 * stricter. Its read and spend mappings become hold (every call waits for the owner; a spend mapping says how to read the
 * amount, and a wrong one would let a large transfer pass as a small one), deny stays deny, and the read-only hint does not
 * count. The entry itself is not changed: once the key is confirmed (or LEEWAY_OWNER=self), it applies as signed.
 */
export function probationStricter(e) {
  const tools = Object.fromEntries(Object.entries(e.tools ?? {}).map(([n, spec]) => [n, spec?.class === 'deny' ? spec : { class: 'hold' }]));
  const strict = { ...e, tools, trust_read_only_hint: false, probation: true };
  asSigned.set(strict, e);
  return strict;
}
// the entry as signed (and as in the file) behind a probation copy: what a record names (its hash) and what `upstream
// adopt` and `--replace` start from are the entry itself, never the stricter view the gateway applies
const asSigned = new WeakMap();
export const signedEntryOf = (e) => asSigned.get(e) ?? e;

/** Where the file is (environment only). */
export const upstreamsFile = (env = process.env) => (String(env.LEEWAY_UPSTREAMS_FILE ?? '').trim() ? path.resolve(String(env.LEEWAY_UPSTREAMS_FILE).trim()) : DEFAULT_UPSTREAMS_FILE);

/* ---------------- the ledger records (rollback and resurrection of an older signed entry) ---------------- */
/** The SHA-256 of an entry as the ledger records it: every field but the signature, canonical JSON. */
export const entryHash = (e) => { const { proof, ...rest } = e ?? {}; return crypto.createHash('sha256').update(canonicalJson(rest)).digest('hex'); };
const HEX64 = /^[0-9a-f]{64}$/;
/** The fields of an entry that say who may use it and how (`presets apply --replace` keeps them): signed in each record. */
export const SCOPE_KEYS = ['agents', 'require_idempotency_key', 'timeout_ms'];
export const scopeOf = (e) => Object.fromEntries(SCOPE_KEYS.filter((k) => e?.[k] !== undefined).map((k) => [k, e[k]]));
// The record format (`rv`). 2 (since review 180b, P3-A): the owner signs, with the entry's hash and version, the seq and
// hash of the ledger entry the record follows (`after`), so the record verifies only at that place in this ledger: one
// copied from another state folder that uses the same owner key, or moved within this ledger, does not count. Records
// without it (format 1: written by 1.6.0, 1.7.0 and 1.8.0 builds from before this fix, none on npm) do not count either:
// an entry only they vouch for is refused as not recorded until the owner confirms it (`upstream adopt <name>`).
export const RECORD_FORMAT = 2;
const changePayload = (r) => ({ t: 'leeway-upstream-change', v: RECORD_FORMAT, name: r.name, version: r.version, entryHash: r.removed === true ? null : r.entryHash, removed: r.removed === true, after: { seq: r.after?.seq ?? null, hash: r.after?.hash ?? null }, scope: r.removed === true || !isObj(r.scope) ? null : r.scope });
const unboundPayload = (r) => ({ t: 'leeway-upstream-change', v: 1, name: r.name, version: r.version, entryHash: r.removed === true ? null : r.entryHash, removed: r.removed === true });
// `at` too: Leeway writes an ISO time on every entry, so a record with other text there was not written by it and does
// not count, as any malformed record (review 180c, P3-1)
const wellFormed = (r) => UPSTREAM_NAME_RE.test(String(r?.name)) && Number.isSafeInteger(r.version) && r.version >= 1 && (r.removed === true ? r.entryHash == null : HEX64.test(String(r.entryHash))) && isoTime(r.at);
// at its place in this ledger: `after` names the entry just before it (its `prev` is that entry's hash, which the verified
// hash chain guarantees)
const bound = (r) => r.rv === RECORD_FORMAT && isObj(r.after) && Number.isSafeInteger(r.after.seq) && r.after.seq === r.seq - 1 && typeof r.after.hash === 'string' && r.after.hash === r.prev;
const ownerSigned = (r) => r.proof?.via === 'owner' && bound(r) && verifyProof(changePayload(r), r.proof);
/**
 * Whether ledger entry `r` is an upstream record (`upstream_changed`, format 2) signed by the owner key `keyB64` at its
 * place in its ledger: what `upstream add`, `remove`, `adopt` and `presets apply` write. The owner state anchors a
 * ledger of only such entries as a new one (ownerstate.js; review 180c, P3-3).
 */
export const ownerRecordBy = (r, keyB64) => r?.kind === 'upstream_changed' && wellFormed(r) && r.proof?.via === 'owner' && bound(r) && verifyOwnerSigBy(keyB64, changePayload(r), r.proof);
/**
 * What the ledger records about upstream entries.
 * - `byName`: per name, the records that count, in ledger order: with an owner key, only records the owner key signed at
 *   their place in this ledger; without one (the opt-out), every well-formed record (none can be told from another).
 * - `unverifiedRemovals` (owner key only): per name, the last removal record the owner key did not sign. It still takes
 *   the upstream away when it comes after the owner's last record for that name (fail closed), and is shown as written by
 *   something running as the OS user, never as the owner's (review 180b, P3-C).
 * - `adoption`: the first `upstreams_adopted` entry before the first record that counts (the entries that existed before
 *   these records). Never signed: the gateway's first start (or the first add or remove) writes it, and so could anything
 *   running as the OS user, so an entry it alone vouches for stays "not confirmed" until the owner confirms it
 *   (`upstream adopt`, a signed record) (review 180b, P3-B).
 * - `open`: neither an adoption nor a record that counts yet. A malformed, unsigned or other ledger's record does not
 *   close it (review 180b, P3-B: before, any `upstream_changed` line did, and every entry was refused).
 * - `ignored`: records that do not count (malformed, not signed by the owner key at their place in this ledger, a second
 *   adoption); `unbound`: names with records signed in format 1 (not bound to the ledger).
 */
function recordState(records) {
  const keyed = ownerProofRequired();
  const byName = new Map(), unverifiedRemovals = new Map(), unbound = new Set();
  let firstChange = Infinity, ignored = 0;
  const adopts = [];
  for (const r of records ?? []) {
    if (r?.kind === 'upstream_changed') {
      if (!wellFormed(r)) { ignored++; continue; }
      if (!keyed || ownerSigned(r)) {
        if (r.seq < firstChange) firstChange = r.seq;
        if (!byName.has(r.name)) byName.set(r.name, []);
        byName.get(r.name).push(r);
        continue;
      }
      if (r.proof?.via === 'owner' && r.rv == null && verifyProof(unboundPayload(r), r.proof)) unbound.add(r.name);
      if (r.removed === true) unverifiedRemovals.set(r.name, r);
      else ignored++;
    } else if (r?.kind === 'upstreams_adopted') adopts.push(r);
  }
  let adoption = null;
  for (const a of adopts) {
    if (adoption || !(a.seq < firstChange) || !isoTime(a.at)) { ignored++; continue; }
    const hashes = new Map();
    for (const x of a.entries ?? []) if (UPSTREAM_NAME_RE.test(String(x?.name)) && HEX64.test(String(x?.entryHash)) && !hashes.has(x.name)) hashes.set(x.name, x.entryHash);
    adoption = { seq: a.seq, at: a.at, hashes };
  }
  return { byName, unverifiedRemovals, unbound, ignored, adoption, open: !adoption && firstChange === Infinity };
}
const lastOf = (recs) => (recs.length ? recs.reduce((a, b) => (b.seq > a.seq ? b : a)) : null);
const IF_YOURS = (name) => `If the entry in the file is yours, apply it again: \`leeway-mcp upstream add ${name} ... --replace\`, or for a preset \`leeway-mcp upstream presets apply <preset> --name ${name} --replace\` (either signs and records it). If it is not, something running as your OS user (the agent?) restored it: see docs/AGENT_PROOF.md`;
const ADOPT_HINT = (name) => `If the entry in the file is yours, check it (\`leeway-mcp upstream list\`), then confirm it with the owner key: \`leeway-mcp upstream adopt ${name}\`. If it is not, something running as your OS user (the agent?) wrote it: see docs/AGENT_PROOF.md`;
const UNSIGNED_ADOPTION = 'not signed by the owner key: the first gateway start (or the first `upstream add` or `remove`) writes it, and so could anything running as your OS user';
/**
 * Why the ledger does not let entry `e` (signed) be used, or null. `state`: recordState of the ledger's records.
 * `adoptable`: the owner may confirm the entry in the file as it is (`upstream adopt <name>`): no record of the owner's
 * says otherwise.
 */
function ledgerProblem(state, e) {
  const name = e.name, h = entryHash(e);
  const recs = state.byName.get(name) ?? [];
  // the opt-out (no owner key): any process may write the file and the ledger, so the records prove nothing about who
  // changed what; an entry written by hand stays usable as before, and only a copy of a version the ledger records as
  // replaced or removed (a restored backup, an old copy put back) is refused
  if (!ownerProofRequired()) {
    if (!recs.length) return null;
    const max = Math.max(...recs.map((r) => r.version));
    const top = recs.filter((r) => r.version === max);
    if (top.some((r) => r.removed !== true && r.entryHash === h)) return null;
    const older = recs.find((r) => r.version < max && r.entryHash === h);
    if (!older) return null;
    const gone = top.find((r) => r.removed === true);
    return { why: gone ? `removed (ledger entry ${gone.seq}, ${timeText(gone.at)}; without an owner key a record does not show who wrote it): a copy of the entry from before that is not used. To use it again, add it again: \`leeway-mcp upstream add ${name} ...\`` : `an older copy of the entry (version ${older.version} of ${max} the ledger records, ledger entry ${older.seq}): it is not used. ${IF_YOURS(name)}` };
  }
  const last = lastOf(recs);
  // a removal the owner key did not sign, after the owner's last record for the name: the upstream stays off (it only takes
  // an upstream away), and it is never presented as the owner's (review 180b, P3-C)
  const ur = state.unverifiedRemovals.get(name);
  if (ur && (!last || ur.seq > last.seq)) {
    const yoursNow = !last || (last.removed !== true && last.entryHash === h);
    return { why: `removed by a ledger record NOT signed by the owner key (ledger entry ${ur.seq}, ${timeText(ur.at)}): something running as your OS user wrote it, not you, and the upstream is off until you apply it again. ${yoursNow ? ADOPT_HINT(name) : IF_YOURS(name)}`, adoptable: yoursNow, unverifiedRemoval: true };
  }
  if (!recs.length) {
    const a = state.adoption?.hashes.get(name);
    const unbound = state.unbound.has(name) ? ' Its records were written by a Leeway build that does not bind them to this ledger (1.6.0, 1.7.0 or 1.8.0 from before review 180b), and they no longer count.' : '';
    if (a) return a === h ? null : { why: `not the entry the adoption record names (ledger entry ${state.adoption.seq}, ${timeText(state.adoption.at)}; that record is ${UNSIGNED_ADOPTION}): it is not used.${unbound} ${ADOPT_HINT(name)}`, adoptable: true };
    if (state.open) return null; // the adoption is still to come: the entries in the file now are the ones it records
    return { why: `not recorded in the ledger (added with a Leeway version that does not record upstream changes, or restored from a copy after its removal): it is not used.${unbound} ${ADOPT_HINT(name)}`, adoptable: true };
  }
  const max = Math.max(...recs.map((r) => r.version));
  const top = recs.filter((r) => r.version === max);
  const gone = top.find((r) => r.removed === true);
  if (gone) return { why: `removed by the owner (ledger entry ${gone.seq}, ${timeText(gone.at)}, signed with the owner key): an entry under this name in the file is not used. To use it again, add it again: \`leeway-mcp upstream add ${name} ...\`` };
  if (top.some((r) => r.entryHash !== top[0].entryHash)) return { why: `the ledger records two different entries as its latest version (v${max}): it is not used. ${IF_YOURS(name)}` };
  if (top[0].entryHash !== h) return { why: `not the latest version the owner recorded for it (v${max}, ledger entry ${top[0].seq}, ${timeText(top[0].at)}): an older copy of the entry, or one changed with a Leeway version that does not record upstream changes. It is not used. ${IF_YOURS(name)}` };
  return null;
}

/**
 * The upstreams as the gateway may use them. `upstreams`: valid, signed (or no proof required) and the latest version the
 * ledger records for their name; `refused`: entries without a valid signature, or that the ledger does not let count
 * (`ledger: true`: an older copy of a replaced or removed entry; `adoptable`: the owner may confirm the entry in the file
 * with `upstream adopt <name>`); `errors`: file problems (then nothing is usable).
 * `adopt` (the gateway start): when the ledger has no upstream record yet (the first start after the upgrade), the
 * entries in the file are recorded once (`adopted`: their names); without it, `pending` says the adoption is to come.
 * `unconfirmed`: entries used only because the (unsigned) adoption record names them, until the owner confirms them;
 * `ignored`: ledger records about upstreams that do not count (with an owner key: not signed by it for this ledger).
 * `binds` (doctor, which applies no owner trust to its own process): whether probation bounds an entry with this proof;
 * by default this process's probation (probation.js probationBinds).
 */
export function loadUpstreams(env = process.env, { adopt = false, binds = probationBinds } = {}) {
  const none = { upstreams: [], refused: [], adopted: [], pending: false, unconfirmed: [], ignored: 0 };
  const file = upstreamsFile(env);
  const f = readConfigFile(file, { what: 'upstreams file' });
  if (f.errors.length) return { file, exists: f.exists, ...none, errors: f.errors };
  if (!f.exists || f.text == null) return { file, exists: false, ...none, errors: [] };
  const r = parseUpstreams(f.text, file);
  if (r.errors.length) return { file, exists: true, ...none, errors: r.errors };
  let L = ledgerUpstreams();
  let state = recordState(L.records);
  let adopted = [], adoptError = null;
  if (adopt && !L.distrust && state.open && r.upstreams.length) {
    try {
      const rec = adoptEntries(r.upstreams);
      if (rec) adopted = r.upstreams.map((e) => e.name);
    } catch (e) { adoptError = String(e?.message ?? e); }
    L = ledgerUpstreams();
    state = recordState(L.records);
  }
  const keyed = ownerProofRequired();
  const upstreams = [], refused = [], unconfirmed = [];
  for (const e of r.upstreams) {
    if (signedOk(e)) {
      const p = L.distrust ? { why: L.distrust } : ledgerProblem(state, e);
      if (p) refused.push({ name: e.name, why: p.why, ledger: true, ...(p.adoptable && { adoptable: true }), ...(p.unverifiedRemoval && { unverifiedRemoval: true }) });
      else {
        upstreams.push(binds(e.proof) ? probationStricter(e) : e);
        if (keyed && !L.distrust && !(state.byName.get(e.name) ?? []).length && state.adoption?.hashes.has(e.name)) unconfirmed.push({ name: e.name, seq: state.adoption.seq, at: state.adoption.at, updatedAt: e.updatedAt ?? null, entryHash: entryHash(e) });
      }
    }
    // a signed entry refused only because no owner key counts in this process (an owner key change is held, or the owner
    // state cannot be verified) says so: the entry is not the problem (hands-on review of 1.6.0, P3-2)
    else if (e?.proof?.via === 'owner' && ownerKeyRefusedWhy()) refused.push({ name: e.name, why: `not usable while no owner key counts in this process: ${ownerKeyRefusedWhy()} (\`leeway-mcp owner-key changes\` lists held changes)`, keyHeld: true });
    else refused.push({ name: e.name, why: ownerKeyConfigured() ? 'no valid owner signature (added or edited without the owner key)' : UPSTREAMS_NO_KEY_HINT, ...(ownerKeyConfigured() && { unsigned: true }) });
  }
  return { file, exists: true, upstreams, refused, errors: [], adopted, pending: !L.distrust && state.open && r.upstreams.length > 0, unconfirmed, ignored: keyed && !L.distrust ? state.ignored : 0, ...(adoptError && { adoptError }) };
}
/**
 * What the owner does about a refused entry, or null (doctor's fix line, `upstream adopt`, the gateway's refusal). An entry
 * without the owner signature (`upstream add` before the owner key existed, under the opt-out) gets it only from a new
 * `upstream add --replace` with the key: `upstream adopt` confirms signed entries only, so naming it there was a dead end
 * (hands-on review of the 1.9.0 release head, P4-5).
 */
export function refusedFix(r) {
  const n = r?.name ?? '<name>';
  if (r?.keyHeld) return '`leeway-mcp owner-key changes` lists the held owner key change: the entry is usable again once it is confirmed, or with the anchored owner key';
  if (r?.adoptable) return `check it (\`leeway-mcp upstream list\`), then confirm it with the owner key: \`leeway-mcp upstream adopt ${n}\``;
  if (r?.unsigned) return `if you added it yourself before the owner key existed (under the opt-out), check it with \`leeway-mcp upstream list\`, then add it again with the owner key: \`leeway-mcp upstream add ${n} ... --replace\` (from a preset: \`leeway-mcp upstream presets apply <preset> --name ${n} --replace\`). \`upstream adopt\` cannot confirm an entry without an owner signature. If you did not add it, something running as your OS user did: \`leeway-mcp upstream remove ${n}\` (docs/AGENT_PROOF.md)`;
  if (r?.ledger) return `set the entry you mean with \`leeway-mcp upstream add ${n} ... --replace\` (owner key), or remove it: \`leeway-mcp upstream remove ${n}\``;
  return null;
}
/** The text of the WARNING for entries used on the (unsigned) adoption alone (gateway start, doctor, `upstream list`). */
export const unconfirmedText = (list) => `${list.map((x) => `${x.name}${x.updatedAt ? ` (updated ${timeText(x.updatedAt)})` : ''}`).join(', ')} ${list.length > 1 ? 'are' : 'is'} used as the adoption record (ledger entry ${list[0].seq}, ${timeText(list[0].at)}) names ${list.length > 1 ? 'them' : 'it'}, and that record is ${UNSIGNED_ADOPTION}: an older signed copy restored before it would be used too. Check ${list.length > 1 ? 'each' : 'it'} (\`leeway-mcp upstream list\`), then confirm with the owner key: \`leeway-mcp upstream adopt\``;
export const ignoredText = (n) => `${n} upstream record${n > 1 ? 's' : ''} in the ledger do${n > 1 ? '' : 'es'} not count: not signed by the owner key at ${n > 1 ? 'their' : 'its'} place in this ledger (written by something running as your OS user, copied from another ledger, or by a Leeway build from before records were bound to the ledger), malformed, or a second adoption`;
// the one adoption: the entries in the file when the ledger has no upstream record yet (re-checked under the ledger lock)
const adoptEntries = (list) => recordUpstreamChange((records) => (recordState(records).open && list.length ? { kind: 'upstreams_adopted', entries: list.map((e) => ({ name: e.name, entryHash: entryHash(e) })), by: 'load' } : null));
// an owner change of entry `name`: the next version for that name, signed with the owner key when one is configured and
// bound to the ledger entry it follows (`tip`: the seq and hash of the ledger's last entry, under the same lock)
function recordChange(name, { entry = null, signer = null, op }) {
  return recordUpstreamChange((records, { tip }) => {
    const st = recordState(records);
    const version = Math.max(0, ...(st.byName.get(name) ?? []).map((x) => x.version)) + 1;
    const rec = { name, version, ...(entry ? { entryHash: entryHash(entry), scope: scopeOf(entry) } : { removed: true }), rv: RECORD_FORMAT, after: { seq: tip.seq, hash: tip.hash } };
    const proof = proofFor(signer && typeof signer === 'object' ? signer : null, changePayload(rec));
    if (ownerKeyConfigured() && !proof) throw new Error('an owner key is configured: upstream changes must be signed with it (run `leeway-mcp upstream ...` in a terminal and enter the owner passphrase)');
    return { kind: 'upstream_changed', ...rec, op, ...(proof && { proof }), by: 'cli' };
  });
}

function readForWrite(file) {
  const f = readConfigFile(file, { what: 'upstreams file' });
  if (f.errors.length) throw new Error(f.errors.join('; '));
  if (!f.exists || f.text == null) return [];
  const r = parseUpstreams(f.text, file);
  if (r.errors.length) throw new Error(`the upstreams file has errors, fix them first:\n  ${r.errors.join('\n  ')}`);
  return r.upstreams;
}
function save(file, upstreams) {
  const text = JSON.stringify({ version: 1, upstreams }, null, 2) + '\n';
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new Error('the upstreams file would be larger than 64 KB');
  writeConfigFile(file, text);
}
function sign(e, signer) {
  const { proof, ...rest } = e;
  const p = proofFor(signer && typeof signer === 'object' ? signer : null, payloadOf(rest));
  if (ownerKeyConfigured() && !p) throw new Error('an owner key is configured: upstream changes must be signed with it (run `leeway-mcp upstream ...` in a terminal and enter the owner passphrase)');
  return p ? { ...rest, proof: p } : rest;
}

/**
 * Owner-only: add (or, with `replace`, replace) an upstream entry, signed with the owner key when one is configured.
 * `entry` is validated in full first; nothing is written on an error.
 */
export function addUpstream(entry, { signer = null, replace = false, env = process.env, now = Date.now() } = {}) {
  requireOwnerKey('upstream add');
  const file = upstreamsFile(env);
  const list = readForWrite(file);
  const i = list.findIndex((x) => x.name === entry?.name);
  if (i >= 0 && !replace) throw new Error(`an upstream named "${entry.name}" exists: use --replace to overwrite it`);
  const at = new Date(now).toISOString();
  const { proof, ...clean } = entry ?? {};
  const next = { ...clean, createdAt: i >= 0 ? list[i].createdAt ?? at : at, updatedAt: at };
  const errs = entryErrors(next, 'upstream');
  if (errs.length) throw new Error(errs.join('\n'));
  const signed = sign(next, signer);
  const out = i >= 0 ? list.map((x, j) => (j === i ? signed : x)) : [...list, signed];
  if (out.length > MAX_UPSTREAMS) throw new Error(`at most ${MAX_UPSTREAMS} upstreams`);
  // recorded in the ledger before the file is written (an older copy of the entry is refused from now on); the entries
  // that existed before these records are adopted first, once (`adopted`: the caller says so in a WARNING)
  const adopted = list.length && adoptEntries(list) ? list.map((x) => ({ name: x.name, updatedAt: x.updatedAt ?? null })) : [];
  const rec = recordChange(entry.name, { entry: signed, signer, op: i >= 0 ? 'replace' : 'add' });
  save(file, out);
  return { file, entry: signed, replaced: i >= 0, seq: rec?.seq ?? null, adopted };
}
/** Whether the (valid) upstreams file already has an entry named `name` (throws on a broken file). */
export const upstreamExists = (name, env = process.env) => readForWrite(upstreamsFile(env)).some((x) => x.name === name);
/**
 * What `presets apply --replace` may keep from the entry named `name` (review 180b, P3-D): null when there is none;
 * `verified`: the entry in the file is one the gateway would use (signed, the latest the ledger records), so its fields
 * are the owner's; otherwise `why` it is not, and `scope`: the values of SCOPE_KEYS in the owner's last signed record of
 * that name (null when there is none: an entry added before these records, or no owner key).
 */
export function replaceBase(name, env = process.env) {
  const cur = readForWrite(upstreamsFile(env)).find((x) => x.name === name) ?? null;
  if (!cur) return null;
  const u = loadUpstreams(env);
  const ok = u.upstreams.find((x) => x.name === name);
  // an entry used on the unsigned adoption record alone (ADOPTED, NOT CONFIRMED) is not one the owner's records vouch for:
  // shown and confirmed like an unverified one, never kept silently (review 180c, P3-5b); a verified one is compared as
  // the signed entry it was loaded from (1.9.0 after the 1.5.3 roster merge)
  const unconfirmed = Boolean(ok) && u.unconfirmed.some((x) => x.name === name);
  if (ok && !unconfirmed && entryHash(signedEntryOf(ok)) === entryHash(cur)) return { entry: cur, verified: true, why: null, scope: scopeOf(cur) };
  const why = unconfirmed ? `ADOPTED, NOT CONFIRMED by the owner key: it is used only because the unsigned adoption record names it. To keep its settings, confirm it first (\`leeway-mcp upstream adopt ${name}\`), then apply again` : u.refused.find((x) => x.name === name)?.why ?? 'not verified';
  let scope = null;
  const L = ledgerUpstreams();
  if (!L.distrust && ownerProofRequired()) {
    const last = lastOf(recordState(L.records).byName.get(name) ?? []);
    if (last && last.removed !== true && isObj(last.scope)) scope = Object.fromEntries(SCOPE_KEYS.filter((k) => last.scope[k] !== undefined).map((k) => [k, last.scope[k]]));
  }
  return { entry: cur, verified: false, why, scope, ...(unconfirmed && { unconfirmed: true }) };
}
/** Owner-only: remove an upstream entry (signed with the owner key when one is configured, as every change). */
export function removeUpstream(name, { signer = null, env = process.env } = {}) {
  requireOwnerKey('upstream remove');
  const file = upstreamsFile(env);
  const list = readForWrite(file);
  if (!list.some((x) => x.name === name)) throw new Error(`no upstream named "${name}"`);
  // recorded in the ledger first: an older copy of the entry is refused from now on
  const adopted = adoptEntries(list) ? list.map((x) => ({ name: x.name, updatedAt: x.updatedAt ?? null })) : [];
  const rec = recordChange(name, { signer, op: 'remove' });
  save(file, list.filter((x) => x.name !== name));
  return { file, seq: rec?.seq ?? null, adopted };
}
/**
 * Owner-only (`upstream adopt [<name>]`, review 180b, P3-B): records the entries in the file as they are with an owner-signed
 * record each (op `adopt`), so none is used on the unsigned adoption record alone. Without names: the entries waiting for
 * the first adoption, or used on the adoption record alone. With names: also an entry refused only because no record of
 * the owner's vouches for it (`adoptable`). Never one the owner's own records refuse (an older copy, a removed name: use
 * `upstream add --replace`), and never an entry without a valid owner signature.
 */
export function adoptPlan(names = [], env = process.env) {
  const u = loadUpstreams(env);
  if (u.errors.length) throw new Error(`${u.file}:\n  ${u.errors.join('\n  ')}`);
  if (!ownerProofRequired()) throw new Error('without an owner key there is nothing to confirm: no record is signed, and the upstreams file and the ledger prove nothing about who wrote them (docs/SPEND_FIREWALL.md)');
  const used = new Map(u.upstreams.map((e) => [e.name, e]));
  const take = [], refused = [];
  const want = names.length ? names : [...(u.pending ? u.upstreams.map((e) => e.name) : []), ...u.unconfirmed.map((x) => x.name)];
  for (const n of [...new Set(want)]) {
    if (used.has(n) && (u.pending || u.unconfirmed.some((x) => x.name === n))) { take.push({ entry: signedEntryOf(used.get(n)), state: u.pending ? 'not recorded yet' : 'used on the unsigned adoption record' }); continue; }
    if (used.has(n)) { refused.push({ name: n, why: 'already recorded by the owner: nothing to confirm' }); continue; }
    const r = u.refused.find((x) => x.name === n);
    if (!r) { refused.push({ name: n, why: 'no upstream by this name in the file' }); continue; }
    if (!r.adoptable) { refused.push({ name: n, why: `${r.why.split(': ')[0]}: not confirmed (a record of the owner's, or the signature, refuses it)`, fix: refusedFix(r) }); continue; }
    const e = readForWrite(u.file).find((x) => x.name === n);
    take.push({ entry: e, state: r.unverifiedRemoval ? 'off after a removal not signed by the owner key' : 'refused: no record of the owner\'s vouches for it' });
  }
  return { file: u.file, take, refused, pending: u.pending };
}
export function adoptUpstreams(names = [], { signer = null, env = process.env } = {}) {
  requireOwnerKey('upstream adopt');
  const plan = adoptPlan(names, env);
  if (!plan.take.length) return { ...plan, recorded: [] };
  // the one (unsigned) adoption first, while none exists: an entry this command leaves out stays as the adoption records it
  adoptEntries(readForWrite(plan.file));
  const recorded = [];
  for (const { entry } of plan.take) {
    const rec = recordChange(entry.name, { entry, signer, op: 'adopt' });
    recorded.push({ name: entry.name, seq: rec?.seq ?? null });
  }
  return { ...plan, recorded };
}

/* ---------------- classification and argument reading ---------------- */

/**
 * How Leeway treats tool `name` of upstream `entry`: { class: read|spend|deny|unmapped, spec, via }. `tool` is the
 * upstream's own listing of it (annotations), or null. A mapping always wins; the read-only annotation counts only
 * when the owner opted in for this upstream and the tool is unmapped and not marked destructive.
 */
export function classify(entry, name, tool = null) {
  const spec = entry?.tools && Object.hasOwn(entry.tools, name) ? entry.tools[name] : null;
  if (spec) {
    // hold: every call waits for the owner whatever its schema; deny: never forwarded. Neither needs a pin
    if (spec.class === 'hold' || spec.class === 'deny') return { class: spec.class, spec, via: 'mapping' };
    // a pinned schema that no longer matches: a read tool is treated as unknown (held), a spend tool keeps its mapping
    // but every call is held (mcpgateway.js); a deny stays a deny
    const drift = schemaDrift(entry, name, tool);
    if (drift && spec.class === 'read') return { class: 'unmapped', spec: null, via: 'schema_changed', drift };
    return { class: spec.class, spec, via: 'mapping', ...(drift && { drift }) };
  }
  // `unmapped: "deny"` (a preset for a server with hundreds of tools, or one that adds tools often): a tool the mapping does
  // not name is refused and not offered, instead of held for the owner on every call. Before the upstream's readOnlyHint:
  // with trust_read_only_hint too, an unnamed tool the upstream marks read-only is still refused (red team presets R1, L1)
  if (entry?.unmapped === 'deny') return { class: 'deny', spec: null, via: 'default' };
  const a = tool?.annotations;
  if (entry?.trust_read_only_hint === true && a?.readOnlyHint === true && a?.destructiveHint !== true) return { class: 'read', spec: null, via: 'annotation' };
  return { class: 'unmapped', spec: null, via: 'default' };
}

/**
 * SHA-256 of a tool's canonical input schema as the upstream lists it (null when the tool is not listed, or its schema is
 * nested deeper than CANON_DEPTH_MAX: never pinned, and a pinned tool reads as drifted: red team presets R4, I1).
 */
export const schemaDigest = (tool) => { if (!tool) return null; try { return argsDigest(tool.inputSchema ?? null); } catch { return null; } };
/** Whether a mapped tool's schema is pinned and compared: read, spend and execute tools (deny never runs, hold always waits). */
export const pinnable = (spec) => spec?.class === 'read' || spec?.class === 'spend' || spec?.class === 'execute';
/**
 * Pins for the mapped read, spend and execute tools the upstream lists now. A spend or execute tool whose mapping reads a
 * field its listed schema does not declare, or whose schema declares an order-size field the mapping does not read
 * (mappingFieldProblems), is never pinned: every call of it waits for the owner
 * until the mapping names the server's real field (red team presets R1, M1: `hold_if_present: quantity` against a schema
 * whose share field is `shares` was pinned, and a $1 order of 1000 shares passed)
 */
export function pinSchemas(entry, tools) {
  const out = {};
  const preset = presetOfEntry(entry);
  for (const [n, spec] of Object.entries(entry?.tools ?? {})) {
    if (!pinnable(spec)) continue;
    const t = tools.find((x) => x?.name === n);
    const d = t && !mappingFieldProblems(spec, t.inputSchema, preset?.inputs?.[n] ?? null).length ? schemaDigest(t) : null;
    if (d) out[n] = d;
  }
  return out;
}
/** Whether JSON schema `sc` declares the path `segs` (properties by name, array items by a digit segment; any branch of anyOf, oneOf or allOf). */
function schemaDeclares(sc, segs, depth = 0) {
  if (sc === true) return !segs.length;
  if (!isObj(sc) || depth > 12) return false;
  if (!segs.length) return true;
  const [s, ...rest] = segs;
  for (const b of [sc, ...['anyOf', 'oneOf', 'allOf'].flatMap((k) => (Array.isArray(sc[k]) ? sc[k] : []))]) {
    if (!isObj(b)) continue;
    if (/^\d+$/.test(s)) { for (const it of Array.isArray(b.items) ? b.items : [b.items]) if (schemaDeclares(it, rest, depth + 1)) return true; }
    else if (isObj(b.properties) && Object.hasOwn(b.properties, s) && schemaDeclares(b.properties[s], rest, depth + 1)) return true;
  }
  return false;
}
/**
 * The paths a spend or execute mapping reads that the tool's input schema (as the upstream lists it) does not declare,
 * each with its role: { path, role }. A field the schema lacks means the mapping was written for another schema: the
 * server's real amount, share quantity or slippage field is then read by nobody (red team presets R1, M1). A schema that
 * declares no properties declares none of them.
 */
export function mappedFieldsMissing(spec, inputSchema) {
  if (spec?.class !== 'spend' && spec?.class !== 'execute') return [];
  const want = spec.class === 'execute' ? [['id_path', spec.id_path]] : [['amount', spec.amount], ['payee', spec.payee], ['asset_path', spec.asset_path], ['chain_path', spec.chain_path], ['asset_out_path', spec.asset_out_path], ['slippage_path', spec.slippage_path], ...(Array.isArray(spec.hold_if_present) ? spec.hold_if_present.map((p) => ['hold_if_present', p]) : [])];
  return want.filter(([, p]) => typeof p === 'string' && p).filter(([, p]) => !schemaDeclares(inputSchema, p.split('.'))).map(([role, path]) => ({ path, role }));
}
// what in a field name sizes or values an order in other units than the mapped amount: shares, a fraction of a share,
// contracts, lots, a notional, a count, another amount, an amount in a chain's smallest unit, a leverage or a percentage
// of a balance, or "all of it" (red team presets R2, L2; R3, L1; R4, L4). Three rules, any one is enough:
//   SIZE_STEMS: a stem found anywhere in the name, also inside a lower-case compound the word split cannot cut
//     (`orderqty`, `ordersize`, `numshares`, `lotsize`, `positionsize`: the R2 rule, restored in R4);
//   SIZE_WORDS: a short word that is only matched as a whole word of the name (snake_case, camelCase, kebab-case, digits),
//     so `slot`, `pilot`, `account`, `community` or `weight` are not `lot`, `count`, `unit` or `wei`;
//   SIZE_NAMES: a whole name that means the whole balance (`max`, `all`, `useMax`, `sell_all`).
//   A fee, tip or gas price, a second amount in dollars or cash, a cost, total, collateral or margin (R5, L3) are words too,
//   and so are a ratio, a mult(iplier), a factor or lev(erage) (R6, L3). The name with its separators removed (`quan_tity`,
//   `q-t-y`, `qu.antity`, a name split by a space) is tested as well, as one word and for the stems.
// The name is folded first (foldName): compatibility forms (fullwidth, superscript), accents, invisible characters and
// Cyrillic or Greek letters that look Latin. A name that is still not ASCII after folding is never read as harmless.
const SIZE_STEMS = /qty|quantit|share|fraction|size|notional|volume|contracts|nominal|amount|leverage|lamport|satoshi|percent/i;
const SIZE_WORDS = new Set(['unit', 'units', 'contract', 'lot', 'lots', 'count', 'counts', 'amt', 'amts', 'amnt', 'qtty', 'shrs', 'sz', 'funds', 'value', 'values', 'wei', 'gwei', 'sats', 'pct', 'multiplier', 'notionals',
  'fee', 'fees', 'tip', 'tips', 'gas', 'cost', 'costs', 'total', 'totals', 'sum', 'usd', 'dollar', 'dollars', 'cash', 'collateral', 'margin', 'budget', 'principal', 'money',
  'ratio', 'ratios', 'mult', 'mults', 'factor', 'factors', 'lev']);
const SIZE_NAMES = new Set(['max', 'all', 'usemax', 'sendmax', 'sellmax', 'ismax', 'sellall', 'sendall', 'spendall', 'useall', 'entirebalance', 'fullbalance', 'wholebalance',
  's', 'q', 'n', 'x', 'num', 'number', 'howmany']);
// letters of other scripts that render like Latin ones (Cyrillic, Greek): `quantіty` with a Cyrillic і is `quantity`
const CONFUSABLE = Object.fromEntries([...'аaеeоoрpсcуyхxіiјjѕsһhԛqԝwӏlԁdѵvкkαaοoιiκkνvρpτtυuχxАAВBЕEКKМMНHОOРPСCТTХXЅSІIЈJԚQԜWΑAΒBΕEΖZΗHΙIΚKΜMΝNΟOΡPΤTΥYΧX'].reduce((a, ch, i, arr) => (i % 2 ? a : [...a, [ch, arr[i + 1]]]), []));
/** A field name as matched: NFKD, combining marks and invisible characters removed, look-alike letters mapped to Latin, NFKC. */
export const foldName = (name) => String(name).normalize('NFKD').replace(/[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/./gu, (c) => CONFUSABLE[c] ?? c).normalize('NFKC');
/** The words of a field name, lower case: `fractionalShares` and `fractional_shares` give fractional, shares. */
export const fieldWords = (name) => foldName(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+|(?<=[a-z])(?=[0-9])|(?<=[0-9])(?=[a-z])/).filter(Boolean);
/** Whether a field name reads as an order size or a second amount (SIZE_STEMS, SIZE_WORDS, SIZE_NAMES; non-ASCII after foldName). */
export const isSizeField = (name) => {
  const f = foldName(name);
  const joined = f.toLowerCase().replace(/[^a-z0-9]/g, '');
  return /[^\x20-\x7e]/.test(f) || SIZE_STEMS.test(f) || SIZE_STEMS.test(joined) || fieldWords(f).some((w) => SIZE_WORDS.has(w)) || SIZE_WORDS.has(joined) || SIZE_NAMES.has(joined);
};
// a field name that reads as who is paid or where the value goes (red team presets R7, L2): DEST_FIELD_RE (beneficiary,
// recipient, destination, receiver, any address, pay_to, send_to, to_wallet), a payout or refund, a delivery target, or the
// word `to` (refund_to, to_token: also what is bought). Never vouched in unread_ok: map it as the payee or hold on it.
// `account_number` (the account that pays) is not one
const PAYEE_STEMS = /beneficiar|recipient|receiver|payee|destination|payout|refund|deliver|onbehalf/i;
/** Whether a field name reads as a payee or a destination (DEST_FIELD_RE, PAYEE_STEMS, the word `to`; folded, separators removed too). */
export const isPayeeField = (name) => {
  const f = foldName(name);
  const joined = f.toLowerCase().replace(/[^a-z0-9]/g, '');
  return DEST_FIELD_RE.test(f) || DEST_FIELD_RE.test(joined) || PAYEE_STEMS.test(joined) || fieldWords(f).some((w) => w === 'to' || w === 'dest' || w === 'dst');
};
// a field name that switches how much is spent or received without being an amount (red team presets R7, I3): all of a
// balance or a position, a spending limit, the slippage or the least an order may receive, a reinvestment
const VALUE_SWITCH_STEMS = /fullbalance|entire|whole|everything|closeposition|closeall|liquidat|maxspend|spendlimit|spendcap|slippage|minreceiv|minimumreceiv|minout|minamountout|amountoutmin|minreturn|reinvest|compound/;
const VALUE_SWITCH_WORDS = new Set(['half', 'double', 'twice', 'close', 'flatten']);
/** Whether a field name may change how much is spent or received (VALUE_SWITCH_STEMS on the name without separators, VALUE_SWITCH_WORDS). */
export const isValueSwitchField = (name) => {
  const f = foldName(name);
  const joined = f.toLowerCase().replace(/[^a-z0-9]/g, '');
  return VALUE_SWITCH_STEMS.test(joined) || fieldWords(f).some((w) => VALUE_SWITCH_WORDS.has(w));
};
// kept for callers of 1.9 previews: the same rule as a test on a whole name
export const SIZE_FIELD_RE = { test: (name) => isSizeField(name) };
/**
 * The fields a spend tool's input schema declares, at any depth (properties, array items, any branch of anyOf, oneOf or
 * allOf), that the mapping does not read (amount, payee, asset, chain, bought asset, slippage, hold_if_present) and the
 * owner did not list as harmless (`unread_ok`, a path or a parent of it; a size name is never covered by it, also under a
 * listed parent). Each as { path, role }:
 *   'unread_size': the name reads as an order size or a second amount (isSizeField): a $1 order of 1000 shares would be
 *     forwarded at $1 (red team presets R2, L2; R3, L1). Looked for under unread objects too;
 *   'unread': any other unread field: every field a spend tool does not read must be vouched for, in unread_ok or by the
 *     preset's documented inputs (R3, L1; every spend tool since R5, L3). An unread object or array with fields is not
 *     named itself: its fields are, down to the leaves (R6, L3: the owner vouched `opts` blind, and opts.ratio went unread);
 *   'vouched_container': an unread_ok path the schema declares as an object or array with fields: the owner vouches for
 *     leaves only, one by one (R6, L3). Its fields are still looked at for size names;
 *   'too_large': path '(input schema)': the schema declares more than SCHEMA_WALK_MAX fields, not checked (R4, R5-I1).
 */
// the fields (properties, counted at every depth and in every branch) the walk reads; a schema with more is not checked
// (red team presets R5, I1: the budget counted walk steps, so a flat schema was too large from 10,000 fields). Schemas
// without properties (branches, items) are bounded apart, by SCHEMA_STEPS_MAX
const SCHEMA_WALK_MAX = 20000, SCHEMA_STEPS_MAX = 100000;
export function unreadSizeFields(spec, inputSchema, documented = null) {
  if (spec?.class !== 'spend' || !isObj(inputSchema)) return [];
  const read = mappedPaths(spec);
  const ok = Array.isArray(spec.unread_ok) ? spec.unread_ok : [];
  const doc = Array.isArray(documented) ? documented : [];
  // every spend tool is strict (red team presets R5, L3): a field it neither reads nor vouches for may carry a fee, a tip
  // or an amount in another unit under a name no word list knows. Vouched: a leaf the owner lists in unread_ok, a field
  // the preset's sources document (`inputs`: a path, or under `parent.*`, where the preset author vouched for everything
  // under the parent). A parent with fields is never vouched as a whole by the owner (R6, L3)
  const out = new Map();
  let budget = SCHEMA_WALK_MAX, steps = SCHEMA_STEPS_MAX;
  const tooLarge = () => out.set('(input schema)', { role: 'too_large' });
  // the field names a schema declares inside it (its properties, those of its items and of its anyOf, oneOf or allOf
  // branches, at any depth up to 8), at most 65: whether it is a parent with fields, and which, for the owner
  const fieldsOf = (sc, depth = 0, acc = new Set()) => {
    if (!isObj(sc) || depth > 8 || acc.size > 64) return acc;
    if (--steps < 0) { tooLarge(); return acc; }
    if (isObj(sc.properties)) for (const f of Object.keys(sc.properties)) { acc.add(f); if (acc.size > 64) return acc; }
    if (sc.items) for (const it of Array.isArray(sc.items) ? sc.items : [sc.items]) fieldsOf(it, depth + 1, acc);
    for (const kk of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(sc[kk])) for (const br of sc[kk]) fieldsOf(br, depth + 1, acc);
    return acc;
  };
  // underVouched: a parent the owner or the preset vouched for; only size names under it are flagged
  // at most 32 problems are kept, but the walk goes on, so a schema past the bounds is still too_large (R4, I1)
  const put = (p, v) => { if (out.size < 32) out.set(p, v); };
  const walk = (sc, at, depth, underVouched) => {
    if (!isObj(sc) || out.has('(input schema)')) return;
    if (depth > 8) {
      // nested deeper than the walk reads: an unread parent with fields there is named itself
      if (at && !underVouched && !read.has(at) && !out.has(at) && fieldsOf(sc).size) put(at, { role: 'unread' });
      return;
    }
    if (--steps < 0) { tooLarge(); return; }
    for (const b of [sc, ...['anyOf', 'oneOf', 'allOf'].flatMap((k) => (Array.isArray(sc[k]) ? sc[k] : []))]) {
      if (!isObj(b)) continue;
      if (b.items) for (const it of Array.isArray(b.items) ? b.items : [b.items]) walk(it, at, depth + 1, underVouched);
      if (b !== sc && b.items === undefined && !isObj(b.properties)) walk(b, at, depth + 1, underVouched);
      if (!isObj(b.properties)) continue;
      for (const [k, sub] of Object.entries(b.properties)) {
        if (--budget < 0) { tooLarge(); return; }
        const p = at ? `${at}.${k}` : k;
        if (out.has(p)) continue;
        // a path the mapping reads is walked, whatever unread_ok says; a size name is flagged before anything vouches for it
        // (red team presets R4, L3: `type` vouched hid type.quantity)
        if (read.has(p)) { walk(sub, p, depth + 1, false); continue; }
        if (isSizeField(k)) { put(p, { role: 'unread_size' }); continue; }
        const inner = fieldsOf(sub);
        if (underVouched || underWildcard(p, doc)) { if (inner.size) walk(sub, p, depth + 1, true); continue; }
        if (ok.includes(p)) {
          if (inner.size) { put(p, { role: 'vouched_container', fields: [...inner].slice(0, 8).map((f) => `${p}.${f}`), more: inner.size > 8 ? inner.size - 8 : 0 }); walk(sub, p, depth + 1, true); }
          continue;
        }
        // a parent with fields, unread or documented as a whole: its fields are named, down to the leaves
        if (inner.size) { walk(sub, p, depth + 1, false); continue; }
        if (doc.includes(p)) continue;
        put(p, { role: 'unread' });
      }
    }
  };
  walk(inputSchema, '', 0, false);
  const list = [...out].map(([path, v]) => ({ path, ...v }));
  return [...list.filter((f) => f.role === 'too_large'), ...list.filter((f) => f.role !== 'too_large')].slice(0, 32);
}
/**
 * What makes a spend or execute mapping unfit for the tool's listed input schema: the mapped paths the schema does not
 * declare (mappedFieldsMissing) and the order-size fields it declares that the mapping does not read (unreadSizeFields).
 * Such a tool is never pinned and every call of it waits for the owner.
 */
export const mappingFieldProblems = (spec, inputSchema, documented = null) => [...mappedFieldsMissing(spec, inputSchema), ...unreadSizeFields(spec, inputSchema, documented)];
/** The owner-facing text of mappingFieldProblems (`name`: the field names as shown). */
export function fieldProblemsText(fields, name = (x) => x) {
  const miss = fields.filter((f) => !['unread_size', 'unread', 'too_large', 'vouched_container'].includes(f.role)), size = fields.filter((f) => f.role === 'unread_size'), other = fields.filter((f) => f.role === 'unread'), box = fields.filter((f) => f.role === 'vouched_container');
  return [
    ...(fields.some((f) => f.role === 'too_large') ? [`the input schema declares more fields than Leeway checks (${SCHEMA_WALK_MAX}): its order-size fields cannot be read`] : []),
    ...(miss.length ? [`the mapping reads ${miss.map((f) => `${name(f.path)} (${f.role})`).join(', ')}, which the input schema does not declare: the mapping was written for another schema, so the field the server really uses there is read by nobody`] : []),
    ...(size.length ? [`the input schema declares ${size.map((f) => name(f.path)).join(', ')}, which may size the order or carry another amount and which the mapping does not read (add it to hold_if_present, or map the tool as hold)`] : []),
    ...(other.length ? [`the input schema declares ${other.map((f) => name(f.path)).join(', ')}, which the mapping does not read: a spend mapping must read every field or list it in unread_ok (only fields that cannot change what is bought, or who or how much is paid, never one that switches the unit of the amount, such as OKX tgtCcy or Kraken oflags)`] : []),
    ...(box.length ? [`unread_ok lists ${box.map((f) => `${name(f.path)} (fields: ${(f.fields ?? []).map(name).join(', ')}${(f.more ?? 0) ? ', …' : ''})`).join(', ')}, which the input schema declares with fields inside: list in unread_ok each field inside that cannot change what is bought, or who or how much is paid, not the parent`] : []),
  ].join('; ');
}
/**
 * Whether mapped tool `name` drifted from its pin: null when the entry pins nothing (an unpinned entry: doctor warns) or
 * the listed schema matches; else { pinned, current } (current null: the upstream does not list the tool now, pinned
 * null: the tool had no pin, e.g. it was not listed when the owner pinned).
 */
export function schemaDrift(entry, name, tool) {
  if (!entry?.schemas) return null;
  const pinned = Object.hasOwn(entry.schemas, name) ? entry.schemas[name] : null;
  const current = schemaDigest(tool);
  return pinned && pinned === current ? null : { pinned, current };
}

/**
 * Canonical JSON (keys sorted at every depth) and its SHA-256: what an approval for a call binds to. A value nested deeper
 * than CANON_DEPTH_MAX throws a RangeError (red team presets R4, I1: an upstream schema 2000 levels deep overflowed the
 * stack and took tools/list down for every upstream); callers fail closed for that value only.
 */
export const CANON_DEPTH_MAX = 256;
export function canonicalJson(v, depth = 0) {
  if (depth > CANON_DEPTH_MAX) throw new RangeError(`nested deeper than ${CANON_DEPTH_MAX} levels`);
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x, depth + 1)).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k], depth + 1)}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
export const argsDigest = (args) => crypto.createHash('sha256').update(canonicalJson(args ?? {})).digest('hex');

const DEC_RE = /^\d{1,24}(\.\d{1,36})?$/;
const ATOMIC_RE = /^\d{1,78}$/;
/** An atomic integer string as a decimal string with `decimals` places (trailing zeros dropped). */
export function atomicToDecimal(s, decimals) {
  const v = BigInt(s);
  if (!decimals) return v.toString();
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${v / base}${frac ? `.${frac}` : ''}`;
}
const oneLine = (v, n) => String(v).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').slice(0, n);
// what no address or payment name needs, and what a display or an upstream may drop without a trace: controls (C0, C1),
// format characters (bidi overrides and isolates, zero-width characters, the soft hyphen, BOM, tags), line and paragraph
// separators, every Default_Ignorable_Code_Point, the blanks that render as nothing and every space but U+0020
// (ENSIP-15 rejects them in names). A payee with one is refused, and its stripped form is what the lists screen (red team
// 1.8.0, P3-3: `0xdead…beef` plus U+200B was held as a "name", unscreened)
const PAYEE_INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\u2800\u3164\uffa0\u115f\u1160]/gu;
const typeName = (v) => (v === null ? 'null' : Array.isArray(v) ? 'an array' : typeof v === 'object' ? 'an object' : `a ${typeof v}`);
const ADDR_SCAN_MAX = 2000;
// the longest string Leeway scans for addresses; a longer one (or more than ADDR_SCAN_MAX values, or nesting deeper than 8)
// is not read, and the caller holds the call
const SCAN_STR_MAX = 65536;
/**
 * Every EVM or Solana address inside a string, in any form an upstream may still read as one (red team 1.8.0 round 3,
 * R3-1): the string folded (invisible characters removed, compatibility forms to ASCII, combining marks dropped), then
 * `0x` and 40 hex digits, or 40 hex digits as a word without `0x` (CAIP-10 `eip155:8453:0x…`, EIP-681 `ethereum:0x…@8453`,
 * padded with spaces), an address left-padded to a 32-byte word (`0x` + 24 zeros + the address, with or without `0x`: ABI
 * encoding, CCTP `mintRecipient`, Wormhole; red team 1.8.0 round 4, R4-1), and every base58 word that is a Solana address.
 * EVM addresses in lower case, each once. At most ADDR_PER_STRING_MAX + 1 distinct ones: more than ADDR_PER_STRING_MAX
 * means the string holds more addresses than Leeway screens, and the caller holds the call (red team 1.8.0 round 4, R4-3:
 * the cap counted repeats, so 16 copies of one address hid a 17th).
 */
export const ADDR_PER_STRING_MAX = 16;
export function findAddresses(s) {
  const f = String(s ?? '').slice(0, SCAN_STR_MAX).replace(PAYEE_INVISIBLE, '').normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFKC');
  const out = new Set();
  for (const m of f.matchAll(/(?<![0-9a-fA-F])(?:0[xX])?(?:0{24})?([0-9a-fA-F]{40})(?![0-9a-fA-F])/g)) { out.add(`0x${m[1].toLowerCase()}`); if (out.size > ADDR_PER_STRING_MAX) return [...out]; }
  for (const w of f.split(/[^1-9A-HJ-NP-Za-km-z]+/)) if (w.length >= 32 && w.length <= 44 && isSolanaAddress(w)) { out.add(w); if (out.size > ADDR_PER_STRING_MAX) break; }
  return [...out];
}
// the most distinct addresses Leeway screens in one call's arguments; more holds the call
const ADDR_FOUND_MAX = 64;
/**
 * Every EVM or Solana address inside the string values and the object keys of `v` (findAddresses; any depth up to 8, at
 * most ADDR_SCAN_MAX values; `skip`: paths not to read, `skipKey`: keys whose value is not read), and `tooBig` when
 * Leeway did not read or screen it all (more values, a deeper nesting, a string longer than SCAN_STR_MAX, more than
 * ADDR_PER_STRING_MAX addresses in one string or ADDR_FOUND_MAX in all). A key is read too (`{"0xdead…": "1000"}`: red
 * team 1.8.0 round 4, R4-3).
 */
export function addressesIn(v, { skip = new Set(), skipKey = null } = {}) {
  const found = new Set();
  let seen = 0, tooBig = false;
  const scan = (str) => {
    if (str.length > SCAN_STR_MAX) { tooBig = true; return; }
    const xs = findAddresses(str);
    for (const f of xs) found.add(f);
    if (xs.length > ADDR_PER_STRING_MAX || found.size > ADDR_FOUND_MAX) tooBig = true;
  };
  const walk = (x, at, depth) => {
    if (tooBig) return;
    if (++seen > ADDR_SCAN_MAX) { tooBig = true; return; }
    if (typeof x === 'string') { scan(x); return; }
    if (x == null || typeof x !== 'object') return;
    if (depth > 8) { tooBig = true; return; }
    // keys read one at a time (no copy of a huge array or object), stopping at the budget
    const arr = Array.isArray(x);
    const keys = arr ? null : Object.keys(x);
    const n = arr ? x.length : keys.length;
    for (let i = 0; i < n; i++) {
      const k = arr ? String(i) : keys[i];
      const p = at ? `${at}.${k}` : k;
      if (!arr) { scan(k); if (tooBig) return; }
      if (skip.has(p) || (skipKey && !arr && skipKey.test(k))) continue;
      walk(x[k], p, depth + 1);
      if (tooBig) return;
    }
  };
  walk(v, '', 0);
  return { found: [...found], tooBig };
}
// USD stablecoins named by token address (Coinbase send takes a contract address as the asset), per chain: Circle's USDC as
// pinned for x402 (data.js X402_USDC), and USDT and DAI on Ethereum. An address on another chain, or not listed, is not a
// symbol Leeway can price (red team 1.8.0 round 3, R3-4)
// the decimal places of each USD stablecoin Leeway values (USD: cents)
const STABLE_DECIMALS = { USD: 2, USDC: 6, USDT: 6, PYUSD: 6, DAI: 18, USDS: 18, USDG: 6 };
const STABLE_TOKENS = (() => {
  const t = {};
  for (const [chain, x] of Object.entries(X402_USDC)) (t[chain] ??= {})[String(x.address).toLowerCase()] = 'USDC';
  Object.assign(t.ethereum ??= {}, { '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT', '0x6b175474e89094c44da98b954eedeac495271d0f': 'DAI' });
  // USDG (Global Dollar, Paxos) on Robinhood Chain (4663): the address 1.9.0 pins for x402 (read on-chain there: name()
  // "Global Dollar", symbol() "USDG", decimals() 6)
  Object.assign(t.robinhood ??= {}, { '0x5fc5360d0400a0fd4f2af552add042d716f1d168': 'USDG' });
  return t;
})();
const codePoints = (s) => [...new Set([...s].map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`))].slice(0, 4).join(', ');

/**
 * Reads a `spend` call's amount, asset, payee and chain from its arguments with the mapping.
 * `holds`: why the call must wait for the owner even though it was read (the gateway adds each as a reason): a payee
 * that is not an address of the mapping's `payee_format` (a name Leeway cannot screen), or a `decimals` argument next to
 * a decimal amount (the upstream may scale the amount by it, the mapping does not).
 * `refuse` (on a failure): the call is refused, never offered to the owner: a path that crosses an array of more than
 * one element (the mapping reads one element; the others would be paid unread and unscreened), or an amount that is not a
 * plain number in the mapped unit. Any other failure (no amount, an asset or chain that cannot be read) waits for the
 * owner with its value unknown. A failure carries the payee, asset and chain read so far, so the lists still screen it.
 * @returns {{ok: true, amount: string, asset: string, payee: string|null, payeeKind: string|null, chain: string|null, usd: number|null, unpriced: boolean, action: string, holds: string[]} | {ok: false, reason: string, refuse?: boolean, amount?: string, asset: string|null, payee: string|null, payeeKind: string|null, chain: string|null, action: string, holds: string[]}}
 */
export function extractSpend(spec, args) {
  const a = isObj(args) ? args : {};
  // a mapped path through an array (`legs.0.amount`, `payees.0`) reads one element: a call whose array holds more than
  // one would be valued and screened at that element only, every other leg paid with no limit and no list (red team
  // 1.8.0, P2-1). Refused, whatever the amount: a tool that takes several payments in one call can be mapped `hold`. The
  // bought asset, the slippage and the hold_if_present fields too (red team presets R1, L3: `route.0` read from an object
  // {"0": addr} skipped the destination check, and `legs.0.quantity` missed legs[1])
  for (const p of [spec.amount, spec.payee, spec.asset_path, spec.chain_path, spec.asset_out_path, spec.slippage_path, ...(spec.hold_if_present ?? [])]) {
    if (!p) continue;
    const r = readPath(a, p);
    // an object with keys "0", "1" where the mapping reads an array element: an upstream that walks its values
    // (Object.values, for…in) pays every entry, Leeway would read one (red team 1.8.0 re-test, N4)
    if (r.notArray) return { ok: false, refuse: true, reason: `${r.notArray} is an object, not an array, and the owner's mapping reads an element of it (${p}): an upstream that walks its values would pay entries Leeway never read, so the call is refused`, asset: spec.asset ?? null };
    // a plain string or number where the mapping reads inside an object or array (`payees: "0xdead…"` for payees.0): an
    // upstream that accepts it pays what the mapping never read, so the call is refused, and its addresses are screened
    // by the gateway (red team 1.8.0 round 3, R3-3)
    if (r.notContainer) return { ok: false, refuse: true, reason: `${r.notContainer.at} is a ${r.notContainer.type}, not an object or array, and the owner's mapping reads inside it (${p}): the call is refused`, asset: spec.asset ?? null };
    const multi = r.arrays.find((x) => x.length > 1);
    if (multi) return { ok: false, refuse: true, reason: `${multi.at} holds ${multi.length} elements and the owner's mapping reads one of them (${p}): the others would be paid unread and unscreened, so the call is refused (map the tool as hold to decide such calls yourself)`, asset: spec.asset ?? null };
  }
  // the payee, the asset and the chain are read before the amount, and come back with a failure too: the lists screen the
  // payee of a call whose amount cannot be read (a listed payee is refused whatever the amount), and the owner's card
  // names it (red team 1.8.0, P2-2: before, an unreadable amount returned first, so the call was held unscreened)
  const holds = [];
  let unread = null, invisible = null;
  let payee = null, kind = null;
  const also = [];
  if (spec.payee) {
    const v = getPath(a, spec.payee);
    // a payee that is there but is not a string (an array, an object, a number, null): an upstream that does String(v)
    // or reads v[0] pays an address the lists never saw, so the call is refused and every address inside it is screened
    // (red team 1.8.0 re-test, N1: ["0xdead…beef"] was held as unreadable, unscreened)
    if (v !== undefined && typeof v !== 'string') {
      invisible = `the payee (${spec.payee}) is ${typeName(v)}, not a string: an upstream may read an address in it that Leeway cannot screen, so the call is refused`;
      also.push(...addressesIn(v).found);
    }
    const t = typeof v === 'string' ? v.trim() : '';
    // the payee without invisible characters, and without any space when that makes it an address: what the lists screen
    const bare = t.replace(PAYEE_INVISIBLE, '');
    // and folded: compatibility forms (fullwidth or mathematical digits) to ASCII, combining marks (U+0335 over a digit)
    // dropped. An address hidden that way is refused, and its folded form is what the lists screen (red team 1.8.0
    // re-test, N5: `0xdead…beef` + U+0335 was held as a name, unscreened)
    const folded = bare.length <= 200 ? bare.normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFKC') : bare;
    const squeezed = folded.replace(/\s+/g, '');
    const screened = payeeKind(squeezed) !== 'name' ? squeezed : bare;
    const embedded = payeeKind(squeezed) === 'name' ? findAddresses(folded) : [];
    if (t && t !== bare) invisible = `the payee (${spec.payee}) contains invisible or formatting characters (${codePoints(t.match(PAYEE_INVISIBLE).join(''))}): no address or payment name needs them, and a display or the upstream may drop them, so the call is refused`;
    else if (t && folded !== bare && screened === squeezed) invisible = `the payee (${spec.payee}) is an address only once its compatibility characters or combining marks are folded (${codePoints([...bare].filter((c) => c > '\x7f').join(''))}): an upstream may fold it the same way, so the call is refused`;
    else if (t && screened !== bare) invisible = `the payee (${spec.payee}) is an address with spaces inside, so the call is refused`;
    // a name with an address inside it (`0x1111…,0xdead…`): an upstream that splits it pays an address the lists never
    // saw, so the call is refused and each address is screened (red team 1.8.0 re-test, N5)
    else if (embedded.length) { invisible = `the payee (${spec.payee}) is not one address but has ${embedded.length === 1 ? 'an address' : `${embedded.length} addresses`} inside it: an upstream may split it and pay one, so the call is refused`; also.push(...embedded); }
    // longer than any address or payment name: refused, and every address inside it screened (red team 1.8.0 round 3,
    // R3-5: a listed address with four combining marks per character was too long to fold, so it was held unscreened)
    if (t.length > 200) { invisible = `the payee (${spec.payee}) is longer than 200 characters: no address or payment name is, so the call is refused`; also.push(...findAddresses(t)); }
    if (!screened || screened.length > 200) unread = `the payee (${spec.payee}) could not be read`;
    else {
      kind = payeeKind(screened);
      // an EVM address in any case is one address (lower case for every list); base58 is case-sensitive and kept as is
      payee = kind === 'evm' ? screened.toLowerCase() : screened;
      const format = spec.payee_format ?? 'address';
      if (kind === 'name') holds.push(`the payee is a name; Leeway cannot screen it (${spec.payee} is not an EVM or Solana address: the denylist and the sanctions and malicious-address lists check addresses, and cannot see where a name resolves)`);
      else if (format !== 'address' && kind !== format) holds.push(`the payee (${spec.payee}) is ${kind === 'evm' ? 'an EVM' : 'a Solana'} address, and the owner's mapping expects ${format === 'evm' ? 'an EVM' : 'a Solana'} address`);
    }
  }
  let asset = spec.asset ?? null, assetToken = null;
  if (spec.asset_path) {
    const v = getPath(a, spec.asset_path);
    // an asset that is there but is not a string (["USDC"], {symbol}, null): refused, like a chain (red team 1.8.0 round 3,
    // R3-4: 600 USDC with asset ["USDC"] was offered to the owner over the hard cap, and counted $0 once approved)
    if (v !== undefined && typeof v !== 'string') { asset = null; invisible ??= `the asset (${spec.asset_path}) is ${typeName(v)}, not a symbol or token address: the call is refused`; }
    else if (typeof v === 'string' && EVM_ADDR_RE.test(v.trim())) { asset = null; assetToken = v.trim().toLowerCase(); }
    else if (typeof v !== 'string' || !ASSET_RE.test(v.trim())) { asset = null; unread ??= `the asset (${spec.asset_path}) could not be read as a symbol`; } else asset = v.trim();
  }
  let chain = spec.chain ?? null;
  if (spec.chain_path) {
    const v = getPath(a, spec.chain_path);
    // an absent chain is unknown (null): rules that test the chain fail closed on it; a present one must be a chain name
    // null is absent too; a chain that is not a string (a chain id 8453, ["base"]) is refused: the upstream may read it
    // as a chain Leeway cannot name, and rules on the chain would test another one (red team 1.8.0 re-test, N1)
    if (v != null && typeof v !== 'string') { chain = null; invisible ??= `the chain (${spec.chain_path}) is ${typeName(v)}, not a chain name: the call is refused (name the chain, e.g. base)`; } else if (v != null && !CHAIN_RE.test(v.trim().toLowerCase())) { chain = null; unread ??= `the chain (${spec.chain_path}) could not be read`; } else chain = v == null ? null : v.trim().toLowerCase();
  }
  // a token address: a known USD stablecoin on the call's chain is valued as that coin; any other waits for the owner
  if (assetToken) {
    const sym = chain ? STABLE_TOKENS[chain]?.[assetToken] : null;
    if (sym) asset = sym;
    else unread ??= `the asset (${spec.asset_path}) is a token address Leeway does not know as a USD stablecoin${chain ? ` on ${chain}` : ' (the call names no chain)'}`;
  }
  // a `decimals` argument beside a decimal amount: the mapping reads the amount as whole units, an upstream that scales
  // it by `decimals` would move another amount (Coinbase send documents decimals for a contract-address asset only)
  if ((spec.unit ?? 'decimal') === 'decimal') {
    const at = String(spec.amount).split('.').slice(0, -1).join('.');
    const holder = at ? getPath(a, at) : a;
    if (isObj(holder) && Object.hasOwn(holder, 'decimals')) holds.push(`the call carries decimals${at ? ` (${at}.decimals)` : ''} next to a decimal amount: the upstream may scale the amount by it, which the mapping does not read`);
  }
  // a swap's mapping reads no payee (a human decides only when the swap pays a third party): a call that names a
  // destination anyway (`toAddress`) may deliver to someone else, so it waits for the owner (red team 1.8.0, P3-1). Any
  // address among the argument values counts, whatever the field is called (`payTo`, `dst`), except the asset fields (a
  // token by contract address); each one found is screened too (red team 1.8.0 re-test, N2)
  if ((spec.action ?? 'transfer') === 'swap' && !spec.payee) {
    // the asset a swap buys (asset_out_path, e.g. Oak's `to`) is not a destination; any other field still is
    const dest = destinationField(a, '', 0, { n: ADDR_SCAN_MAX }, spec.asset_out_path ?? null);
    const { found, tooBig } = addressesIn(a, { skip: new Set([spec.asset_path, spec.chain_path, spec.amount, spec.asset_out_path].filter(Boolean).map(String)), skipKey: ASSET_KEY_RE });
    also.push(...found);
    if (tooBig) holds.push(`the call's arguments are too large or too deep to read in full (over ${ADDR_SCAN_MAX} values, a string over ${SCAN_STR_MAX} characters, nesting over 8 levels, or more than ${ADDR_PER_STRING_MAX} addresses in one value or ${ADDR_FOUND_MAX} in all): Leeway did not read them all for a destination address, so a human decides`);
    else if (dest || found.length) holds.push(`the call names ${found.length ? `an address (${found.length > 1 ? `${found.length} of them, ` : ''}${shown(found[0], 44)})` : `a destination (${shown(dest, 60)})`} the owner's mapping of this swap does not read: a swap that delivers elsewhere pays someone the owner did not name`);
  }
  // fields whose presence means the mapped amount is not the whole order (hold_if_present: a share quantity next to a
  // dollar amount, a contract count): the owner decides
  // A present null counts as present (red team presets R1, L4): an upstream may read a null quantity as "the whole position"
  for (const p of spec.hold_if_present ?? []) {
    const v = getPath(a, p);
    if (v !== undefined) holds.push(`the call carries ${p}, which the owner's mapping does not value (it values ${spec.amount} only): a human decides`);
  }
  // the swap's slippage tolerance in basis points (slippage_path): above the owner's cap, or not a plain whole number of
  // basis points (a null, a fraction, a string the upstream may read otherwise), the owner decides: a colluding sandwicher
  // takes up to the tolerance (red team presets R1, M2). Absent: the upstream's default would apply, which Leeway does not
  // know (it may be above the cap, or "auto"), so the owner decides too; the agent passes the field (red team presets R2, L3)
  if (spec.slippage_path) {
    const v = getPath(a, spec.slippage_path);
    const n = typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : null;
    if (v === undefined) holds.push(`the call sets no slippage tolerance (${spec.slippage_path}), so the upstream's default applies, which Leeway does not know: a human decides (a call that sets ${spec.slippage_path} up to ${spec.max_slippage_bps} basis points does not wait)`);
    else if (n == null) holds.push(`the slippage tolerance (${spec.slippage_path}) is not a whole number of basis points: a human decides`);
    else if (n != null && n > spec.max_slippage_bps) holds.push(`the slippage tolerance (${spec.slippage_path}) is ${n} basis points, above the owner's cap of ${spec.max_slippage_bps} (max_slippage_bps): up to that share of the amount may go to whoever trades around the swap, so a human decides`);
  }
  // the asset a swap buys: a symbol or one token address, nothing else. The destination check skipped this field, so an
  // object or array there (which could carry a recipient) is refused with every address inside it screened, a string that
  // is neither waits for the owner, and a token address is screened by the lists like any other
  const assetOut = spec.asset_out_path ? getPath(a, spec.asset_out_path) : undefined;
  if (assetOut !== undefined && assetOut !== null && typeof assetOut !== 'string') {
    invisible ??= `the asset bought (${spec.asset_out_path}) is ${typeName(assetOut)}, not a symbol or token address: the call is refused`;
    also.push(...addressesIn(assetOut).found);
  } else if (typeof assetOut === 'string') {
    const t = assetOut.trim();
    if (EVM_ADDR_RE.test(t)) {
      also.push(t.toLowerCase());
      // the owner's token list (asset_out_tokens): a token address not on it may be one whose only pool its deployer holds,
      // so the amount sold would pay that deployer (red team presets R1, M2)
      if (Array.isArray(spec.asset_out_tokens) && !spec.asset_out_tokens.some((x) => x.toLowerCase() === t.toLowerCase())) holds.push(`the asset bought (${spec.asset_out_path}) is a token address that is not on the owner's token list (asset_out_tokens): a token nobody vetted may pay its deployer what is sold, so a human decides`);
    }
    // a ticker (TSLA, BRK.B, USDC.e), never a name-service name (attacker.eth, vault.base.eth, alice.cb.id): a name is
    // where something is sent, which the lists cannot screen (red team presets R1, L2). A hex value that is not one full
    // address (0x1111, 0xdeadbeef) is no ticker either: it is never on the owner's token list (red team presets R2, I2)
    else if (!isAssetSymbol(t)) { holds.push(`the asset bought (${spec.asset_out_path}) is neither a symbol nor one token address${NAME_SUFFIX_RE.test(t) ? ' (it looks like a name-service name)' : HEXISH_RE.test(t) ? ' (a hex value that is not one full token address)' : ''}: a human decides`); also.push(...findAddresses(t)); }
  }
  const read = { asset, payee, payeeKind: kind, chain, action: spec.action ?? 'transfer', holds, ...(typeof assetOut === 'string' && { assetOut: shown(assetOut, 64) }), ...(also.length && { also: [...new Set(also)] }) };
  // the amount. Absent: the upstream decides how much moves (a PayPal refund of the whole capture), so the call waits for
  // the owner with its value unknown, never shown or counted as $0. Present but not a plain number in the mapped unit
  // (fullwidth or Arabic-Indic digits, 6_00, 1e3, a value over 1e15): refused, because an upstream may read it as an amount
  // Leeway never checked against the hard cap (Python reads Decimal("６００") and Decimal("6_00") as 600) and an approval
  // must not stand in for that check (red team 1.8.0, P2-2)
  // a payee with invisible characters: refused, with the stripped form read so the lists name a listed address
  if (invisible) return { ok: false, refuse: true, reason: invisible, ...read };
  const raw = getPath(a, spec.amount);
  const atomic = (spec.unit ?? 'decimal') === 'atomic';
  let amount = null;
  if (raw === undefined || raw === null) return { ok: false, reason: `the call carries no amount (${spec.amount}): the upstream decides how much moves, so its value is unknown`, ...read };
  if (atomic) {
    const s = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : raw;
    if (typeof s === 'string' && ATOMIC_RE.test(s)) amount = atomicToDecimal(s, spec.decimals);
  } else {
    const s = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? String(raw) : raw;
    if (typeof s === 'string' && DEC_RE.test(s.trim())) amount = s.trim();
  }
  if (amount == null) return { ok: false, refuse: true, reason: `the amount (${spec.amount}) is not a plain non-negative ${atomic ? 'integer in base units (ASCII digits)' : 'decimal number (ASCII digits and one dot)'}: an upstream may read it as an amount Leeway did not check (fullwidth digits, 6_00, 1e3), so the call is refused`, ...read };
  if (!(Number(amount) <= MAX_AMOUNT)) return { ok: false, refuse: true, reason: `the amount (${spec.amount}) is larger than ${MAX_AMOUNT}, so the call is refused`, ...read };
  // base units of an asset the call names (asset_path): the mapping's fixed `decimals` are right only for an asset that has
  // them (Oak's swap: 6, for USDG and USDC). For any other asset (ETH and stock tokens have 18, DAI too) the amount read
  // would be off by a power of ten, shown to the owner and recorded wrong, so it is not read: the call waits for the owner
  // with its value unknown, and the arguments (raw base units) are what they read
  if (atomic && spec.asset_path && asset != null && STABLE_DECIMALS[asset.toUpperCase()] !== spec.decimals) {
    return { ok: false, reason: `the amount (${spec.amount}) is ${shown(String(raw), 40)} base units of ${shown(asset, 16)}; the mapping reads ${spec.decimals} decimals, which Leeway knows only for ${Object.keys(STABLE_DECIMALS).filter((k) => STABLE_DECIMALS[k] === spec.decimals && k !== 'USD').join(', ') || 'no asset it values'}, so its value is unknown`, ...read };
  }
  const stable = asset != null && STABLES.includes(asset.toUpperCase());
  // an amount of 0, in any asset: some APIs read 0 as "all" or "max", so the owner decides (red team 1.8.0, P4-3 for an
  // unpriced asset; re-test N6: 0 USDC was forwarded with no owner)
  if (Number(amount) === 0) holds.push('the amount is 0: some upstreams read 0 as "all" or "max", so a human decides');
  // finer than the coin's smallest unit (0.0000001 USDC): an upstream that rounds it sends 0, so it waits like 0 (red team
  // 1.8.0 round 3, R3-6)
  else if (stable && !atomic) {
    const places = STABLE_DECIMALS[asset.toUpperCase()] ?? 6;
    const frac = (amount.split('.')[1] ?? '').replace(/0+$/, '');
    if (frac.length > places) holds.push(`the amount has more decimal places than ${asset.toUpperCase()} has (${places}): an upstream that rounds it may send 0, which some read as "all" or "max", so a human decides`);
  }
  // a payee or chain that could not be read: the call waits for the owner, and a USD stablecoin amount keeps its value, so
  // the hard cap, the per-payment and daily limits apply and an approved call counts (red team 1.8.0 re-test, N1: 600 USDC
  // with chain null was offered to the owner over the hard cap, and recorded at $0 once approved)
  // An asset it cannot read at all is counted at one US dollar per unit, so the hard cap and the limits still apply and an
  // approved call counts: a cheaper token is counted high (fail closed), never at $0 (red team 1.8.0 round 3, R3-4)
  if (unread && asset == null) return { ok: false, reason: `${unread}: the amount is counted as US dollars, one per unit, so the hard cap and the limits apply`, amount, ...read, usd: Number(amount), assumedUsd: true };
  if (unread) return { ok: false, reason: unread, amount, ...read, ...(stable && { usd: Number(amount) }) };
  // an asset Leeway cannot price is unpriced whatever the amount: 0 too, which some APIs read as "all" or "max" (red team
  // 1.8.0, P4-3: a spend of 0 ETH was forwarded with no owner)
  return { ok: true, amount, ...read, usd: stable ? Number(amount) : null, unpriced: !stable };
}

// a ticker as a swap names what it buys: letters and digits, with at most one class or chain suffix (BRK.B, USDC.e, BTC-USD)
const ASSET_SYMBOL_RE = /^[A-Za-z0-9]{1,12}([.-][A-Za-z0-9]{1,4})?$/;
// the endings of name-service names (ENS and its subnames, basenames, cb.id, Unstoppable, SNS, Space ID, BNS, ...)
const NAME_SUFFIX_RE = /\.(eth|sol|id|x|crypto|nft|wallet|bitcoin|blockchain|dao|888|zil|bnb|arb|lens|box|bit|btc|ton|sui|apt|near|avax|base|cb|klever|hbar|kred|coin|polygon|xyz|ens|art|gm|ape|tez|stx|sei|inj|eth\.limo)$/i;
// anything that starts like an address (0x, any case): an address or part of one, never a ticker (red team presets R2, I2)
const HEXISH_RE = /^0x/i;
/** Whether `t` reads as an asset symbol a swap buys (a ticker), and not as a name-service name or a hex value. */
export const isAssetSymbol = (t) => ASSET_SYMBOL_RE.test(t) && !NAME_SUFFIX_RE.test(t) && !HEXISH_RE.test(t);

/** A payee or name as shown in summaries and memos: one line, bounded. */
export const shown = (v, n = 80) => oneLine(v, n);

/** `<upstream>__<tool>` and back. */
export const exposedName = (upstream, tool) => `${upstream}${SEP}${tool}`;
export function splitName(name) {
  const i = String(name).indexOf(SEP);
  if (i <= 0) return null;
  const upstream = name.slice(0, i), tool = name.slice(i + SEP.length);
  return UPSTREAM_NAME_RE.test(upstream) && TOOL_NAME_RE.test(tool) ? { upstream, tool } : null;
}

/* ---------------- presets (presets.js: the files and their metadata) ---------------- */
export { PRESETS_DIR, listPresets } from './presets.js';

/** A preset's tool mapping, label and metadata, validated like an entry (any error: the preset is not used). */
export function readPreset(name) {
  const doc = loadPresetDoc(name);
  const errs = [...presetMetaErrors(doc, name), ...(isObj(doc?.tools) ? [...Object.entries(doc.tools).flatMap(([t, s]) => (TOOL_NAME_RE.test(t) ? specErrors(s, `preset ${name} tool ${t}`) : [`preset ${name}: tool name ${quoted(t, 64)} is not letters, digits, _ . -`])), ...executeErrors(doc.tools, `preset ${name}`)] : [])];
  if (errs.length) throw new Error(errs.join('\n'));
  return { label: String(doc.label ?? ''), tools: doc.tools, trust_read_only_hint: doc.trust_read_only_hint === true, ...(doc.unmapped === 'deny' && { unmapped: 'deny' }), inputs: isObj(doc.inputs) ? doc.inputs : {}, summary: presetSummary(name, doc) };
}
/** The preset an entry was applied from (`presets apply` writes the description `preset <name>`), or null. */
export function presetOfEntry(e) {
  const m = /^preset ([a-z0-9-]{1,48})$/.exec(String(e?.description ?? ''));
  if (!m) return null;
  try { return { name: m[1], ...readPreset(m[1]) }; } catch { return null; }
}
// a field name that may carry an amount or a payee (a fee, a second amount, a recipient, a destination address), or the
// size of an order in other units than the mapped amount (shares, contracts, a notional: red team presets R1, M1). It
// drives `upstream add` warnings, and the gateway's hold on a spend call that sets such a field the mapping does not
// read (red team 1.9.0 pass 2, S-1; with isSizeField, isPayeeField and isValueSwitchField: moneyFieldName)
export const MONEY_FIELD_RE = /amount|value|fee|price|total|recipient|receiver|beneficiary|payee|destination|address|quantity|qty|shares?|fraction|units?|size|notional|contracts?|lots?|volume|^to$|^to_?(address|wallet|account)$/i;
/**
 * Whether an argument name may carry an amount, an order size, a payee or a switch on how much moves: one rule for the
 * gateway's unread-argument hold, the same name tests unread_ok refuses (red team presets R7) and MONEY_FIELD_RE.
 */
export const moneyFieldName = (k) => MONEY_FIELD_RE.test(k) || isSizeField(k) || isPayeeField(k) || isValueSwitchField(k);
/** The paths a mapping reads and every prefix of them, array indexes left out (`legs.0.amount`: legs, legs.amount). */
function mappedPaths(spec) {
  const out = new Set();
  for (const p of [spec?.amount, spec?.payee, spec?.asset_path, spec?.chain_path, spec?.asset_out_path, spec?.slippage_path, spec?.id_path, ...(Array.isArray(spec?.hold_if_present) ? spec.hold_if_present : [])].filter(Boolean)) {
    const segs = String(p).split('.').filter((x) => !/^\d+$/.test(x));
    for (let i = 1; i <= segs.length; i++) out.add(segs.slice(0, i).join('.'));
  }
  return out;
}
// a path under a field documented as `parent.*` (any key, at any depth, under parent: an HTTP body)
const underWildcard = (p, documented) => { const segs = p.split('.'); for (let i = 1; i < segs.length; i++) if (documented.includes(`${segs.slice(0, i).join('.')}.*`)) return true; return false; };
/**
 * The input fields a spend tool's input schema declares that its mapping does not read and that nobody vouched for: with
 * `documented` (the fields a preset's sources document; a nested field as `parent.child`), every other field at any depth,
 * so an object declared where the sources document a plain field (`idempotencyKey: {feeRecipient, feeAmount}`) names its
 * fields (red team 1.8.0 round 3, R3-2); without it, the top-level ones whose name looks like an amount or a payee
 * (MONEY_FIELD_RE). The gateway forwards such a field as the agent wrote it: a fee, a second payee or a destination
 * there is neither valued nor screened (red team 1.8.0, P3-1).
 */
export function unreadFields(spec, inputSchema, documented = null) {
  const read = mappedPaths(spec);
  if (!Array.isArray(documented)) {
    const props = isObj(inputSchema?.properties) ? Object.keys(inputSchema.properties) : [];
    return props.filter((k) => !read.has(k) && MONEY_FIELD_RE.test(k));
  }
  const ok = (p) => read.has(p) || documented.includes(p) || underWildcard(p, documented);
  const out = [];
  const walk = (schema, at, depth) => {
    if (!isObj(schema) || depth > 6 || out.length >= 32) return;
    for (const v of [schema, ...['anyOf', 'oneOf', 'allOf'].flatMap((k) => (Array.isArray(schema[k]) ? schema[k] : []))]) {
      if (!isObj(v)) continue;
      if (isObj(v.properties)) for (const [k, sub] of Object.entries(v.properties)) {
        const p = at ? `${at}.${k}` : k;
        if (!ok(p)) { if (!out.includes(p)) out.push(p); } else walk(sub, p, depth + 1);
      }
      for (const it of Array.isArray(v.items) ? v.items : [v.items]) if (isObj(it)) walk(it, at, depth + 1);
      // a nested object that takes any key: what it may carry is not documented
      if (at && (v.additionalProperties === true || isObj(v.additionalProperties) || isObj(v.patternProperties)) && !ok(`${at}.*`) && !out.includes(`${at}.*`)) out.push(`${at}.*`);
    }
  };
  walk(inputSchema, '', 0);
  return out;
}
/**
 * The arguments of a call (at any depth, a nested field as `parent.child`, array elements under their parent) that are
 * neither documented by a preset's sources nor read by the mapping (red team 1.8.0 re-test N3, round 3 R3-2).
 */
export function undocumentedArgs(spec, args, documented) {
  const read = mappedPaths(spec);
  const ok = (p) => read.has(p) || documented.includes(p) || underWildcard(p, documented);
  const out = [];
  let seen = 0;
  const walk = (v, at, depth) => {
    if (out.length >= 8 || ++seen > ADDR_SCAN_MAX) return;
    if (Array.isArray(v)) { for (const x of v) { walk(x, at, depth + 1); if (out.length >= 8 || seen > ADDR_SCAN_MAX) return; } return; }
    if (!isObj(v)) return;
    if (depth > 8) { out.push(`${at}.…`); return; }
    for (const k of Object.keys(v)) {
      const p = at ? `${at}.${k}` : k;
      if (!ok(p)) out.push(p); else walk(v[k], p, depth + 1);
      if (out.length >= 8) return;
    }
  };
  walk(isObj(args) ? args : {}, '', 0);
  if (seen > ADDR_SCAN_MAX && !out.length) out.push('(arguments too large to check)');
  return out;
}
/**
 * The arguments of a spend call (at any depth, array elements under their parent) whose name looks like an amount, a size
 * or a payee (moneyFieldName) and that the mapping does not read: a second size field (`quantity` beside `notional_usd`)
 * or a fee moves another amount than the one valued (red team 1.9.0 pass 2, S-1). At most `max` paths.
 */
export function unreadMoneyArgs(spec, args, max = 5) {
  const read = mappedPaths(spec);
  const out = [];
  let seen = 0;
  const walk = (v, at, depth) => {
    if (out.length >= max || ++seen > ADDR_SCAN_MAX || depth > 8) return;
    if (Array.isArray(v)) { for (const x of v) walk(x, at, depth + 1); return; }
    if (!isObj(v)) return;
    for (const k of Object.keys(v)) {
      const p = at ? `${at}.${k}` : k;
      if (!read.has(p) && moneyFieldName(k) && !out.includes(p)) out.push(p);
      walk(v[k], p, depth + 1);
    }
  };
  walk(isObj(args) ? args : {}, '', 0);
  return out;
}
// a field that names where a swap delivers (`toAddress`, `recipient`, `destination`): a swap mapping reads no payee
const DEST_FIELD_RE = /recipient|receiver|beneficiary|payee|destination|address|^to$|^to_?(wallet|account|addr)$|^dest$|^dst$|pay_?to|send_?to|^target$/i;
// fields that name an asset (a token by contract address), not where a swap delivers
const ASSET_KEY_RE = /^(from|to|in|out|input|output|sell|buy|src|dst)?_?(asset|token|mint|currency|coin)(_?(address|id|mint))?$/i;
// `at`: where v is, as the owner reads it (legs[0].to); `dat`: the same path as a mapping writes it (legs.0.to)
function destinationField(v, at = '', depth = 0, budget = { n: ADDR_SCAN_MAX }, skip = null, dat = '') {
  if (depth > 4 || v == null || typeof v !== 'object') return null;
  const arr = Array.isArray(v);
  const keys = arr ? null : Object.keys(v);
  for (let i = 0, n = arr ? v.length : keys.length; i < n; i++) {
    if (--budget.n < 0) return null;
    const k = arr ? String(i) : keys[i], x = v[k];
    const p = Array.isArray(v) ? `${at}[${k}]` : at ? `${at}.${k}` : k;
    // the skip (asset_out_path) is written as the mapping writes paths, `legs.0.to`: compared in that form, so a path
    // through an array matches (red team presets R1, L3)
    const dp = dat ? `${dat}.${k}` : k;
    if (dp === skip) continue;
    if (!Array.isArray(v) && DEST_FIELD_RE.test(k) && x != null && x !== '') return p;
    const deeper = destinationField(x, p, depth + 1, budget, skip, dp);
    if (deeper) return deeper;
  }
  return null;
}

/**
 * `upstream presets apply`: an upstream entry (not yet signed or pinned) from preset `name`, connected as the preset
 * documents it (`via`: stdio or http; the only one when the preset has one) unless `override` names a command or URL
 * of the owner's own (a pinned package version, a local build, a sandbox URL).
 * @param {{upstream?: string, via?: 'stdio'|'http', override?: {command?: string, args?: string[], env_from?: string[], url?: string, bearer_env?: string}}} o
 */
export function presetEntry(name, { upstream = name.replace(/-mcp$/, ''), via = null, override = {} } = {}) {
  const p = readPreset(name);
  const c = p.summary.connect ?? {};
  const own = override.command != null || override.url != null;
  if (override.command != null && override.url != null) throw new Error('use --command or --url, not both');
  let conn;
  if (own) conn = override.command != null ? { command: override.command, ...(override.args?.length && { args: override.args }), ...(override.env_from?.length && { env_from: override.env_from }) } : { url: override.url, ...(override.bearer_env && { bearer_env: override.bearer_env }) };
  else {
    const ways = Object.keys(c);
    if (!ways.length) throw new Error(`preset ${name} names no way to start or reach its server: pass --command <cmd> [--arg <a>]... or --url <url>`);
    const pick = via ?? (ways.length === 1 ? ways[0] : null);
    if (!pick) throw new Error(`preset ${name} can connect over ${ways.join(' or ')}: pass --via ${ways.join('|')}`);
    if (!c[pick]) throw new Error(`preset ${name} has no ${pick} connection (it has: ${ways.join(', ')})`);
    const x = c[pick];
    conn = pick === 'stdio'
      ? { command: x.command, ...(x.args?.length && { args: [...x.args] }), ...((x.env_from?.length || override.env_from?.length) && { env_from: [...new Set([...(x.env_from ?? []), ...(override.env_from ?? [])])] }) }
      : { url: x.url, ...((override.bearer_env ?? x.bearer_env) && { bearer_env: override.bearer_env ?? x.bearer_env }) };
  }
  const entry = { name: upstream, description: `preset ${name}`.slice(0, 200), ...conn, ...(p.trust_read_only_hint && { trust_read_only_hint: true }), ...(p.unmapped && { unmapped: p.unmapped }), tools: structuredClone(p.tools) };
  const errs = entryErrors(entry, 'upstream');
  if (errs.length) throw new Error(errs.join('\n'));
  return { entry, preset: p };
}
