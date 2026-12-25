// Agent Passport (docs/PASSPORT.md): a short-lived card the owner signs with the owner key, saying "this agent runs under
// Leeway, with these limits, owned by this owner key, valid until X". Anyone can verify it without trusting Leeway's
// servers: `leeway-mcp passport verify`, or the Mini App's verify view in any browser (site/app/screens/passport/), with
// the same code (passport-core.js).
//
//   leeway-mcp passport issue [--days 7] [--label <text>] [--agent <id>] [--out <file>]
//                                owner only: needs the owner key, passphrase from a terminal (like `verified issue`)
//   leeway-mcp passport show [--agent <id>] [--json] [--link]
//   leeway-mcp passport verify <file|link|token> [--key <fingerprint|public key>] [--local] [--json]
//
// What a passport says comes from the sources Leeway Verified uses (verified.js): the client config env as it was before
// any config file was merged (environment limits only: an untrusted config.env can only tighten, and the agent can undo
// that), the env-only policy file and agent registry, plus what doctor reports about the setup (tool profile, isolation
// signals, owner trust) and the agent wallet addresses. It attests what the owner CONFIGURED and signed; it does not prove
// that the limits are enforced against an agent that runs as the same OS user (docs/AGENT_PROOF.md).
//
// Issuing records a passport_issued entry in the hash-chained ledger first (id, hash of the signed bytes, policy hash,
// expiry), then stores the passport in LEEWAY_PASSPORT_DIR (env only). Opt-in, LEEWAY_PASSPORT_HEADER=on (env only): a
// paid x402 request carries the stored passport in the X-Leeway-Passport header (passportHeaderFor), so a merchant can
// see that the agent is spend-limited. That reveals the wallet addresses and the limits to every merchant paid; off by default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { newRecipientSetting, passportHeaderSetting } from './config.js';
import { loaded } from './configfile.js';
import { ownerKeyConfigured, ownerPublicKeyB64, ownerKeyFingerprint } from './owner.js';
import { activePolicyFile, verifyLedger, ledgerRewind, recordPassportIssued, ledgerPassportIssued } from './policy.js';
import { trustedEnv, trustedFileAttested, limitsFromEnv, statementAgent, agentWallets } from './verified.js';
import { agentOwnLimits } from './agents.js';
import { resolveTools } from './profiles.js';
import { ownerTrustNow } from './probation.js';
import { teamEnabled } from './team.js';
import { execution } from './wallet.js';
import { CHAINS, X402_USDC, pinSymbol } from './data.js';
import * as core from './passport-core.js';

const env = process.env;
export { core };
/** Where issued passports are kept: one file per agent. Environment only (configfile.js ENV_ONLY). */
export const passportDir = () => env.LEEWAY_PASSPORT_DIR || path.join(os.homedir(), '.leeway-mcp', 'passport');
export const passportFile = (agentId) => path.join(passportDir(), `${agentId}.json`);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version; } catch { return '0.0.0'; } })();
/** The tools that move funds (doctor's "can sign" list). */
const PAYING_TOOLS = ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance', 'revoke_onchain_permission', 'x402_mcp_pay', 'x402_authorize'];

/** Node adapters for passport-core.js. */
export const nodeAdapters = Object.freeze({
  verifyEd25519: async (spki, msg, sig) => {
    try { const k = crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }); return k.asymmetricKeyType === 'ed25519' && crypto.verify(null, Buffer.from(msg), k, Buffer.from(sig)); } catch { return false; }
  },
  sha256Hex: async (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
});

/** --days: a whole number of days from 1 to 30 (default 7). */
export function parseDays(v = core.DEFAULT_DAYS) {
  const s = String(v ?? core.DEFAULT_DAYS).trim();
  if (!/^\d{1,3}$/.test(s) || Number(s) < 1 || Number(s) > core.MAX_DAYS) throw new Error(`--days "${s.slice(0, 20)}" is invalid: a passport is valid for 1 to ${core.MAX_DAYS} days (default ${core.DEFAULT_DAYS}); issue a new one when it runs out`);
  return Number(s);
}

