// Leeway Verified v0 (preview): the owner issues a signed statement of the agent's spending policy, the agent can show
// it, anyone can verify it (docs/spec/leeway-verified-v0.md, docs/VERIFIED.md).
//
//   leeway-mcp verified issue [--expires 7d] [--disclose onchain,policy,lists,wallet] [--agent <id>]
//                                owner only: needs the owner key, passphrase from a terminal (like approve)
//   leeway-mcp verified show [--agent <id>] [--json]
//   leeway-mcp verified verify <file|url> [...]   (verified-verify.js, needs no configuration)
//
// What goes into a statement comes only from sources the agent cannot write: the client config env, the env-only
// policy file and agent registry, the hash-chained ledger and the 0.8 permission store (owner-signed). Limits are
// attested from the ENVIRONMENT ONLY (owner decision): an untrusted ~/.leeway-mcp/config.env can only tighten the live
// policy and the agent can remove that tightening at any time, so the statement attests the limits without it (the
// bound that holds whatever the file says); a trusted (root-owned) config file that sets an attested setting blocks
// issuing, because its values would hold without being attested (move them into the client config env). Issuing refuses
// on a ledger whose chain does not verify or that went backwards, and records every statement in the ledger first
// (verified_issued: statement id and hash), so a ledger rewound to before the issue is detected.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readNumEnv, normCounterparty } from './config.js';
import { loaded } from './configfile.js';
import { ownerKeyConfigured, ownerPublicKeyB64, ownerKeyFingerprint } from './owner.js';
import { verifyLedger, ledgerRewind, listGrants, listSessions, activePolicyFile, recordVerifiedIssued, ledgerVerifiedIssued } from './policy.js';
import { describeRule } from './policyfile.js';
import { listIntents } from './intents.js';
import { agentsEnabled, getAgent, agentOwnLimits } from './agents.js';
import { loadAccount, accountMode, agentAddress, execution } from './wallet.js';
import { activeSigner, signerProblem } from './signers/index.js';
import { teamEnabled, quorumRules, formatRule, denyVeto, listApprovers } from './team.js';
import { onchainLimitsOn } from './profiles.js';
import { STATEMENT_TYPE, STATEMENT_VERSION, SIGNING_CONTEXT, DISCLOSE_OPTIONS, MAX_VALIDITY_SECONDS, canonicalize, signingBytes, walletCommitment, verifyStatement, summarize } from './verified-core.js';
import { nodeVerifyEd25519, nodeSha256Hex } from './verified-verify.js';

