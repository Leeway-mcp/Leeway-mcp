// Ledger export for accounting and audit: CSV, JSON, NDJSON or PDF from the hash-chained spend ledger (policy.js), from a
// VERIFIED ledger only (or, with `--allow-broken`, a forensic copy of a ledger that fails verification, every row
// marked). The file is read once and its chain checked (ledgerSnapshot); the parsed snapshot is kept while the file's
// size, mtime and incremental head (policy.js ledgerChainState) are unchanged, so repeated calls do not read and hash
// the whole file again. A ledger that fails verification is refused, never exported in part; a ledger that
// went backwards (ledger.head.json names an entry it no longer has, policy.js ledgerRewind) is refused too unless the
// caller passes allowRewound (`--allow-rewound`): a truncated ledger exported with a warning reads like a complete one.
//
//   leeway-mcp ledger export --format csv|json|ndjson|pdf [--since|--from 7d|YYYY-MM-DD|ISO] [--until|--to …] [--agent <id>] [--spends]
//                            [--out file [--force]] [--manifest file] [--sign auto|owner|issuer|none] [--allow-rewound] [--allow-broken]
//   leeway-mcp ledger verify-export <file> [--manifest file] [--key K] [--keys F] [--ledger ledger.jsonl]
//   MCP tool ledger_export (read-only, CSV or JSON, size-capped, paged with from_seq, at most RATE.max calls a minute per agent)
//
// Columns (leeway-ledger-export/v3; v1's 14 columns first, then v2's 4, in the same order): time (UTC), seq, kind, agent, chain, action,
// counterparty, asset, amount, USD value, tx hash, approved by (policy, grant, session, mandate, owner approval id, team
// votes), policy rules matched, entry hash, then decision, approval method (passphrase, passkey, telegram, session, …),
// screening (the lists a spend was screened against, or the listed address of a refusal) and chain status, then (v3) the
// HTTP method of an x402 entry and the SHA-256 of an x402 POST body (never the body). Every export
// carries a header (format, ledger head entry and hash, range, filter) and a footer saying how to re-verify it; with --out
// a manifest (SHA-256 of the file, the ledger head, signed with the Verified issuer key or the owner key) lets an auditor
// check that the file is the export of that ledger. The export holds counterparties and amounts: share it like a bank
// statement (docs/LEDGER_EXPORT.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ledgerSnapshot, ledgerChainState, ledgerRewind, ledgerAudit, stateFiles, normCounterparty } from './policy.js';
import { LEDGER_GENESIS, canonicalize, signingBytes, fingerprintFromHex, verifyLedgerExport, verifyKeyDocument, keyStatus, channelOf, EXPORT_MANIFEST_TYPE, EXPORT_MANIFEST_VERSION } from './verified-core.js';
import { nodeVerifyEd25519, nodeSha256Hex } from './verified-verify.js';
import { approvalsFile } from './approvals.js';
import { ownerKeyFile } from './owner.js';
import { issuerKeyFile } from './verified.js';
import { configFilePath } from './configfile.js';
import { indexSetting, seenFile } from './x402index.js';
import { CHAINS } from './data.js';
import { createPdf, textWidth } from './pdf.js';

// v2 (1.4.0) appends decision, approval_method, screening and chain_status to v1's columns; the first 14 are unchanged
// v3 (1.10) appends http_method (GET or POST on an x402 entry, empty otherwise) and body_sha256 (an x402 POST: the
// SHA-256 of the body sent, as the approval bound it) to v2's 18 columns, which keep their names and order. A v2 export
// still verifies: verify-export rebuilds an export with the columns of the format its manifest names (columnsOf)
export const EXPORT_FORMAT_V2 = 'leeway-ledger-export/v2';
export const EXPORT_FORMAT = 'leeway-ledger-export/v3';
export const FORMATS = ['csv', 'json', 'ndjson', 'pdf'];
export const COLUMNS_V2 = Object.freeze(['time_utc', 'seq', 'kind', 'agent', 'chain', 'action', 'counterparty', 'asset', 'amount', 'usd_value', 'tx_hash', 'approved_by', 'policy_rules', 'entry_hash', 'decision', 'approval_method', 'screening', 'chain_status']);
export const COLUMNS = Object.freeze([...COLUMNS_V2, 'http_method', 'body_sha256']);
/** The columns of an export format this version writes or verifies, or null for one it does not know. */
export const columnsOf = (format) => (format === EXPORT_FORMAT ? COLUMNS : format === EXPORT_FORMAT_V2 ? COLUMNS_V2 : null);
// a row with exactly the columns of its format (an older format's rebuilt rows carry none of the newer columns)
const projectRow = (r, columns) => Object.fromEntries(columns.map((c) => [c, r[c]]));
const LABELS = { time_utc: 'time (UTC)', seq: 'seq', kind: 'kind', agent: 'agent', chain: 'chain', action: 'action', counterparty: 'counterparty', asset: 'asset', amount: 'amount', usd_value: 'USD value', tx_hash: 'tx hash', approved_by: 'approved by', policy_rules: 'policy rules matched', entry_hash: 'entry hash', decision: 'decision', approval_method: 'approval method', screening: 'screening', chain_status: 'chain status', http_method: 'HTTP method', body_sha256: 'body sha256' };
const DAY = 24 * 60 * 60 * 1000;
const INFER_MS = 15 * 60 * 1000;
/** The MCP tool's rate limit: at most `max` calls per `windowMs` per agent (the export re-reads nothing, but it renders). */
export const RATE = { max: 6, windowMs: 60_000 };
const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const PRIVACY = 'contains counterparties and amounts: share it like a bank statement';
/**
 * The rows of an export as one digest: SHA-256 of the JSON array of [seq, entry_hash] pairs, in row order. The manifest
 * (v2) carries it, so it names which ledger entries the export holds, whatever the file's format.
 */
export const rowsDigest = (rows) => sha256Hex(Buffer.from(JSON.stringify(rows.map((r) => [r.seq, r.entry_hash])), 'utf8'));

/* ---------------- decimals: no float rounding, no exponent ---------------- */
/**
 * A number as a plain decimal string: the shortest digits that read back as the same number (what JSON.stringify wrote
 * into the ledger), never in exponent form (1e-7 is "0.0000001", 1.5e21 is "1500000000000000000000"). '' for anything
 * that is not a finite number.
 */
export function decimalString(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  const s = String(n);
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int, frac = '', exp] = m;
  const digits = int + frac, point = int.length + Number(exp);
  let out = point <= 0 ? `0.${'0'.repeat(-point)}${digits}` : point >= digits.length ? digits + '0'.repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`;
  if (out.includes('.')) out = out.replace(/0+$/, '').replace(/\.$/, '');
  return sign + out;
}
/** The exact sum of decimal strings or numbers (each read as decimalString writes it), as a decimal string. */
export function sumDecimal(values) {
  const parts = [];
  let scale = 0;
  for (const v of values) {
    const s = typeof v === 'number' ? decimalString(v) : String(v ?? '');
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
    if (!m) continue;
    parts.push(m);
    scale = Math.max(scale, (m[3] ?? '').length);
  }
  let total = 0n;
  for (const [, sign, int, frac = ''] of parts) { const x = BigInt(int + frac.padEnd(scale, '0')); total += sign ? -x : x; }
  const neg = total < 0n;
  const d = (neg ? -total : total).toString().padStart(scale + 1, '0');
  let out = scale ? `${d.slice(0, d.length - scale)}.${d.slice(d.length - scale)}` : d;
  if (out.includes('.')) out = out.replace(/0+$/, '').replace(/\.$/, '');
  return (neg && out !== '0' ? '-' : '') + out;
}
/**
 * A decimal (string, or a number read as decimalString writes it) rounded half-up (half away from zero) to cents, with
 * two places: "1.005" is "1.01", "2.675" is "2.68" (float rounding gives 1.00 and 2.67). No floating-point step. '0.00'
 * for anything that is not a decimal.
 */
export function centsHalfUp(v) {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(typeof v === 'number' ? decimalString(v) : String(v ?? ''));
  if (!m) return '0.00';
  const [, sign, int, frac = ''] = m;
  let cents = BigInt(int + frac.padEnd(2, '0').slice(0, 2));
  if (frac.length > 2 && frac[2] >= '5') cents += 1n;
  const d = cents.toString().padStart(3, '0');
  return `${sign && cents !== 0n ? '-' : ''}${d.slice(0, -2)}.${d.slice(-2)}`;
}
const negDecimal = (s) => (String(s).startsWith('-') ? String(s).slice(1) : `-${s}`);
const isoOf = (v) => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) ? new Date(t).toISOString() : ''; };

/**
 * A range bound: "7d" / "24h" (before `now`), "YYYY-MM-DD" (the start of that UTC day, or its end for `end`), or an ISO
 * timestamp with a time. A timestamp without an offset is UTC (a `Z` is appended), never local time. Empty: null
 * (open). Throws on anything else.
 */
export function parseWhen(v, { end = false, now = Date.now() } = {}) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const rel = /^(\d{1,5})([hd])$/.exec(s);
  if (rel) return new Date(now).getTime() - Number(rel[1]) * (rel[2] === 'd' ? DAY : DAY / 24);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const t = Date.parse(`${s}T00:00:00Z`);
    if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) throw new Error(`not a valid date: ${s}`);
    return end ? t + DAY - 1 : t;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    const t = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}Z`);
    if (Number.isFinite(t)) return t;
  }
  throw new Error(`"${s}" is not a range bound: use 7d, 24h, YYYY-MM-DD or an ISO timestamp (UTC; a timestamp without an offset is read as UTC)`);
}

