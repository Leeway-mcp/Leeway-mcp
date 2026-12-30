// Leeway Verified v1: the owner issues a signed statement of the agent's spending policy, the server issues signed
// attestations of which policy guarded one ledger entry, the agent can show both, anyone can verify them
// (docs/specs/leeway-verified-v1.md, docs/VERIFIED.md). Not a certification.
//
//   leeway-mcp verified issue [--expires 7d] [--disclose onchain,policy,lists,wallet] [--agent <id>]
//                                owner only: needs the owner key, passphrase from a terminal (like approve)
//   leeway-mcp verified show [--agent <id>] [--json]
//   leeway-mcp verified attest <seq> [--expires 30d] [--disclose counterparty] [--agent <id>] [--json]
//                                from the ledger only, signed with the issuer key (also the read-only MCP tool verified_attest)
//   leeway-mcp verified issuer init|rotate|revoke <fingerprint>|show
//                                owner only: the issuer key and the owner-signed key document (rotation, revocation)
//   leeway-mcp verified keys [--json] | keys sign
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
import { ownerKeyConfigured, ownerPublicKeyB64, ownerKeyFingerprint, ownerKeyFile } from './owner.js';
import { verifyLedger, ledgerRewind, listGrants, listSessions, activePolicyFile, recordVerifiedIssued, ledgerVerifiedIssued, attestationContext, bookLapsedReservations } from './policy.js';
import { describeRule } from './policyfile.js';
import { listIntents } from './intents.js';
import { agentsEnabled, getAgent, agentOwnLimits } from './agents.js';
import { loadAccount, accountMode, agentAddress, execution } from './wallet.js';
import { activeSigner, signerProblem } from './signers/index.js';
import { teamEnabled, quorumRules, formatRule, denyVeto, listApprovers, getApprover } from './team.js';
import { onchainLimitsOn } from './profiles.js';
import { ownerTrustNow } from './probation.js';
import { STATEMENT_TYPE, STATEMENT_VERSION, SIGNING_CONTEXT, DISCLOSE_OPTIONS, ATTEST_DISCLOSE_OPTIONS, MAX_VALIDITY_SECONDS, ATTESTATION_TYPE, ATTESTATION_VERSION, KEYS_TYPE, KEYS_VERSION, KEYS_WELL_KNOWN_PATH, canonicalize, signingBytes, walletCommitment, verifyStatement, verifyAttestation, verifyKeyDocument, summarize, summarizeAttestation, channelOf, formatNeed } from './verified-core.js';
import { nodeVerifyEd25519, nodeSha256Hex } from './verified-verify.js';
import { policyLocksView } from './ownerstate.js';
import { rulesForStatement } from './policylock.js';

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