const parseChains = (e) => String(e.LEEWAY_EXECUTION_CHAINS ?? 'base-sepolia').split(',').map((x) => x.trim().toLowerCase()).filter((c) => c && CHAINS[c]);
const fileSafe = (x) => (Number.isFinite(x) ? x : 0);

/**
 * The limits a passport signs for agent `agent` (null: the single agent), from the environment only, with the policy file
 * in force (its sha256 and its budget rules). Pure reads. The policy hash is taken over exactly this object.
 */
export function currentLimits({ agent = null } = {}) {
  const who = statementAgent(agent);
  const E = trustedEnv();
  const T = limitsFromEnv(E);
  let lim = { dailyLimitUsd: T.dailyLimitUsd, perTxLimitUsd: T.perTxLimitUsd, hardCapUsd: T.hardCapUsd, maxTxPerHour: T.maxTxPerHour, maxMicroPerHour: T.maxMicroPerHour };
  let ownAllow = null;
  if (who.mode === 'multi-agent') {
    const own = agentOwnLimits(who.id) ?? {};
    lim = Object.fromEntries(Object.entries(lim).map(([k, g]) => [k, own[k] == null ? g : Math.min(Number(own[k]), g)]));
    ownAllow = own.allowlist ?? null;
  }
  // a micro-allowance above the per-transaction limit lets nothing above that limit through without the owner (as in
  // verified.js): the approval threshold is the stricter of the two
  const microBound = T.requireApproval && T.microAllowanceUsd <= lim.perTxLimitUsd;
  const allow = ownAllow ? (T.allowlist.length ? ownAllow.filter((x) => T.allowlist.includes(x)) : ownAllow) : T.allowlist;
  const pf = activePolicyFile();
  const budgets = (pf.doc?.rules ?? []).filter((r) => r.budget && r.effect !== 'deny').slice(0, core.LIMITS.budgets).map((r) => {
    const b = r.budget;
    return {
      rule: core.cleanLabel(r.name).slice(0, core.LIMITS.rule) || 'rule',
      ...(b.per_tx_usd != null && { per_tx_usd: b.per_tx_usd }), ...(b.daily_usd != null && { daily_usd: b.daily_usd }),
      ...(b.weekly_usd != null && { weekly_usd: b.weekly_usd }), ...(b.monthly_usd != null && { monthly_usd: b.monthly_usd }),
      ...(b.window && { window: b.window }), ...(Array.isArray(b.per) && b.per.length && { per: [...new Set(b.per)].sort() }),
      over: b.over === 'deny' ? 'deny' : 'needs_approval',
    };
  });
  const chains = execution.enabled ? [...new Set(parseChains(E))].slice(0, core.LIMITS.chains) : [];
  const assets = Object.fromEntries(chains.filter((c) => X402_USDC[c]).map((c) => [c, pinSymbol(X402_USDC[c])]));
  return {
    per_payment_usd: fileSafe(lim.perTxLimitUsd), daily_usd: fileSafe(lim.dailyLimitUsd), hard_cap_usd: fileSafe(lim.hardCapUsd), micro_allowance_usd: fileSafe(T.microAllowanceUsd),
    per_hour: { payments: Math.max(0, Math.trunc(fileSafe(lim.maxTxPerHour))), micro: Math.max(0, Math.trunc(fileSafe(lim.maxMicroPerHour))) },
    approval: { above_usd: microBound ? T.microAllowanceUsd : lim.perTxLimitUsd, denied_above_usd: lim.hardCapUsd, new_recipient: newRecipientSetting(E).mode, every_payment: Boolean(T.requireApproval) },
    pre_approval: { grant_max_usd: Math.min(T.grantMaxUsd, lim.hardCapUsd), session_daily_cap_usd: T.sessionDailyCapUsd, intent_daily_cap_usd: T.intentDailyCapUsd },
    budgets, chains, assets,
    allowlist: allow.length, denylist: T.denylist.length, counterparty_budgets: T.counterpartyBudgets.length,
    policy_file: pf.doc ? { rules: pf.doc.rules.length, sha256: pf.doc.sha256 } : null,
  };
}
/** SHA-256 of the limits in force for `agent` (the hash a passport names), as this process's settings give them. */
export const currentPolicyHash = ({ agent = null } = {}) => core.policyHash(currentLimits({ agent }), nodeAdapters.sha256Hex);