const isSpend = (e) => typeof e.valueUsd === 'number' && (!e.kind || e.kind === 'mandate_used');
const kindOf = (e) => (e.kind ? String(e.kind) : typeof e.valueUsd === 'number' ? 'spend' : 'entry');
const chainOf = (e) => {
  if (typeof e.chain === 'string') return e.chain;
  if (typeof e.action?.chain === 'string') return e.action.chain;
  const m = / on ([a-z0-9-]+)/.exec(String(e.memo ?? ''));
  return m && CHAINS[m[1]] ? m[1] : '';
};
const actionOf = (e) => {
  if (typeof e.action?.type === 'string') return e.action.type;
  if (typeof e.tool === 'string') return e.tool;
  const m = /^(tx|swap|x402|firewall|safe tx|revokeAsSpender)\b/.exec(String(e.memo ?? ''));
  return m ? (m[1] === 'safe tx' ? 'safe' : m[1]) : '';
};
const httpMethodOf = (e) => (e.tool === 'x402' || e.tool === 'mpp' ? (e.tool === 'x402' && e.httpMethod === 'POST' ? 'POST' : 'GET') : '');
const assetOf = (e) => (typeof e.asset === 'string' ? e.asset : (e.action?.assets ?? []).find((a) => typeof a === 'string' && !a.startsWith('0x') && a !== 'native') ?? '');
const txHashOf = (e) => {
  if (typeof e.safeTx?.tx === 'string') return e.safeTx.tx;
  const m = /\b0x[0-9a-fA-F]{64}\b/.exec(String(e.memo ?? ''));
  return m ? m[0].toLowerCase() : '';
};
const clean = (s, max = 200) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
// the reason code of an x402 pay-to refusal or approval request (policy.js recordEvent payToCheck), as its own rules entry
const codeOf = (e) => (e.payToCheck === 'x402_payto_lookalike' || e.payToCheck === 'x402_payto_changed' ? [`reason code ${e.payToCheck}`] : []);
const sameParty = (a, b) => { const x = normCounterparty(String(a ?? '')), y = normCounterparty(String(b ?? '')); return Boolean(x) && x === y; };
const sameAmount = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= Math.max(0.01, Math.abs(b) * 0.01);

/**
 * Rows for the ledger entries `pick` selects (default: all), in ledger order, with "approved by" derived from the
 * whole ledger. An entry written before approvedBy was recorded gets the owner approval its agent used just before
 * it, marked "(inferred)", only when that approval's request (approval_requested) names the same counterparty and
 * amount, and no denial or other failure of that agent came in between; otherwise "policy (inferred)".
 */
export function exportRows(entries, pick = () => true, { statusOf = () => 'verified', agentView = false } = {}) {
  const votes = new Map(), decided = new Map(), requested = new Map(), pendingUse = new Map();
  for (const e of entries) {
    if (e.kind === 'approval_vote' && e.decision === 'approve') { const k = `${e.subject}:${e.target}`; if (!votes.has(k)) votes.set(k, []); votes.get(k).push(String(e.approver)); }
    if (e.kind === 'approval_decided' && !decided.has(String(e.approval))) decided.set(String(e.approval), e);
    if (e.kind === 'approval_requested' && typeof e.approval === 'string' && !requested.has(e.approval)) requested.set(e.approval, { counterparty: e.counterparty ?? '', usd: typeof e.usd === 'number' ? e.usd : NaN });
  }
  const team = (subject, id) => { const v = votes.get(`${subject}:${id}`); return v?.length ? ` (team: ${[...new Set(v)].join(', ')})` : ''; };
  // how an owner approval was given: the proof its approval_decided entry carries (since 1.4: the owner key, unlocked
  // with the owner passphrase on the CLI or a decision page; a Telegram attestation; a passkey), or only the channel
  const methodOf = (d) => {
    if (!d) return 'not recorded';
    if (d.decision !== 'approve') return channelOf(d.by);
    if (d.passkey && typeof d.passkey === 'object') return 'passkey';
    if (d.proof?.via === 'owner') return 'passphrase';
    if (d.proof?.via === 'telegram') return 'telegram';
    return `${channelOf(d.by)} (no proof recorded)`;
  };
  const teamMethod = (subject, id) => (votes.get(`${subject}:${id}`)?.length ? 'team' : '');
  const owner = (id) => { const d = decided.get(String(id)); return d && d.decision === 'approve' && !votes.get(`approval:${id}`)?.length ? ` (approved by ${clean(d.by || 'owner', 40)})` : ''; };
  const approvedBy = (e) => {
    const agent = e.agentId ?? '';
    let base = null, inferred = false;
    if (typeof e.approvedBy === 'string') base = e.approvedBy;
    else if (e.grant) base = `grant:${e.grant}`;
    else if (e.session) base = `session:${e.session}`;
    else if (e.mandate) base = `mandate:${e.mandate}`;
    else if (e.safeTx?.hash) return { text: `safe owners (proposal ${String(e.safeTx.hash).slice(0, 12)}...)`, method: 'safe owners' };
    else {
      // inferred: the approval this agent used within 15 minutes before, when its request names this counterparty and
      // amount (an approval_used without a matching request, or one used for something else, is not credited)
      const p = pendingUse.get(agent), r = p ? requested.get(p.approval) : null;
      if (p && r && Date.parse(e.at) - Date.parse(p.at) <= INFER_MS && sameParty(r.counterparty, e.counterparty) && sameAmount(e.valueUsd, r.usd)) { base = `approval:${p.approval}`; pendingUse.delete(agent); }
      else base = 'policy';
      inferred = true;
    }
    const [kind, id] = base.includes(':') ? [base.slice(0, base.indexOf(':')), base.slice(base.indexOf(':') + 1)] : [base, ''];
    if (kind === 'approval' && pendingUse.get(agent)?.approval === id) pendingUse.delete(agent);
    const text = `${base}${kind === 'approval' ? team('approval', id) + owner(id) : ['grant', 'session', 'mandate'].includes(kind) ? team(kind, id) : ''}${inferred ? ' (inferred)' : ''}`;
    const method = kind === 'approval' ? teamMethod('approval', id) || methodOf(decided.get(String(id))) : ['grant', 'session', 'mandate'].includes(kind) ? teamMethod(kind, id) || kind : kind || 'policy';
    return { text, method: `${clean(method, 60)}${inferred ? ' (inferred)' : ''}` };
  };
  // what screening checked: the listed address of a refusal, or the lists a spend was screened against (`screened`,
  // written since 1.4.0; empty for older entries)
  const screeningOf = (e) => {
    const hits = Array.isArray(e.sanctioned) ? e.sanctioned.filter((h) => h && typeof h === 'object') : [];
    // a hit of the bundled malicious-address list (1.5.3) is FLAGGED, a sanctions hit LISTED
    const one = (h) => `${clean(h.address, 42)} (${clean(h.list, 64)} ${clean(h.list_date, 10)})`;
    const listed = hits.filter((h) => h.kind !== 'malicious'), flagged = hits.filter((h) => h.kind === 'malicious');
    if (hits.length) return [...(listed.length ? [`LISTED ${listed.map(one).join('; ')}`] : []), ...(flagged.length ? [`FLAGGED ${flagged.map(one).join('; ')}`] : [])].join('; ');
    const sc = e.screened;
    if (!sc || typeof sc !== 'object') return '';
    if (sc.on === false) return 'off';
    const lists = [...(Array.isArray(sc.lists) ? sc.lists : []), ...(sc.malicious && typeof sc.malicious === 'object' ? [sc.malicious] : [])].filter((l) => l && typeof l === 'object').map((l) => `${clean(l.list, 64)} ${clean(l.date, 10)}`).join(' + ');
    return `${lists || 'no list'}${Array.isArray(sc.skipped) && sc.skipped.length ? ` (skipped: ${sc.skipped.map((x) => clean(x, 40)).join(', ')})` : ''}${sc.broken ? ' (failing closed)' : ''}`;
  };
  const decisionOf = (e, spend) => {
    if (spend) return 'allowed';
    switch (e.kind) {
      case 'policy_denied': return 'denied';
      case 'x402_mcp_refused': case 'x402_unsupported': case 'outbound_refused': return 'refused';
      case 'x402_client_failed': return 'failed (reported by your app)';
      case 'approval_requested': return 'needs approval';
      case 'approval_decided': return e.decision === 'approve' ? 'approved' : 'denied';
      // an approval settled unused (since 1.11: refused for other pins than it was asked against)
      case 'approval_voided': return 'voided';
      case 'approval_vote': return `vote: ${e.decision === 'approve' ? 'approve' : 'deny'}`;
      // authorized-maximum reservations (since 1.5.x): the maximum held, and what was released (failed, expired, closed)
      case 'reservation_opened': return 'reserved';
      case 'reservation_released': return `released (${clean(e.reason ?? 'released', 16)})`;
      default: return '';
    }
  };
  const describe = (e) => {
    switch (e.kind) {
      // the x402 pay-to check (since 1.10: payToCheck, its reason code) comes first in the rules column
      case 'policy_denied': return { approved_by: 'denied', policy_rules: [...codeOf(e), ...(Array.isArray(e.reasons) ? e.reasons : []).map((r) => clean(r, 160))].join(' | ') };
      case 'x402_mcp_refused': return { approved_by: 'refused (paid MCP server answer)', policy_rules: (Array.isArray(e.reasons) ? e.reasons : []).map((r) => clean(r, 160)).join(' | ') };
      case 'x402_client_failed': return { approved_by: 'merchant did not answer 2xx to your app', policy_rules: Number.isInteger(e.httpStatus) ? `HTTP ${e.httpStatus}` : '' };
      case 'x402_unsupported': return { approved_by: 'refused (x402 option not supported)', policy_rules: (Array.isArray(e.reasons) ? e.reasons : []).map((r) => clean(r, 160)).join(' | ') };
      // the outbound guard refused a merchant or paid MCP target (since 1.5.0): its class, and the host-only reason
      // A refusal of a host name (stage "name") in the agent's own export (the ledger_export tool) says only that the name
      // did not resolve to a public address: which class it was, or that it did not resolve at all, is the owner's to see
      // (red team N6: the agent must not learn which internal names exist)
      case 'outbound_refused':
        if (agentView && e.stage === 'name') return { approved_by: 'refused (outbound guard: host name)', policy_rules: `${clean(e.counterparty ?? '', 120)} does not resolve to a public address` };
        return { approved_by: `refused (outbound guard: ${e.stage === 'name' ? 'host name, ' : ''}${clean(e.guard, 16) || 'unknown'})`, policy_rules: (Array.isArray(e.reasons) ? e.reasons : []).map((r) => clean(r, 160)).join(' | ') };
      // why it was parked: recorded since 1.5.0 (an older entry has no reasons, and its column stays empty)
      case 'approval_requested': return { approved_by: `requested ${e.approval ?? ''}`.trim(), ...((Array.isArray(e.reasons) && e.reasons.length) || codeOf(e).length ? { policy_rules: [...codeOf(e), ...(Array.isArray(e.reasons) ? e.reasons : []).map((r) => clean(r, 160))].join(' | ') } : {}) };
      case 'approval_decided': return { approved_by: `${e.decision === 'approve' ? 'approved' : 'denied'} ${e.approval} by ${clean(e.by || 'owner', 40)}`, approval_method: methodOf(e) };
      case 'approval_used': return { approved_by: `used ${e.approval}` };
      case 'approval_voided': return { approved_by: `voided ${e.approval}`, policy_rules: clean(e.reason ?? '', 40) };
      case 'approval_vote': return { approved_by: `${e.decision} ${e.subject}:${e.target} by ${clean(e.approver, 40)} (${e.via === 'telegram' ? 'telegram' : 'key'})`, approval_method: e.via === 'telegram' ? 'telegram' : 'approver key' };
      case 'grant_created': return { approved_by: `grant ${e.grant}` };
      case 'session_started': case 'session_ended': return { approved_by: `session ${e.session}` };
      case 'mandate_created': case 'mandate_ended': return { approved_by: `mandate ${e.mandate}` };
      // portable owner-signed mandates (mandates.js) and ledger head anchors (anchor.js)
      case 'mandate_issued': return { approved_by: `mandate ${clean(e.mandate, 24)} issued (owner key ${clean(e.issuer ?? '', 23)}…, digest ${clean(e.mandateDigest ?? '', 12)}…, until ${clean(e.validUntil ?? '', 24)})`, approval_method: 'owner key' };
      case 'mandate_revoked': return { approved_by: `mandate ${clean(e.mandate, 24)} revoked by ${clean(e.by || 'owner', 40)}` };
      case 'ledger_anchor': return { chain: clean(e.chain ?? '', 32), counterparty: clean(e.to ?? '', 42), tx_hash: /^0x[0-9a-f]{64}$/.test(String(e.txHash ?? '')) ? e.txHash : '', approved_by: `anchor of entry ${Number(e.anchor?.seq)} (${clean(e.mode ?? '', 12)}, head ${clean(e.anchor?.head ?? '', 12)}…)` };
      case 'safe_proposed': return { approved_by: `safe proposal ${String(e.safeTxHash ?? '').slice(0, 12)}...` };
      // usd_value is the maximum held (opened) or the part of it released (released); never a spend, never in a total
      case 'reservation_opened': return { approved_by: `reserved ${clean(e.reservation, 17)} (${clean(e.protocol ?? '', 24)}, until ${isoOf(e.until)})` };
      case 'reservation_released': return { approved_by: `released ${clean(e.reservation, 17)}` };
      default: return {};
    }
  };
  const rows = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const agent = e.agentId ?? '';
    if (e.kind === 'approval_used' && typeof e.approval === 'string') pendingUse.set(agent, { approval: e.approval, at: e.at });
    // a denial or a failed attempt by the same agent after the approval was used: the use is spent, not credited later
    else if ((e.kind === 'policy_denied' || (typeof e.valueUsd === 'number' && /broadcast outcome unknown|failed/.test(String(e.memo ?? '')))) && pendingUse.has(agent)) pendingUse.delete(agent);
    const spend = isSpend(e);
    const ab = spend ? approvedBy(e) : null; // runs for every spend, picked or not: the pending use is consumed in order
    if (!pick(e)) continue;
    const row = {
      time_utc: isoOf(e.at),
      seq: Number.isSafeInteger(e.seq) ? e.seq : i + 1,
      kind: kindOf(e),
      agent: clean(agent, 32),
      chain: chainOf(e),
      action: actionOf(e),
      // a Solana payee as it was paid (counterpartyExact, since 1.8.0); `counterparty` is its lower-case form
      counterparty: clean(typeof e.counterpartyExact === 'string' && e.counterpartyExact.toLowerCase() === e.counterparty ? e.counterpartyExact : e.counterparty ?? '', 120),
      asset: clean(assetOf(e), 32),
      amount: typeof e.amount === 'string' ? e.amount : '',
      usd_value: spend ? e.valueUsd : typeof e.usd === 'number' ? e.usd : '',
      tx_hash: spend ? txHashOf(e) : '',
      // a spend that settles an authorized-maximum reservation names it (final: the rest of the maximum was released)
      approved_by: `${ab?.text ?? ''}${spend && typeof e.reservation === 'string' ? `; settles ${clean(e.reservation, 17)}${e.reservationFinal === false ? ' (partial)' : ''}` : ''}`,
      policy_rules: Array.isArray(e.rules?.matched) ? e.rules.matched.map((r) => clean(r, 64)).join(' ') : '',
      entry_hash: clean(e.hash ?? '', 64),
      decision: decisionOf(e, spend),
      approval_method: ab?.method ?? '',
      screening: screeningOf(e),
      chain_status: statusOf(e, i),
      // v3: an x402 entry's HTTP method (an entry without one is a GET: every x402 entry before 1.10, every MPP charge)
      // and, for a POST, the body digest the approval bound (policy.js cleanMeta keeps it 64 hex characters)
      http_method: httpMethodOf(e),
      body_sha256: httpMethodOf(e) === 'POST' && /^[0-9a-f]{64}$/.test(String(e.bodyDigest ?? '')) ? e.bodyDigest : '',
      ...(spend ? {} : describe(e)),
    };
    rows.push({ row, spend, at: Date.parse(e.at) });
  }
  return rows;
}

