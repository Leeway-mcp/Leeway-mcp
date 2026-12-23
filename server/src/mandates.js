// Portable owner-signed spending mandates (preview, LEEWAY_MANDATES=preview; docs/specs/leeway-mandate-v1.md).
//
//   leeway-mcp mandate issue --budget <usd> --period day|week|month|total --per-payment <usd> --payee <host|0x..>...
//                            --rail x402,mpp,paid-mcp,onchain [--chain base-sepolia] [--asset USD|USDC] [--expires 7d]
//                            [--purpose "..."] [--agent <id>] [--out <file>]
//                                owner only: the mandate is signed with the owner key (passphrase from a terminal)
//   leeway-mcp mandate list [--json] | show <id> [--json] | revoke <id> | verify <file> [--key K] [--ledger F] [--json]
//   MCP tool list_mandates     read-only: the agent sees the mandates it may pay under; it can never create or widen one
//
// A mandate is the owner's signed statement "agent A may pay up to B per period to these payees over these rails until
// T, under the policy with this digest". The owner key signs it (mandate-core.js, the leeway-mandate/v1 context); the
// server registers it in the hash-chained ledger first (mandate_issued: id, digest, validity, the signed document
// itself), then keeps it in mandates.json. A payment that would wait for the owner's approval is covered by an active
// mandate only when every term holds, re-checked under the ledger lock right before signing (policy.js claimMandate, the
// same machinery as intent mandates, so nothing a mandate never waives is waived); the spend entry then carries the
// mandate id, its digest, the rail and the payee. Payments outside every active mandate behave exactly as before.
//
// What makes a mandate count, on every use: the owner signature by the key this server pins (owner.js), the ledger's
// registration with the same digest, no revocation in the ledger, the validity window, the policy digest it was signed
// under (any policy change ends its coverage), the server's current caps. mandates.json is only a cache of signed
// documents: editing it can remove a mandate, never widen one.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { policy, intentsFile, claimMandate, mandateUsage, mandateRegistration, recordMandateIssued, recordMandateRevoked, ledgerRewind, verifyLedger, envPolicyDigest, activePolicyFile, normSessionMerchant, setMandateNamesResolver, readLedgerSpends, PORTABLE_MANDATE_RE } from './policy.js';
import { ownerKeyConfigured, ownerPublicKeyB64, ownerKeyFingerprint, ownerKeyRefusedWhy } from './owner.js';
import { probationMandateProblem } from './probation.js';
import { configErrors } from './config.js';
import { factRefusal } from './intents.js';
import { CHAINS, X402_USDC, pinSymbol } from './data.js';
import { TOKENS } from './onchain.js';
import { signingBytes, MAX_VALIDITY_SECONDS, CLOCK_SKEW_SECONDS } from './verified-core.js';
import * as MC from './mandate-core.js';

const env = process.env;
const lc = (s) => String(s ?? '').toLowerCase();
const round = (n) => Number(Number(n).toFixed(6));
const usd = (n) => `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 })}`;

/* ---------------- the preview flag ---------------- */
// LEEWAY_MANDATES: off (default) | preview. Environment only to turn on (configfile.js: a config file can only set off).
{
  const raw = String(env.LEEWAY_MANDATES ?? '').trim().toLowerCase();
  if (raw && !['off', 'preview'].includes(raw)) configErrors.push(`LEEWAY_MANDATES="${env.LEEWAY_MANDATES}" is invalid: expected off or preview`);
}
/** True when portable mandates are on (LEEWAY_MANDATES=preview): the server then matches payments against them. */
export const mandatesPreview = (e = process.env) => String(e.LEEWAY_MANDATES ?? '').trim().toLowerCase() === 'preview';
export const MANDATES_OFF_NOTE = 'portable mandates are off on this server (LEEWAY_MANDATES is not preview): a registered mandate covers nothing until the owner sets LEEWAY_MANDATES=preview in the MCP client config env';

/* ---------------- store (a cache of signed documents) ---------------- */
/** Where issued mandates are kept. Environment only (configfile.js ENV_ONLY). */
export const mandatesFile = () => env.LEEWAY_MANDATES_FILE || path.join(path.dirname(intentsFile), 'mandates.json');
function readStore() {
  try { const d = JSON.parse(fs.readFileSync(mandatesFile(), 'utf8')); return Array.isArray(d.mandates) ? d.mandates.filter((x) => x && typeof x === 'object' && x.payload && typeof x.payload === 'object') : []; } catch { return []; }
}
function writeStore(items) {
  const f = mandatesFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ mandates: items }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, f);
}