const env = process.env;
/** Where issued statements are kept: one file per agent. Environment only (configfile.js ENV_ONLY). */
export const statementDir = () => env.LEEWAY_VERIFIED_DIR || path.join(os.homedir(), '.leeway-mcp', 'verified');
/** SHA-256 (hex) of what the owner signs (signing context + canonical payload): the hash the ledger records. */
export const statementHash = (payload) => crypto.createHash('sha256').update(Buffer.from(signingBytes(payload))).digest('hex');
/** Settings a statement attests: a trusted config file setting any of them blocks issuing (environment limits only). */
export const ATTESTED_KEYS = ['LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_MICRO_ALLOWANCE_USD', 'LEEWAY_MAX_TX_PER_HOUR', 'LEEWAY_MAX_MICRO_PER_HOUR', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_INTENT_DAILY_CAP_USD', 'LEEWAY_ALLOWLIST', 'LEEWAY_DENYLIST', 'LEEWAY_COUNTERPARTY_LIMITS', 'LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID'];
export const statementFile = (agentId) => path.join(statementDir(), `${agentId}.json`);
const DEFAULT_AGENT = 'default';
const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/**
 * The environment the statement is built from: the process environment as it was BEFORE any config file was merged
 * (load-config.js keeps that snapshot), trusted file or not: Leeway Verified attests environment limits only. Library
 * use without load-config.js: the process environment as it is.
 */
export function trustedEnv() {
  const st = loaded.status;
  if (st && st.exists && loaded.envBefore) return { ...loaded.envBefore };
  return { ...env };
}
/** Attested settings a trusted config file set (they hold, but a statement would not attest them), or []. */
export function trustedFileAttested() {
  const st = loaded.status;
  if (!st?.exists || !st.trusted) return [];
  return [...new Set([...(st.applied ?? []), ...(st.tightened ?? [])])].filter((k) => ATTESTED_KEYS.includes(k));
}

/** Policy numbers from one environment, with the defaults of policy.js (test/verified.js checks they agree). */
export function limitsFromEnv(e) {
  // the validation of config.js readNumEnv, on `e` instead of process.env (an invalid value stops the server anyway)
  const read = (name, def, opts = {}) => readNumEnv(name, def, { min: 0, failClosed: 0, ...opts }, e).value;
  const daily = read('LEEWAY_DAILY_LIMIT_USD', 50);
  const list = (k) => String(e[k] ?? '').split(',').map((s) => s.trim()).filter(Boolean).map(normCounterparty);
  return {
    dailyLimitUsd: daily,
    perTxLimitUsd: read('LEEWAY_PER_TX_LIMIT_USD', 25),
    hardCapUsd: read('LEEWAY_HARD_CAP_USD', 500),
    microAllowanceUsd: read('LEEWAY_MICRO_ALLOWANCE_USD', 1),
    maxTxPerHour: read('LEEWAY_MAX_TX_PER_HOUR', 20),
    maxMicroPerHour: read('LEEWAY_MAX_MICRO_PER_HOUR', 10),
    requireApproval: (e.LEEWAY_REQUIRE_APPROVAL ?? 'true') !== 'false',
    grantMaxUsd: read('LEEWAY_GRANT_MAX_USD', daily),
    grantMaxHours: read('LEEWAY_GRANT_MAX_HOURS', 24, { max: 720, minExclusive: true }),
    sessionDailyCapUsd: read('LEEWAY_SESSION_DAILY_CAP_USD', daily),
    intentDailyCapUsd: read('LEEWAY_INTENT_DAILY_CAP_USD', daily),
    allowlist: list('LEEWAY_ALLOWLIST'),
    denylist: list('LEEWAY_DENYLIST'),
    counterpartyBudgets: String(e.LEEWAY_COUNTERPARTY_LIMITS ?? '').split(',').map((s) => s.trim()).filter(Boolean).map((p) => { const i = p.lastIndexOf('='); return [normCounterparty(p.slice(0, i)), Number(p.slice(i + 1))]; }),
  };
}

/** "7d", "48h", "90m" -> seconds; between 1 hour and 90 days. */
export function parseExpires(s = '7d') {
  const m = /^(\d{1,4})([mhd])$/.exec(String(s).trim().toLowerCase());
  if (!m) throw new Error(`--expires "${s}" is invalid: use minutes, hours or days, like 90m, 48h or 7d`);
  const sec = Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2]];
  if (sec < 3600 || sec > MAX_VALIDITY_SECONDS) throw new Error(`--expires must be between 1h and 90d (got ${s}): statements are short-lived, issue a new one when it runs out`);
  return sec;
}
/** "onchain,policy" -> sorted list; "all" and "none" accepted. */
export function parseDisclose(v) {
  const items = String(v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (items.includes('all')) return [...DISCLOSE_OPTIONS];
  const bad = items.filter((x) => x !== 'none' && !DISCLOSE_OPTIONS.includes(x));
  if (bad.length) throw new Error(`--disclose: unknown ${bad.join(', ')} (choose from ${DISCLOSE_OPTIONS.join(', ')}, all or none)`);
  return DISCLOSE_OPTIONS.filter((x) => items.includes(x));
}

/** The agent a statement is for: in multi-agent mode a registered, active agent (required); otherwise "default" or LEEWAY_AGENT_ID. */
export function statementAgent(id) {
  if (agentsEnabled()) {
    const want = String(id ?? '').trim().toLowerCase();
    if (!want) throw new Error('multi-agent mode: a statement is for one agent: pass --agent <id>');
    const a = getAgent(want);
    if (!a) throw new Error(`agent ${want} is not an active registered agent`);
    return { id: a.id, mode: 'multi-agent' };
  }
  if (id != null && String(id).trim() !== '' && String(id).trim() !== (env.LEEWAY_AGENT_ID || DEFAULT_AGENT)) throw new Error(`no agent registry is configured: there is one agent (${env.LEEWAY_AGENT_ID || DEFAULT_AGENT}); omit --agent`);
  const label = String(env.LEEWAY_AGENT_ID ?? '').trim().toLowerCase() || DEFAULT_AGENT;
  return { id: AGENT_RE.test(label) ? label : DEFAULT_AGENT, mode: 'single-agent' };
}

async function onchainSection(disclose, now = Date.now()) {
  // like every other module: the 0.8 code is loaded only with the flag on (test/onchainLimits.js)
  if (!onchainLimitsOn(env)) return { section: null, note: 'on-chain limits are off (LEEWAY_ONCHAIN_LIMITS): no on-chain claim' };
  const { onchainLimitsMode, spConfig, loadStore, permissionHash, SPEND_PERMISSION_MANAGER } = await import('./onchainLimits.js');
  onchainLimitsMode(env); // an unsupported value throws here, naming the setting
  const cfg = spConfig(env, { requireSmart: false });
  const store = loadStore(cfg.file);
  if (!store) return { section: null, note: 'no on-chain permission yet: no on-chain claim' };
  if (!store.signature) return { section: null, note: 'the on-chain permission is not signed by the owner wallet yet: no on-chain claim' };
  const p = store.permission;
  if (p.end <= Math.floor(now / 1000)) return { section: null, note: 'the on-chain permission has ended: no on-chain claim (renew it with `leeway-mcp onchain-limits renew`)' };
  const section = {
    mechanism: 'coinbase-spend-permissions', chain: cfg.chain, chain_id: cfg.chainId, manager: SPEND_PERMISSION_MANAGER,
    token: cfg.token, token_address: p.token, decimals: cfg.decimals, allowance_units: p.allowance.toString(),
    period_seconds: p.period, start: p.start, end: p.end, permission_hash: permissionHash(p, cfg.chainId), disclosed: disclose,
    ...(disclose && { permission: { account: p.account, spender: p.spender, token: p.token, allowance: p.allowance.toString(), period: p.period, start: p.start, end: p.end, salt: p.salt.toString(), extraData: p.extraData } }),
  };
  return { section, note: null };
}

async function agentWallets() {
  const out = [];
  const within8 = (p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 8000))]);
  // a pluggable signer that is not the local key (signers/): the account whose funds move (the Privy or Turnkey wallet,
  // the Safe) and the key that sends for it (the Safe delegate or proposer), one signer per server
  const signer = activeSigner();
  if (!['local', 'smart'].includes(signer.name)) {
    const chain = signer.chains?.[0] ?? execution.chains[0];
    if (!chain || signerProblem(signer)) return out;
    try { const s = await within8(signer.getAddress(chain)); if (s) out.push(String(s)); } catch { /* unreachable: not disclosed */ }
    if (signer.sender) { try { const s = await within8(signer.sender(chain)); if (s) out.push(String(s)); } catch { /* idem */ } }
    return [...new Set(out.map((x) => x.toLowerCase()))];
  }
  const a = loadAccount();
  if (!a) return out;
  if (accountMode === 'smart') {
    const chain = execution.chains[0];
    if (chain) {
      try { const s = await Promise.race([agentAddress(chain), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 8000))]); if (s) out.push(String(s)); } catch { /* offline: the EOA below */ }
    }
  }
  out.push(a.address);
  return [...new Set(out.map((x) => x.toLowerCase()))];
}