function totals(rows) {
  const by = (key) => {
    const m = new Map();
    for (const r of rows) {
      const k = key(r) || '(none)';
      const g = m.get(k) ?? { key: k, spends: 0, values: [] };
      g.spends++; g.values.push(r.usd_value);
      m.set(k, g);
    }
    // usd_exact: the exact decimal sum of the usd_value cells; usd: that sum rounded half-up to cents (no float steps)
    return [...m.values()].map(({ values, ...g }) => { const usd_exact = sumDecimal(values); return { ...g, usd: Number(centsHalfUp(usd_exact)), usd_exact }; });
  };
  const byDay = by((r) => r.time_utc.slice(0, 10)).sort((a, b) => a.key.localeCompare(b.key));
  const sorted = (xs) => xs.sort((a, b) => b.usd - a.usd || b.spends - a.spends || a.key.localeCompare(b.key));
  // rows whose chain status is not "verified" (--allow-broken) are counted on their own too
  const unverified = rows.filter((r) => r.chain_status && r.chain_status !== 'verified');
  const usdExact = sumDecimal(rows.map((r) => r.usd_value));
  return { spends: rows.length, usd: Number(centsHalfUp(usdExact)), usd_exact: usdExact, ...(unverified.length && { unverified: { spends: unverified.length, usd_exact: sumDecimal(unverified.map((r) => r.usd_value)) } }), by_day: byDay, by_counterparty: sorted(by((r) => r.counterparty)), by_agent: sorted(by((r) => r.agent)) };
}

/* ---------------- the verified snapshot, cached ---------------- */
// The parsed, verified ledger is kept while the file is unchanged: same size, same mtime and the same head as the
// incremental chain state (policy.js sync: only the bytes appended since its last read are ingested, so this check costs
// a stat and the new lines, not the file). Any difference re-reads and re-verifies everything. The rewind check
// (ledgerRewind: the head marker) runs on every call, cached or not.
let cached = null;
/** The verified snapshot (ledgerSnapshot), from the cache when the ledger is unchanged. Tests: `_resetExportCache`. */
export function verifiedSnapshot() {
  const st = ledgerChainState();
  if (cached && st.chainOk && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.head === st.head && cached.lines === st.lines) {
    let rewind = { rewound: false };
    try { rewind = ledgerRewind(); } catch { /* best effort */ }
    return { ...cached.snapshot, rewind };
  }
  const snapshot = ledgerSnapshot();
  const after = ledgerChainState();
  cached = snapshot.ok && after.size === st.size && after.mtimeMs === st.mtimeMs && after.head === snapshot.head && after.lines === snapshot.count ? { size: after.size, mtimeMs: after.mtimeMs, head: after.head, lines: after.lines, snapshot } : null;
  return snapshot;
}
export const _resetExportCache = () => { cached = null; rateState.clear(); };

/**
 * Which entries a range and filter select (buildExport, and verify-export rebuilding an export from a ledger copy):
 * `from` / `to` in ms (from null: open), `agent` (null: all), spends only, from a seq on. An entry whose time cannot be
 * read is kept only when `keepUndated` (a forensic export of a broken ledger: it is evidence).
 */
function rangePick({ from = null, to, agent = null, spendsOnly = false, fromSeq = null, keepUndated = false }) {
  return (e) => {
    const at = Date.parse(e.at);
    const timeOk = Number.isFinite(at) ? (from == null || at >= from) && at <= to : keepUndated;
    return timeOk && (agent == null || clean(e.agentId ?? '', 32) === agent) && (!spendsOnly || isSpend(e)) && (fromSeq == null || e.seq >= fromSeq);
  };
}
const verifiedFooter = (head) => `run \`leeway-mcp ledger verify\` (or the MCP tool verify_ledger) where the ledger lives: it must report ok with head ${head.hash} at entry ${head.seq}, or a later head whose chain still holds every entry hash listed here`;

/**
 * The export as data: header, rows (filtered), totals of the spends among them, footer. Refuses (throws) when the ledger
 * fails verification (code LEDGER_UNVERIFIED) or went backwards (code LEDGER_REWOUND, unless `allowRewound`: then the
 * header carries a warning). `agent`: only that agent's entries; `spendsOnly`: spends only; `fromSeq`: entries from
 * that seq on. Rows are built for the requested range only.
 */