/* ---------------- sync helpers (coverage runs under the ledger lock: no awaits) ---------------- */
const digestOf = (p) => crypto.createHash('sha256').update(Buffer.from(signingBytes(p))).digest('hex');
function ownerSigned(e) {
  try {
    const p = e.payload;
    if (e.signature?.public_key !== p.issuer.public_key) return false;
    const key = crypto.createPublicKey({ key: Buffer.from(p.issuer.public_key, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' && crypto.verify(null, Buffer.from(signingBytes(p)), key, Buffer.from(e.signature.value, 'base64'));
  } catch { return false; }
}
// the agent a mandate's limits digest is computed for: its agent in multi-agent mode, none otherwise
const digestAgent = (p) => (p.agent.mode === 'multi-agent' ? p.agent.agent_id : null);
/** The policy this server runs for the mandate's agent now: {env_digest, file_sha256}. */
export const policyNow = (agentId = null) => ({ env_digest: envPolicyDigest(agentId), file_sha256: activePolicyFile()?.doc?.sha256 ?? null });

/*
 * The policy the MCP server runs, published for the owner's terminal. The limits digest depends on the LEEWAY_* values
 * of the process that computes it, and the MCP client's configuration usually holds them, not the owner's shell: a
 * mandate issued from a shell without them names another digest and covers nothing on the server. The server (with
 * LEEWAY_MANDATES=preview) writes what it runs at start; `mandate issue`, `mandate list` and doctor compare with it.
 * The file is a reference, not an authority: the server always checks the mandate against its own live policy, so a
 * changed file can make the owner's terminal warn or stay silent, never make a mandate cover anything.
 */
export const policyDigestFile = () => env.LEEWAY_POLICY_DIGEST_FILE || path.join(path.dirname(mandatesFile()), 'policy-digest.json');
const digestKey = (agentId) => (agentId ? `agent:${agentId}` : 'server');
const HEX64 = /^[0-9a-f]{64}$/;
function readDigests() {
  try { const d = JSON.parse(fs.readFileSync(policyDigestFile(), 'utf8')); return d && typeof d.digests === 'object' && !Array.isArray(d.digests) && d.digests ? d.digests : {}; } catch { return {}; }
}
/** The policy the server published for `agentId` (multi-agent mode) or for the one agent: {env_digest, file_sha256, at} or null. */
export function publishedPolicy(agentId = null) {
  const x = readDigests()[digestKey(agentId)];
  if (!x || typeof x !== 'object' || !HEX64.test(String(x.env_digest)) || !(x.file_sha256 === null || HEX64.test(String(x.file_sha256)))) return null;
  return { env_digest: x.env_digest, file_sha256: x.file_sha256, at: typeof x.at === 'string' ? x.at.slice(0, 40) : null };
}
/** Server side (tools.js createServer, mandates on): publishes the policy it runs for `agentId`; written only when it changed. Never throws. */
export function publishPolicyDigest(agentId = null, now = Date.now()) {
  try {
    const live = policyNow(agentId);
    const prev = publishedPolicy(agentId);
    if (prev && prev.env_digest === live.env_digest && prev.file_sha256 === live.file_sha256) return prev;
    const f = policyDigestFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const digests = { ...readDigests(), [digestKey(agentId)]: { ...live, at: new Date(now).toISOString() } };
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, note: 'the policy the Leeway MCP server runs (mandates compare with it); written by the server', digests }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, f);
    return digests[digestKey(agentId)];
  } catch { return null; }
}
/**
 * How the policy a mandate names compares with what the server published: 'same', 'differs' ({published}) or 'unknown'
 * (the server published nothing for this agent yet).
 */
export function policyVsServer(policyOfMandate, agentId = null) {
  const pub = publishedPolicy(agentId);
  if (!pub) return { state: 'unknown' };
  return pub.env_digest === policyOfMandate?.env_digest && pub.file_sha256 === (policyOfMandate?.file_sha256 ?? null) ? { state: 'same', published: pub } : { state: 'differs', published: pub };
}

// The uses a budget period counts at time `t`: a hold still open ([time, USD, true]: policy.js mandateUsageIn) is recorded
// at or after the decision, so it counts in the period of `t` whatever period it was opened in (1.5.3 review r2, F1: a
// hold opened before a period boundary and decided or settled after it)
function usesAt(p, uses, t) {
  const start = MC.periodStart(p.budget.period, t, Date.parse(p.issued_at));
  return (uses ?? []).map(([at, v, open]) => [open ? Math.max(at, start) : at, v]);
}
/**
 * The status of a stored mandate: active, or why it covers nothing (malformed, unsigned, foreign_key, unrecorded,
 * revoked, not_yet_valid, expired, policy_changed, over_limit, used_up). `u`: policy.js mandateUsage of its id.
 */
export function statusOf(e, u, now = Date.now()) {
  if (MC.mandateShapeErrors(e).length) return { status: 'malformed' };
  const p = e.payload;
  // an owner key change held in this process (ownerstate.js, 1.5.2): no key-signed record counts until it is confirmed or
  // the settings are put back, like grants, sessions and upstream mappings (owner.js verifyProof)
  const held = ownerKeyRefusedWhy();
  if (held) return { status: 'unsigned', why: `key-signed records count for nothing while an owner key change is held: ${held}. See leeway-mcp owner-key changes` };
  if (!ownerSigned(e)) return { status: 'unsigned' };
  // 1.9.0 probation (probation.js): a mandate signed with an unconfirmed owner key covers nothing
  { const pr = probationMandateProblem(); if (pr) return { status: 'unsigned', why: pr }; }
  const pin = ownerPublicKeyB64();
  if (!pin || p.issuer.public_key !== pin) return { status: 'foreign_key', why: pin ? 'signed by a key that is not this server\'s owner key' : 'this server has no owner key' };
  const digest = digestOf(p);
  if (!u?.created?.portable || u.created.digest !== digest) return { status: 'unrecorded', digest };
  if (u.ended) return { status: 'revoked', digest };
  if (Date.parse(p.issued_at) > now + CLOCK_SKEW_SECONDS * 1000) return { status: 'not_yet_valid', digest };
  if (now >= Date.parse(p.expires_at)) return { status: 'expired', digest };
  const live = policyNow(digestAgent(p));
  if (live.env_digest !== p.policy.env_digest || live.file_sha256 !== p.policy.file_sha256) return { status: 'policy_changed', digest, live };
  if (p.budget.amount > Math.min(policy.intentMaxUsd, policy.hardCapUsd) || p.budget.max_per_payment > policy.hardCapUsd) return { status: 'over_limit', digest };
  const spent = MC.spentInPeriod(p, usesAt(p, u.uses, now), now);
  if (round(p.budget.amount - spent) <= 0) return { status: 'used_up', digest, spent };
  return { status: 'active', digest, spent };
}

const STATUS_NOTE = {
  malformed: 'the stored document is not a well-formed mandate', unsigned: 'the owner signature does not verify (the document was changed)',
  unrecorded: 'the ledger holds no registration of this mandate with this digest (it was changed, or the ledger went backwards)',
  revoked: 'the owner revoked it', not_yet_valid: 'not valid yet', expired: 'expired',
  policy_changed: 'the policy changed since the owner signed it (limits digest or policy file): it covers nothing until the owner issues a new one',
  over_limit: 'its budget is above what this server allows now (LEEWAY_INTENT_MAX_USD, LEEWAY_HARD_CAP_USD)', used_up: 'the budget of the current period is used',
};
function view(e, now = Date.now(), u = null) {
  const p = e.payload;
  if (MC.mandateShapeErrors(e).length) return { id: String(p?.id ?? '?'), status: 'malformed', note: STATUS_NOTE.malformed };
  u ??= mandateUsage(p.id);
  const st = statusOf(e, u, now);
  const start = MC.periodStart(p.budget.period, now, Date.parse(p.issued_at)), end = MC.periodEnd(p.budget.period, start, Date.parse(p.expires_at));
  const spent = MC.spentInPeriod(p, usesAt(p, u.uses, now), now);
  const reg = u.created?.portable ? u.created : null;
  return {
    id: p.id, status: st.status, ...(st.status !== 'active' && { note: st.why ?? STATUS_NOTE[st.status] }),
    digest: digestOf(p), agent: p.agent.agent_id, mode: p.agent.mode,
    budget: p.budget, payees: p.payees, rails: p.rails, chains: p.chains, issued_at: p.issued_at, expires_at: p.expires_at, ...(p.purpose && { purpose: p.purpose }),
    period: { start: new Date(start).toISOString(), end: new Date(end).toISOString(), spent_usd: spent, remaining_usd: Math.max(0, round(p.budget.amount - spent)) },
    payments: u.transactions, spent_total_usd: u.spentUsd, owner_key: p.issuer.fingerprint,
    ...(reg && { registered_seq: reg.seq }), policy_digest: p.policy.env_digest, mandate_policy: { env_digest: p.policy.env_digest, file_sha256: p.policy.file_sha256 }, ...(st.status === 'policy_changed' && { server_policy: st.live }),
  };
}
const mineOnly = (e, agent) => agent === undefined || (e.payload?.agent?.mode === 'multi-agent' ? e.payload.agent.agent_id === agent : agent == null);

/** list_mandates / `mandate list`: active mandates first, then the others (newest first). `agent` (multi-agent): its own only. */
export function listMandates({ now = Date.now(), agent } = {}) {
  const out = readStore().filter((e) => mineOnly(e, agent)).map((e) => view(e, now));
  return [...out.filter((x) => x.status === 'active'), ...out.filter((x) => x.status !== 'active').reverse()].slice(0, 50);
}
/** One mandate with its signed document, or null. */
export function getMandate(id, { now = Date.now(), agent } = {}) {
  const e = readStore().find((x) => x.payload?.id === String(id).trim().toLowerCase());
  return e && mineOnly(e, agent) ? { ...view(e, now), mandate: e } : null;
}
/** What the agent's read-only tool returns. */
export function mandatesForTool({ agent = null, now = Date.now() } = {}) {
  const rw = ledgerRewind();
  return {
    enabled: mandatesPreview(), ...(!mandatesPreview() && { note: MANDATES_OFF_NOTE }),
    mandates: listMandates({ now, agent }),
    how: 'A mandate is signed by the owner and registered in the ledger. A payment that would otherwise wait for the owner\'s approval passes without one when it fits an active mandate exactly (rail, chain, payee, per-payment cap, the budget left in the current period, validity, the policy it was signed under); it is recorded with the mandate digest (approved_by mandate:<id>). A mandate never overrides a deny, the hard cap, velocity limits or anything else a mandate never waives. Read-only: only the owner can issue or revoke a mandate (`leeway-mcp mandate issue|revoke`, owner key). Show a mandate to a merchant or auditor as is: they check it with `npx leeway-mcp mandate verify` or https://leeway.icu/verify.html.',
    ledger: rw.rewound ? { rewound: true, detail: rw.detail, note: 'no mandate covers anything until the owner checks the ledger and restarts the server' } : { rewound: false },
  };
}

/* ---------------- owner: issue, revoke ---------------- */
const LIST = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
/** "7d", "48h", "90m" -> seconds, 1 hour to 90 days. */
export function parseMandateExpires(s = '7d') {
  const m = /^(\d{1,4})([mhd])$/.exec(String(s).trim().toLowerCase());
  if (!m) throw new Error(`--expires "${s}" is invalid: use minutes, hours or days, like 90m, 48h or 7d`);
  const sec = Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2]];
  if (sec < 3600 || sec > MAX_VALIDITY_SECONDS) throw new Error(`--expires must be between 1h and 90d (got ${s}): mandates are short-lived, issue a new one when it runs out`);
  return sec;
}
const usdArg = (v, name) => {
  const n = Number(v);
  if (!(Number.isFinite(n) && n > 0) || Number(n.toFixed(6)) !== n) throw new Error(`${name} must be a positive USD amount with at most 6 decimals (got ${v ?? 'nothing'})`);
  return n;
};
/** A payee as a mandate names it: a lower-case 0x address, or a merchant host normalised like a session merchant (no wildcard). */
export function normPayee(raw) {
  const s = String(raw ?? '').trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return s.toLowerCase();
  // 0x and hex digits only, but not 40 of them: a mistyped address, never a host (a URL parser reads "0xABC" as the IPv4
  // 0.0.10.188). A host that starts with 0x ("0x.org", "0xsplits.xyz") is a host like any other
  if (/^0x[0-9a-f]*$/i.test(s)) throw new Error(`payee "${s}" starts with 0x but is not an address (0x and 40 hex characters)`);
  if (s.includes('*')) throw new Error(`payee "${s}": a mandate names exact merchant hosts, no wildcards`);
  let h = null;
  try { h = normSessionMerchant(s); } catch { /* not a host: the message below */ }
  if (!h || !MC.isPayeeHost(h)) throw new Error(`payee "${s}" is not an 0x address or a merchant host (host or host:port)`);
  // an IPv4 host only as it was typed: a number or hex form ("2130706433", "0x7f.1") the parser turns into another address is refused
  const ip = /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/.exec(h);
  if (ip && s.toLowerCase().split(':')[0] !== ip[1]) throw new Error(`payee "${s}" reads as the IP address ${ip[1]}: name the host as it is (or the IP address itself)`);
  return h;
}