/**
 * Builds the statement payload (unsigned) and the local disclosures. Pure reads; nothing is written.
 * @returns {Promise<{payload: object, disclosures: object, notes: string[]}>}
 */
export async function buildStatement({ agent, expires = '7d', disclose = [], now = Date.now() } = {}) {
  if (!ownerKeyConfigured()) throw new Error('Leeway Verified needs an owner key: run `leeway-mcp owner-key init` first (the statement is signed with it)');
  const v = verifyLedger();
  if (!v.ok) throw new Error(`the ledger does not verify (entry ${v.firstBadSeq}: ${v.error}): no statement is issued on a broken ledger`);
  const rw = ledgerRewind();
  if (rw.rewound) throw new Error(`the ledger went backwards (${rw.detail}): no statement is issued until the owner checks it`);
  const fromFile = trustedFileAttested();
  if (fromFile.length) throw new Error(`Leeway Verified attests environment limits only: the trusted config file ${loaded.status.file} sets ${fromFile.join(', ')}, which would hold without being attested. Move them into the MCP client config env (or the service env), then issue again`);
  const ttl = parseExpires(expires);
  const show = new Set(parseDisclose(Array.isArray(disclose) ? disclose.join(',') : disclose));
  const who = statementAgent(agent);
  const T = limitsFromEnv(trustedEnv());
  const notes = [];

  // limits: the trusted global ones; in multi-agent mode the agent's own (from the env-only registry), clamped by them
  let lim = { dailyLimitUsd: T.dailyLimitUsd, perTxLimitUsd: T.perTxLimitUsd, hardCapUsd: T.hardCapUsd, maxTxPerHour: T.maxTxPerHour, maxMicroPerHour: T.maxMicroPerHour };
  let agentAllow = null;
  if (who.mode === 'multi-agent') {
    const own = agentOwnLimits(who.id) ?? {};
    lim = Object.fromEntries(Object.entries(lim).map(([k, g]) => [k, own[k] == null ? g : Math.min(Number(own[k]), g)]));
    agentAllow = own.allowlist ?? null;
  }
  const limits = {
    currency: 'USD', per_tx_usd: lim.perTxLimitUsd, daily_usd: lim.dailyLimitUsd, hard_cap_usd: lim.hardCapUsd, micro_allowance_usd: T.microAllowanceUsd,
    velocity: { max_tx_per_hour: lim.maxTxPerHour, max_micro_per_hour: lim.maxMicroPerHour },
    ...(who.mode === 'multi-agent' && { treasury: { daily_usd: T.dailyLimitUsd } }),
  };
  const st = loaded.status;
  if (st?.exists && !st.trusted && (st.applied.length || st.tightened.length)) notes.push(`the config file ${st.file} is not trusted (the agent can edit it): its ${[...st.applied, ...st.tightened].join(', ')} are not attested; the statement shows the environment limits (Leeway Verified attests environment limits only)`);

  const scope = who.mode === 'multi-agent' ? { agent: who.id } : {};
  const grants = listGrants({ now, ...scope }).filter((g) => g.status === 'active');
  const sessions = listSessions({ now, ...scope }).filter((s) => s.status === 'active');
  const mandates = listIntents({ now, ...scope }).filter((i) => i.status === 'active');
  const sum = (xs, f) => Number(xs.reduce((a, x) => a + (Number(f(x)) || 0), 0).toFixed(6));
  const telegram = Boolean(String(env.LEEWAY_TELEGRAM_BOT_TOKEN ?? '').trim() && String(env.LEEWAY_TELEGRAM_CHAT_ID ?? '').trim());
  // team mode (team.js): approvals are approver votes up to a quorum; the owner key signs no approval there
  const active = teamEnabled() ? listApprovers().filter((a) => a.status === 'active') : [];
  const team = teamEnabled() ? {
    quorum: quorumRules().map(formatRule), approvers_active: active.length, deny_veto: denyVeto(),
    telegram_votes: telegram && active.some((a) => a.telegram != null), via_key_rules: quorumRules().filter((r) => r.via === 'key').map(formatRule), decision_links: 'deny-only',
  } : null;
  const approval = {
    mode: T.requireApproval ? 'above-micro-allowance' : 'above-per-tx-limit',
    required_above_usd: T.requireApproval ? T.microAllowanceUsd : lim.perTxLimitUsd,
    denied_above_usd: lim.hardCapUsd,
    velocity_exceeded: 'needs-approval',
    owner_signature_required: !team,
    channels: team ? ['approver-key-cli', ...(team.telegram_votes ? ['telegram'] : []), 'decision-links-deny-only'] : ['owner-key-cli', ...(telegram ? ['telegram'] : [])],
    ...(team && { team }),
    pre_approvals: {
      grants: { active: grants.length, remaining_usd: sum(grants, (g) => g.remainingUsd) },
      sessions: { active: sessions.length, remaining_usd: sum(sessions, (s) => s.remainingUsd) },
      mandates: { active: mandates.length, remaining_usd: sum(mandates, (i) => i.remaining_usd) },
    },
    caps: { grant_max_usd: Math.min(T.grantMaxUsd, lim.hardCapUsd), grant_max_hours: T.grantMaxHours, session_daily_cap_usd: T.sessionDailyCapUsd, intent_daily_cap_usd: T.intentDailyCapUsd },
  };

  const own = agentAllow ? [...new Set(agentAllow.map(normCounterparty))] : null;
  const allow = own ? (T.allowlist.length ? own.filter((x) => T.allowlist.includes(x)) : own) : T.allowlist;
  const lists = {
    allowlist_count: allow.length, denylist_count: T.denylist.length, counterparty_budgets_count: T.counterpartyBudgets.length,
    ...(show.has('lists') && { allowlist: allow, denylist: T.denylist, counterparty_budgets_usd: Object.fromEntries(T.counterpartyBudgets) }),
  };

  const pf = activePolicyFile();
  const policy_file = pf.doc ? { sha256: pf.doc.sha256, rules: pf.doc.rules.length, mode: 'restrict-only', ...(show.has('policy') && { summary: pf.doc.rules.map(describeRule) }) } : null;
  if (show.has('policy') && !pf.doc) notes.push('--disclose policy: no policy file is in force (LEEWAY_POLICY_FILE), nothing to disclose');

  const oc = await onchainSection(show.has('onchain'), now);
  if (oc.note && show.has('onchain')) notes.push(`--disclose onchain: ${oc.note}`);
  if (oc.section && oc.section.end * 1000 < now + ttl * 1000) notes.push(`the on-chain permission ends ${new Date(oc.section.end * 1000).toISOString()}, before this statement expires: verifiers will see it as ended from then on`);

  // wallet binding: a salted commitment per address (the agent reveals the salt to a merchant it pays), or the
  // addresses themselves with --disclose wallet
  const wallets = await agentWallets();
  const salts = wallets.map((address) => ({ address, salt: crypto.randomBytes(16).toString('hex') }));
  const commitments = await Promise.all(salts.map((d) => walletCommitment(d.address, d.salt, nodeSha256Hex)));
  if (!wallets.length) notes.push('no agent wallet: the statement is not bound to an address');

  const pub = ownerPublicKeyB64();
  const payload = {
    type: STATEMENT_TYPE, version: STATEMENT_VERSION, id: `lv_${crypto.randomBytes(8).toString('hex')}`,
    issued_at: new Date(now).toISOString(), expires_at: new Date(now + ttl * 1000).toISOString(),
    issuer: { alg: 'Ed25519', public_key: pub, fingerprint: ownerKeyFingerprint(pub) },
    // multi-agent mode: every agent pays through the server's one signer, so the wallet binding cannot single out this agent
    subject: { agent_id: who.id, mode: who.mode, ...(who.mode === 'multi-agent' && { shared_wallet: true }), ...(commitments.length && { wallet_commitments: commitments }), ...(show.has('wallet') && wallets.length && { wallets }) },
    limits, approval, lists, policy_file,
    ledger: { seq: v.entries, head: v.head },
    onchain: oc.section,
    disclosed: DISCLOSE_OPTIONS.filter((x) => show.has(x) && (x !== 'onchain' || oc.section) && (x !== 'policy' || policy_file) && (x !== 'wallet' || wallets.length)),
  };
  canonicalize(payload); // throws on anything that is not plain JSON
  return { payload, disclosures: salts.length ? { wallets: salts } : {}, notes };
}