/** The Owner Console machine key, when the console (preview) was ever paired on this machine: {id, sign_pub} or null. */
export async function consoleMachine() {
  try {
    const store = await import('./ownerconsole/store.js');
    const m = store.machine?.();
    return m && typeof m.id === 'string' && typeof m.signPub === 'string' ? { id: m.id, sign_pub: m.signPub } : null;
  } catch { return null; } // no Owner Console in this version, or none paired
}

/** Isolation as doctor reports it (console.js isolationSignals, isolate.js record): {kind, detail}. Signals only. */
export async function isolationNow() {
  const { isolationSignals } = await import('./console.js');
  const iso = isolationSignals({ env });
  const clip = (s) => core.cleanText(s, core.LIMITS.detail) || 'none';
  if (iso.container) return { kind: 'container', detail: clip(`${iso.container}, root filesystem ${iso.rootFs}${iso.uid == null ? '' : `, uid ${iso.uid}`}${iso.dockerSocket ? ', Docker socket present' : ''}`) };
  if (iso.separateUser) return { kind: 'separate-user', detail: clip(`runs as uid ${iso.separateUser.uid}, started via sudo by uid ${iso.separateUser.from}`) };
  let ir = null;
  try { ir = await (await import('./isolate.js')).isolateDoctorCheck(); } catch { ir = null; }
  if (ir?.ok) return { kind: 'isolate', detail: clip(ir.detail) };
  return { kind: 'none', detail: clip(ir ? `leeway-mcp isolate is set up but not healthy: ${ir.detail}` : 'no container or separate-user signal: Leeway may run as the same OS user as the agent') };
}

/**
 * Builds the passport payload (unsigned) and the notes the owner sees before signing. Pure reads; nothing is written.
 * @returns {Promise<{payload: object, notes: string[]}>}
 */
export async function buildPassport({ agent = null, days = core.DEFAULT_DAYS, label = null, now = Date.now() } = {}) {
  if (!ownerKeyConfigured()) throw new Error('an Agent Passport needs an owner key: run `leeway-mcp owner-key init` first (the passport is signed with it)');
  const v = verifyLedger();
  if (!v.ok) throw new Error(`the ledger does not verify (entry ${v.firstBadSeq}: ${v.error}): no passport is issued on a broken ledger`);
  if (ledgerRewind().rewound) throw new Error('the ledger went backwards: no passport is issued until the owner checks it (`leeway-mcp doctor`)');
  const fromFile = trustedFileAttested();
  if (fromFile.length) throw new Error(`a passport attests environment limits only: the trusted config file ${loaded.status.file} sets ${fromFile.join(', ')}, which would hold without being on the card. Move them into the MCP client config env, then issue again`);
  const n = parseDays(days);
  const who = statementAgent(agent);
  const notes = [];
  const st = loaded.status;
  if (st?.exists && !st.trusted && (st.applied.length || st.tightened.length)) notes.push(`the config file ${st.file} is not trusted (the agent can edit it): its ${[...st.applied, ...st.tightened].join(', ')} are not on the card, which shows the environment limits`);
  const limits = currentLimits({ agent: who.mode === 'multi-agent' ? who.id : null });
  const tp = resolveTools(trustedEnv());
  const t = ownerTrustNow();
  const iso = await isolationNow();
  if (iso.kind === 'none') notes.push('no isolation signal: the card says so; anyone who verifies it sees that the agent may run as the same OS user as Leeway');
  let wallets = [];
  try { wallets = (await agentWallets()).filter((w) => /^0x[0-9a-f]{40}$/.test(w)).slice(0, core.LIMITS.wallets); } catch { wallets = []; }
  if (!wallets.length) notes.push('no agent wallet: the card names no address');
  const machine = await consoleMachine();
  const cleanedLabel = label == null ? '' : core.cleanLabel(label);
  if (label != null && !cleanedLabel) throw new Error('--label: give a short name for the agent (printable text, at most 40 characters)');
  if (label != null && cleanedLabel !== String(label).trim()) notes.push(`the label is shown as "${cleanedLabel}" (at most ${core.LIMITS.label} printable characters)`);
  const iat = Math.floor(now / 1000) * 1000;
  const iso8601 = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const payload = {
    type: core.PASSPORT_TYPE, v: core.PASSPORT_VERSION,
    id: `lp_${crypto.randomBytes(8).toString('hex')}`, nonce: crypto.randomBytes(16).toString('base64url'),
    issued_at: iso8601(iat), expires_at: iso8601(iat + n * 86400_000),
    owner: { public_key: ownerPublicKeyB64() },
    agent: { id: who.id, label: cleanedLabel || null, mode: who.mode },
    machine,
    leeway: { version: VERSION },
    setup: {
      profile: core.cleanLabel(tp.profile ?? 'custom').slice(0, core.LIMITS.profile) || 'custom', can_sign: (tp.tools ?? []).some((x) => PAYING_TOOLS.includes(x)), execution: Boolean(execution.enabled),
      isolation: iso.kind, isolation_detail: iso.detail, owner_trust: t && core.OWNER_TRUST.includes(t.label) ? t.label : null, probation: Boolean(t?.probation), team: teamEnabled(),
    },
    limits,
    policy_hash: await core.policyHash(limits, nodeAdapters.sha256Hex),
    wallets,
  };
  const probs = core.payloadProblems(payload);
  if (probs.length) throw new Error(`the passport would not be well formed: ${probs.join('; ')}`);
  const size = core.encodeToken(core.envelopeOf(payload, crypto.randomBytes(64).toString('base64'))).length;
  if (size > core.MAX_TOKEN) throw new Error(`the passport would be ${size} characters, above the ${core.MAX_TOKEN} a link can carry: shorten --label, or use fewer wallets or policy rules with budgets`);
  return { payload, notes };
}

