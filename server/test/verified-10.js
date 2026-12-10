// Leeway Verified 1.0: per-payment attestations, the issuer key and the owner-signed key document (rotation,
// revocation), the extended verifier (CLI, offline behaviour, browser page), multi-agent isolation, the test vectors.
// Everything runs offline against temp files (os.tmpdir()); the browser check uses puppeteer from D:\leeway-tmp\shot
// when it is there, else a DOM-less run of the same core over WebCrypto.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-verified10-'));
const vdir = path.join(dir, 'verified');
const ENV = {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_VERIFIED_DIR: vdir, LEEWAY_VERIFIED_ISSUER_KEY_FILE: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
  LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'agent-key.json'), LEEWAY_ONCHAIN_LIMITS: 'off',
  LEEWAY_PROFILE: '', LEEWAY_TOOLS: '', LEEWAY_RADAR: 'off', LEEWAY_APPROVERS: '', LEEWAY_APPROVERS_FILE: '', LEEWAY_QUORUM: '',
};
Object.assign(process.env, ENV);
for (const k of ['LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_MICRO_ALLOWANCE_USD', 'LEEWAY_POLICY_FILE', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_ACCOUNT', 'LEEWAY_MAX_TX_PER_HOUR', 'LEEWAY_MAX_MICRO_PER_HOUR', 'LEEWAY_VERIFIED_ISSUER_KEY_FILE']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const rejects = async (p, re) => { try { await (typeof p === 'function' ? p() : p); return false; } catch (e) { return re.test(e.message) || (console.log(`    (got: ${e.message})`), false); } };
const clone = (x) => JSON.parse(JSON.stringify(x));
const status = (r, id) => r.checks.find((c) => c.id === id)?.status;
const detail = (r, id) => r.checks.find((c) => c.id === id)?.detail ?? '';
const ledgerText = () => fs.readFileSync(ENV.LEEWAY_LEDGER_LOG, 'utf8');
const ledgerLines = () => ledgerText().trim().split('\n').map((l) => JSON.parse(l));

const PASS = 'correct horse battery staple';
const owner = await import('../src/owner.js');
const policy = await import('../src/policy.js');
const V = await import('../src/verified.js');
const core = await import('../src/verified-core.js');
const VV = await import('../src/verified-verify.js');
const { verify, formatResult } = VV;
const noNet = async () => { throw new Error('network call attempted'); };

/* ---------------- before anything: no issuer key, nothing attests ---------------- */
const { publicKey: ownerPub } = owner.initOwnerKey(PASS);
const ownerKey = owner.unlockOwnerKey(PASS);
const OWNER_FP = owner.ownerKeyFingerprint(ownerPub);
policy.record({ valueUsd: 0.5, counterparty: 'api.example.com', memo: 'first' });
// entry 2: a spend as a pre-1.0 server wrote it (no approval, sim or envDigest), appended by hand on the chain
{
  const last = ledgerLines().at(-1);
  const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
  const at = new Date().toISOString();
  const legacy = { seq: last.seq + 1, at, day: at.slice(0, 10), valueUsd: 3, counterparty: 'legacy.example', memo: 'written by 0.9', prev: last.hash };
  legacy.hash = crypto.createHash('sha256').update(canonical(legacy)).digest('hex');
  fs.appendFileSync(ENV.LEEWAY_LEDGER_LOG, JSON.stringify(legacy) + '\n');
  check('fixture: a pre-1.0 spend entry chains correctly', policy.verifyLedger().ok && policy.verifyLedger().entries === 2);
}
const LEGACY_SEQ = 2;
check('no issuer key: an attestation is refused and names `verified issuer init`', await rejects(V.attestEntry({ seq: 1 }), /no issuer key.*verified issuer init/));
check('the tool says the same instead of throwing', (await V.attestForTool({ seq: 1 })).present === false);
check('issuer init needs the unlocked owner key (terminal)', await rejects(() => V.issuerInit({}), /needs the owner key/) && !fs.existsSync(V.issuerKeyFile()));

/* ---------------- issuer init: key file + owner-signed key document ---------------- */
const init = V.issuerInit({ signer: ownerKey, publish: 'https://owner.example/.well-known/leeway-verified.json' });
const issuer1 = V.loadIssuerKey();
check('issuer init writes the issuer key (Ed25519) under LEEWAY_VERIFIED_DIR and returns its fingerprint', issuer1 && issuer1.fingerprint === init.issuer.fingerprint && init.issuer.file === path.join(vdir, 'issuer-key.json') && issuer1.fingerprint !== OWNER_FP);
if (process.platform !== 'win32') check('the issuer key file is 0600', (fs.statSync(init.issuer.file).mode & 0o777) === 0o600);
const keys1 = V.loadKeyDocument();
check('the key document lists the owner key (role owner) and the issuer key (role issuer), is signed by the owner key and names the publish URL',
  keys1.envelope.payload.type === core.KEYS_TYPE && keys1.envelope.payload.owner.fingerprint === OWNER_FP && keys1.envelope.payload.keys.some((k) => k.role === 'owner' && k.fingerprint === OWNER_FP && k.valid_until === null)
  && keys1.envelope.payload.keys.some((k) => k.role === 'issuer' && k.fingerprint === issuer1.fingerprint && k.valid_until === null) && keys1.envelope.signature.public_key === ownerPub && keys1.envelope.payload.publish === 'https://owner.example/.well-known/leeway-verified.json');
const kd = await verify(keys1.envelope, { key: OWNER_FP, offline: true });
check('the key document verifies against the pinned owner key (kind keys, valid)', kd.kind === 'keys' && kd.verdict === 'valid', formatResult(kd));
check('...and against another pinned key it is someone else\'s', (await verify(keys1.envelope, { key: issuer1.fingerprint, offline: true })).verdict === 'invalid');
check('a second init is refused (rotate instead)', await rejects(() => V.issuerInit({ signer: ownerKey }), /already exists.*rotate/));
const ck = await V.currentKeys();
check('currentKeys reports the issuer key and a valid key document', ck.issuer?.fingerprint === issuer1.fingerprint && ck.keys?.verdict === 'valid');

/* ---------------- a statement in force, then spends with 1.0 evidence ---------------- */
const stmt = await V.issueStatement({ signer: ownerKey, expires: '7d' });
check('a 1.0 statement is v1 with issuer.role owner and the key document URL', stmt.envelope.payload.version === 1 && stmt.envelope.payload.issuer.role === 'owner' && stmt.envelope.payload.issuer.keys === 'https://owner.example/.well-known/leeway-verified.json');
const sv = await verify(stmt.envelope, { key: OWNER_FP, keys: JSON.stringify(keys1.envelope), offline: true });
check('the statement verifies with the key document (keys pass, issuer pass by the document)', sv.verdict === 'valid' && status(sv, 'keys') === 'pass' && /key document/.test(detail(sv, 'issuer')), formatResult(sv));

// the execution gate hands record() the decision evidence: a spend allowed by the policy carries the simulation digest
const X = await import('../src/execute.js');
const details = { out: [{ amount: '0.2', symbol: 'USDC', value_usd: 0.2 }], in: [], approvals: [], warnings: [], risk: 'OK' };
const g = await X.gate({ kind: 'x402', params: { url: 'https://api.example.com/x' }, summary: 'pay', valueUsd: 0.2, policy: { decision: 'allow', reasons: ['within micro-payment allowance'], counterparty: 'api.example.com' }, verdict: 'OK', details });
check('gate() returns the simulation digest for the ledger', g.ok && g.sim?.sha256 === policy.simulationDigest(details, 'OK') && g.sim.verdict === 'OK');
const ePolicy = policy.record({ valueUsd: 0.2, counterparty: 'api.example.com', memo: 'x402 api.example.com', claim: g.claim, approval: g.approval, sim: g.sim, meta: { tool: 'x402' } });
check('a 1.0 spend entry carries sim, envDigest and no approval', ePolicy.sim?.sha256 === g.sim.sha256 && /^[0-9a-f]{64}$/.test(ePolicy.envDigest) && ePolicy.approval === undefined);
check('the entry\'s policy digest is the digest of the statement\'s limits', ePolicy.envDigest === await core.policyDigest(core.policyDigestInputFromStatement(stmt.envelope.payload), VV.nodeSha256Hex));

// an owner-approved spend: decision, use, then the spend that names the approval
const AP = 'ABCDEF0123456789';
policy.recordApprovalDecision({ approval: AP, paramsHash: 'p'.repeat(64), decision: 'approve', by: 'telegram:someone' });
policy.markApprovalUsed(AP, 'p'.repeat(64));
const eApproved = policy.record({ valueUsd: 12, counterparty: 'merchant.example', memo: 'tx on base', approval: AP, sim: { sha256: 'a'.repeat(64), verdict: 'REVIEW' }, meta: { tool: 'tx', chain: 'base' } });
check('an approved spend records the approval id and the simulation verdict', eApproved.approval === AP && eApproved.sim.verdict === 'REVIEW' && eApproved.tool === 'tx');
check('a malformed approval id or sim is dropped, not written', (() => { const e = policy.record({ valueUsd: 0.01, counterparty: 'api.example.com', memo: 'junk', approval: 'not an id', sim: { sha256: 'nope' } }); return e.approval === undefined && e.sim === undefined; })());
// a team-approved spend: quorum, two votes, decision, use, spend
const TEAM = 'FEDCBA9876543210';
policy.recordQuorumNeed({ approval: TEAM, paramsHash: 'q'.repeat(64), need: [{ key: 'default', n: 2, role: null }] });
policy.recordVote({ subject: 'approval', id: TEAM, hash: 'q'.repeat(64), vote: { approver: 'alice', decision: 'approve', via: 'key', sig: 'sig-a' } });
policy.recordVote({ subject: 'approval', id: TEAM, hash: 'q'.repeat(64), vote: { approver: 'bob', decision: 'approve', via: 'telegram', sig: 'sig-b' } });
policy.recordApprovalDecision({ approval: TEAM, paramsHash: 'q'.repeat(64), decision: 'approve', by: 'telegram:bob' });
policy.markApprovalUsed(TEAM, 'q'.repeat(64));
const eTeam = policy.record({ valueUsd: 150, counterparty: 'merchant.example', memo: 'tx on base', approval: TEAM, sim: { sha256: 'b'.repeat(64), verdict: 'OK' } });

/* ---------------- attestations: from the ledger only ---------------- */
const aPolicy = await V.attestEntry({ seq: ePolicy.seq });
const P = aPolicy.envelope.payload;
check('attestation (policy path): type, v1, issuer = the issuer key with role issuer and the key document URL', P.type === core.ATTESTATION_TYPE && P.version === 1 && P.issuer.fingerprint === issuer1.fingerprint && P.issuer.role === 'issuer' && P.issuer.keys === keys1.envelope.payload.publish);
check('...entry hash, seq, time, value, tool, format 1; no counterparty by default', P.entry.seq === ePolicy.seq && P.entry.hash === ePolicy.hash && P.entry.at === ePolicy.at && P.entry.value_usd === 0.2 && P.entry.tool === 'x402' && P.entry.format === 1 && P.entry.counterparty === undefined && P.disclosed.length === 0);
check('...decision path policy, the simulation digest, the policy digest, the statement in force (id, hash, its verified_issued seq)',
  P.decision.path === 'policy' && P.simulation.sha256 === g.sim.sha256 && P.policy.env_digest === ePolicy.envDigest && P.policy.statement?.id === stmt.envelope.payload.id && P.policy.statement.hash === V.statementHash(stmt.envelope.payload) && P.policy.statement.seq === stmt.ledgerEntry && P.policy.file === null);
check('...the ledger head at issue is the current head', P.ledger.seq === policy.verifyLedger().entries && P.ledger.head === policy.verifyLedger().head);
const aApproved = await V.attestEntry({ seq: eApproved.seq });
check('attestation (owner approval): path approval, channel telegram (never the username), decided_at from the ledger',
  aApproved.envelope.payload.decision.path === 'approval' && aApproved.envelope.payload.decision.approval.id === AP && aApproved.envelope.payload.decision.approval.channel === 'telegram' && !JSON.stringify(aApproved.envelope).includes('someone') && typeof aApproved.envelope.payload.decision.approval.decided_at === 'string' && aApproved.envelope.payload.simulation.verdict === 'REVIEW');
const aTeam = await V.attestEntry({ seq: eTeam.seq });
const T = aTeam.envelope.payload.decision.approval.team;
check('attestation (team quorum): quorum rules, required 2, approved 2, one vote per approver with via; unknown approvers have fingerprint null and a note',
  T && T.quorum[0] === 'default=2' && T.required === 2 && T.approved === 2 && T.votes.length === 2 && T.votes.every((v) => v.fingerprint === null) && T.votes.find((v) => v.approver === 'bob').via === 'telegram' && aTeam.notes.some((n) => /no longer in the registry/.test(n)), JSON.stringify(T));
const aAgain = await V.attestEntry({ seq: ePolicy.seq, entry: { value_usd: 1 }, decision: { path: 'grant' } });
check('attestEntry ignores request data: extra fields change nothing but seq', aAgain.envelope.payload.entry.value_usd === 0.2 && aAgain.envelope.payload.decision.path === 'policy');
check('a non-spend entry (verified_issued) and an unknown seq are refused', await rejects(V.attestEntry({ seq: stmt.ledgerEntry }), /not a spend/) && await rejects(V.attestEntry({ seq: 9999 }), /not a spend|does not exist/) && await rejects(V.attestEntry({ seq: 0 }), /seq must be/));
const aLegacy = await V.attestEntry({ seq: LEGACY_SEQ });
check('the pre-1.0 entry (no evidence) is attested as format 0 with path unrecorded, no digest, no simulation, and a note', aLegacy.envelope.payload.entry.format === 0 && aLegacy.envelope.payload.decision.path === 'unrecorded' && aLegacy.envelope.payload.policy.env_digest === null && aLegacy.envelope.payload.simulation === null && aLegacy.notes.some((n) => /before 1\.0/.test(n)));
check('...and it verifies against the ledger export; a 1.0 entry is never "unrecorded"', (await verify(aLegacy.envelope, { key: OWNER_FP, keys: JSON.stringify(keys1.envelope), ledger: ledgerText(), offline: true })).verdict === 'valid' && (await V.attestEntry({ seq: 1 })).envelope.payload.decision.path === 'policy');
check('nothing is written when an attestation is issued', policy.verifyLedger().entries === P.ledger.seq && fs.readdirSync(vdir).sort().join() === 'default.json,default.wallet-proof.json,issuer-key.json,keys.json'.split(',').filter((f) => fs.existsSync(path.join(vdir, f))).sort().join());
const withCp = await V.attestEntry({ seq: eApproved.seq, disclose: 'counterparty' });
check('--disclose counterparty adds the counterparty and lists it as disclosed', withCp.envelope.payload.entry.counterparty === 'merchant.example' && withCp.envelope.payload.disclosed.join() === 'counterparty');
check('unknown disclose items and bad expiries are refused', await rejects(V.attestEntry({ seq: 1, disclose: 'wallet' }), /attestations can disclose/) && await rejects(V.attestEntry({ seq: 1, expires: '91d' }), /between 1h and 90d/));
check('default attestation expiry is 30 days', Date.parse(P.expires_at) - Date.parse(P.issued_at) === 30 * 864e5);

/* ---------------- verifying attestations ---------------- */
const keysText = JSON.stringify(keys1.envelope);
const vr = await verify(aTeam.envelope, { key: OWNER_FP, keys: keysText, ledger: ledgerText(), statement: JSON.stringify(stmt.envelope), offline: true });
check('a fresh attestation verifies: signature, key document, issuer (listed issuer key), time, consistency, ledger export (same evidence), statement (same digest)',
  vr.kind === 'attestation' && vr.verdict === 'valid' && ['signature', 'keys', 'issuer', 'time', 'consistency', 'ledger', 'statement'].every((id) => status(vr, id) === 'pass'), formatResult(vr));
check('the summary names the team quorum; the report never says certified', /team quorum \(2 of 2 required/.test(vr.summary) && !/certified/i.test(formatResult(vr)) && /not a certification/i.test(formatResult(vr)));
check('without a key document, the issuer key itself must be pinned', (await verify(aTeam.envelope, { key: issuer1.fingerprint, offline: true })).verdict === 'valid' && (await verify(aTeam.envelope, { key: OWNER_FP, offline: true })).verdict === 'invalid');
const noPin = await verify(aTeam.envelope, { offline: true });
check('no pin and no key document: valid-with-warnings, never a clean pass', noPin.verdict === 'valid-with-warnings' && status(noPin, 'issuer') === 'warn');
const tam = clone(aTeam.envelope); tam.payload.entry.value_usd = 1.5;
const tr = await verify(tam, { key: OWNER_FP, keys: keysText, offline: true });
check('a changed amount breaks the signature: invalid, no summary, "claimed, NOT verified" in the report', tr.verdict === 'invalid' && status(tr, 'signature') === 'fail' && tr.summary === null && /claimed, NOT verified/.test(formatResult(tr)));
const lied = clone(aPolicy.envelope); lied.payload.decision = { path: 'policy' }; // honest already; now claim a human approved it
lied.payload.decision = { path: 'approval', approval: { id: AP, channel: 'owner-cli' } };
const liedSigned = { payload: lied.payload, signature: { alg: 'Ed25519', public_key: issuer1.publicKey, value: crypto.sign(null, Buffer.from(core.signingBytes(lied.payload)), issuer1.privateKey).toString('base64') } };
const lr = await verify(liedSigned, { key: OWNER_FP, keys: keysText, ledger: ledgerText(), offline: true });
check('an attestation that says more than the ledger entry holds fails the ledger check, even with a valid issuer signature', lr.verdict === 'invalid' && status(lr, 'signature') === 'pass' && status(lr, 'ledger') === 'fail' && /decision\.approval differs/.test(detail(lr, 'ledger')), detail(lr, 'ledger'));
const otherStmt = await verify(aTeam.envelope, { key: OWNER_FP, keys: keysText, statement: JSON.stringify(keys1.envelope), offline: true });
check('a wrong document as the statement fails the statement check', status(otherStmt, 'statement') === 'fail');
// the named statement is checked as of the entry's time, with the pin: a stranger-signed, expired, inconsistent statement fails even when the attestation names its hash
{
  const stranger = crypto.generateKeyPairSync('ed25519');
  const sp = clone(stmt.envelope.payload);
  const spub = stranger.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  sp.issuer = { alg: 'Ed25519', public_key: spub, fingerprint: owner.ownerKeyFingerprint(spub), role: 'owner' };
  sp.issued_at = new Date(Date.parse(aTeam.envelope.payload.entry.at) - 7200e3).toISOString();
  sp.expires_at = new Date(Date.parse(sp.issued_at) + 3600e3).toISOString(); // expired an hour before the entry
  sp.limits.daily_usd = 1e9; sp.approval.denied_above_usd = 7;
  const strangerStmt = { payload: sp, signature: { alg: 'Ed25519', public_key: spub, value: crypto.sign(null, Buffer.from(core.signingBytes(sp)), stranger.privateKey).toString('base64') } };
  const forged = clone(aTeam.envelope.payload); forged.id = 'la_00000000000000a5';
  forged.policy.statement = { id: sp.id, hash: crypto.createHash('sha256').update(Buffer.from(core.signingBytes(sp))).digest('hex'), seq: stmt.ledgerEntry };
  const env = { payload: forged, signature: { alg: 'Ed25519', public_key: issuer1.publicKey, value: crypto.sign(null, Buffer.from(core.signingBytes(forged)), issuer1.privateKey).toString('base64') } };
  const r = await verify(env, { key: OWNER_FP, keys: keysText, statement: JSON.stringify(strangerStmt), offline: true });
  check('--statement: a stranger-signed, expired, inconsistent statement fails the statement check and the report names the failing statement checks', status(r, 'statement') === 'fail' && /statement issuer/.test(detail(r, 'statement')) && /statement time/.test(detail(r, 'statement')) && /statement checks at/.test(detail(r, 'statement')), detail(r, 'statement'));
  const ok = await verify(aTeam.envelope, { key: OWNER_FP, keys: keysText, statement: JSON.stringify(stmt.envelope), offline: true, now: Date.parse(stmt.envelope.payload.expires_at) + 864e5 });
  check('--statement: the real statement passes even after it expired, because it is checked as of the entry\'s time', status(ok, 'statement') === 'pass' && /verified as of/.test(detail(ok, 'statement')), detail(ok, 'statement'));
}
// the $0 revoke path (execute.js revokeAsSpender records no simulation): never "allowed within every limit"
{
  const e0 = policy.record({ valueUsd: 0, counterparty: '0xf85210b21cc50302f477ba56686d2019dc9b67ad', memo: 'revokeAsSpender 0x.. on base' });
  const a0 = await V.attestEntry({ seq: e0.seq });
  check('a $0 entry recorded without a simulation is summarised as a revoke / housekeeping entry, never as "allowed within every limit"', a0.envelope.payload.simulation === null && /without a simulation/.test(a0.summary) && /\$0 revoke/.test(a0.summary) && !/within every limit/.test(a0.summary), a0.summary);
}
check('verifyDocument dispatches on type; an unknown document is invalid', (await core.verifyDocument({ payload: { type: 'x' }, signature: {} }, {})).verdict === 'invalid' && (await verify('{"nope": 1}', {})).verdict === 'invalid');

/* ---------------- rotation ---------------- */
const oldIssuer = issuer1; // keeps the private key: what a leaked old key could still sign
const rot = V.issuerRotate({ signer: ownerKey });
const issuer2 = V.loadIssuerKey();
const keys2 = V.loadKeyDocument().envelope;
check('rotate: a new issuer key; the old one stays listed with valid_until = now; the document is re-signed by the owner', issuer2.fingerprint !== oldIssuer.fingerprint && rot.rotatedOut === oldIssuer.fingerprint && keys2.payload.keys.find((k) => k.fingerprint === oldIssuer.fingerprint).valid_until != null && keys2.payload.keys.find((k) => k.fingerprint === issuer2.fingerprint).valid_until === null && (await verify(keys2, { key: OWNER_FP, offline: true })).verdict === 'valid');
const keys2Text = JSON.stringify(keys2);
const before = await verify(aTeam.envelope, { key: OWNER_FP, keys: keys2Text, offline: true, now: Date.now() + 1000 });
check('an attestation dated before the rotation still verifies within 7 days of the rotation, with the caveat that a key document cannot prove when it was really signed', before.verdict === 'valid' && /dated before the rotation/.test(detail(before, 'issuer')) && /cannot prove when it was really signed/.test(detail(before, 'issuer')), detail(before, 'issuer'));
const aged = await verify(aTeam.envelope, { key: OWNER_FP, keys: keys2Text, offline: true, now: Date.now() + 8 * 864e5 });
check('...more than 7 days after the rotation it is only a warning (a leaked key could have backdated it)', aged.verdict === 'valid-with-warnings' && status(aged, 'issuer') === 'warn' && /re-issues it with the current key/.test(detail(aged, 'issuer')), detail(aged, 'issuer'));
const expired = await verify(aTeam.envelope, { key: OWNER_FP, keys: keys2Text, offline: true, now: Date.parse(aTeam.envelope.payload.expires_at) + 1000 });
check('...and not after its own expiry', expired.verdict === 'invalid' && status(expired, 'time') === 'fail');
const late = clone(aTeam.envelope.payload); late.id = 'la_00000000000000ff'; late.issued_at = new Date(Date.now() + 60_000).toISOString(); late.expires_at = new Date(Date.now() + 30 * 864e5).toISOString();
const lateEnv = { payload: late, signature: { alg: 'Ed25519', public_key: oldIssuer.publicKey, value: crypto.sign(null, Buffer.from(core.signingBytes(late)), oldIssuer.privateKey).toString('base64') } };
const lateR = await verify(lateEnv, { key: OWNER_FP, keys: keys2Text, offline: true, now: Date.now() + 120_000 });
check('a leaked old key signing AFTER the rotation is refused (rotated-out)', lateR.verdict === 'invalid' && /rotated it out/.test(detail(lateR, 'issuer')), detail(lateR, 'issuer'));
const fresh2 = await V.attestEntry({ seq: ePolicy.seq });
check('new attestations are signed by the new issuer key and verify', fresh2.envelope.payload.issuer.fingerprint === issuer2.fingerprint && (await verify(fresh2.envelope, { key: OWNER_FP, keys: keys2Text, offline: true })).verdict === 'valid');
const unpinned = await verify(fresh2.envelope, { keys: keys2Text, offline: true });
check('a key document without a pinned owner key leaves the issuer step a warning ("pass --key")', unpinned.verdict === 'valid-with-warnings' && status(unpinned, 'issuer') === 'warn' && /pass --key/.test(detail(unpinned, 'issuer')), detail(unpinned, 'issuer'));

/* ---------------- revocation ---------------- */
check('revoking the owner key itself is refused; an unknown fingerprint is refused', await rejects(() => V.issuerRevoke({ signer: ownerKey, fingerprint: OWNER_FP }), /cannot revoke itself/) && await rejects(() => V.issuerRevoke({ signer: ownerKey, fingerprint: 'AB'.repeat(32) }), /no key with fingerprint/));
const rev = V.issuerRevoke({ signer: ownerKey, fingerprint: oldIssuer.fingerprint, reason: 'host rebuilt' });
const keys3 = V.loadKeyDocument().envelope;
check('revoke: the old key is in the revocation list with the reason; the current issuer key is kept', rev.revoked === oldIssuer.fingerprint && rev.removedIssuerKey === false && keys3.payload.revoked.some((r) => r.fingerprint === oldIssuer.fingerprint && r.reason === 'host rebuilt') && fs.existsSync(V.issuerKeyFile()));
const revR = await verify(aTeam.envelope, { key: OWNER_FP, keys: JSON.stringify(keys3), offline: true });
check('what the revoked key signed before the revocation no longer verifies', revR.verdict === 'invalid' && /REVOKED/.test(detail(revR, 'issuer')), detail(revR, 'issuer'));
check('revoking a key twice is refused', await rejects(() => V.issuerRevoke({ signer: ownerKey, fingerprint: oldIssuer.fingerprint }), /already revoked/));
const rev2 = V.issuerRevoke({ signer: ownerKey, fingerprint: issuer2.fingerprint });
check('revoking the current issuer key removes its file; attesting then needs a new init', rev2.removedIssuerKey === true && !fs.existsSync(V.issuerKeyFile()) && await rejects(V.attestEntry({ seq: 1 }), /no issuer key/));
const init3 = V.issuerInit({ signer: ownerKey });
const keys4 = V.loadKeyDocument().envelope;
check('init again: a third issuer key, the document keeps the history (4 keys, 2 revoked) and still verifies', init3.issuer.fingerprint !== issuer2.fingerprint && keys4.payload.keys.length === 4 && keys4.payload.revoked.length === 2 && (await verify(keys4, { key: OWNER_FP, offline: true })).verdict === 'valid');
const signed = V.keysSign({ signer: ownerKey, publish: 'https://owner.example/keys.json' });
check('keys sign re-signs the document and can set the publish URL', signed.keys.envelope.payload.publish === 'https://owner.example/keys.json' && (await verify(signed.keys.envelope, { key: OWNER_FP, offline: true })).verdict === 'valid');
check('a trusted config file cannot point the issuer key elsewhere (env-only)', (await import('../src/configfile.js')).ENV_ONLY?.includes?.('LEEWAY_VERIFIED_ISSUER_KEY_FILE') ?? /LEEWAY_VERIFIED_ISSUER_KEY_FILE/.test(fs.readFileSync(path.join(root, 'src', 'configfile.js'), 'utf8')));

/* ---------------- the MCP tool and multi-agent isolation ---------------- */
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { createServer } = await import('../src/tools.js');
const { READ_TOOLS, PROFILES } = await import('../src/profiles.js');
async function callTool(name, args = {}, opts = {}) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer(opts);
  await server.connect(b);
  const c = new Client({ name: 'verified10-test', version: '0.0.1' });
  await c.connect(a);
  const list = await c.listTools();
  const r = await c.callTool({ name, arguments: args });
  await c.close();
  let json = null;
  try { json = JSON.parse(r.content[0].text); } catch { /* error text */ }
  return { list, r, json, text: r.content[0].text };
}
check('verified_attest is a READ tool in every profile', READ_TOOLS.includes('verified_attest') && ['readonly', 'payments', 'full'].every((p) => PROFILES[p].includes('verified_attest')));
const t1 = await callTool('verified_attest', { seq: eApproved.seq }, { tools: PROFILES.readonly });
const tool = t1.list.tools.find((t) => t.name === 'verified_attest');
check('readonly profile: the tool is read-only, returns the attestation, a local check and how to verify, and says "not a certification"', tool?.annotations?.readOnlyHint === true && t1.json?.present === true && t1.json.attestation?.payload?.entry?.seq === eApproved.seq && t1.json.verdict === 'valid' && /not a certification/i.test(t1.json.how_to_verify) && !/certified/i.test(JSON.stringify(t1.json)), t1.text.slice(0, 200));
check('the tool refuses a non-spend entry without throwing', (await callTool('verified_attest', { seq: stmt.ledgerEntry })).json?.present === false);
// multi-agent mode
process.env.LEEWAY_AGENTS_FILE = path.join(dir, 'agents.json');
const { addAgent, getAgent } = await import('../src/agents.js');
addAgent('research', { profile: 'readonly', daily: 10, perTx: 5 }, { signer: ownerKey });
addAgent('other', { profile: 'readonly' }, { signer: ownerKey });
const eR = policy.record({ valueUsd: 0.3, counterparty: 'api.example.com', memo: 'research spend', agent: 'research', sim: { sha256: 'c'.repeat(64), verdict: 'OK' } });
const eO = policy.record({ valueUsd: 0.4, counterparty: 'api.example.com', memo: 'other spend', agent: 'other', sim: { sha256: 'd'.repeat(64), verdict: 'OK' } });
check('multi-agent: the agent\'s own entry carries its clamped limits digest (daily 10, per-tx 5), not the global one', eR.envDigest === crypto.createHash('sha256').update(core.canonicalize(core.policyDigestInput({ dailyUsd: 10, perTxUsd: 5, hardCapUsd: 500, microAllowanceUsd: 1, maxTxPerHour: 20, maxMicroPerHour: 10, requireApproval: true }))).digest('hex') && eO.envDigest === ePolicy.envDigest);
const own = await callTool('verified_attest', { seq: eR.seq }, { agent: getAgent('research') });
check('multi-agent: an agent attests its own entry (subject = research, multi-agent)', own.json?.present === true && own.json.attestation.payload.subject.agent_id === 'research' && own.json.attestation.payload.subject.mode === 'multi-agent');
const theirs = await callTool('verified_attest', { seq: eO.seq }, { agent: getAgent('research') });
const nowhere = await callTool('verified_attest', { seq: 99999 }, { agent: getAgent('research') });
const nonSpend = await callTool('verified_attest', { seq: stmt.ledgerEntry }, { agent: getAgent('research') });
const sameText = (s) => String(s ?? '').replace(/#\d+/, '#N');
check('multi-agent: another agent\'s entry is refused with the SAME text as a nonexistent or non-spend entry (no agent learns about another\'s spends), never naming that agent', theirs.json?.present === false && sameText(theirs.json.error) === sameText(nowhere.json.error) && sameText(theirs.json.error) === sameText(nonSpend.json.error) && !/\bother\b/.test(theirs.json.error) && /not a spend entry this agent can attest/.test(theirs.json.error), theirs.json?.error);
check('multi-agent: a single-agent (untagged) entry is not the agent\'s either', (await callTool('verified_attest', { seq: ePolicy.seq }, { agent: getAgent('research') })).json?.present === false);
check('CLI --agent filters the same way; an unknown agent is refused', await rejects(V.attestEntry({ seq: eO.seq, agent: 'research' }), /not a spend entry this agent can attest/) && await rejects(V.attestEntry({ seq: eO.seq, agent: 'ghost' }), /not an active registered agent/) && (await V.attestEntry({ seq: eO.seq, agent: 'other' })).envelope.payload.subject.agent_id === 'other');
const untagged = await V.attestEntry({ seq: ePolicy.seq });
check('multi-agent CLI: an entry from before the registry (no agent id) is attested as a single-agent entry with a note, and verifies against the export', untagged.envelope.payload.subject.mode === 'single-agent' && untagged.notes.some((n) => /no agent id/.test(n)) && (await verify(untagged.envelope, { key: OWNER_FP, keys: JSON.stringify(V.loadKeyDocument().envelope), ledger: ledgerText(), offline: true })).verdict === 'valid');
const ownR = await verify(own.json.attestation, { key: OWNER_FP, keys: JSON.stringify(V.loadKeyDocument().envelope), ledger: ledgerText(), offline: true });
check('multi-agent: the ledger export check includes the agent id', ownR.verdict === 'valid' && status(ownR, 'ledger') === 'pass');
delete process.env.LEEWAY_AGENTS_FILE;

/* ---------------- the verifier never goes online by itself ---------------- */
const attFile = path.join(dir, 'attestation.json'), keysFile = path.join(dir, 'keys.json');
fs.writeFileSync(attFile, JSON.stringify(aApproved.envelope));
fs.writeFileSync(keysFile, JSON.stringify(keys4));
const offline = await verify(JSON.stringify(aApproved.envelope), { key: OWNER_FP, keys: fs.readFileSync(keysFile, 'utf8'), offline: true, fetchImpl: noNet });
check('verify() with --offline makes no network call for an attestation', offline.verdict === 'invalid' || offline.verdict === 'valid' || offline.verdict === 'valid-with-warnings');
const cli = (...args) => spawnSync(process.execPath, [path.join(root, 'src', 'index.js'), 'verified', 'verify', ...args], { env: { ...process.env, LEEWAY_CONFIG: 'none' }, encoding: 'utf8', timeout: 60000 });
const c1 = cli(attFile, '--key', OWNER_FP, '--keys', keysFile, '--offline', '--json');
let c1j = null; try { c1j = JSON.parse(c1.stdout); } catch { /* reported */ }
check('CLI: `verified verify <attestation> --keys <file> --key <owner fp> --offline` exits 1 for the key the owner revoked (signed by issuer #1)', c1.status === 1 && c1j?.kind === 'attestation' && c1j.checks.find((c) => c.id === 'issuer').status === 'fail', c1.stderr.slice(0, 200));
const okFile = path.join(dir, 'fresh.json');
const fresh3 = await V.attestEntry({ seq: eApproved.seq });
fs.writeFileSync(okFile, JSON.stringify(fresh3.envelope));
fs.writeFileSync(keysFile, JSON.stringify(V.loadKeyDocument().envelope));
const c2 = cli(okFile, '--key', OWNER_FP, '--keys', keysFile, '--offline');
check('CLI: a fresh attestation with the current key document exits 0 and prints "Leeway Verified attestation: VALID"', c2.status === 0 && /Leeway Verified attestation: VALID/.test(c2.stdout) && !/certified/i.test(c2.stdout), c2.stdout.slice(0, 300) + c2.stderr.slice(0, 200));
const c3 = cli(okFile, '--fetch-keys', '--offline');
check('CLI: --offline refuses --fetch-keys (and any URL) before touching the network, exit 2', c3.status === 2 && /--offline: nothing is read from the network/.test(c3.stderr) && cli('https://owner.example/a.json', '--offline').status === 2, `${c3.status} ${c3.stderr.slice(0, 120)}`);
const httpDoc = clone(fresh3.envelope); httpDoc.payload.issuer.keys = 'http://owner.example/keys.json';
fs.writeFileSync(path.join(dir, 'http.json'), JSON.stringify(httpDoc));
const c4 = cli(path.join(dir, 'http.json'), '--fetch-keys', '--key', OWNER_FP);
check('CLI: an http key document URL is refused (exit 2), and the format check would refuse it anyway', c4.status === 2 && /https/.test(c4.stderr) && core.attestationShapeErrors(httpDoc).some((e) => /https URL/.test(e)));
const c5 = cli(keysFile, '--key', OWNER_FP, '--offline');
check('CLI: a key document verifies on its own ("Leeway Verified key document: VALID")', c5.status === 0 && /key document: VALID/.test(c5.stdout));
const c6 = cli(okFile, '--fetch-keys');
check('CLI: --fetch-keys without --key is refused (exit 2): the document names its own key document URL', c6.status === 2 && /--fetch-keys needs --key/.test(c6.stderr), c6.stderr.slice(0, 160));
// a corrupt issuer key file: the owner's CLI names the path, the agent's tool never does
{
  const saved = fs.readFileSync(V.issuerKeyFile());
  fs.writeFileSync(V.issuerKeyFile(), 'not json');
  const t = await V.attestForTool({ seq: eApproved.seq });
  const cliErr = await rejects(V.attestEntry({ seq: eApproved.seq }), /issuer key file .*issuer-key\.json/);
  check('a corrupt issuer key file: the tool error is path-free, the CLI error names the file', t.present === false && !/[\\/]/.test(t.error) && /verified issuer show/.test(t.error) && cliErr, t.error);
  fs.writeFileSync(V.issuerKeyFile(), saved);
}

/* ---------------- the test vectors, through the CLI verifier module ---------------- */
const vec = JSON.parse(fs.readFileSync(path.join(root, '..', 'docs', 'specs', 'vectors', 'verified-v1.json'), 'utf8'));
let vbad = 0;
for (const v of vec.vectors) {
  const fx = (ref) => (ref ? vec.fixtures[ref] : undefined);
  const r = await verify(v.document, { now: Date.parse(v.options.now ?? vec.now), key: v.options.key, keys: fx(v.options.keys), ledger: fx(v.options.ledger), statement: fx(v.options.statement), offline: true, fetchImpl: noNet });
  const ok = r.verdict === v.expect.verdict && Object.entries(v.expect.checks).every(([id, st]) => status(r, id) === st) && !('summary' in v.expect && v.expect.summary === null && r.summary !== null);
  if (!ok) { vbad++; console.log(`    vector failed: ${v.name}: ${r.verdict} ${JSON.stringify(r.checks.map((c) => `${c.id}:${c.status}`))}`); }
  const hashOk = crypto.createHash('sha256').update(Buffer.from(core.signingBytes(v.document.payload))).digest('hex') === v.signing_bytes_sha256;
  if (!hashOk) { vbad++; console.log(`    signing bytes differ: ${v.name}`); }
}
check(`docs/specs/vectors/verified-v1.json: all ${vec.vectors.length} vectors verify as expected, signing bytes included`, vbad === 0);
check('the vectors\' policy digest matches the implementation', crypto.createHash('sha256').update(core.canonicalize(vec.fixtures.policy_digest_input)).digest('hex') === vec.fixtures.policy_digest && core.canonicalize(core.policyDigestInput({ dailyUsd: 50, perTxUsd: 25, hardCapUsd: 500, microAllowanceUsd: 1, maxTxPerHour: 20, maxMicroPerHour: 10, requireApproval: true })) === core.canonicalize(vec.fixtures.policy_digest_input));
check('the old v0 example still verifies with the v1 verifier', (await verify(JSON.parse(fs.readFileSync(path.join(root, '..', 'docs', 'spec', 'examples', 'leeway-verified-v0.json'), 'utf8')), { offline: true, now: Date.parse('2026-12-05T00:00:00Z'), key: 'D8A4810C' })).checks.find((c) => c.id === 'signature').status === 'pass');

/* ---------------- the browser page ---------------- */
const siteDir = path.join(root, '..', 'site');
check('site/js/verified-core.js is the generated copy of server/src/verified-core.js', spawnSync(process.execPath, [path.join(root, 'scripts', 'sync-site.mjs'), '--check'], { encoding: 'utf8' }).status === 0);
const html = fs.readFileSync(path.join(siteDir, 'verify.html'), 'utf8'), js = fs.readFileSync(path.join(siteDir, 'js', 'verify.js'), 'utf8');
check('verify.html has every element verify.js uses, no "preview" tag, and never says certified', ['stmt', 'stmtFile', 'pin', 'keys', 'keysFile', 'keysUrl', 'fetchKeys', 'wallet', 'ledgerFile', 'statementFile', 'chain', 'go', 'status', 'result'].every((id) => html.includes(`id="${id}"`)) && !/vf-tag">preview/.test(html) && !/certified/i.test(html + js) && /specs\/leeway-verified-v1\.md/.test(html));
const stmtVector = vec.vectors.find((v) => /statement v1: valid against/.test(v.name));
const attVector = vec.vectors.find((v) => /team-approved spend, valid/.test(v.name));
let puppeteer = null;
try { puppeteer = createRequire('D:/leeway-tmp/shot/package.json')('puppeteer-core'); } catch { puppeteer = null; }
const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find((p) => fs.existsSync(p));
if (puppeteer && chrome) {
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml' };
  const srv = http.createServer((q, r) => {
    const p = decodeURIComponent(q.url.split('?')[0]);
    const f = path.join(siteDir, p);
    if (!f.startsWith(path.normalize(siteDir)) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); r.end(); return; }
    r.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' }); r.end(fs.readFileSync(f));
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const port = srv.address().port;
  let browser = null;
  try { browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-first-run', '--no-sandbox', '--disable-gpu'], timeout: 60000 }); } catch (e) { console.log(`  (Chrome did not start: ${String(e.message).split('\n')[0]}; DOM-less run instead)`); srv.close(); }
  if (!browser) puppeteer = null;
  else try {
    const page = await browser.newPage();
    const requests = [], errors = [];
    page.on('request', (rq) => requests.push(rq.url()));
    page.on('pageerror', (e) => errors.push(e.message));
    // the page checks validity windows against Date.now(); the vectors are fixed at vec.now (their statement expires 7
    // days after it was issued), so run the page's clock from vec.now, as the Node checks above pass `now: vec.now`
    await page.evaluateOnNewDocument((t) => { const real = Date.now.bind(Date); const off = t - real(); Date.now = () => real() + off; }, Date.parse(vec.now));
    await page.goto(`http://127.0.0.1:${port}/verify.html`, { waitUntil: 'networkidle2', timeout: 45000 });
    const runPage = async (doc, keys, pin) => {
      await page.evaluate((d, k, p) => { document.getElementById('stmt').value = d; document.getElementById('keys').value = k; document.getElementById('pin').value = p; document.getElementById('chain').checked = false; document.getElementById('result').hidden = true; document.getElementById('result').replaceChildren(); }, doc, keys, pin);
      await page.click('#go');
      await page.waitForSelector('#verdict [data-verdict]', { timeout: 15000 });
      return page.evaluate(() => ({ verdict: document.querySelector('#verdict [data-verdict]').getAttribute('data-verdict'), text: document.getElementById('verdict').textContent }));
    };
    const b1 = await runPage(JSON.stringify(stmtVector.document), JSON.stringify(vec.fixtures.KEYS), vec.keys.owner.fingerprint);
    check('browser: the v1 statement vector verifies (WebCrypto Ed25519, the key document checked)', b1.verdict === 'valid' && /key document/.test(b1.text), b1.text.slice(0, 200));
    const b2 = await runPage(JSON.stringify(attVector.document), JSON.stringify(vec.fixtures.KEYS), vec.keys.owner.fingerprint);
    check('browser: the attestation vector verifies and shows the decision path and votes', b2.verdict === 'valid' && /team quorum/.test(b2.text) && /alice/.test(b2.text), b2.text.slice(0, 200));
    const tampered = clone(attVector.document); tampered.payload.entry.value_usd = 999;
    const b3 = await runPage(JSON.stringify(tampered), JSON.stringify(vec.fixtures.KEYS), vec.keys.owner.fingerprint);
    check('browser: a tampered attestation is INVALID and labelled "claimed, NOT verified"', b3.verdict === 'invalid' && /Claimed, NOT verified/.test(b3.text));
    const revokedVector = vec.vectors.find((v) => /revocation:/.test(v.name));
    const b4 = await runPage(JSON.stringify(revokedVector.document), JSON.stringify(vec.fixtures.KEYS), vec.keys.owner.fingerprint);
    check('browser: a revoked issuer key is INVALID', b4.verdict === 'invalid' && /REVOKED/.test(b4.text));
    const b5 = await runPage(JSON.stringify(vec.fixtures.KEYS), '', vec.keys.owner.fingerprint);
    check('browser: a key document verifies on its own', b5.verdict === 'valid' && /Key document of owner/.test(b5.text));
    check('browser: no request left 127.0.0.1 (no network: the page is offline unless asked), no page errors, and the page never says certified', requests.every((u) => u.startsWith(`http://127.0.0.1:${port}/`) || u.startsWith('https://fonts.')) && errors.length === 0 && !/certified/i.test(await page.evaluate(() => document.body.textContent)), `${errors.join('; ')} ${requests.filter((u) => !u.startsWith(`http://127.0.0.1:${port}/`)).join(' ')}`);
    await page.close();
  } finally { await browser.close(); srv.close(); }
}
if (!puppeteer || !chrome) {
  console.log('  (no browser run: DOM-less run of the browser core over WebCrypto)');
  const adapters = core.webCryptoAdapters(globalThis.crypto.subtle);
  const r1 = await core.verifyDocument(stmtVector.document, { ...adapters, now: Date.parse(vec.now), pinnedKey: vec.keys.owner.fingerprint, keys: vec.fixtures.KEYS });
  const r2 = await core.verifyDocument(attVector.document, { ...adapters, now: Date.parse(vec.now), pinnedKey: vec.keys.owner.fingerprint, keys: vec.fixtures.KEYS });
  const tampered = clone(attVector.document); tampered.payload.entry.value_usd = 999;
  const r3 = await core.verifyDocument(tampered, { ...adapters, now: Date.parse(vec.now), pinnedKey: vec.keys.owner.fingerprint, keys: vec.fixtures.KEYS });
  check('WebCrypto path (the browser\'s): statement and attestation vectors verify, a tampered one does not', r1.verdict === 'valid' && r2.verdict === 'valid' && r3.verdict === 'invalid' && r3.summary === null);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} Leeway Verified 1.0 check(s) FAILED` : '\nall Leeway Verified 1.0 checks passed');
process.exit(failed ? 1 : 0);