/** Signs a payload with the unlocked owner key. */
export function signStatement(payload, privateKey) {
  const pub = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64');
  if (pub !== payload.issuer.public_key) throw new Error('this owner key does not match the issuer key in the statement');
  return { alg: 'Ed25519', public_key: pub, value: crypto.sign(null, Buffer.from(signingBytes(payload)), privateKey).toString('base64') };
}

/**
 * Owner only: builds, signs and stores a statement. `signer` is the owner private key unlocked from a terminal
 * (index.js ownerSigner); without it nothing is issued.
 */
export async function issueStatement({ signer, agent, expires, disclose, now = Date.now() } = {}) {
  if (!signer || typeof signer !== 'object') throw new Error('issuing a statement needs the owner key: run `leeway-mcp verified issue` yourself in a terminal (owner passphrase)');
  const { payload, disclosures, notes } = await buildStatement({ agent, expires, disclose, now });
  // the shareable statement holds no address unless the owner disclosed one; the wallet salts (which open the
  // commitments) are kept next to it, for the agent to show only to a counterparty it pays from that address
  const envelope = { payload, signature: signStatement(payload, signer) };
  const walletProof = disclosures.wallets ? { statement_id: payload.id, wallets: disclosures.wallets } : null;
  const file = statementFile(payload.subject.agent_id);
  // recorded in the hash-chained ledger before it is stored (verified_issued: id, statement hash, expiry): it is the
  // entry right after the head the statement attests, and an emptied or rewound ledger next to a stored statement is
  // seen as a rewind (policy.js ledgerRewind). Throws when the ledger cannot be written: then nothing is stored.
  // agentId like every other entry: when the agent is known (multi-agent mode, or LEEWAY_AGENT_ID as a label)
  const known = payload.subject.mode === 'multi-agent' || String(env.LEEWAY_AGENT_ID ?? '').trim() !== '';
  const entry = recordVerifiedIssued({ statement: payload.id, statementHash: statementHash(payload), agentId: known ? payload.subject.agent_id : null, expiresAt: payload.expires_at, issuer: payload.issuer.fingerprint, attestedSeq: payload.ledger.seq });
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const write = (f, obj) => { const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, f); };
  if (walletProof) write(proofFile(file), walletProof); else fs.rmSync(proofFile(file), { force: true });
  write(file, envelope);
  return { envelope, file, walletProof, notes, ledgerEntry: entry.seq };
}
const proofFile = (file) => file.replace(/\.json$/, '.wallet-proof.json');