/**
 * Builds the payload of a new mandate (unsigned) from the owner's terms. Throws on anything outside the rules: a budget
 * above min(LEEWAY_INTENT_MAX_USD, LEEWAY_HARD_CAP_USD), a per-payment cap above the hard cap, an unknown chain or rail,
 * a payee list that is empty or too long, a ledger that does not verify or went backwards.
 */
export async function buildMandate({ agent = null, amount, asset = 'USD', period, maxPerPayment, payees, rails, chains = ['base-sepolia'], expires = '7d', purpose = null, now = Date.now(), id = null, nonce = null } = {}) {
  // id and nonce: issueMandate rebuilds the payload the owner was shown with the same id, nonce and time
  if (id != null && !/^lm_[0-9a-f]{16}$/.test(String(id))) throw new Error('a mandate id is lm_ followed by 16 hex characters');
  if (nonce != null && !/^[0-9a-f]{32}$/.test(String(nonce))) throw new Error('a mandate nonce is 32 hex characters');
  if (!ownerKeyConfigured()) throw new Error('a mandate is signed with the owner key: run `leeway-mcp owner-key init` first');
  const v = verifyLedger();
  if (!v.ok) throw new Error(`the ledger does not verify (entry ${v.firstBadSeq}: ${v.error}): no mandate is issued on a broken ledger`);
  const rw = ledgerRewind();
  if (rw.rewound) throw new Error(`the ledger went backwards (${rw.detail}): no mandate is issued until the owner checks it`);
  const { statementAgent } = await import('./verified.js');
  const who = statementAgent(agent);
  const budget = { amount: usdArg(amount, '--budget'), asset: String(asset ?? 'USD').toUpperCase(), period: String(period ?? '').toLowerCase(), max_per_payment: usdArg(maxPerPayment, '--per-payment') };
  if (!MC.MANDATE_ASSETS.includes(budget.asset)) throw new Error(`--asset must be ${MC.MANDATE_ASSETS.join(' or ')}`);
  if (!MC.MANDATE_PERIODS.includes(budget.period)) throw new Error(`--period must be one of ${MC.MANDATE_PERIODS.join(', ')}`);
  if (budget.max_per_payment > budget.amount) throw new Error('--per-payment must be at most --budget');
  const cap = Math.min(policy.intentMaxUsd, policy.hardCapUsd);
  if (budget.amount > cap) throw new Error(`--budget ${usd(budget.amount)} is above what this server allows a mandate (${usd(cap)}: LEEWAY_INTENT_MAX_USD and LEEWAY_HARD_CAP_USD)`);
  if (budget.max_per_payment > policy.hardCapUsd) throw new Error(`--per-payment is above the hard cap (${usd(policy.hardCapUsd)})`);
  const ps = [...new Set(LIST(payees).map(normPayee))].sort();
  if (!ps.length || ps.length > MC.MAX_PAYEES) throw new Error(`name 1 to ${MC.MAX_PAYEES} payees (--payee <merchant host | 0x address>, repeatable)`);
  const rs = [...new Set(LIST(rails).map((r) => r.toLowerCase()))].sort();
  if (!rs.length || rs.some((r) => !MC.MANDATE_RAILS.includes(r))) throw new Error(`--rail must name one or more of ${MC.MANDATE_RAILS.join(', ')}`);
  const cs = [...new Set(LIST(chains).map((c) => c.toLowerCase()))].sort();
  for (const c of cs) if (!CHAINS[c]) throw new Error(`unknown chain "${c}"`);
  if (!cs.length) throw new Error('name at least one chain (--chain)');
  const ttl = parseMandateExpires(expires);
  const pub = ownerPublicKeyB64();
  const text = purpose == null ? null : String(purpose).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(new RegExp(MC.LONE_SURROGATE.source, 'g'), '\uFFFD').trim();
  const payload = {
    type: MC.MANDATE_TYPE, version: MC.MANDATE_VERSION, id: id ?? `lm_${crypto.randomBytes(8).toString('hex')}`,
    issued_at: new Date(now).toISOString(), expires_at: new Date(now + ttl * 1000).toISOString(),
    issuer: { alg: 'Ed25519', public_key: pub, fingerprint: ownerKeyFingerprint(pub), role: 'owner' },
    agent: { agent_id: who.id, mode: who.mode },
    budget, payees: ps, rails: rs, chains: cs,
    policy: policyNow(who.mode === 'multi-agent' ? who.id : null),
    nonce: nonce ?? crypto.randomBytes(16).toString('hex'),
    ...(text && { purpose: text.slice(0, MC.MAX_PURPOSE) }),
  };
  const bad = MC.mandateShapeErrors({ payload, signature: { alg: 'Ed25519', public_key: pub, value: '' } });
  if (bad.length) throw new Error(`the mandate would be malformed: ${bad.join('; ')}`);
  const notes = [];
  // the limits digest is computed in THIS process: a terminal without the MCP client's LEEWAY_* limits computes another
  // one than the server, and the mandate would cover nothing there. The last spend the server recorded says which it is.
  const last = readLedgerSpends().entries.filter((x) => typeof x.envDigest === 'string' && (who.mode !== 'multi-agent' || x.agentId === who.id)).at(-1);
  const vs = policyVsServer(payload.policy, who.mode === 'multi-agent' ? who.id : null);
  if (vs.state === 'differs') notes.push(`WARNING: the MCP server published ${vs.published.env_digest !== payload.policy.env_digest ? `limits digest ${vs.published.env_digest.slice(0, 12)}…` : 'another policy file'} (${vs.published.at ? `${vs.published.at.slice(0, 16).replace('T', ' ')} UTC` : 'start'}), this terminal computes ${payload.policy.env_digest.slice(0, 12)}…${payload.policy.file_sha256 !== vs.published.file_sha256 ? ' with another policy file' : ''}: the mandate would cover nothing there (policy_changed). Export the same LEEWAY_* values (and LEEWAY_POLICY_FILE) as in the MCP client's configuration, or run this from that environment`);
  else if (vs.state === 'unknown' && !last) notes.push('WARNING: no reference policy to compare with: the MCP server has published none (it does at start, with LEEWAY_MANDATES=preview) and the ledger has no payment yet. If this terminal lacks the LEEWAY_* values of the MCP client\'s configuration, the mandate covers nothing (policy_changed): start the MCP client once, then issue it, or check `leeway-mcp mandate list` afterwards');
  if (vs.state === 'unknown' && last && last.envDigest !== payload.policy.env_digest) notes.push(`WARNING: the server recorded its last payment (entry ${last.seq}) under limits digest ${last.envDigest.slice(0, 12)}…, this terminal computes ${payload.policy.env_digest.slice(0, 12)}…. If the limits changed since, that is expected; if this terminal lacks the LEEWAY_* limits of the MCP client config env, run the command with the same environment, or the mandate will cover nothing (status policy_changed)`);
  if (rs.includes('onchain') && !ps.some(MC.isPayeeAddress)) notes.push('the onchain rail is named but no payee is an address: it can cover nothing');
  if (rs.some((r) => r !== 'onchain') && !ps.some(MC.isPayeeHost)) notes.push('x402, mpp or paid-mcp is named but no payee is a merchant host: they can cover nothing');
  if (!mandatesPreview()) notes.push(MANDATES_OFF_NOTE);
  return { payload, notes };
}