/** Signs a payload with the unlocked owner key: the envelope {passport, signature}. */
export function signPassport(payload, privateKey) {
  const pub = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64');
  if (pub !== payload.owner.public_key) throw new Error('this owner key does not match the owner key in the passport');
  return core.envelopeOf(payload, crypto.sign(null, Buffer.from(core.signingBytes(payload)), privateKey).toString('base64'));
}

const writeAtomic = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, f); };

/**
 * Owner only: builds, signs, records and stores a passport. `signer`: the owner private key unlocked from a terminal; without
 * it nothing is issued. Returns { envelope, token, link, file, out, ledgerEntry, notes }.
 */
export async function issuePassport({ signer, agent = null, days, label = null, out = null, built = null, now = Date.now() } = {}) {
  if (!signer || typeof signer !== 'object') throw new Error('issuing a passport needs the owner key: run `leeway-mcp passport issue` yourself in a terminal (owner passphrase)');
  // `built`: the payload the owner was shown before typing the passphrase (buildPassport), signed as it is
  const { payload, notes } = built ?? await buildPassport({ agent, days, label, now });
  if (core.payloadProblems(payload).length) throw new Error('the passport to sign is not well formed');
  const envelope = signPassport(payload, signer);
  const token = core.encodeToken(envelope);
  // recorded in the hash-chained ledger before it is stored; throws when the ledger cannot be written (nothing is stored)
  const known = payload.agent.mode === 'multi-agent' || String(env.LEEWAY_AGENT_ID ?? '').trim() !== '';
  const entry = recordPassportIssued({ passport: payload.id, passportHash: await core.passportHash(payload, nodeAdapters.sha256Hex), policyHash: payload.policy_hash, agentId: known ? payload.agent.id : null, expiresAt: payload.expires_at, owner: ownerKeyFingerprint(payload.owner.public_key) }, now);
  const file = passportFile(payload.agent.id);
  const text = JSON.stringify(envelope, null, 2) + '\n';
  writeAtomic(file, text);
  if (out) writeAtomic(path.resolve(out), text);
  return { envelope, token, link: core.linkOf(envelope), file, out: out ? path.resolve(out) : null, ledgerEntry: entry.seq, notes };
}

/** The agent id a passport of this process is stored under (LEEWAY_AGENT_ID, or default). */
export const statementAgentId = (agent = null) => statementAgent(agent).id;