export function buildExport({ since = null, until = null, agent = null, spendsOnly = false, fromSeq = null, allowRewound = false, allowBroken = false, now = Date.now(), snapshot = verifiedSnapshot(), agentView = false } = {}) {
  // --allow-broken (the CLI only, never the MCP tool): a ledger that fails verification is exported as it is, every
  // line with its own chain status (policy.js ledgerAudit, the same per-line check), marked in the header, the rows,
  // the totals and the manifest. A ledger that cannot be read at all is still refused.
  let audit = null;
  if (!snapshot.ok && allowBroken && !snapshot.unreadable) {
    audit = ledgerAudit();
    if (audit.ok) { audit = null; snapshot = ledgerSnapshot(); } // repaired meanwhile: a normal export
    else if (audit.unreadable || !audit.items) audit = null;
  }
  if (!snapshot.ok && !audit) {
    throw Object.assign(new Error(`LEDGER FAILS VERIFICATION at entry ${snapshot.firstBadSeq} (${snapshot.error}): refusing to export. Every export comes from a verified hash chain only. Restore the ledger from a backup (never edit it by hand), then run \`leeway-mcp ledger verify\``), { code: 'LEDGER_UNVERIFIED', firstBadSeq: snapshot.firstBadSeq });
  }
  if (!audit && snapshot.rewind?.rewound && !allowRewound) {
    throw Object.assign(new Error(`LEDGER WENT BACKWARDS (${snapshot.rewind.detail}): refusing to export. The chain verifies, but the ledger is shorter than, or different from, what ledger.head.json recorded, so an export would read like a complete ledger while entries are missing. Restore the newest ledger.jsonl and ledger.head.json from a backup and run \`leeway-mcp ledger verify\`; to export the ledger as it is now, marked with a warning, add --allow-rewound`), { code: 'LEDGER_REWOUND', rewind: snapshot.rewind });
  }
  const t = new Date(now).getTime();
  const from = parseWhen(since, { now: t }), to = parseWhen(until, { end: true, now: t }) ?? t;
  if (from != null && from > to) throw new Error('the range is empty: its start (--since or --from) is after its end (--until or --to)');
  const ag = agent == null || agent === '' ? null : String(agent);
  // a broken ledger: each line as it is (an unreadable line becomes an "unreadable" row), seq = its line number; an entry
  // whose time cannot be read is kept in every range (it is evidence), the other filters still apply
  const entries = audit ? audit.items.map((it) => ({ ...(it.entry ?? { kind: 'unreadable', hash: '' }), seq: it.line })) : snapshot.entries;
  const status = audit ? (_e, i) => {
    const it = audit.items[i];
    if (it.problem) return `BROKEN: ${clean(it.problem, 120)}`;
    return it.line < audit.firstBadSeq ? 'verified' : `unanchored (after the break at entry ${audit.firstBadSeq})`;
  } : undefined;
  const inRange = rangePick({ from, to, agent: ag, spendsOnly, fromSeq, keepUndated: Boolean(audit) });
  const picked = exportRows(entries, inRange, { ...(status && { statusOf: status }), agentView });
  // a broken ledger's last line names its own hash: taken only as 64 hex characters (anything else is the ledger's
  // content, not a hash, and never reaches the header, the footer or the manifest)
  const claimed = audit?.items.at(-1)?.entry?.hash;
  const head = audit ? { seq: audit.count, hash: isHex64(claimed) ? claimed : 'invalid' } : snapshot.count ? { seq: snapshot.count, hash: snapshot.head } : { seq: 0, hash: snapshot.head };
  const brokenLines = audit ? audit.items.filter((it) => it.problem).map((it) => it.line) : [];
  const ledgerInfo = audit
    ? {
      verified: false, entries: audit.count, head_seq: head.seq, head_hash: head.hash,
      broken: { first_bad_seq: audit.firstBadSeq, error: audit.error, bad_lines: brokenLines.slice(0, 1000), bad_line_count: brokenLines.length, verified_through_seq: audit.verifiedThrough.seq, verified_through_hash: audit.verifiedThrough.hash },
      warning: `the hash chain is BROKEN at entry ${audit.firstBadSeq} (${audit.error}); exported with --allow-broken. ${brokenLines.length} line(s) fail the check (chain_status BROKEN), entries after the first break are not tied to the start of the ledger (unanchored), and the head marker was not checked. Only entries 1..${audit.verifiedThrough.seq} verify. This export is NOT evidence that the other entries are genuine`,
    }
    : { verified: true, entries: snapshot.count, head_seq: head.seq, head_hash: head.hash, ...(snapshot.rewind?.rewound && { warning: `the ledger went backwards (exported with --allow-rewound): ${snapshot.rewind.detail}. Entries are missing from this ledger; this export is NOT complete` }) };
  const header = {
    format: EXPORT_FORMAT,
    generated_at: new Date(t).toISOString(),
    ledger: ledgerInfo,
    range: { since: from == null ? null : new Date(from).toISOString(), until: new Date(to).toISOString(), timezone: 'UTC' },
    filter: { agent: ag, spends_only: Boolean(spendsOnly), ...(fromSeq != null && { from_seq: fromSeq }) },
    rows: picked.length,
    privacy: PRIVACY,
  };
  const rows = picked.map((x) => x.row);
  const sums = totals(picked.filter((x) => x.spend).map((x) => x.row));
  const footer = {
    verify: audit
      ? `this export was made from a ledger that FAILS verification (first bad entry ${audit.firstBadSeq}): only entries 1..${audit.verifiedThrough.seq} (head ${audit.verifiedThrough.hash}) verify; \`leeway-mcp ledger verify\` names the break`
      : verifiedFooter(head),
    head_hash: head.hash,
  };
  // the ledger's latest head anchors (anchor.js), from a verified ledger only, at most ANCHORS_IN_MANIFEST: in the
  // manifest and in a JSON export (only when there is one, so an export of a ledger without anchors is as before)
  const anchors = audit ? [] : anchorsOf(entries);
  return { header, columns: COLUMNS, rows, totals: sums, footer, ...(anchors.length && { anchors }) };
}
/** How many of the latest ledger head anchors an export manifest carries. */
export const ANCHORS_IN_MANIFEST = 16;
const HEX64 = /^[0-9a-f]{64}$/, TXH = /^0x[0-9a-f]{64}$/;
/** The anchor records of ledger entries (kind ledger_anchor), latest ANCHORS_IN_MANIFEST, as a manifest carries them. */
export function anchorsOf(entries) {
  return entries.filter((e) => e?.kind === 'ledger_anchor' && e.anchor && Number.isSafeInteger(e.anchor.seq) && HEX64.test(String(e.anchor.head)) && HEX64.test(String(e.hash)))
    .slice(-ANCHORS_IN_MANIFEST)
    .map((e) => ({ seq: e.seq, entry_hash: e.hash, anchored_seq: e.anchor.seq, anchored_head: e.anchor.head, chain: String(e.chain ?? ''), chain_id: Number(e.chainId) || 0, mode: String(e.mode ?? ''), ...(TXH.test(String(e.txHash ?? '')) && { tx_hash: e.txHash }) }));
}