/**
 * Owner only: builds, signs (owner key, unlocked from a terminal: index.js ownerSigner), registers in the ledger first
 * (mandate_issued, with the signed document) and stores a mandate. Throws when the ledger cannot be written: then
 * nothing is stored.
 */
export async function issueMandate({ signer, expect = null, ...terms } = {}) {
  if (!signer || typeof signer !== 'object') throw new Error('issuing a mandate needs the owner key: run `leeway-mcp mandate issue` yourself in a terminal (owner passphrase)');
  // `expect`: the payload the owner was shown (index.js previews it before the passphrase). It is rebuilt with the same
  // id, nonce and time and signed only if nothing changed in between (the ledger, the limits, the policy file)
  const same = expect && typeof expect === 'object' ? { id: expect.id, nonce: expect.nonce, now: Date.parse(expect.issued_at) } : {};
  const { payload, notes } = await buildMandate({ ...terms, ...same });
  if (expect && digestOf(payload) !== digestOf(expect)) throw new Error('what would be signed differs from what was shown (the ledger, the limits or the policy file changed in between): nothing was signed; run the command again');
  const pub = crypto.createPublicKey(signer).export({ format: 'der', type: 'spki' }).toString('base64');
  if (pub !== payload.issuer.public_key) throw new Error('this owner key does not match the one the server trusts');
  const envelope = { payload, signature: { alg: 'Ed25519', public_key: pub, value: crypto.sign(null, Buffer.from(signingBytes(payload)), signer).toString('base64') } };
  const digest = digestOf(payload);
  const known = payload.agent.mode === 'multi-agent' || String(env.LEEWAY_AGENT_ID ?? '').trim() !== '';
  const entry = recordMandateIssued({ mandate: payload.id, digest, validUntil: payload.expires_at, issuer: payload.issuer.fingerprint, envelope, agentId: known ? payload.agent.agent_id : null, now: terms.now ?? Date.now() });
  writeStore([...readStore().filter((x) => x.payload?.id !== payload.id && Date.parse(x.payload?.expires_at) > Date.now() - 7 * 86400e3), envelope]);
  return { envelope, digest, ledgerEntry: entry.seq, file: mandatesFile(), notes };
}