/** The agent wallet addresses (lower case): the local or smart account, or the pluggable signer's account and sender. */
export async function agentWallets() {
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
  bookLapsedReservations(); // a lapsed Gateway hold is attested as the spend the limits count (policy.js)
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
  // policy locks in force (1.15, docs/POLICY_LOCK.md): owner-signed ledger entries, so they hold whatever the environment
  // says; each is the lock's id, its date and its rules by setting name. Older verifiers ignore the field
  try {
    const lv = policyLocksView({ now });
    const act = lv.locks.filter((l) => l.active);
    if (act.length) limits.locks = act.map((l) => ({ id: l.id, until: l.until, rules: rulesForStatement(l.rules, { lists: show.has('lists') }) }));
  } catch (e) { notes.push(`the policy locks could not be read (${String(e.message).split('\n')[0].slice(0, 160)}): the statement shows none`); }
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
  // a micro-allowance above the per-transaction limit lets nothing above that limit through (policy.js evaluateEnv,
  // fuzzer F2): the statement then attests the per-transaction limit as the approval threshold, not the looser allowance
  const microBound = T.requireApproval && T.microAllowanceUsd <= lim.perTxLimitUsd;
  const approval = {
    mode: microBound ? 'above-micro-allowance' : 'above-per-tx-limit',
    required_above_usd: microBound ? T.microAllowanceUsd : lim.perTxLimitUsd,
    denied_above_usd: lim.hardCapUsd,
    velocity_exceeded: 'needs-approval',
    owner_signature_required: !team,
    channels: team ? ['approver-key-cli', ...(team.telegram_votes ? ['telegram'] : []), 'decision-links-deny-only'] : ['owner-key-cli', ...(telegram ? ['telegram'] : [])],
    ...(team && { team }),
    // who the owner key belongs to, as far as Leeway can tell (1.9.0, ownertrust.js): confirmed, unconfirmed or self-declared
    ...(!team && ownerTrustNow() && ownerTrustNow().label !== 'none' && { owner: { label: ownerTrustNow().label, ...(ownerTrustNow().via && { via: ownerTrustNow().via }), probation: Boolean(ownerTrustNow().probation) } }),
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
  // v1: the issuer names its role and, when the owner published a key document, where it lives
  const keysUrl = loadKeyDocument()?.envelope?.payload?.publish ?? null;
  const payload = {
    type: STATEMENT_TYPE, version: STATEMENT_VERSION, id: `lv_${crypto.randomBytes(8).toString('hex')}`,
    issued_at: new Date(now).toISOString(), expires_at: new Date(now + ttl * 1000).toISOString(),
    issuer: { alg: 'Ed25519', public_key: pub, fingerprint: ownerKeyFingerprint(pub), role: 'owner', ...(keysUrl && { keys: keysUrl }) },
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
  if (!s) return { present: false, agent_id: id, note: 'no statement has been issued for this agent. The owner issues one with `leeway-mcp verified issue`.' };
  let proof = null;
  try { const j = JSON.parse(fs.readFileSync(proofFile(s.file), 'utf8')); if (j?.statement_id === s.envelope?.payload?.id && Array.isArray(j.wallets)) proof = j; } catch { /* none */ }
  const pin = ownerPublicKeyB64();
  const r = await verifyStatement(s.envelope, { now, pinnedKey: pin ?? undefined, keys: loadKeyDocument()?.envelope, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex });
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
    how_to_verify: 'Save "statement" as JSON and run `npx leeway-mcp verified verify <file> --key <owner fingerprint>`, or paste it into https://leeway.icu/verify.html. It proves what the owner configured and signed and the ledger head at issue time; it does not prove the agent has no other wallet, or future behaviour. Not a certification.',
  };
}

/* ======================= issuer key and key document (spec section 6) ======================= */
// The issuer key signs attestations unattended, so the server process holds it (an Ed25519 key pair in a 0600 file,
// environment-only path). It proves "this server's ledger holds this entry and this evidence": the same trust as the
// ledger itself, no more. The OWNER key never leaves its passphrase-encrypted file: it signs the key document that
// lists the issuer keys (each with a validity window) and the revocation list, which the owner publishes on their site.
export const issuerKeyFile = () => env.LEEWAY_VERIFIED_ISSUER_KEY_FILE || path.join(statementDir(), 'issuer-key.json');
export const keysFile = () => path.join(statementDir(), 'keys.json');
const writeJson = (f, obj) => { fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 }); const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 }); fs.renameSync(tmp, f); };
const spkiB64 = (key) => crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');

