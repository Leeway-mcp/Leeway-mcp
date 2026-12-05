#!/usr/bin/env node
// Generates the Leeway Verified v1 test vectors (docs/specs/vectors/verified-v1.json) from fixed throwaway keys and a
// fixed clock, then re-verifies every vector with the reference verifier (server/src/verified-core.js) and fails if a
// verdict or a check differs from what the vector expects. test/verified-10.js runs the same file; other
// implementations can use it to check their canonicalization, signatures and verdicts.
//
//   node server/scripts/verified-vectors.mjs           # rewrite the vectors file
//   node server/scripts/verified-vectors.mjs --check   # verify the committed file is what this script produces
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as C from '../src/verified-core.js';
import { nodeVerifyEd25519, nodeSha256Hex } from '../src/verified-verify.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(root, 'docs', 'specs', 'vectors', 'verified-v1.json');
const NOW = '2026-12-05T12:00:00.000Z';
const T = Date.parse(NOW);
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86400e3, HOUR = 3600e3;

// Ed25519 keys from 32-byte seeds (PKCS#8 = fixed prefix + seed): the same seed gives the same key in every language
const PKCS8_PREFIX = '302e020100300506032b657004220420';
const keyFromSeed = (seedHex) => {
  const priv = crypto.createPrivateKey({ key: Buffer.from(PKCS8_PREFIX + seedHex, 'hex'), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).toString('base64');
  return { priv, pub, fp: C.fingerprintFromHex(crypto.createHash('sha256').update(Buffer.from(pub, 'base64')).digest('hex')), seed: seedHex };
};
const K = {
  owner: keyFromSeed('11'.repeat(32)), issuer: keyFromSeed('22'.repeat(32)), issuer_old: keyFromSeed('33'.repeat(32)),
  issuer_revoked: keyFromSeed('44'.repeat(32)), stranger: keyFromSeed('55'.repeat(32)),
};
const sign = (payload, k) => ({ payload, signature: { alg: 'Ed25519', public_key: k.pub, value: crypto.sign(null, Buffer.from(C.signingBytes(payload)), k.priv).toString('base64') } });
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const issuerBlock = (k, role, keysUrl) => ({ alg: 'Ed25519', public_key: k.pub, fingerprint: k.fp, role, ...(keysUrl && { keys: keysUrl }) });
const KEYS_URL = 'https://owner.example/.well-known/leeway-verified.json';

/* ---------------- the ledger export the attestations are about (hash chain as policy.js writes it) ---------------- */
const ledgerCanonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${ledgerCanonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const ledger = [];
const push = (body) => { const prev = ledger.at(-1)?.hash ?? C.LEDGER_GENESIS; const e = { seq: ledger.length + 1, ...body, prev }; e.hash = sha(ledgerCanonical(e)); ledger.push(e); return e; };
const envInput = C.policyDigestInput({ dailyUsd: 50, perTxUsd: 25, hardCapUsd: 500, microAllowanceUsd: 1, maxTxPerHour: 20, maxMicroPerHour: 10, requireApproval: true });
const ENV_DIGEST = sha(C.canonicalize(envInput));
const SIM = { sha256: sha(C.canonicalize({ details: { out: [{ amount: '12', symbol: 'USDC', value_usd: 12 }], in: [], approvals: [], warnings: [], risk: 'OK' }, verdict: 'OK' })), verdict: 'OK' };
const POLICY_SHA = sha('policy file of the vectors');

/* ---------------- statement v1 (the one in force) ---------------- */
const statementPayload = (id, issuedAt, version = 1) => ({
  type: C.STATEMENT_TYPE, version, id, issued_at: iso(issuedAt), expires_at: iso(issuedAt + 7 * DAY),
  issuer: version === 1 ? issuerBlock(K.owner, 'owner', KEYS_URL) : { alg: 'Ed25519', public_key: K.owner.pub, fingerprint: K.owner.fp },
  subject: { agent_id: 'research', mode: 'single-agent', wallet_commitments: [`sha256:${sha('vector wallet commitment')}`] },
  limits: { currency: 'USD', per_tx_usd: 25, daily_usd: 50, hard_cap_usd: 500, micro_allowance_usd: 1, velocity: { max_tx_per_hour: 20, max_micro_per_hour: 10 } },
  approval: { mode: 'above-micro-allowance', required_above_usd: 1, denied_above_usd: 500, velocity_exceeded: 'needs-approval', owner_signature_required: true, channels: ['owner-key-cli', 'telegram'], pre_approvals: { grants: { active: 0, remaining_usd: 0 }, sessions: { active: 0, remaining_usd: 0 }, mandates: { active: 0, remaining_usd: 0 } }, caps: { grant_max_usd: 50, grant_max_hours: 24, session_daily_cap_usd: 50, intent_daily_cap_usd: 50 } },
  lists: { allowlist_count: 0, denylist_count: 0, counterparty_budgets_count: 0 },
  policy_file: { sha256: POLICY_SHA, rules: 3, mode: 'restrict-only' },
  ledger: { seq: 1, head: null }, onchain: null, disclosed: [],
});
// entry 1: a spend before the statement; entry 2: verified_issued; entries 3..: spends with 1.0 evidence
push({ at: iso(T - 3 * DAY), day: iso(T - 3 * DAY).slice(0, 10), valueUsd: 0.5, counterparty: 'api.example.com', memo: 'one' });
const stmtPayload = statementPayload('lv_0123456789abcdef', T - 2 * DAY);
stmtPayload.ledger = { seq: 1, head: ledger[0].hash };
const STATEMENT = sign(stmtPayload, K.owner);
const STATEMENT_HASH = sha(Buffer.from(C.signingBytes(stmtPayload)));
push({ at: iso(T - 2 * DAY), day: iso(T - 2 * DAY).slice(0, 10), kind: 'verified_issued', statement: stmtPayload.id, statementHash: STATEMENT_HASH, expiresAt: stmtPayload.expires_at, issuer: K.owner.fp, attestedSeq: 1 });
// a team approval: quorum, two votes, the decision, the use, then the spend that used it
const APPROVAL = 'A1B2C3D4E5F60718';
push({ at: iso(T - DAY), day: iso(T - DAY).slice(0, 10), kind: 'approval_quorum', approval: APPROVAL, paramsHash: sha('params'), need: [{ key: 'default', n: 2, role: null }] });
push({ at: iso(T - DAY + 60e3), day: iso(T - DAY).slice(0, 10), kind: 'approval_vote', subject: 'approval', target: APPROVAL, approver: 'alice', decision: 'approve', via: 'key', sigHash: 'a'.repeat(16) });
push({ at: iso(T - DAY + 120e3), day: iso(T - DAY).slice(0, 10), kind: 'approval_vote', subject: 'approval', target: APPROVAL, approver: 'bob', decision: 'approve', via: 'telegram', sigHash: 'b'.repeat(16) });
push({ at: iso(T - DAY + 120e3), day: iso(T - DAY).slice(0, 10), kind: 'approval_decided', approval: APPROVAL, paramsHash: sha('params'), decision: 'approve', by: 'telegram:bob' });
push({ at: iso(T - DAY + 180e3), day: iso(T - DAY).slice(0, 10), kind: 'approval_used', approval: APPROVAL, paramsHash: sha('params') });
const SPEND_TEAM = push({ at: iso(T - DAY + 190e3), day: iso(T - DAY).slice(0, 10), valueUsd: 12, counterparty: 'api.example.com', memo: 'tx on base: 0xabc', rules: { sha256: POLICY_SHA, matched: ['cap-api'] }, approval: APPROVAL, sim: SIM, envDigest: ENV_DIGEST, tool: 'tx', chain: 'base' });
// a spend allowed by the policy
const SPEND_POLICY = push({ at: iso(T - 12 * HOUR), day: iso(T - 12 * HOUR).slice(0, 10), valueUsd: 0.25, counterparty: 'api.example.com', memo: 'x402 api.example.com', rules: { sha256: POLICY_SHA, matched: [] }, sim: { sha256: sha(C.canonicalize({ details: {}, verdict: 'OK' })), verdict: 'OK' }, envDigest: ENV_DIGEST, tool: 'x402' });
const HEAD = { seq: ledger.length, head: ledger.at(-1).hash };
const LEDGER_EXPORT = ledger.map((e) => JSON.stringify(e)).join('\n') + '\n';

/* ---------------- the key document ---------------- */
const keyRow = (k, role, from, until = null, label = null) => ({ alg: 'Ed25519', public_key: k.pub, fingerprint: k.fp, role, valid_from: iso(from), valid_until: until == null ? null : iso(until), ...(label && { label }) });
const keysPayload = {
  type: C.KEYS_TYPE, version: C.KEYS_VERSION, id: 'lk_0123456789abcdef', issued_at: iso(T - HOUR),
  owner: { alg: 'Ed25519', public_key: K.owner.pub, fingerprint: K.owner.fp },
  keys: [keyRow(K.owner, 'owner', T - 90 * DAY, null, 'owner key'), keyRow(K.issuer, 'issuer', T - 10 * DAY, null, 'issuer key'), keyRow(K.issuer_old, 'issuer', T - 60 * DAY, T - 10 * HOUR, 'issuer key, rotated out'), keyRow(K.issuer_revoked, 'issuer', T - 40 * DAY, null, 'issuer key, revoked')],
  revoked: [{ fingerprint: K.issuer_revoked.fp, revoked_at: iso(T - 5 * DAY), reason: 'host rebuilt after a suspected compromise' }],
  publish: KEYS_URL,
};
const KEYS = sign(keysPayload, K.owner);

/* ---------------- attestations ---------------- */
const attestation = (id, entry, decision, { issuedAt = T - HOUR, ttl = 30 * DAY, key = K.issuer, extra = {} } = {}) => ({
  type: C.ATTESTATION_TYPE, version: C.ATTESTATION_VERSION, id, issued_at: iso(issuedAt), expires_at: iso(issuedAt + ttl),
  issuer: issuerBlock(key, 'issuer', KEYS_URL), subject: { agent_id: 'research', mode: 'single-agent' },
  entry: { seq: entry.seq, hash: entry.hash, at: entry.at, kind: 'spend', value_usd: entry.valueUsd, format: 1, ...(entry.tool && { tool: entry.tool }), ...(entry.chain && { chain: entry.chain }) },
  policy: { file: entry.rules ? { sha256: entry.rules.sha256, matched: entry.rules.matched } : null, env_digest: entry.envDigest ?? null, statement: { id: stmtPayload.id, hash: STATEMENT_HASH, seq: 2 } },
  decision, simulation: entry.sim, ledger: HEAD, disclosed: [], ...extra,
});
const TEAM_DECISION = { path: 'approval', approval: { id: APPROVAL, channel: 'telegram', decided_at: iso(T - DAY + 120e3), team: { quorum: ['default=2'], required: 2, approved: 2, votes: [{ approver: 'alice', fingerprint: K.stranger.fp, via: 'key', decision: 'approve' }, { approver: 'bob', fingerprint: null, via: 'telegram', decision: 'approve' }] } } };
const A_TEAM = sign(attestation('la_0000000000000001', SPEND_TEAM, TEAM_DECISION), K.issuer);
const A_POLICY = sign(attestation('la_0000000000000002', SPEND_POLICY, { path: 'policy' }), K.issuer);
const A_OLD_OK = sign(attestation('la_0000000000000003', SPEND_POLICY, { path: 'policy' }, { issuedAt: T - 11 * HOUR, ttl: 30 * DAY, key: K.issuer_old }), K.issuer_old);
const A_OLD_LATE = sign(attestation('la_0000000000000004', SPEND_POLICY, { path: 'policy' }, { issuedAt: T - 2 * HOUR, key: K.issuer_old }), K.issuer_old);
const A_REVOKED = sign(attestation('la_0000000000000005', SPEND_POLICY, { path: 'policy' }, { issuedAt: T - 30 * DAY, ttl: 60 * DAY, key: K.issuer_revoked }), K.issuer_revoked);
const A_STRANGER = sign(attestation('la_0000000000000006', SPEND_POLICY, { path: 'policy' }, { key: K.stranger }), K.stranger);
const A_EXPIRED = sign(attestation('la_0000000000000007', SPEND_POLICY, { path: 'policy' }, { issuedAt: T - 40 * DAY, ttl: 30 * DAY }), K.issuer);
const A_TAMPERED = JSON.parse(JSON.stringify(A_TEAM)); A_TAMPERED.payload.entry.value_usd = 1200;
const A_QUORUM = sign(attestation('la_0000000000000008', SPEND_TEAM, { path: 'approval', approval: { ...TEAM_DECISION.approval, team: { ...TEAM_DECISION.approval.team, approved: 1, votes: TEAM_DECISION.approval.team.votes.slice(0, 1) } } }), K.issuer);
const A_WRONG_ENTRY = sign(attestation('la_0000000000000009', { ...SPEND_POLICY, hash: 'f'.repeat(64) }, { path: 'policy' }), K.issuer);
const A_DISCLOSED = sign(attestation('la_000000000000000a', SPEND_POLICY, { path: 'policy' }, { extra: { disclosed: ['counterparty'] } }), K.issuer);
A_DISCLOSED.payload.entry.counterparty = 'api.example.com'; // signed below again
const A_DISCLOSED_SIGNED = sign(A_DISCLOSED.payload, K.issuer);
// forgeries by a real issuer key (what a compromised host, or a leaked key, could sign): every one must fail
// a pre-1.0 entry (no evidence in the ledger) re-attested as format 1 / path policy
const SPEND_LEGACY = ledger[0];
const A_LEGACY_UPGRADED = sign({ ...attestation('la_000000000000000b', { ...SPEND_LEGACY, rules: null, sim: null, envDigest: null }, { path: 'policy' }), policy: { file: null, env_digest: ENV_DIGEST, statement: null } }, K.issuer);
A_LEGACY_UPGRADED.payload.entry.format = 1; // (the field is signed below again)
const A_LEGACY_UPGRADED_SIGNED = sign(A_LEGACY_UPGRADED.payload, K.issuer);
const A_LEGACY_HONEST = sign({ ...attestation('la_000000000000000c', { ...SPEND_LEGACY, rules: null, sim: null, envDigest: null }, { path: 'unrecorded' }), policy: { file: null, env_digest: null, statement: null } }, K.issuer);
A_LEGACY_HONEST.payload.entry.format = 0; A_LEGACY_HONEST.payload.simulation = null;
const A_LEGACY_HONEST_SIGNED = sign(A_LEGACY_HONEST.payload, K.issuer);
// the team approval presented with another channel, and with a quorum of three invented voters
const A_CHANNEL = sign(attestation('la_000000000000000d', SPEND_TEAM, { path: 'approval', approval: { ...TEAM_DECISION.approval, channel: 'owner-cli' } }), K.issuer);
const A_VOTERS = sign(attestation('la_000000000000000e', SPEND_TEAM, { path: 'approval', approval: { ...TEAM_DECISION.approval, team: { quorum: ['default=3 via:key'], required: 3, approved: 3, votes: ['ceo', 'cfo', 'auditor'].map((a) => ({ approver: a, fingerprint: K.stranger.fp, via: 'key', decision: 'approve' })) } } }), K.issuer);
// the team approval presented as a plain owner approval (the votes hidden), and the tool / kind changed
const A_NO_TEAM = sign(attestation('la_000000000000000f', { ...SPEND_TEAM, tool: 'x402', chain: 'ethereum' }, { path: 'approval', approval: { id: APPROVAL, channel: 'telegram', decided_at: TEAM_DECISION.approval.decided_at } }), K.issuer);
// an oversized agent id
const A_HUGE = sign({ ...attestation('la_0000000000000010', SPEND_POLICY, { path: 'policy' }), subject: { agent_id: 'x'.repeat(3000), mode: 'single-agent' } }, K.issuer);
// a statement signed by a stranger, expired at the entry's time, named as the statement in force
const S_STRANGER_SHORT = sign({ ...statementPayload('lv_0000000000000bad', T - 3 * DAY), expires_at: iso(T - 2 * DAY), issuer: issuerBlock(K.stranger, 'owner'), ledger: { seq: 1, head: ledger[0].hash } }, K.stranger);
const S_TAMPERED = JSON.parse(JSON.stringify(STATEMENT)); S_TAMPERED.payload.limits.daily_usd = 10000;
const S_STRANGER = sign({ ...statementPayload('lv_fedcba9876543210', T - DAY), issuer: issuerBlock(K.stranger, 'owner'), ledger: { seq: 1, head: ledger[0].hash } }, K.stranger);
const S_V0 = sign({ ...statementPayload('lv_00000000000000v0'.replace('v0', '00'), T - DAY, 0), ledger: { seq: 1, head: ledger[0].hash } }, K.owner);
const KEYS_BAD_OWNER = sign({ ...keysPayload, owner: { alg: 'Ed25519', public_key: K.stranger.pub, fingerprint: K.stranger.fp }, keys: [keyRow(K.stranger, 'owner', T - DAY), ...keysPayload.keys.slice(1)] }, K.stranger);

const vectors = [
  { name: 'keys: the owner key document verifies against the pinned owner fingerprint', document: KEYS, options: { key: K.owner.fp }, expect: { verdict: 'valid', checks: { format: 'pass', signature: 'pass', issuer: 'pass', consistency: 'pass' } } },
  { name: 'keys: without a pin the document is never a clean pass', document: KEYS, options: {}, expect: { verdict: 'valid-with-warnings', checks: { issuer: 'warn' } } },
  { name: 'keys: a key document signed by another key is not the expected owner\'s', document: KEYS_BAD_OWNER, options: { key: K.owner.fp }, expect: { verdict: 'invalid', checks: { signature: 'pass', issuer: 'fail' } } },
  { name: 'statement v1: valid against the pinned owner key and the key document', document: STATEMENT, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'valid', checks: { format: 'pass', signature: 'pass', keys: 'pass', issuer: 'pass', time: 'pass', consistency: 'pass', ledger: 'skip' } } },
  { name: 'statement v1: with the ledger export, the head and the verified_issued record check out', document: STATEMENT, options: { key: K.owner.fp, ledger: 'LEDGER' }, expect: { verdict: 'valid', checks: { ledger: 'pass' } } },
  { name: 'statement v0 (0.9 preview format) still verifies', document: S_V0, options: { key: K.owner.fp }, expect: { verdict: 'valid', checks: { format: 'pass', signature: 'pass', issuer: 'pass' } } },
  { name: 'statement: a changed limit breaks the signature; values are claimed, not verified', document: S_TAMPERED, options: { key: K.owner.fp }, expect: { verdict: 'invalid', checks: { signature: 'fail', issuer: 'fail' }, summary: null } },
  { name: 'statement: signed by a stranger with the owner pinned', document: S_STRANGER, options: { key: K.owner.fp }, expect: { verdict: 'invalid', checks: { signature: 'pass', issuer: 'fail' } } },
  { name: 'statement: signed by a stranger, key document given: the key is not listed', document: S_STRANGER, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'invalid', checks: { keys: 'pass', issuer: 'fail' } } },
  { name: 'attestation: team-approved spend, valid against the key document', document: A_TEAM, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'valid', checks: { format: 'pass', signature: 'pass', keys: 'pass', issuer: 'pass', time: 'pass', consistency: 'pass', ledger: 'skip', statement: 'skip' } } },
  { name: 'attestation: with the ledger export and the statement in force, everything agrees', document: A_TEAM, options: { key: K.owner.fp, keys: 'KEYS', ledger: 'LEDGER', statement: 'STATEMENT' }, expect: { verdict: 'valid', checks: { ledger: 'pass', statement: 'pass' } } },
  { name: 'attestation: policy path (no human involved), valid', document: A_POLICY, options: { key: K.owner.fp, keys: 'KEYS', ledger: 'LEDGER' }, expect: { verdict: 'valid', checks: { consistency: 'pass', ledger: 'pass' } } },
  { name: 'attestation: without a key document, the issuer key itself must be pinned', document: A_POLICY, options: { key: K.issuer.fp }, expect: { verdict: 'valid', checks: { keys: 'skip', issuer: 'pass' } } },
  { name: 'attestation: without a key document and the owner key pinned, the issuer key does not match', document: A_POLICY, options: { key: K.owner.fp }, expect: { verdict: 'invalid', checks: { issuer: 'fail' } } },
  { name: 'attestation: no pin and no key document is never a clean pass', document: A_POLICY, options: {}, expect: { verdict: 'valid-with-warnings', checks: { issuer: 'warn' } } },
  { name: 'rotation: dated inside the rotated-out key\'s window, checked within 7 days of the rotation: valid (a key document cannot prove when it was really signed)', document: A_OLD_OK, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'valid', checks: { issuer: 'pass', time: 'pass' } } },
  { name: 'rotation: the same document checked more than 7 days after the rotation is only a warning (a leaked key could have backdated it)', document: A_OLD_OK, options: { key: K.owner.fp, keys: 'KEYS', now: iso(T + 8 * DAY) }, expect: { verdict: 'valid-with-warnings', checks: { issuer: 'warn', time: 'pass' } } },
  { name: 'rotation: dated after the rotation is refused', document: A_OLD_LATE, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'invalid', checks: { signature: 'pass', issuer: 'fail' } } },
  { name: 'keys without a pin: the issuer is listed but the document is unpinned, so the issuer step warns', document: A_POLICY, options: { keys: 'KEYS' }, expect: { verdict: 'valid-with-warnings', checks: { keys: 'warn', issuer: 'warn' } } },
  { name: 'forgery: a pre-1.0 entry re-attested as format 1 / path policy fails the export check (the entry carries no evidence)', document: A_LEGACY_UPGRADED_SIGNED, options: { key: K.owner.fp, keys: 'KEYS', ledger: 'LEDGER' }, expect: { verdict: 'invalid', checks: { signature: 'pass', ledger: 'fail' } } },
  { name: 'the honest attestation of that pre-1.0 entry (format 0, unrecorded) passes the export check', document: A_LEGACY_HONEST_SIGNED, options: { key: K.owner.fp, keys: 'KEYS', ledger: 'LEDGER' }, expect: { verdict: 'valid', checks: { ledger: 'pass' } } },
  { name: 'forgery: the approval channel changed fails against the approval_decided record', document: A_CHANNEL, options: { key: K.owner.fp, keys: 'KEYS', ledger: 'LEDGER' }, expect: { verdict: 'invalid', checks: { ledger: 'fail' } } },
  { name: 'forgery: invented voters and quorum fail against the approval_quorum and approval_vote records', document: A_VOTERS, options: { key: K.owner.fp, keys: 'KEYS', ledger: 'LEDGER' }, expect: { verdict: 'invalid', checks: { consistency: 'pass', ledger: 'fail' } } },
  { name: 'forgery: team votes hidden and tool / chain changed fail against the export', document: A_NO_TEAM, options: { key: K.owner.fp, keys: 'KEYS', ledger: 'LEDGER' }, expect: { verdict: 'invalid', checks: { ledger: 'fail' } } },
  { name: 'bounds: a 3000-character agent id is malformed', document: A_HUGE, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'invalid', checks: { format: 'fail' } } },
  { name: 'statement check: a stranger-signed statement that had expired at the entry fails, whatever the attestation names', document: sign({ ...A_POLICY.payload, id: 'la_0000000000000011', policy: { ...A_POLICY.payload.policy, statement: { id: S_STRANGER_SHORT.payload.id, hash: sha(Buffer.from(C.signingBytes(S_STRANGER_SHORT.payload))), seq: 2 } } }, K.issuer), options: { key: K.owner.fp, keys: 'KEYS', statement: 'S_STRANGER_SHORT' }, expect: { verdict: 'invalid', checks: { statement: 'fail' } } },
  { name: 'revocation: a revoked key\'s attestation is refused even if signed while the key was valid', document: A_REVOKED, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'invalid', checks: { signature: 'pass', issuer: 'fail' } } },
  { name: 'attestation: a key the key document does not list', document: A_STRANGER, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'invalid', checks: { issuer: 'fail' } } },
  { name: 'attestation: expired', document: A_EXPIRED, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'invalid', checks: { time: 'fail' } } },
  { name: 'attestation: a changed amount breaks the signature; no summary', document: A_TAMPERED, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'invalid', checks: { signature: 'fail', issuer: 'fail' }, summary: null } },
  { name: 'attestation: a team quorum that is not met is inconsistent', document: A_QUORUM, options: { key: K.owner.fp, keys: 'KEYS' }, expect: { verdict: 'invalid', checks: { consistency: 'fail' } } },
  { name: 'attestation: the ledger export shows another hash for the entry', document: A_WRONG_ENTRY, options: { key: K.owner.fp, keys: 'KEYS', ledger: 'LEDGER' }, expect: { verdict: 'invalid', checks: { ledger: 'fail' } } },
  { name: 'attestation: a disclosed counterparty is checked against the export', document: A_DISCLOSED_SIGNED, options: { key: K.owner.fp, keys: 'KEYS', ledger: 'LEDGER' }, expect: { verdict: 'valid', checks: { ledger: 'pass' } } },
];