/** Owner (CLI): revokes a mandate now, durably in the ledger (mandate_revoked). Taking authority away needs no signature. */
export function revokeMandate(id, by = 'cli', now = Date.now()) {
  const key = String(id ?? '').trim().toLowerCase();
  if (!PORTABLE_MANDATE_RE.test(key)) throw new Error(`"${id}" is not a mandate id (lm_ followed by 16 hex characters)`);
  const reg = mandateRegistration(key);
  if (!reg) throw new Error(`the ledger holds no mandate ${key}`);
  if (mandateUsage(key).ended) throw new Error(`mandate ${key} is already revoked`);
  const e = readStore().find((x) => x.payload?.id === key);
  const entry = recordMandateRevoked(key, by, now, e?.payload?.agent?.mode === 'multi-agent' ? e.payload.agent.agent_id : null);
  return { id: key, revoked_seq: entry.seq, ...(e && { view: view(e, now) }) };
}

/* ---------------- coverage ---------------- */
// USDC addresses of a chain: the pinned x402 asset when it is USDC (not Robinhood Chain's USDG) and the curated USDC
const usdcOf = (chain) => [pinSymbol(X402_USDC[chain]) === 'USDC' ? X402_USDC[chain]?.address : null, TOKENS[chain]?.USDC?.[0]].filter(Boolean).map(lc);
/**
 * The payment a mandate is matched against, from the executor's fact (intents.js txFact, or the x402 / MPP facts), or
 * {none: why} when no portable mandate can cover this kind of action at all.
 */