/** The issuer key: {publicKey (base64 SPKI), fingerprint, privateKey (KeyObject), createdAt, file}, or null when none. Throws on a corrupt file. */
export function loadIssuerKey() {
  const file = issuerKeyFile();
  // errors name the path for the owner (CLI); the MCP tool shows only publicMessage (verified_attest never reveals paths)
  const broken = (why) => Object.assign(new Error(`the issuer key file ${file} ${why}`), { publicMessage: 'the issuer key cannot be read: the owner checks it with `leeway-mcp verified issuer show` (the server log has the detail)' });
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw broken(`cannot be read (${e.code || e.message})`); }
  let d;
  try { d = JSON.parse(text); } catch { throw broken('is not JSON: restore it from a backup or run `leeway-mcp verified issuer init` again'); }
  if (d?.v !== 1 || d.alg !== 'ed25519' || typeof d.privateKey !== 'string' || typeof d.publicKey !== 'string') throw broken('is corrupt');
  let privateKey;
  try { privateKey = crypto.createPrivateKey({ key: Buffer.from(d.privateKey, 'base64'), format: 'der', type: 'pkcs8' }); } catch { throw broken('holds no usable Ed25519 key'); }
  if (privateKey.asymmetricKeyType !== 'ed25519' || spkiB64(privateKey) !== d.publicKey) throw broken('is inconsistent (public key does not match the private key)');
  return { publicKey: d.publicKey, fingerprint: ownerKeyFingerprint(d.publicKey), privateKey, createdAt: d.createdAt, file };
}
function generateIssuerKey(now = Date.now()) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { v: 1, alg: 'ed25519', role: 'issuer', publicKey: pub, fingerprint: ownerKeyFingerprint(pub), privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), createdAt: new Date(now).toISOString() };
}