/* ---------------- CSV ---------------- */
// RFC 4180 quoting; a text cell that starts with = + - @ (or a tab / CR) gets a leading ' so a spreadsheet never runs it
// as a formula (CSV injection). The first character is taken after any leading whitespace (\s, no-break space U+00A0,
// ideographic space U+3000, a byte-order mark), which spreadsheets skip, and the fullwidth forms of = + - @ (U+FF1D,
// U+FF0B, U+FF0D, U+FF20), which some read as the ASCII ones, count too. Only real numbers are left as they are (whatever
// the column: a broken ledger's "seq" may be text), and the USD value is written as a plain decimal (decimalString: no
// exponent, no float rounding).
const formulaLike = (s) => /^[\t\r]/.test(s) || /^[\s\u00a0\u3000\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20]/.test(s);
function cell(v, col) {
  if (v === '' || v == null) return '';
  if (typeof v === 'number') return col === 'usd_value' ? decimalString(v) : Number.isFinite(v) ? String(v) : '';
  let s = String(v);
  if (formulaLike(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
// The # header and footer lines: each must stay ONE cell in a spreadsheet, so no comma, semicolon (a list separator in
// some locales), quote or control character anywhere in the line; a value in it gets the same formula guard as a cell.
// Values (meta): control characters become spaces, commas and semicolons " / ", quotes '. The line (metaLine): the
// same for the fixed text around the values, so nothing a ledger holds can open a second cell.
const flat = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s*[,;\uff0c\uff1b]\s*/g, ' / ').replace(/["\uff02]/g, "'");
const meta = (v) => { const s = flat(v); return formulaLike(s) ? `'${s}` : s; };
const metaLine = (l) => flat(l);
export function toCsv(x) {
  const h = x.header, m = meta;
  const lines = [
    `# Leeway ledger export (${m(h.format)})`,
    `# generated_at: ${m(h.generated_at)}`,
    h.ledger.verified === false
      ? `# ledger: HASH CHAIN BROKEN at entry ${m(h.ledger.broken.first_bad_seq)} | ${m(h.ledger.entries)} lines | verified through entry ${m(h.ledger.broken.verified_through_seq)} hash ${m(h.ledger.broken.verified_through_hash)} | last line claims hash ${m(h.ledger.head_hash)}`
      : `# ledger: hash chain verified | ${m(h.ledger.entries)} entries | head entry ${m(h.ledger.head_seq)} hash ${m(h.ledger.head_hash)}`,
    ...(h.ledger.warning ? [`# warning: ${m(h.ledger.warning)}`] : []),
    `# range (UTC): ${m(h.range.since ?? 'start of the ledger')} .. ${m(h.range.until)}`,
    `# filter: agent ${m(h.filter.agent ?? 'all')} | ${h.filter.spends_only ? 'spends only' : 'every entry kind'}${h.filter.from_seq != null ? ` | from seq ${m(h.filter.from_seq)}` : ''}`,
    `# rows: ${m(h.rows)} (${m(x.totals.spends)} spends | total USD ${m(x.totals.usd_exact ?? x.totals.usd.toFixed(2))})${x.totals.unverified ? ` | of them NOT verified: ${m(x.totals.unverified.spends)} spends | USD ${m(x.totals.unverified.usd_exact)}` : ''}`,
    // usd_value means something per entry kind (a reservation's maximum, a released amount, a denial's would-be value)
    '# usd_value depends on the entry kind (docs/LEDGER_EXPORT.md): do not sum the column but filter kind = spend or use the total USD above',
    `# privacy: ${m(h.privacy)}`,
  ].map(metaLine);
  const cols = x.columns ?? COLUMNS;
  lines.push(cols.join(','), ...x.rows.map((r) => cols.map((c) => cell(r[c], c)).join(',')));
  lines.push(...[`# verify: ${m(x.footer.verify)}`, `# end of export: head ${m(x.footer.head_hash)}`].map(metaLine));
  return lines.join('\r\n') + '\r\n';
}

export const toJson = (x) => JSON.stringify(x, null, 2) + '\n';
/** NDJSON: one JSON object per line: {type: "header", …, columns}, one {type: "row", …} per row (columns in order), {type: "totals"}, {type: "footer"}. */
export function toNdjson(x) {
  const out = [JSON.stringify({ type: 'header', ...x.header, columns: x.columns })];
  for (const r of x.rows) out.push(JSON.stringify({ type: 'row', ...Object.fromEntries(x.columns.map((c) => [c, r[c] ?? ''])) }));
  out.push(JSON.stringify({ type: 'totals', ...x.totals }), JSON.stringify({ type: 'footer', ...x.footer }));
  return out.join('\n') + '\n';
}

/* ---------------- PDF ---------------- */
const fit = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1)}~` : t.padEnd(n); };
// amounts in the PDF: from the exact decimal (usd_exact, usd_value), rounded half-up to cents, never through a float
const money = (exact) => `$${centsHalfUp(exact)}`;
export function toPdf(x, { now = Date.now() } = {}) {
  const W = 842, H = 595, M = 36;
  const doc = createPdf({ title: 'Leeway ledger export', width: W, height: H, now: new Date(now) });
  const h = x.header;
  let y;
  const page = () => { doc.addPage(); y = H - M; };
  const need = (dy, again) => { if (y - dy < M + 20) { page(); again?.(); } };
  const write = (s, opts = {}) => { const size = opts.size ?? 9; need(size + 4); doc.text(opts.x ?? M, y - size, s, opts); y -= size + (opts.gap ?? 4); };

  // cover: what this is, which ledger, which range, then the totals
  page();
  write('Leeway ledger export', { font: 'bold', size: 20, gap: 8 });
  write(`Generated ${h.generated_at} (UTC) | format ${h.format}`, { gray: 0.35 });
  write(h.ledger.verified === false ? `Ledger: HASH CHAIN BROKEN at entry ${h.ledger.broken.first_bad_seq} | ${h.ledger.entries} lines | verified through entry ${h.ledger.broken.verified_through_seq}` : `Ledger: hash chain verified | ${h.ledger.entries} entries | head entry ${h.ledger.head_seq}`, h.ledger.verified === false ? { font: 'bold' } : {});
  write(`Head hash: ${h.ledger.head_hash}`, { font: 'mono', size: 8 });
  if (h.ledger.warning) for (const part of wrap(`Warning: ${h.ledger.warning}`, W - 2 * M, 9)) write(part, { font: 'bold' });
  write(`Range (UTC): ${h.range.since ?? 'start of the ledger'} to ${h.range.until}`);
  write(`Filter: agent ${h.filter.agent ?? 'all'} | ${h.filter.spends_only ? 'spends only' : 'every entry kind'} | ${h.rows} rows`);
  write(`Spends: ${x.totals.spends} | total ${money(x.totals.usd_exact)}`, { font: 'bold', size: 11, gap: 6 });
  // --allow-broken: the spends on rows that do not verify, on their own, and what is left
  const u = x.totals.unverified;
  if (u) {
    write(`  of them NOT verified (chain status BROKEN or unanchored): ${u.spends} spends | ${money(u.usd_exact)}`, { font: 'bold', size: 10 });
    write(`  verified: ${x.totals.spends - u.spends} spends | ${money(sumDecimal([x.totals.usd_exact, negDecimal(u.usd_exact)]))}`, { size: 10, gap: 6 });
  }
  write(`Privacy: this export ${h.privacy}.`, { gray: 0.35, gap: 10 });

  const table = (title, rows, keyLabel) => {
    need(40);
    write(title, { font: 'bold', size: 12, gap: 6 });
    const head = () => { doc.text(M, y - 8, `${fit(keyLabel, 66)} ${'spends'.padStart(8)} ${'USD'.padStart(14)}`, { font: 'monobold', size: 8 }); y -= 12; doc.line(M, y + 2, M + 470, y + 2); };
    head();
    if (!rows.length) { write('(none)', { font: 'mono', size: 8 }); }
    for (const r of rows) { need(11, () => { write(`${title} (continued)`, { font: 'bold', size: 10 }); head(); }); doc.text(M, y - 8, `${fit(r.key, 66)} ${String(r.spends).padStart(8)} ${money(r.usd_exact).padStart(14)}`, { font: 'mono', size: 8 }); y -= 11; }
    y -= 10;
  };
  table('Totals per day (UTC)', x.totals.by_day, 'day');
  table('Totals per counterparty', x.totals.by_counterparty, 'counterparty');
  table('Totals per agent', x.totals.by_agent, 'agent');

  // the entry table: three lines per entry (counterparty and the full approved-by on the second, the long hashes on the third)
  const S = 6.4;
  const C1 = [['time_utc', 20], ['seq', 7], ['kind', 18], ['agent', 12], ['chain', 13], ['action', 13], ['asset', 10], ['amount', 18], ['usd_value', 12], ['policy_rules', 66]];
  const cellOf = (r, k) => (k === 'usd_value' && r[k] !== '' ? centsHalfUp(r[k]) : k === 'time_utc' ? String(r[k]).slice(0, 19).replace('T', ' ') : r[k]);
  const line1 = (r) => C1.map(([k, n]) => fit(cellOf(r, k), n)).join(' ');
  const line2 = (r) => `  cp ${fit(r.counterparty, 42)}  approved by ${String(r.approved_by ?? '')}${r.approval_method ? ` [${r.approval_method}]` : ''}${r.screening ? ` | screening ${r.screening}` : ''}${r.chain_status && r.chain_status !== 'verified' ? ` | CHAIN ${r.chain_status}` : ''}${r.http_method === 'POST' ? ` | POST body sha256 ${r.body_sha256 || 'unknown'}` : ''}`;
  const line3 = (r) => `  tx ${fit(r.tx_hash, 66)}  hash ${r.entry_hash}`;
  const tableHead = () => {
    doc.text(M, y - 9, 'Entries', { font: 'bold', size: 11 }); y -= 16;
    doc.text(M, y - S, C1.map(([k, n]) => fit(LABELS[k], n)).join(' '), { font: 'monobold', size: S }); y -= S + 2;
    doc.text(M, y - S, `  ${fit('counterparty', 45)}  approved by`, { font: 'monobold', size: S }); y -= S + 2;
    doc.text(M, y - S, `  ${fit('tx hash', 69)}  entry hash`, { font: 'monobold', size: S }); y -= S + 3;
    doc.line(M, y + 1, W - M, y + 1);
    y -= 3;
  };
  page(); tableHead();
  if (!x.rows.length) write('(no entries in this range)', { font: 'mono', size: 8 });
  for (const r of x.rows) {
    if (y - (3 * S + 7.5) < M + 20) { page(); tableHead(); }
    doc.text(M, y - S, line1(r), { font: 'mono', size: S }); y -= S + 1.5;
    doc.text(M, y - S, line2(r), { font: 'mono', size: S }); y -= S + 1.5;
    doc.text(M, y - S, line3(r), { font: 'mono', size: S, gray: 0.4 }); y -= S + 4;
  }
  // last: how to re-verify
  need(40);
  y -= 6;
  doc.line(M, y, W - M, y); y -= 4;
  const verify = `Re-verify: ${x.footer.verify}.`;
  for (const part of wrap(verify, W - 2 * M, 8)) write(part, { size: 8 });
  return doc.toBuffer({ footer: (i, n) => `Leeway ledger export | page ${i} of ${n} | ledger head ${h.ledger.head_hash} (entry ${h.ledger.head_seq}) | re-verify with \`leeway-mcp ledger verify\`` });
}
function wrap(s, width, size) {
  const out = [];
  let cur = '';
  for (const w of String(s).split(' ')) {
    const next = cur ? `${cur} ${w}` : w;
    if (textWidth(next, 'regular', size) > width && cur) { out.push(cur); cur = w; } else cur = next;
  }
  if (cur) out.push(cur);
  return out;
}

/** CSV, JSON, NDJSON or PDF (a Buffer) for the options of buildExport. */
export function exportLedger({ format = 'csv', ...opts } = {}) {
  if (!FORMATS.includes(format)) throw new Error(`unknown format "${format}": expected ${FORMATS.join(', ')}`);
  const x = buildExport(opts);
  if (format === 'csv') return { format, data: toCsv(x), export: x };
  if (format === 'json') return { format, data: toJson(x), export: x };
  if (format === 'ndjson') return { format, data: toNdjson(x), export: x };
  // the PDF's creation date is the export's generated_at, so verify-export can render the same bytes from a ledger copy
  return { format, data: toPdf(x, { now: Date.parse(x.header.generated_at) }), export: x };
}

/* ---------------- --out: where an export may be written ---------------- */
// Every known state file and the directories that hold them (the ledger, its head marker, grants, sessions, intents,
// approvals, the radar state, ~/.leeway-mcp): an export is never written there, whatever the name.
const stateDirs = () => {
  const files = [...Object.values(stateFiles), approvalsFile].filter((f) => typeof f === 'string' && f);
  const dirs = new Set(files.map((f) => path.resolve(path.dirname(f))));
  dirs.add(path.resolve(os.homedir(), '.leeway-mcp'));
  return { files: new Set(files.map((f) => path.resolve(f))), dirs };
};
const realOrSelf = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const inside = (p, dir) => { const rel = path.relative(dir, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
// a path with every link resolved, also when the file itself does not exist (its directory is resolved instead)
const realPath = (p) => { const abs = path.resolve(p); try { return fs.realpathSync.native(abs); } catch { const dir = path.dirname(abs); return dir === abs ? abs : path.join(realPath(dir), path.basename(abs)); } };
const samePath = (a, b) => (process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b);
/**
 * Files an export or manifest must never replace, wherever they are (read at call time): the owner key, the Leeway
 * Verified issuer key, the policy file, config.env, the custom sanctions list, a local x402 index file and the x402 index
 * rollback record (x402-index-seen.json, next to LEEWAY_LEDGER, which need not be in a state directory). Their defaults
 * inside ~/.leeway-mcp are refused as the state directory anyway; these settings can point anywhere.
 */
const protectedFiles = () => {
  const env = process.env, out = [];
  const add = (f, label) => { if (typeof f === 'string' && f.trim()) out.push({ file: f.trim(), label }); };
  add(env.LEEWAY_OWNER_KEY_FILE, 'the owner key file (LEEWAY_OWNER_KEY_FILE)');
  add(ownerKeyFile, 'the owner key file (LEEWAY_OWNER_KEY_FILE)');
  try { add(issuerKeyFile(), 'the Leeway Verified issuer key file'); } catch { /* no path */ }
  add(env.LEEWAY_POLICY_FILE, 'the policy file (LEEWAY_POLICY_FILE)');
  try { add(configFilePath(env), 'the config file (config.env)'); } catch { /* no path */ }
  add(env.LEEWAY_SANCTIONS_FILE, 'the custom sanctions list (LEEWAY_SANCTIONS_FILE)');
  try { const ix = indexSetting(env); if (ix?.kind === 'file') add(ix.where, 'the x402 index file (LEEWAY_X402_INDEX)'); } catch { /* not a file */ }
  // the newest index accepted per source (x402index.js checkRollback): overwritten, the rollback check would fail closed
  // (every index fact unknown) until it is repaired; an export never replaces it
  try { add(seenFile(env), 'the x402 index rollback record (x402-index-seen.json)'); } catch { /* no path */ }
  return out;
};
/** Throws when `target` is one of the protected files: compared as given, resolved, with links resolved, and by file identity. */
function refuseProtected(target) {
  const forms = [path.resolve(target), realPath(target)];
  let st = null;
  try { st = fs.statSync(target); } catch { /* new file */ }
  for (const { file, label } of protectedFiles()) {
    const theirs = [path.resolve(file), realPath(file)];
    let same = forms.some((a) => theirs.some((b) => samePath(a, b)));
    if (!same && st?.ino) { try { const o = fs.statSync(file); same = o.ino === st.ino && o.dev === st.dev; } catch { /* missing */ } }
    if (same) throw new Error(`refusing to overwrite ${label} (${file}): choose another file`);
  }
}
/**
 * The checks writeExportFile makes on a path before it writes anything (the CLI runs them on --out and --manifest both
 * before either is written): not in a state directory, not a state file, not a protected file. Returns the resolved
 * path; throws when it is refused.
 */
export function checkExportTarget(out) {
  if (typeof out !== 'string' || !out.trim()) throw new Error('--out needs a file path');
  const target = path.resolve(out);
  const dir = path.dirname(target);
  const { files, dirs } = stateDirs();
  const realDir = realOrSelf(dir), realTarget = path.join(realDir, path.basename(target));
  for (const d of dirs) if (inside(realDir, d) || inside(dir, d)) throw new Error(`refusing to write the export into Leeway's state directory (${d}): choose a file outside it`);
  for (const f of files) if (realTarget === f || target === f || realOrSelf(target) === f) throw new Error(`refusing to overwrite a Leeway state file (${f})`);
  refuseProtected(target);
  return target;
}
/**
 * Writes an export to `out`: refuses a path that resolves into a state directory or onto a state file (symlinks
 * resolved) or onto a protected file (the owner and issuer keys, the policy file, config.env, the sanctions list, the
 * x402 index file and its rollback record: protectedFiles), refuses to replace an existing file unless `force`, never follows a symlink at the target, and writes a
 * temporary file next to the target (opened exclusively) then renames it into place, so a reader never sees a partial
 * file and a crash leaves the old one. Returns the path written.
 */
export function writeExportFile(out, data, { force = false } = {}) {
  const target = checkExportTarget(out);
  const dir = path.dirname(target);
  let st = null;
  try { st = fs.lstatSync(target); } catch { /* new file */ }
  if (st?.isSymbolicLink()) throw new Error(`refusing to write through a symbolic link (${target})`);
  if (st && !st.isFile()) throw new Error(`${target} exists and is not a regular file`);
  if (st && !force) throw new Error(`${target} already exists: choose another name, or add --force to replace it`);
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try {
    if (!force) {
      // exclusive create of the target, then the rename replaces the (empty) file we just created: no window for a
      // symlink or another file to appear under the name
      fs.closeSync(fs.openSync(target, 'wx'));
    } else if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`refusing to write through a symbolic link (${target})`);
    fs.renameSync(tmp, target);
  } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ } throw e; }
  return target;
}