export function paymentOf(fact) {
  if (fact?.action === 'x402') {
    if (String(fact.scheme ?? 'exact') !== 'exact') return { none: 'a portable mandate covers exact payments only (not upto)' };
    const rail = fact.protocol === 'mpp' ? 'mpp' : fact.via === 'mcp' ? 'paid-mcp' : 'x402';
    return { rail, chain: fact.chain, payee: fact.host ? lc(fact.host) : null, valueUsd: Number(fact.valueUsd), usdc: usdcOf(fact.chain).includes(lc(fact.asset)), agentId: fact.agent ?? null };
  }
  if (fact?.action === 'tx') {
    if (!fact.transfer) return { none: 'a portable mandate covers plain transfers only (no contract call)' };
    if ((fact.allowances ?? []).length) return { none: 'a portable mandate never covers an allowance' };
    if ((fact.outAssets ?? []).some((a) => a !== fact.transfer.asset)) return { none: 'assets other than the transferred one leave the wallet' };
    if (fact.strictOther) return { none: fact.strictOther };
    return { rail: 'onchain', chain: fact.chain, payee: lc(fact.transfer.recipient), valueUsd: Number(fact.valueUsd), usdc: usdcOf(fact.chain).includes(lc(fact.transfer.asset)), agentId: fact.agent ?? null };
  }
  return { none: `a portable mandate covers payments only (not ${fact?.action ?? 'this action'})` };
}