/** The stored key document ({file, envelope}) or null. */
export function loadKeyDocument() {
  let text;
  try { text = fs.readFileSync(keysFile(), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try { return { file: keysFile(), envelope: JSON.parse(text) }; } catch { throw new Error(`the key document ${keysFile()} is not JSON`); }
}
const ownerKeyCreatedAt = () => { try { const d = JSON.parse(fs.readFileSync(ownerKeyFile, 'utf8')); return Number.isFinite(Date.parse(d?.createdAt)) ? new Date(Date.parse(d.createdAt)).toISOString() : null; } catch { return null; } };
const keyEntry = (pub, role, validFrom, label = null) => ({ alg: 'Ed25519', public_key: pub, fingerprint: ownerKeyFingerprint(pub), role, valid_from: validFrom, valid_until: null, ...(label && { label }) });
/** Signs a key-document payload with the unlocked owner key and returns the envelope. */
export function signKeyDocument(payload, signer) {
  const pub = spkiB64(signer);
  if (pub !== payload.owner.public_key) throw new Error('the key document names another owner key than the one signing it');
  canonicalize(payload);
  return { payload, signature: { alg: 'Ed25519', public_key: pub, value: crypto.sign(null, Buffer.from(signingBytes(payload)), signer).toString('base64') } };
}
/**
 * Builds the next key document from the stored one (or from nothing): the current owner key is the signer and is listed
 * (role owner); a previous owner key is kept, rotated out at `now`; `change` edits the keys and the revocation list.
 */
function nextKeyDocument({ now = Date.now(), change = (p) => p, publish } = {}) {
  const pub = ownerPublicKeyB64();
  if (!pub) throw new Error('Leeway Verified needs an owner key: run `leeway-mcp owner-key init` first (the key document is signed with it)');
  const at = new Date(now).toISOString();
  const prev = loadKeyDocument()?.envelope?.payload ?? null;
  const keys = prev ? prev.keys.map((k) => ({ ...k })) : [];
  const revoked = prev ? prev.revoked.map((r) => ({ ...r })) : [];
  // the owner key that signs: listed as the current owner key; an earlier owner key (owner key rotation) ends now
  for (const k of keys) if (k.role === 'owner' && k.public_key !== pub && k.valid_until == null) k.valid_until = at;
  // the owner key is valid from its creation (never after the document that lists it)
  if (!keys.some((k) => k.public_key === pub)) keys.push(keyEntry(pub, 'owner', prev ? at : new Date(Math.min(Date.parse(ownerKeyCreatedAt() ?? at), now)).toISOString(), 'owner key'));
  const payload = change({ type: KEYS_TYPE, version: KEYS_VERSION, id: `lk_${crypto.randomBytes(8).toString('hex')}`, issued_at: at, owner: { alg: 'Ed25519', public_key: pub, fingerprint: ownerKeyFingerprint(pub) }, keys, revoked, ...((publish ?? prev?.publish) && { publish: publish ?? prev.publish }) }, at);
  if (payload.keys.length > 32) throw new Error('the key document lists 32 keys already: revoke or drop old ones first');
  return payload;
}
const needSigner = (signer, what) => { if (!signer || typeof signer !== 'object') throw new Error(`${what} needs the owner key: run it yourself in a terminal (owner passphrase)`); };

/** Owner only: creates the issuer key (refuses to overwrite one) and signs the key document that lists it. */
export function issuerInit({ signer, now = Date.now(), publish } = {}) {
  needSigner(signer, 'creating the issuer key');
  if (fs.existsSync(issuerKeyFile())) throw new Error(`an issuer key already exists: ${issuerKeyFile()} (rotate it with \`leeway-mcp verified issuer rotate\`)`);
  const k = generateIssuerKey(now);
  const payload = nextKeyDocument({ now, publish, change: (p, at) => ({ ...p, keys: [...p.keys, keyEntry(k.publicKey, 'issuer', at, 'issuer key')] }) });
  const envelope = signKeyDocument(payload, signer);
  writeJson(issuerKeyFile(), k);
  writeJson(keysFile(), envelope);
  return { issuer: { publicKey: k.publicKey, fingerprint: k.fingerprint, file: issuerKeyFile() }, keys: { file: keysFile(), envelope } };
}
/**
 * Owner only: a new issuer key; the old one is rotated out at `now`. Rotation retires a key only for documents it dates
 * after the rotation (a verifier cannot know when a document was really signed); a key that may have leaked must be
 * revoked (issuerRevoke). After a host rebuild: rotate, then revoke the old key.
 */
export function issuerRotate({ signer, now = Date.now() } = {}) {
  needSigner(signer, 'rotating the issuer key');
  const old = loadIssuerKey();
  if (!old) throw new Error(`no issuer key to rotate: run \`leeway-mcp verified issuer init\` first`);
  const k = generateIssuerKey(now);
  const payload = nextKeyDocument({ now, change: (p, at) => ({ ...p, keys: [...p.keys.map((x) => (x.public_key === old.publicKey && x.valid_until == null ? { ...x, valid_until: at } : x)), keyEntry(k.publicKey, 'issuer', at, 'issuer key')] }) });
  const envelope = signKeyDocument(payload, signer);
  writeJson(issuerKeyFile(), k);
  writeJson(keysFile(), envelope);
  return { issuer: { publicKey: k.publicKey, fingerprint: k.fingerprint, file: issuerKeyFile() }, rotatedOut: old.fingerprint, keys: { file: keysFile(), envelope } };
}
/** Owner only: revokes a key by fingerprint (nothing it signed counts any more). Revoking the current issuer key removes it. */
export function issuerRevoke({ signer, fingerprint, reason = null, now = Date.now() } = {}) {
  needSigner(signer, 'revoking a key');
  const norm = (s) => String(s ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const want = norm(fingerprint);
  if (want.length !== 64) throw new Error('pass the key fingerprint (64 hex characters, with or without colons) as printed by `leeway-mcp verified keys`');
  const prev = loadKeyDocument()?.envelope?.payload;
  const k = prev?.keys.find((x) => norm(x.fingerprint) === want);
  if (!k) throw new Error(`no key with fingerprint ${fingerprint} is listed in the key document`);
  if (k.public_key === ownerPublicKeyB64()) throw new Error('the current owner key cannot revoke itself: install a new owner key, run `leeway-mcp verified keys sign`, then revoke the old one');
  if (prev.revoked.some((r) => norm(r.fingerprint) === want)) throw new Error(`${k.fingerprint} is already revoked`);
  const payload = nextKeyDocument({ now, change: (p, at) => ({ ...p, revoked: [...p.revoked, { fingerprint: k.fingerprint, revoked_at: at, ...(reason && { reason: String(reason).replace(/[\u0000-\u001f]/g, ' ').slice(0, 160) }) }] }) });
  const envelope = signKeyDocument(payload, signer);
  writeJson(keysFile(), envelope);
  let removed = false;
  const cur = (() => { try { return loadIssuerKey(); } catch { return null; } })();
  if (cur && cur.publicKey === k.public_key) { fs.rmSync(cur.file, { force: true }); removed = true; }
  return { revoked: k.fingerprint, removedIssuerKey: removed, keys: { file: keysFile(), envelope } };
}
/** Owner only: re-signs the key document with the current owner key (after an owner key rotation, or to set `publish`). */
export function keysSign({ signer, now = Date.now(), publish } = {}) {
  needSigner(signer, 'signing the key document');
  const issuer = (() => { try { return loadIssuerKey(); } catch { return null; } })();
  const payload = nextKeyDocument({ now, publish, change: (p, at) => (issuer && !p.keys.some((k) => k.public_key === issuer.publicKey) ? { ...p, keys: [...p.keys, keyEntry(issuer.publicKey, 'issuer', issuer.createdAt ?? at, 'issuer key')] } : p) });
  const envelope = signKeyDocument(payload, signer);
  writeJson(keysFile(), envelope);
  return { keys: { file: keysFile(), envelope } };
}
/** The key document and issuer key as stored, with a local check (for `verified issuer show` / `verified keys`). */
export async function currentKeys({ now = Date.now() } = {}) {
  let issuer = null, issuerError = null;
  try { issuer = loadIssuerKey(); } catch (e) { issuerError = e.message; }
  const doc = loadKeyDocument();
  const pin = ownerPublicKeyB64();
  const check = doc ? await verifyKeyDocument(doc.envelope, { now, pinnedKey: pin ?? undefined, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex }) : null;
  return {
    issuer: issuer ? { fingerprint: issuer.fingerprint, public_key: issuer.publicKey, created_at: issuer.createdAt, file: issuer.file } : null, issuer_error: issuerError,
    keys: doc ? { file: doc.file, document: doc.envelope, verdict: check.verdict, checks: check.checks, summary: check.summary } : null,
    publish_at: `https://<your site>${KEYS_WELL_KNOWN_PATH}`,
  };
}

/* ======================= per-payment attestations (spec section 5) ======================= */
/** "30d", "48h" -> seconds; between 1 hour and 90 days (attestations can always be issued again from the ledger). */
export const parseAttestExpires = (s = '30d') => parseExpires(s);
export function parseAttestDisclose(v) {
  const items = String(v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bad = items.filter((x) => x !== 'none' && !ATTEST_DISCLOSE_OPTIONS.includes(x));
  if (bad.length) throw new Error(`--disclose: unknown ${bad.join(', ')} (attestations can disclose: ${ATTEST_DISCLOSE_OPTIONS.join(', ')})`);
  return ATTEST_DISCLOSE_OPTIONS.filter((x) => items.includes(x));
}
// What the tool tells an agent about an entry it cannot attest: one text for "does not exist", "not a spend" and
// "another agent's", so the error never tells one agent whether another agent spent at a given entry number.
const NOT_ATTESTABLE = (n) => `ledger entry #${n} is not a spend entry this agent can attest (it does not exist, is not a spend, or is not one of this agent's entries)`;

/**
 * Builds and signs an attestation for spend entry `seq`, from the ledger alone (policy.js attestationContext): nothing
 * from the request, nothing written. `agent` (multi-agent mode: the calling agent's id) restricts it to that agent's own
 * entries. Needs the issuer key (`leeway-mcp verified issuer init`, owner).
 * @returns {Promise<{envelope: object, summary: string, notes: string[]}>}
 */
export async function attestEntry({ seq, agent = null, expires = '30d', disclose = [], now = Date.now() } = {}) {
  const issuer = loadIssuerKey();
  if (!issuer) throw new Error('no issuer key: the owner creates one with `leeway-mcp verified issuer init` (it signs attestations; the owner key never signs unattended)');
  const ttl = parseAttestExpires(expires);
  const show = new Set(parseAttestDisclose(Array.isArray(disclose) ? disclose.join(',') : disclose));
  const n = Number(seq);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('seq must be a ledger entry number (1 or more)');
  const rw = ledgerRewind();
  if (rw.rewound) throw new Error(`the ledger went backwards (${rw.detail}): no attestation is issued until the owner checks it`);
  const ctx = attestationContext(n); // throws on a broken chain
  const scoped = agent != null && String(agent) !== '';
  const mine = scoped ? String(agent).trim().toLowerCase() : null;
  const multi = agentsEnabled();
  if (scoped && multi && !getAgent(mine)) throw new Error(`agent ${mine} is not an active registered agent`);
  if (!ctx) throw new Error(scoped ? NOT_ATTESTABLE(n) : `ledger entry #${n} is not a spend (or does not exist): attestations are issued for spend entries only`);
  const e = ctx.entry;
  if (scoped && (e.agentId ?? null) !== mine) throw new Error(NOT_ATTESTABLE(n));
  const notes = [];
  // an entry recorded before the agent registry existed (no agentId) is attested as a single-agent entry: the registry
  // did not scope it, and a verifier compares the agent id only in multi-agent mode
  const mode = multi && e.agentId != null ? 'multi-agent' : 'single-agent';
  if (multi && e.agentId == null) notes.push('this entry carries no agent id (recorded before multi-agent mode): attested as a single-agent entry of this server');
  const format = typeof e.envDigest === 'string' ? 1 : 0;
  if (format === 0) notes.push('this entry was recorded before 1.0: the ledger holds no approval link, simulation hash or policy digest for it, so the decision path is reported as unrecorded unless a grant, session or mandate covered it');
  const path_ = e.grant ? 'grant' : e.session ? 'session' : e.mandate ? 'mandate' : e.approval ? 'approval' : format === 1 ? 'policy' : 'unrecorded';
  let approval = null;
  if (e.approval) {
    const A = ctx.approval;
    const team = (A.quorum || A.votes.length) ? (() => {
      const need = Array.isArray(A.quorum?.need) ? A.quorum.need : [];
      // the fingerprint is the approver's key as the registry holds it NOW (the ledger records a signature hash, not the key):
      // after an approver key rotation it names the current key, not necessarily the one that signed the vote
      const votes = A.votes.map((v) => { const ap = getApprover(v.approver); return { approver: String(v.approver), fingerprint: ap?.publicKey ? ownerKeyFingerprint(ap.publicKey) : null, via: v.via === 'telegram' ? 'telegram' : 'key', decision: v.decision === 'approve' ? 'approve' : 'deny' }; });
      if (votes.some((v) => !v.fingerprint)) notes.push('an approver who voted is no longer in the registry: their key fingerprint is not known');
      else notes.push('approver fingerprints are the keys registered now; a vote signed before an approver rotated their key names the current key');
      return { quorum: need.map(formatNeed), required: need.reduce((a, r) => Math.max(a, Number(r.n) || 0), 0), approved: votes.filter((v) => v.decision === 'approve').length, votes };
    })() : null;
    approval = { id: String(e.approval), channel: channelOf(A.decided?.by), ...(A.decided?.at && { decided_at: A.decided.at }), ...(team && { team }) };
    if (!A.decided) notes.push(`the ledger holds no approval_decided record for approval ${e.approval}: the channel is unrecorded`);
  }
  const statement = ctx.statement ? { id: ctx.statement.statement, hash: ctx.statement.statementHash, seq: ctx.statement.seq } : null;
  const payload = {
    type: ATTESTATION_TYPE, version: ATTESTATION_VERSION, id: `la_${crypto.randomBytes(8).toString('hex')}`,
    issued_at: new Date(now).toISOString(), expires_at: new Date(now + ttl * 1000).toISOString(),
    issuer: { alg: 'Ed25519', public_key: issuer.publicKey, fingerprint: issuer.fingerprint, role: 'issuer', ...(loadKeyDocument()?.envelope?.payload?.publish && { keys: loadKeyDocument().envelope.payload.publish }) },
    subject: { agent_id: e.agentId ?? (String(env.LEEWAY_AGENT_ID ?? '').trim().toLowerCase() || DEFAULT_AGENT), mode },
    entry: { seq: e.seq, hash: e.hash, at: e.at, kind: e.kind === 'mandate_used' ? 'mandate_used' : 'spend', value_usd: e.valueUsd, format, ...(e.tool && { tool: e.tool }), ...(e.chain && { chain: e.chain }), ...(show.has('counterparty') && { counterparty: String(e.counterparty ?? ''), ...(typeof e.counterpartyExact === 'string' && e.counterpartyExact.toLowerCase() === e.counterparty && { counterparty_exact: e.counterpartyExact }) }) },
    policy: { file: e.rules ? { sha256: String(e.rules.sha256), matched: [...(e.rules.matched ?? [])].map(String).slice(0, 32) } : null, env_digest: format ? e.envDigest : null, statement },
    decision: { path: path_, ...(e.grant && { grant: String(e.grant) }), ...(e.session && { session: String(e.session) }), ...(e.mandate && { mandate: String(e.mandate) }), ...(approval && { approval }) },
    simulation: e.sim && /^[0-9a-f]{64}$/.test(String(e.sim.sha256)) ? { sha256: String(e.sim.sha256), verdict: String(e.sim.verdict ?? 'unknown') } : null,
    ledger: { seq: ctx.head.seq, head: ctx.head.head },
    disclosed: ATTEST_DISCLOSE_OPTIONS.filter((x) => show.has(x)),
  };
  if (!statement) notes.push('no Leeway Verified statement was in force when this entry was recorded (the owner issues one with `leeway-mcp verified issue`)');
  canonicalize(payload);
  const envelope = { payload, signature: { alg: 'Ed25519', public_key: issuer.publicKey, value: crypto.sign(null, Buffer.from(signingBytes(payload)), issuer.privateKey).toString('base64') } };
  return { envelope, summary: summarizeAttestation(payload), notes };
}

/**
 * The read-only MCP tool verified_attest and `verified attest`: the attestation for one entry, a local check (signature,
 * the issuer key against the stored key document when there is one) and how to verify it. Never throws for a missing
 * issuer key: it says what the owner must do.
 */
export async function attestForTool({ seq, agent = null, expires, disclose, now = Date.now() } = {}) {
  let r;
  try { r = await attestEntry({ seq, agent, expires, disclose, now }); } catch (e) {
    // a file-system problem is logged server-side with its path; the agent gets a path-free message
    if (e.publicMessage) { console.error(`[leeway-mcp] verified_attest: ${e.message}`); return { present: false, error: e.publicMessage }; }
    return { present: false, error: e.message };
  }
  // the local check pins what a verifier would: the owner key when a key document exists (it governs the issuer key), else the issuer key itself
  const doc = loadKeyDocument()?.envelope;
  const check = await verifyAttestation(r.envelope, { now, pinnedKey: doc ? ownerPublicKeyB64() ?? undefined : r.envelope.payload.issuer.public_key, keys: doc, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex });
  return {
    present: true, seq: r.envelope.payload.entry.seq, agent_id: r.envelope.payload.subject.agent_id, summary: r.summary, verdict: check.verdict,
    checks: check.checks.filter((c) => c.status !== 'skip'), notes: r.notes, attestation: r.envelope,
    how_to_verify: `Save "attestation" as JSON and run \`npx leeway-mcp verified verify <file> --key <issuer fingerprint> [--keys <the owner's key document>] [--ledger <export>] [--statement <statement.json>]\`, or paste it into https://leeway.icu/verify.html. It proves that this server's ledger holds this entry with this decision evidence, signed by the issuer key the owner lists in their key document${doc?.payload?.publish ? ` (${doc.payload.publish})` : ''}. It does not prove the payment was wise, that the host is uncompromised, or anything a certification would. Not a certification.`,
  };
}

export { SIGNING_CONTEXT, summarize };