/** The stored statement of an agent, or null. */
export function loadStatement(agentId) {
  const file = statementFile(agentId);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  return { file, envelope: JSON.parse(text) };
}

/**
 * The current statement and its local status, for `verified show` and the verified_statement tool. Offline: signature,
 * issuer = the pinned owner key, expiry, and how far the ledger moved since it was issued.
 */
export async function currentStatement({ agent = null, now = Date.now() } = {}) {
  let id;
  try { id = statementAgent(agent).id; } catch (e) { return { present: false, error: e.message }; }
  let s;
  try { s = loadStatement(id); } catch (e) { return { present: false, agent_id: id, error: `cannot read the statement: ${e.message}` }; }
  if (!s) return { present: false, agent_id: id, note: 'no statement has been issued for this agent. The owner issues one with `leeway-mcp verified issue` (preview).' };
  let proof = null;
  try { const j = JSON.parse(fs.readFileSync(proofFile(s.file), 'utf8')); if (j?.statement_id === s.envelope?.payload?.id && Array.isArray(j.wallets)) proof = j; } catch { /* none */ }
  const pin = ownerPublicKeyB64();
  const r = await verifyStatement(s.envelope, { now, pinnedKey: pin ?? undefined, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex });
  const v = verifyLedger();
  const p = r.payload;
  // the verified_issued entry for this statement (statement hash), written when it was issued
  const rec = p?.id ? ledgerVerifiedIssued(p.id) : null;
  const recorded = Boolean(rec && rec.statementHash === statementHash(p));
  const checks = [...r.checks.filter((c) => c.status !== 'skip'), { id: 'ledger_record', status: recorded ? 'pass' : 'warn', detail: recorded ? `recorded in this ledger at entry ${rec.seq} (verified_issued)` : 'this ledger holds no verified_issued entry for this statement: the ledger went backwards, or the statement was issued with another ledger' }];
  return {
    present: true, agent_id: id, verdict: r.verdict, summary: r.summary,
    checks,
    ledger_now: { seq: v.entries, head: v.head, ok: v.ok, entries_since_issue: rec?.seq ? Math.max(0, v.entries - rec.seq) : p?.ledger ? Math.max(0, v.entries - p.ledger.seq) : null, recorded_at: rec?.seq ?? null },
    statement: s.envelope,
    ...(proof && { wallet_proof: { wallets: proof.wallets, note: 'Opens the wallet commitment in the statement. Show it only to a counterparty you pay from that address (it reveals the address): attach it to the statement as "disclosures": {"wallets": [...]}, and the verifier checks the payer with --wallet.' } }),
    how_to_verify: 'Save "statement" as JSON and run `npx leeway-mcp verified verify <file> --key <owner fingerprint>`, or paste it into https://leeway.icu/verify.html. It proves what the owner configured and signed and the ledger head at issue time; it does not prove the agent has no other wallet, or future behaviour.',
  };
}

export { SIGNING_CONTEXT, summarize };