/**
 * Called by the executor (execute.js gate) when a payment needs a human and no intent mandate covered it: if an active
 * portable mandate covers it, reserves it under the ledger lock (claimMandate) and returns { claim, mandate, policy };
 * otherwise { refused: [{ mandate?, why }] } (empty when no mandate names this rail and chain), and the normal approval
 * flow runs. Off unless LEEWAY_MANDATES=preview.
 */
export function coverByPortableMandate(fact, prior, now = Date.now()) {
  if (!mandatesPreview()) return { refused: [] };
  const pay = paymentOf(fact);
  if (pay.none) return { refused: [] };
  const cands = readStore().filter((e) => !MC.mandateShapeErrors(e).length && e.payload.rails.includes(pay.rail) && e.payload.chains.includes(pay.chain));
  if (!cands.length) return { refused: [] };
  const why = factRefusal(fact, prior);
  if (why) return { refused: [{ why: `no mandate covers this: ${why}` }] };
  const value = Number(pay.valueUsd) || 0;
  return claimMandate({
    prior, valueUsd: value, now,
    // `at`: the time claimMandate decides at, once it holds the ledger lock (later than `now` by the wait)
    pick: (usage, at = now) => {
      const refused = [];
      for (const e of cands.sort((a, b) => Date.parse(a.payload.expires_at) - Date.parse(b.payload.expires_at))) {
        const p = e.payload, u = usage(p.id);
        const st = statusOf(e, u, at);
        if (st.status !== 'active') { refused.push({ mandate: p.id, why: `mandate is ${st.status}` }); continue; }
        const miss = MC.paymentMismatch(p, { ...pay, at });
        if (miss) { refused.push({ mandate: p.id, why: miss }); continue; }
        const left = round(p.budget.amount - MC.spentInPeriod(p, usesAt(p, u.uses, at), at));
        if (value > left) { refused.push({ mandate: p.id, why: `$${value} is above the ${usd(left)} left of the mandate's ${usd(p.budget.amount)} ${MC.periodWords(p.budget.period)}` }); continue; }
        return { mandate: p.id, tag: { rail: pay.rail, payee: pay.payee }, reason: `covered by owner mandate ${p.id} (digest ${st.digest.slice(0, 12)}…; ${usd(left)} of ${usd(p.budget.amount)} left ${MC.periodWords(p.budget.period)}, valid until ${p.expires_at.slice(0, 16).replace('T', ' ')} UTC)` };
      }
      return { refused };
    },
  });
}