const file = {
  spec: 'docs/specs/leeway-verified-v1.md', generated_by: 'server/scripts/verified-vectors.mjs', now: NOW,
  note: 'Throwaway keys from fixed seeds (PKCS#8 = 302e020100300506032b657004220420 + seed). Verify every vector with its options at the file\'s `now` (or the vector\'s own options.now); `keys`, `ledger` and `statement` options name a fixture below. signing_bytes_sha256 is SHA-256 over the exact bytes signed (context line + canonical JSON of the payload). Nothing here is certified by anyone.',
  keys: Object.fromEntries(Object.entries(K).map(([n, k]) => [n, { seed: k.seed, public_key: k.pub, fingerprint: k.fp }])),
  fixtures: { KEYS, STATEMENT, S_STRANGER_SHORT, LEDGER: LEDGER_EXPORT, policy_digest_input: envInput, policy_digest: ENV_DIGEST },
  vectors: vectors.map((v) => ({ ...v, signing_bytes_sha256: sha(Buffer.from(C.signingBytes(v.document.payload))) })),
};
const text = JSON.stringify(file, null, 2) + '\n';

// re-verify every vector with the reference verifier
let bad = 0;
const fixture = (ref) => (ref ? file.fixtures[ref] : undefined);
for (const v of file.vectors) {
  const r = await C.verifyDocument(v.document, { now: v.options.now ? Date.parse(v.options.now) : T, pinnedKey: v.options.key, keys: fixture(v.options.keys), ledger: fixture(v.options.ledger), statement: fixture(v.options.statement), verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex });
  const wrong = [];
  if (r.verdict !== v.expect.verdict) wrong.push(`verdict ${r.verdict} (expected ${v.expect.verdict})`);
  for (const [id, st] of Object.entries(v.expect.checks)) { const c = r.checks.find((x) => x.id === id); if (c?.status !== st) wrong.push(`${id}: ${c?.status ?? 'missing'} (expected ${st})${c ? `: ${c.detail}` : ''}`); }
  if ('summary' in v.expect && v.expect.summary === null && r.summary !== null) wrong.push('a summary was computed for an unsigned document');
  if (wrong.length) { bad++; console.error(`✕ ${v.name}\n    ${wrong.join('\n    ')}`); } else console.log(`✓ ${v.name}`);
}
if (bad) { console.error(`${bad} vector(s) do not verify as expected`); process.exit(1); }
if (process.argv.includes('--check')) {
  // CRLF from an autocrlf checkout is not a difference (the .gitattributes rule keeps the file LF; this keeps the check honest either way)
  const have = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : '';
  if (have !== text) { console.error(`${path.relative(root, OUT)} is out of date: run node server/scripts/verified-vectors.mjs`); process.exit(1); }
  console.log(`${path.relative(root, OUT)} is up to date (${file.vectors.length} vectors)`);
} else {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text);
  console.log(`wrote ${path.relative(root, OUT)} (${file.vectors.length} vectors)`);
}