/* ---------------- the MCP tool ---------------- */
const rateState = new Map(); // agent -> call times (ms)
/**
 * The MCP tool: CSV or JSON for a range, at most `maxBytes` (and maxRows) of rows. When rows are left out, `truncated`
 * is true and `next_from_seq` is the seq to pass as from_seq for the next page; the header and totals then describe the
 * rows returned. At most RATE.max calls per RATE.windowMs per agent (`rateLimit: false` in tests). A ledger that fails
 * verification or went backwards answers ok: false with the reason and no rows.
 */
export function ledgerExportTool({ format = 'csv', since, until, fromSeq, agent = null, spendsOnly = false, maxBytes = 200_000, maxRows = 500, now = Date.now(), snapshot, rateLimit = true } = {}) {
  const t = new Date(now).getTime();
  if (rateLimit) {
    const key = agent == null ? '' : String(agent);
    const times = (rateState.get(key) ?? []).filter((x) => t - x < RATE.windowMs);
    if (times.length >= RATE.max) {
      const retry = Math.ceil((RATE.windowMs - (t - times[0])) / 1000);
      rateState.set(key, times);
      return { ok: false, error: `rate limited: at most ${RATE.max} ledger_export calls per minute${key ? ' per agent' : ''}; try again in ${retry} s (use from_seq and a range to page instead of repeating full exports)`, retry_after_s: retry };
    }
    times.push(t);
    rateState.set(key, times);
  }
  let x;
  try { x = buildExport({ since, until, agent, spendsOnly, fromSeq, now: t, ...(snapshot && { snapshot }), agentView: true }); } catch (e) {
    if (e.code === 'LEDGER_UNVERIFIED') return { ok: false, error: e.message, firstBadSeq: e.firstBadSeq };
    if (e.code === 'LEDGER_REWOUND') return { ok: false, error: e.message.replace(/; to export the ledger as it is now.*$/, ' (the owner can export it as it is now with `leeway-mcp ledger export --allow-rewound`)'), rewind: e.rewind };
    throw e;
  }
  const total = x.rows.length;
  const render = (n) => {
    const rows = x.rows.slice(0, n);
    const part = { ...x, header: { ...x.header, rows: rows.length }, rows, totals: totals(rows.filter((r) => ['spend', 'mandate_used'].includes(r.kind))) };
    return { part, text: format === 'json' ? toJson(part) : toCsv(part) };
  };
  let n = Math.min(total, maxRows), out = render(n);
  while (n > 0 && Buffer.byteLength(out.text) > maxBytes) { n = Math.max(0, Math.floor(n * Math.min(0.9, maxBytes / Buffer.byteLength(out.text)))); out = render(n); }
  const truncated = n < total;
  return {
    ok: true, format, rows: n, rows_in_range: total, truncated,
    ...(truncated && { next_from_seq: x.rows[n].seq, note: `only the first ${n} of ${total} rows fit (limit ${maxRows} rows / ${maxBytes} bytes): call again with from_seq ${x.rows[n].seq} and the same range for the next page` }),
    head: { seq: x.header.ledger.head_seq, hash: x.header.ledger.head_hash },
    privacy: x.header.privacy,
    [format]: format === 'json' ? out.part : out.text,
  };
}

/* ---------------- the export manifest (signed) ---------------- */
// `leeway-mcp ledger export --out f` writes f.manifest.json next to the export: the file's SHA-256 and size, the ledger
// head the export was made from (entry count and hash), whether that ledger verified, the range, the filter and the
// totals, signed with Ed25519 over the context line "leeway-ledger-export/v<version>/manifest\n" and the canonical payload
// (verified-core.js signingBytes: the same scheme as Leeway Verified documents, with its own context, so a manifest
// signature is never a valid signature over a statement or a key document and the other way round). The signer is the
// Leeway Verified issuer key (listed in the owner-signed key document an auditor can fetch) or the owner key itself
// (owner passphrase); `--sign none` writes it unsigned (the file hash still binds it, nothing shows who made it).
// Since v2 the manifest also carries rows_sha256: the SHA-256 of the [seq, entry_hash] pairs of the rows, in order.
// `leeway-mcp ledger verify-export` checks all of it; with --ledger, that a ledger copy holds that head and that the file
// is exactly the export rebuilt from that copy (same range, filter and code): every row, column and total.
export const MANIFEST_TYPE = EXPORT_MANIFEST_TYPE, MANIFEST_VERSION = EXPORT_MANIFEST_VERSION;
const spkiOf = (key) => crypto.createPublicKey(key).export({ format: 'der', type: 'spki' });
/** The manifest payload (unsigned) for an export `x` (buildExport) rendered as `data` (string or Buffer). */
export function buildManifest(x, data, { format, file = null, now = Date.now(), owner = null } = {}) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const h = x.header;
  const payload = {
    type: MANIFEST_TYPE,
    version: MANIFEST_VERSION,
    id: `lx_${crypto.randomBytes(8).toString('hex')}`,
    created_at: new Date(now).toISOString(),
    export: { format: String(format), export_format: h.format, generated_at: h.generated_at, file: file ? path.basename(file) : null, bytes: bytes.length, sha256: sha256Hex(bytes) },
    ledger: {
      verified: h.ledger.verified !== false, entries: h.ledger.entries, head_seq: h.ledger.head_seq, head_hash: h.ledger.head_hash,
      ...(h.ledger.broken && { broken: { first_bad_seq: h.ledger.broken.first_bad_seq, bad_line_count: h.ledger.broken.bad_line_count, verified_through_seq: h.ledger.broken.verified_through_seq, verified_through_hash: h.ledger.broken.verified_through_hash } }),
      ...(h.ledger.warning && { warning: h.ledger.warning }),
    },
    range: h.range,
    filter: h.filter,
    rows: h.rows,
    rows_sha256: rowsDigest(x.rows),
    totals: { spends: x.totals.spends, usd: x.totals.usd_exact ?? decimalString(x.totals.usd) },
    // ledger head anchors (anchor.js) up to the head: checked against the ledger copy by verify-export --ledger
    ...(Array.isArray(x.anchors) && x.anchors.length && { anchors: x.anchors }),
    // who the owner key belongs to, as far as the exporting Leeway could tell (1.9.0, ownertrust.js): {label, via?, probation}
    ...(owner && { owner }),
  };
  canonicalize(payload); // throws on anything that is not plain JSON
  return payload;
}
/**
 * Signs a manifest payload with an Ed25519 private key (KeyObject): the signer (role `issuer` or `owner`, public key,
 * fingerprint) is written into the payload, so the signature covers it. `privateKey` null: an unsigned manifest.
 */
export function signManifest(payload, privateKey, role = 'issuer') {
  if (!privateKey) return { payload: { ...payload, signer: null }, signature: null };
  if (crypto.createPublicKey(privateKey).asymmetricKeyType !== 'ed25519') throw new Error('the manifest is signed with an Ed25519 key only');
  const der = spkiOf(privateKey), pub = der.toString('base64');
  const p = { ...payload, signer: { alg: 'Ed25519', role, public_key: pub, fingerprint: fingerprintFromHex(sha256Hex(der)) } };
  return { payload: p, signature: { alg: 'Ed25519', public_key: pub, value: crypto.sign(null, Buffer.from(signingBytes(p)), privateKey).toString('base64') } };
}
/** Where the manifest of an export written to `out` goes by default. */
export const manifestPathFor = (out) => `${out}.manifest.json`;

const isHex64 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
/** Manifest versions verify-export reads: v1 (no rows_sha256: reported as weaker) and the current one. */
export const MANIFEST_VERSIONS = [1, MANIFEST_VERSION];

/**
 * The export a manifest describes, rebuilt from a ledger copy (text; its chain already checked up to the manifest's
 * head): the first head_seq entries, the manifest's range and filter, the same exportRows and totals code as the export
 * itself, and the header and footer the export carries. Throws when the manifest's range or filter cannot be used.
 */