// New recipients (LEEWAY_NEW_RECIPIENT): the payees an owner-signed, registered mandate names are known to the owner.
// A revoked mandate is the owner taking the trust back: its payees are new again (an expired one, or one whose policy
// changed, still names payees the owner signed for)
const NAMED = new Set(['active', 'used_up', 'expired', 'not_yet_valid', 'policy_changed', 'over_limit']);
setMandateNamesResolver((usage, now, agentId) => {
  const out = new Set();
  if (!mandatesPreview()) return out;
  for (const e of readStore()) {
    if (MC.mandateShapeErrors(e).length || !mineOnly(e, agentId ?? null)) continue;
    let st = 'invalid';
    try { st = statusOf(e, usage(e.payload.id), now).status; } catch { /* invalid */ }
    if (NAMED.has(st)) for (const x of e.payload.payees) out.add(x);
  }
  return out;
}, 'mandates');

/* ---------------- verification (CLI, needs no configuration) ---------------- */
/** `leeway-mcp mandate verify <file>`: the mandate-core verifier with Node crypto. */
export async function verifyMandateFile(text, { key = null, ledger = null, now = Date.now() } = {}) {
  const { nodeVerifyEd25519, nodeSha256Hex } = await import('./verified-verify.js');
  let env;
  const parsed = MC.parseDocumentJson(text);
  try { if (parsed.error) throw new Error(parsed.error); env = parsed.value; } catch { return { ok: false, verdict: 'invalid', checks: [{ id: 'format', status: 'fail', detail: parsed.error ? `not strict JSON (${String(parsed.error).slice(0, 120)})` : 'not JSON' }], summary: null, payload: null, digest: null, signed: false, kind: 'mandate' }; }
  // a stored or exported view ({..., mandate: {payload, signature}}) is accepted as well as the bare document
  if (env && !env.payload && env.mandate?.payload) env = env.mandate;
  return MC.verifyMandate(env, { now, pinnedKey: key, ledger, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex });
}