/** The stored passport of an agent ({envelope, file}), or null when there is none. Throws when the file is not JSON. */
export function loadPassport(agentId) {
  const file = passportFile(agentId);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try { return { envelope: JSON.parse(text), file }; } catch { throw new Error(`${file} is not a passport file (not JSON): issue a new one with \`leeway-mcp passport issue\``); }
}

/**
 * The stored passport of `agent`, verified on this machine: against the owner key Leeway trusts, and marked stale when the
 * limits this process's settings give no longer hash to the policy hash it names (the owner has changed the policy since).
 */
export async function showPassport({ agent = null, now = Date.now() } = {}) {
  const who = statementAgent(agent);
  const s = loadPassport(who.id);
  if (!s) return { present: false, agent_id: who.id, note: `no passport for ${who.id} yet: the owner issues one with \`leeway-mcp passport issue\` (owner passphrase)` };
  const machine = { same: true, policy_hash: await currentPolicyHash({ agent: who.mode === 'multi-agent' ? who.id : null }), source: 'the settings on this machine' };
  const r = await core.verifyPassport(s.envelope, { now, ...nodeAdapters, expectKey: ownerPublicKeyB64(), machine });
  const rec = r.payload ? ledgerPassportIssued(r.payload.id) : null;
  const recorded = Boolean(rec) && r.payload && rec.policyHash === r.payload.policy_hash && rec.passportHash === await core.passportHash(r.payload, nodeAdapters.sha256Hex);
  if (r.payload) r.checks.push({ id: 'ledger_record', status: recorded ? 'pass' : 'warn', detail: recorded ? `recorded in this ledger at entry ${rec.seq} (passport_issued)` : 'this ledger holds no passport_issued entry for this passport: the ledger went backwards, or it was issued with another ledger' });
  return { present: true, agent_id: who.id, file: s.file, ...r, link: r.token ? core.VERIFY_BASE + r.token : null };
}

/** `passport verify`: offline by default (nothing local is read); with `local`, also against this machine's settings. */
export async function verifyInput(input, { key = null, local = false, now = Date.now() } = {}) {
  let machine = null;
  if (local) machine = { same: true, policy_hash: await currentPolicyHash({ agent: null }), source: 'the settings on this machine' };
  return core.verifyPassport(input, { now, ...nodeAdapters, expectKey: key, machine });
}

/** What the Owner Console state can carry so the phone marks a passport stale: { policy_hash }. */
export async function consolePassportState({ agent = null } = {}) {
  try { return { policy_hash: await currentPolicyHash({ agent }) }; } catch { return null; }
}

// the header value per agent, cached for a minute and while the passport file is unchanged
const headerCache = new Map();
/**
 * The X-Leeway-Passport value for a paid x402 request of `agent`, or null. Only with LEEWAY_PASSPORT_HEADER=on, and only
 * a stored passport that verifies here right now: signed by the owner key Leeway trusts, not expired, and naming the
 * policy in force (a stale or expired one is never sent). Never throws: no header is the answer to any problem.
 */
export async function passportHeaderFor(agent = null, now = Date.now()) {
  if (passportHeaderSetting().mode !== 'on') return null;
  try {
    const who = statementAgent(agent);
    const file = passportFile(who.id);
    let st;
    try { st = fs.statSync(file); } catch { return null; }
    const key = `${who.id}|${st.size}|${st.mtimeMs}`;
    const c = headerCache.get(who.id);
    if (c && c.key === key && now - c.at < 60_000 && (c.value === null || now < c.until)) return c.value;
    const s = loadPassport(who.id);
    const machine = { same: true, policy_hash: await currentPolicyHash({ agent: who.mode === 'multi-agent' ? who.id : null }) };
    const r = await core.verifyPassport(s.envelope, { now, ...nodeAdapters, expectKey: ownerPublicKeyB64(), machine });
    const value = r.verdict === 'valid' && r.payload.agent.id === who.id ? r.token : null;
    headerCache.set(who.id, { key, at: now, value, until: value ? Date.parse(r.payload.expires_at) : 0 });
    return value;
  } catch { return null; }
}