function rebuildExport(p, ledgerText) {
  const r = p.range, f = p.filter;
  if (!r || typeof r !== 'object' || Array.isArray(r) || !f || typeof f !== 'object' || Array.isArray(f)) throw new Error('the manifest has no range or filter');
  const to = typeof r.until === 'string' ? Date.parse(r.until) : NaN, from = r.since == null ? null : typeof r.since === 'string' ? Date.parse(r.since) : NaN;
  if (!Number.isFinite(to) || (from != null && !Number.isFinite(from))) throw new Error('the manifest\'s range is not a pair of times');
  if (!(f.agent == null || typeof f.agent === 'string') || typeof f.spends_only !== 'boolean' || !(f.from_seq == null || Number.isSafeInteger(f.from_seq))) throw new Error('the manifest\'s filter is malformed');
  if (p.ledger.entries !== p.ledger.head_seq) throw new Error(`the manifest says the ledger had ${p.ledger.entries} entries but names entry ${p.ledger.head_seq} as its head`);
  if (typeof p.export.export_format !== 'string' || typeof p.export.generated_at !== 'string' || !Number.isFinite(Date.parse(p.export.generated_at))) throw new Error('the manifest has no export_format or generated_at');
  const columns = columnsOf(p.export.export_format);
  if (!columns) throw new Error(`the manifest names export format ${JSON.stringify(String(p.export.export_format).slice(0, 40))}, which this version does not read (it reads ${EXPORT_FORMAT_V2} and ${EXPORT_FORMAT})`);
  const entries = String(ledgerText).split('\n').filter((l) => l.trim()).slice(0, p.ledger.head_seq).map((l) => JSON.parse(l));
  const picked = exportRows(entries, rangePick({ from, to, agent: f.agent ?? null, spendsOnly: f.spends_only, fromSeq: f.from_seq ?? null }));
  const rows = picked.map((x) => projectRow(x.row, columns));
  const head = { seq: p.ledger.head_seq, hash: p.ledger.head_hash };
  return {
    header: {
      format: p.export.export_format, generated_at: p.export.generated_at,
      ledger: { verified: true, entries: p.ledger.entries, head_seq: head.seq, head_hash: head.hash, ...(p.ledger.warning && { warning: p.ledger.warning }) },
      range: r, filter: f, rows: rows.length, privacy: PRIVACY,
    },
    columns, rows, totals: totals(picked.filter((x) => x.spend).map((x) => x.row)),
    footer: { verify: verifiedFooter(head), head_hash: head.hash },
    ...(anchorsOf(entries).length && { anchors: anchorsOf(entries) }),
  };
}
const renderAs = (format, x) => {
  if (format === 'csv') return Buffer.from(toCsv(x), 'utf8');
  if (format === 'json') return Buffer.from(toJson(x), 'utf8');
  if (format === 'ndjson') return Buffer.from(toNdjson(x), 'utf8');
  if (format === 'pdf') return toPdf(x, { now: Date.parse(x.header.generated_at) });
  throw new Error(`unknown export format "${format}"`);
};
// a minimal CSV line split (quotes, no line breaks inside a cell): for naming the columns that differ only
const csvFields = (l) => { const out = []; let cur = '', q = false; for (let i = 0; i < l.length; i++) { const c = l[i]; if (q) { if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; };
// a file re-saved by an editor or a spreadsheet, or JSON written again by another program: other bytes (line endings,
// a byte-order mark, quoting, indentation, key order) for the same parsed content. Still a fail (the manifest binds the
// bytes), but not a sign of an edit: the check says so and what to ask for, instead of pointing at a row
export const SAME_CONTENT = 'same content; only line endings or formatting differ (the file was re-saved): ask for the original bytes';
const textLines = (t) => t.replace(/^\ufeff/, '').split(/\r?\n/).filter((l) => l !== '');
function parsedContent(format, text) {
  try {
    if (format === 'csv') return canonicalize(textLines(text).map(csvFields));
    if (format === 'json') return canonicalize(JSON.parse(text.replace(/^\ufeff/, '')));
    if (format === 'ndjson') return canonicalize(textLines(text).map((l) => JSON.parse(l)));
  } catch { /* not readable as that format */ }
  return null;
}
/** Where a file differs from the export rebuilt from the ledger: the first row and its columns, or the part that differs. Names columns and the ledger's seq only, never the file's values. */
function exportDifference(format, bytes, x) {
  const text = bytes.toString('utf8');
  if (format !== 'pdf') {
    let expected = null;
    try { expected = renderAs(format, x).toString('utf8'); } catch { expected = null; }
    const mine = expected == null ? null : parsedContent(format, text);
    if (mine != null && mine === parsedContent(format, expected)) return SAME_CONTENT;
  }
  const COLUMNS = x.columns; // the columns of the format the file was made in (rebuildExport)
  let got = null; // the file's rows, one array of cells per row, in COLUMNS order
  // CSV: the cells as a reader sees them (quotes removed), like the file's cells below
  const want = x.rows.map((r) => (format === 'csv' ? csvFields(COLUMNS.map((c) => cell(r[c], c)).join(',')) : COLUMNS.map((c) => JSON.stringify(r[c] ?? ''))));
  try {
    if (format === 'json') got = (JSON.parse(text.replace(/^\ufeff/, '')).rows ?? []).map((r) => COLUMNS.map((c) => JSON.stringify(r?.[c] ?? '')));
    else if (format === 'ndjson') got = textLines(text).filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((o) => o?.type === 'row').map((r) => COLUMNS.map((c) => JSON.stringify(r[c] ?? '')));
    else if (format === 'csv') {
      // CRLF as written, LF after a re-save: either way the rows are compared
      const lines = textLines(text), start = lines.indexOf(COLUMNS.join(','));
      if (start >= 0) got = lines.slice(start + 1).filter((l) => !l.startsWith('#')).map(csvFields);
    }
  } catch { got = null; }
  if (!got) return format === 'pdf' ? 'the PDF is not the one the ledger copy gives for this range and filter (a row, a value or a total differs)' : 'the file cannot be read as the export format the manifest names';
  for (let i = 0; i < Math.min(got.length, want.length); i++) {
    const cols = COLUMNS.filter((_, k) => got[i][k] !== want[i][k]);
    if (cols.length) return `row ${i + 1} (ledger entry ${x.rows[i].seq}): ${cols.join(', ')} differ${cols.length === 1 ? 's' : ''} from the ledger copy`;
  }
  if (got.length !== want.length) return `the file has ${got.length} rows, the ledger copy gives ${want.length} for this range and filter`;
  return 'the rows match, but the header, the totals or the footer differ from the export the ledger copy gives';
}

/**
 * Checks an export against its manifest. `data`: the export file's bytes; `key`: the public key (base64 SPKI) or
 * fingerprint the auditor expects (from the owner, out of band); `keys`: the owner's key document (envelope or JSON
 * text), to accept an issuer key it lists; `ledger`: a copy of ledger.jsonl (text): its chain must hold the head the
 * manifest names, and the export is rebuilt from it (the manifest's range and filter, the same code) and must be the
 * file, byte for byte (every row and column, the totals); rows_sha256 and the manifest's totals must match it too.
 * The signing key must be anchored: the pinned `key` itself, or an issuer key in force in a key document signed by the
 * pinned owner key. An unsigned manifest, or a key nothing anchors, fails, unless `allowUnpinned` (the CLI's
 * --allow-unpinned): then it is a warning and `anchored` is false. Never throws for a bad manifest.
 * @returns {Promise<{ok: boolean, verdict: 'valid'|'valid-with-warnings'|'invalid', anchored: boolean, checks: {id: string, status: 'pass'|'warn'|'fail'|'skip', detail: string}[]}>}
 */
export async function verifyExportManifest(envelope, data, { key = null, keys = null, ledger = null, allowUnpinned = false, now = Date.now() } = {}) {
  const checks = [];
  const add = (id, status, detail) => checks.push({ id, status, detail });
  let anchored = false;
  const done = () => {
    const fail = checks.some((c) => c.status === 'fail'), warn = checks.some((c) => c.status === 'warn');
    return { ok: !fail, verdict: fail ? 'invalid' : warn ? 'valid-with-warnings' : 'valid', anchored: anchored && !fail, checks };
  };
  // without an anchored key a pass would only mean "someone signed this": fail, or with --allow-unpinned a warning
  const unpinned = (detail, fix = 'Pin the owner\'s key with --key (or the issuer key itself), with --keys for the owner\'s key document') => (allowUnpinned ? ['warn', `UNPINNED (--allow-unpinned): ${detail}`] : ['fail', `${detail}. ${fix}; --allow-unpinned accepts it with a warning only`]);
  const p = envelope?.payload;
  const shape = [];
  if (!p || typeof p !== 'object') shape.push('no payload');
  else {
    if (p.type !== MANIFEST_TYPE || !MANIFEST_VERSIONS.includes(p.version)) shape.push(`type/version must be ${MANIFEST_TYPE} v${MANIFEST_VERSIONS.join(' or v')}`);
    else if (p.version >= 2 && !isHex64(p.rows_sha256)) shape.push('a v2 manifest must carry rows_sha256');
    if (!p.export || !isHex64(p.export.sha256) || !Number.isSafeInteger(p.export.bytes)) shape.push('export must carry sha256 and bytes');
    if (!p.ledger || !Number.isSafeInteger(p.ledger.head_seq) || typeof p.ledger.head_hash !== 'string' || typeof p.ledger.verified !== 'boolean') shape.push('ledger must carry verified, head_seq and head_hash');
    if (!Number.isFinite(Date.parse(p.created_at))) shape.push('created_at must be a time');
    if (p.anchors != null && (!Array.isArray(p.anchors) || p.anchors.length > ANCHORS_IN_MANIFEST || p.anchors.some((a) => !a || typeof a !== 'object' || !Number.isSafeInteger(a.seq) || !Number.isSafeInteger(a.anchored_seq) || !HEX64.test(String(a.anchored_head)) || !HEX64.test(String(a.entry_hash))))) shape.push(`anchors must be a list of at most ${ANCHORS_IN_MANIFEST} {seq, entry_hash, anchored_seq, anchored_head, ...}`);
    if (envelope.signature != null && (typeof envelope.signature !== 'object' || typeof envelope.signature.value !== 'string' || !p.signer || typeof p.signer.public_key !== 'string')) shape.push('a signature needs signature.value and payload.signer');
  }
  if (shape.length) { add('format', 'fail', shape.join('; ')); return done(); }
  add('format', 'pass', `${MANIFEST_TYPE} v${p.version}, ${p.export.format} export of ${p.rows} rows`);
  // the owner trust the exporting Leeway stated (1.9.0): a statement of its own, not checked against anything
  if (p.owner != null) {
    const o = p.owner, lab = typeof o === 'object' ? String(o.label ?? '') : '';
    if (lab === 'confirmed') add('owner', 'pass', `the exporting Leeway labelled the owner key confirmed${o.via ? ` (${String(o.via).slice(0, 32)})` : ''}`);
    else add('owner', 'warn', lab === 'self-declared' ? 'the exporting Leeway ran with LEEWAY_OWNER=self: the owner declared that the agent may be its own owner, so its approvals are a record, not a second person' : lab === 'unconfirmed' ? `the exporting Leeway labelled the owner key unconfirmed${o.probation ? ' (probation)' : ''}: nothing confirmed that a person, not the agent, created it` : 'the manifest names an owner label this verifier does not know');
  }
  if (p.version < 2) add('version', 'warn', `a v${p.version} manifest (made before rows_sha256): it does not name which ledger entries the export holds; with --ledger the file is still rebuilt and compared. Re-export for a v${MANIFEST_VERSION} manifest`);

  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
  const fileHash = sha256Hex(bytes);
  if (fileHash === p.export.sha256 && bytes.length === p.export.bytes) add('file', 'pass', `SHA-256 ${fileHash} and ${bytes.length} bytes match the manifest`);
  else add('file', 'fail', `the file has SHA-256 ${fileHash} (${bytes.length} bytes), the manifest says ${p.export.sha256} (${p.export.bytes} bytes): this is not the file the manifest describes, or it was changed`);

  let signerOk = false;
  // no signature: a pinned key cannot help, only a signed manifest can
  if (envelope.signature == null) add('signature', ...unpinned('unsigned manifest (--sign none or no key): the file hash and ledger head are stated, but nothing shows who made the export', 'Ask the owner to export it again with --sign owner (or --sign issuer) for a signed manifest: --key cannot anchor a manifest that has no signature'));
  else {
    try {
      const der = Buffer.from(p.signer.public_key, 'base64');
      const pub = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
      const fp = fingerprintFromHex(sha256Hex(der));
      if (envelope.signature.public_key !== p.signer.public_key) add('signature', 'fail', 'signature.public_key differs from payload.signer');
      else if (p.signer.fingerprint && p.signer.fingerprint.replace(/:/g, '').toUpperCase() !== fp.replace(/:/g, '')) add('signature', 'fail', `signer.fingerprint does not match its public key (${fp})`);
      else if (pub.asymmetricKeyType !== 'ed25519' || !crypto.verify(null, Buffer.from(signingBytes(p)), pub, Buffer.from(envelope.signature.value, 'base64'))) add('signature', 'fail', 'the Ed25519 signature does not match the manifest (a field was changed after signing, or another key signed it)');
      else { signerOk = true; add('signature', 'pass', `Ed25519 signature by the ${p.signer.role ?? 'unnamed'} key ${fp} verifies`); }
    } catch (e) { add('signature', 'fail', `cannot check the signature: ${e.message}`); }
  }

  // whose key: pinned (the owner's fingerprint or public key, out of band), or an issuer key the owner's key document lists
  if (signerOk) {
    const fp = fingerprintFromHex(sha256Hex(Buffer.from(p.signer.public_key, 'base64')));
    const norm = (v) => String(v ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    const pinned = key ? String(key).trim() : null;
    const matchesPin = pinned && (pinned === p.signer.public_key || norm(pinned) === norm(fp));
    if (matchesPin) { anchored = true; add('key', 'pass', `signed by the pinned key ${fp}`); }
    else if (keys != null) {
      let env = keys;
      try { if (typeof env === 'string') env = JSON.parse(env); } catch { env = null; }
      const doc = env ? await verifyKeyDocument(env, { now, pinnedKey: pinned ?? undefined, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex }) : null;
      if (!doc || !doc.ok) add('key', 'fail', `the key document does not verify${doc ? `: ${doc.checks.filter((c) => c.status === 'fail').map((c) => c.detail).join('; ')}` : ' (not JSON)'}`);
      else {
        const st = keyStatus(doc.payload, p.signer.public_key, { at: Date.parse(p.created_at) });
        const docAnchored = Boolean(pinned) && doc.checks.some((c) => c.id === 'issuer' && c.status === 'pass');
        const role = String(st.key?.role ?? 'listed');
        const inDoc = `the signing key ${fp} is ${/^[aeiou]/i.test(role) ? 'an' : 'a'} ${role} key in force in the key document of owner ${doc.payload.owner.fingerprint}`;
        if (st.status !== 'valid') add('key', 'fail', `the signing key ${fp} is ${st.status} in the owner's key document`);
        else if (docAnchored) { anchored = true; add('key', 'pass', `${inDoc} (the pinned owner key)`); }
        else add('key', ...unpinned(`${inDoc}, but no owner key was pinned (--key), so nothing ties that document to the owner`));
      }
    } else if (pinned) add('key', 'fail', `signed by ${fp}, not by the pinned key; to accept an issuer key, pass the owner's key document with --keys`);
    else add('key', ...unpinned(`signed by ${fp}, but no key was pinned: nothing shows whose key that is`));
  } else if (envelope.signature != null) add('key', 'skip', 'the signature did not verify');

  // a forensic copy of a broken ledger matches its manifest, but it is no audit evidence: verify-export fails on it
  if (!p.ledger.verified) add('ledger-state', 'fail', `the export was made from a ledger that FAILS verification (--allow-broken): first bad entry ${p.ledger.broken?.first_bad_seq ?? '?'}, only entries 1..${p.ledger.broken?.verified_through_seq ?? 0} verify. The file is the one the manifest describes, but it is not evidence that its other entries are genuine`);
  else if (p.ledger.warning) add('ledger-state', 'warn', p.ledger.warning);
  if (ledger == null) {
    add('ledger', 'skip', `not checked (no ledger copy given with --ledger). Claimed head: entry ${p.ledger.head_seq}, ${p.ledger.head_hash}; where the ledger lives, \`leeway-mcp ledger verify\` must name this head or a later one`);
    add('rows', 'skip', 'not compared with a ledger (no --ledger): the rows, amounts and totals in the file are only as trustworthy as whoever holds the signing key');
    return done();
  }
  const target = p.ledger.verified ? { seq: p.ledger.head_seq, head: p.ledger.head_hash } : { seq: p.ledger.broken?.verified_through_seq ?? 0, head: p.ledger.broken?.verified_through_hash ?? '' };
  const r = isHex64(target.head) ? await verifyLedgerExport(ledger, target, nodeSha256Hex, null) : { ok: false, detail: 'the manifest names no head hash' };
  add('ledger', r.ok ? 'pass' : 'fail', r.ok ? `the ledger copy (${r.entries} entries) verifies and holds entry ${target.seq} with hash ${target.head}` : r.detail.replace('the statement', 'the manifest'));
  if (r.ok && Array.isArray(p.anchors) && p.anchors.length) {
    // every anchor the manifest names is that ledger entry, and the head it anchors is the hash of the entry it names
    const all = String(ledger).split('\n').filter((l) => l.trim()).slice(0, p.ledger.head_seq).map((l) => { try { return JSON.parse(l); } catch { return null; } });
    const hashAt = (n) => (n === 0 ? LEDGER_GENESIS : all[n - 1]?.hash);
    const bad = p.anchors.filter((a) => { const e = all[a.seq - 1]; return !e || e.kind !== 'ledger_anchor' || e.hash !== a.entry_hash || e.anchor?.seq !== a.anchored_seq || e.anchor?.head !== a.anchored_head || hashAt(a.anchored_seq) !== a.anchored_head || a.anchored_seq >= a.seq; });
    const want = JSON.stringify(anchorsOf(all.filter(Boolean)));
    if (bad.length) add('anchors', 'fail', `anchor record(s) ${bad.map((a) => a.seq).join(', ')} do not match the ledger copy (entry, hash or anchored head)`);
    else if (JSON.stringify(p.anchors) !== want) add('anchors', 'fail', 'the manifest\'s anchors are not the latest anchor records of the ledger copy');
    else add('anchors', 'pass', `${p.anchors.length} ledger head anchor(s) match the ledger copy (latest: entry ${p.anchors.at(-1).anchored_seq} anchored on ${p.anchors.at(-1).chain}${p.anchors.at(-1).tx_hash ? `, tx ${p.anchors.at(-1).tx_hash}` : ', no transaction recorded'})`);
  }
  // the export, rebuilt from the ledger copy with the manifest's range and filter: the manifest's rows_sha256 and totals
  // must be its own, and the file must be it, byte for byte (every row and column, the totals, the header and footer)
  if (!p.ledger.verified) { add('rows', 'skip', 'not rebuilt: the export was made from a ledger that fails verification'); return done(); }
  if (!r.ok) { add('rows', 'skip', 'not rebuilt: the ledger copy does not hold the manifest\'s head'); return done(); }
  let x;
  try { x = rebuildExport(p, ledger); } catch (e) { add('rows', 'fail', `cannot rebuild the export from the ledger copy: ${e.message}`); return done(); }
  if (p.version >= 2) {
    const digest = rowsDigest(x.rows);
    add('rows-digest', digest === p.rows_sha256 ? 'pass' : 'fail', digest === p.rows_sha256 ? `rows_sha256 names the ${x.rows.length} ledger entries this range and filter select` : `rows_sha256 does not match the entries the ledger copy gives for this range and filter (${digest}): the manifest lists other rows`);
  }
  const totalsOk = p.rows === x.rows.length && p.totals?.spends === x.totals.spends && p.totals?.usd === x.totals.usd_exact;
  add('totals', totalsOk ? 'pass' : 'fail', totalsOk ? `the manifest's ${p.rows} rows, ${p.totals.spends} spends and USD ${p.totals.usd} are the ledger copy's` : `the manifest says ${p.rows} rows, ${p.totals?.spends} spends, USD ${p.totals?.usd}; the ledger copy gives ${x.rows.length} rows, ${x.totals.spends} spends, USD ${x.totals.usd_exact}`);
  let same = false;
  try { same = renderAs(p.export.format, x).equals(bytes); } catch { same = false; }
  add('rows', same ? 'pass' : 'fail', same ? `the file is exactly the export the ledger copy gives: ${x.rows.length} rows, every column, and the totals` : exportDifference(p.export.format, bytes, x));
  return done();
}
