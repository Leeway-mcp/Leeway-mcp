// Team version 1.0 (docs/TEAM.md, TEAM_APPROVALS.md): the roster anchored in the ledger (team init), roster changes as
// requests of kind `roster` that need the current quorum (no single owner or approver widens the roster), a roster file
// that must hash to the ledger's roster (fail closed), the quorum in the roster with env rules tighten-only, votes signed
// on the approver's own machine and carried over HTTP (teamhttp.js: auth, replay, cross-request, removed approver),
// expiry and liveness (expired / decided / replayed votes refused and logged), and the team log with offline signature
// checks (teamlog.js). Offline: Telegram is stubbed, the team HTTP API runs on loopback.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-team10-'));
const log = path.join(dir, 'ledger.jsonl');
const approversFile = path.join(dir, 'approvers.json');
const approvalsFile = path.join(dir, 'approvals.json');
const ownerKeyFile = path.join(dir, 'owner-key.json');
const keypair = () => crypto.generateKeyPairSync('ed25519');
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const K = { alice: keypair(), bob: keypair(), carol: keypair(), dave: keypair(), mallory: keypair() };
const TG = { alice: '111', bob: '222', carol: '333', mallory: '999' };
// a 0.9 registry (owner-managed entries) that `team init` adopts
fs.writeFileSync(approversFile, JSON.stringify({ approvers: [
  { id: 'alice', name: 'Alice', publicKey: spki(K.alice), telegram: Number(TG.alice), roles: ['treasurer'] },
  { id: 'bob', name: 'Bob', publicKey: spki(K.bob), telegram: TG.bob, roles: ['treasurer'] },
  { id: 'carol', name: 'Carol', publicKey: spki(K.carol), telegram: Number(TG.carol) },
] }, null, 2), { mode: 0o600 });
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: approvalsFile, LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: ownerKeyFile, LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:team10-test-token', LEEWAY_TELEGRAM_CHAT_ID: '-100777', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENTS: JSON.stringify({ agents: [{ id: 'treasury', tokenHash: sha('t-token'), profile: 'full' }, { id: 'ops', tokenHash: sha('o-token'), profile: 'full' }] }), LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '',
  LEEWAY_APPROVERS_FILE: approversFile, LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '', LEEWAY_QUORUM_DENY_VETO: '',
  LEEWAY_POLICY_FILE: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TEAM_SERVER: '',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_INTENT_') || k.startsWith('LEEWAY_SESSION_MAX') || k.startsWith('LEEWAY_GRANT_MAX_HOURS') || k.startsWith('LEEWAY_SLACK') || k.startsWith('LEEWAY_DISCORD') || k.startsWith('LEEWAY_SMTP') || k.startsWith('LEEWAY_EMAIL') || k.startsWith('LEEWAY_DECISION')) delete process.env[k];
// offline: Telegram's API is stubbed (the notification "fails"), loopback requests (the team API) go through
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => (String(url).includes('api.telegram.org') ? Promise.resolve({ ok: true, json: async () => ({ ok: false }) }) : realFetch(url, opts));

const { configErrors } = await import('../src/config.js');
await import('../src/agents.js');
const O = await import('../src/owner.js');
const OWNER_PASS = 'owner-passphrase-10';
O.initOwnerKey(OWNER_PASS, ownerKeyFile); // pins the owner key: 0.9 entries are now unsigned, the roster will be owner-signed
{ // with an owner key an agent registry entry counts only when the owner signed it: sign the two agents with the key just made
  const k = O.unlockOwnerKey(OWNER_PASS, ownerKeyFile);
  process.env.LEEWAY_AGENTS = JSON.stringify({ agents: JSON.parse(process.env.LEEWAY_AGENTS).agents.map((e) => ({ ...e, proof: O.proofFor(k, { t: 'leeway-agent', v: 1, ...e }) })) });
}
const T = await import('../src/team.js');
const TL = await import('../src/teamlog.js');
const P = await import('../src/policy.js');
const A = await import('../src/approvals.js');
const H = await import('../src/teamhttp.js');
const { handleCallback } = await import('../src/telegram.js');
const { proposeIntent, getIntent } = await import('../src/intents.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message) || (console.log(`    (threw: ${e.message})`), false); } };
const rejects = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(e.message) || (console.log(`    (rejected: ${e.message})`), false); } };
const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const readItems = () => JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items;
const editItem = (id, fn) => { const d = JSON.parse(fs.readFileSync(approvalsFile, 'utf8')); fn(d.items.find((x) => x.id === id)); fs.writeFileSync(approvalsFile, JSON.stringify(d, null, 2)); };
const roster = () => JSON.parse(fs.readFileSync(approversFile, 'utf8'));
const refused = (id) => lines().filter((e) => e.kind === 'vote_refused' && (e.approval === id || e.target === id));
let n = 0;
const params = (extra = {}) => ({ kind: 'tx', chain: 'base-sepolia', to: '0x' + '1'.repeat(40), data: '0x', value: String(++n), ...extra });
const ask = (valueUsd, { agentId = 'ops', kind = 'tx', authority = false, p = params({ agent: agentId }) } = {}) => ({ p, a: A.createApproval({ kind, params: p, summary: `test $${valueUsd}`, valueUsd, reasons: ['test'], agentId, agentName: agentId, authority }) });
const as = (id) => ({ signer: K[id].privateKey, approver: id });
const press = (who, data, chat = '-100777') => handleCallback({ message: { chat: { id: chat }, message_id: 1 }, from: { id: Number(TG[who] ?? 555), username: who }, data });
const signed = (id) => ({ id, key: K[id].privateKey });

let server = null;
try {
  check('start-up: no configuration error (a 0.9 registry with an owner key: entries unsigned, not an error)', configErrors.length === 0, configErrors.join('; '));
  /* ---------- 1. team init: the first roster, owner-signed, anchored in the ledger ---------- */
  check('before init: the 0.9 entries are unsigned (owner key on), nobody is active, the roster is not anchored', T.listApprovers().every((a) => a.status === 'unsigned') && !T.rosterState().anchored);
  check('init: with an owner key, the first roster must be owner-signed', throws(() => T.initRoster({ quorum: 'default=2;over:100=2@treasurer' }), /must be signed with it/));
  const owner = O.unlockOwnerKey(OWNER_PASS, ownerKeyFile);
  check('init: a quorum the roster cannot meet is refused', throws(() => T.initRoster({ quorum: 'default=4', signer: owner }), /needs 4 approver/));
  const r1 = T.initRoster({ quorum: 'default=2;over:100=2@treasurer', signer: owner, by: 'cli' });
  check('init: roster v1 written with its hash and quorum, owner-signed, recorded in the ledger', r1.version === 1 && r1.signed && roster().version === 1 && roster().hash === r1.hash && roster().quorum === 'default=2;over:100=2@treasurer' && lines().some((e) => e.kind === 'roster_changed' && e.version === 1 && e.rosterHash === r1.hash && e.proof?.via === 'owner' && e.approvers.length === 3 && e.approvers.every((a) => a.publicKey)));
  check('init: the roster hash is the ledger entry\'s and matches the file', T.rosterHash({ version: 1, quorum: roster().quorum, approvers: roster().approvers }) === P.ledgerRoster().hash);
  check('after init: every approver is active (the roster as a whole is anchored, no per-entry owner proof needed)', T.listApprovers().every((a) => a.status === 'active') && T.rosterState().anchored && T.rosterState().version === 1);
  check('init twice is refused', throws(() => T.initRoster({ quorum: 'default=1', signer: owner }), /already recorded in the ledger/));
  check('the roster\'s quorum is in force (default=2 from the roster, no LEEWAY_QUORUM)', T.formatQuorum(T.quorumRules()) === 'default=2;over:100=2@treasurer' && T.needCount(T.requirementFor({ kind: 'tx', valueUsd: 10 })) === 2);
  check('0.9 owner commands refuse once the roster is anchored (no owner alone adds or removes an approver)', throws(() => T.addApprover('dave', { publicKey: spki(K.dave) }, { signer: owner }), /needs the team's quorum/) && throws(() => T.disableApprover('carol', { signer: owner }), /needs the team's quorum/) && roster().approvers.length === 3);

  /* ---------- 2. env rules only raise the roster's quorum ---------- */
  process.env.LEEWAY_QUORUM = 'default=1;authority=3';
  check('LEEWAY_QUORUM cannot lower the roster\'s default=2, but adds authority=3', T.formatQuorum(T.quorumRules()).includes('default=2') && T.quorumRules().some((r) => r.key === 'authority' && r.n === 3), T.formatQuorum(T.quorumRules()));
  process.env.LEEWAY_QUORUM = '';

  /* ---------- 3. a roster change needs the current quorum: one approver cannot expand the roster ---------- */
  const addDave = await H.proposeRoster({ op: 'add', id: 'dave', publicKey: spki(K.dave), name: 'Dave', roles: 'treasurer' }, { by: 'cli:alice' });
  check('propose add: a request of kind roster with the change, every rule in force by key, and a long expiry', addDave.kind === 'roster' && addDave.roster?.change?.op === 'add' && addDave.roster.prevRoster === r1.hash && addDave.quorum.required === 2 && addDave.quorum.rules.every((r) => r.via === 'key') && Date.parse(addDave.expires_at) - Date.now() > 20 * 3600e3, JSON.stringify(addDave.quorum.rules));
  check('propose add: recorded in the ledger as a quorum request, notified (Telegram stub failed: none)', P.ledgerQuorumNeed(addDave.id)?.need.every((r) => r.via === 'key') && Array.isArray(addDave.notified_via));
  check('a roster change cannot be approved without an approver identity (owner, admin endpoint, link)', throws(() => A.decide(addDave.id, 'approve', 'cli', { signer: owner }), /approve as a registered approver/) && throws(() => A.decide(addDave.id, 'approve', 'admin-http'), /approve as a registered approver/));
  const v1 = A.decide(addDave.id, 'approve', 'cli:alice', as('alice'));
  check('one approver alone leaves the roster change pending: the file and the ledger are unchanged', v1.status === 'pending' && roster().version === 1 && roster().approvers.length === 3 && !T.getApprover('dave') && P.ledgerRoster().version === 1, v1.quorum.progress);
  const tgRoster = press('bob', `ap:${addDave.id}:${A.callbackTag(addDave.id, 'ap')}`);
  check('a Telegram press never counts for a roster change (key-signed votes only)', /key-signed votes/.test(tgRoster) && A.getApproval(addDave.id).quorum.approved_by.join() === 'alice', tgRoster);
  check('a roster change is never usable as an approval by an agent', /roster change/.test(A.consume(addDave.id, addDave.roster, 'ops') ?? ''));
  const v2 = A.decide(addDave.id, 'approve', 'cli:bob', as('bob'));
  check('the second approver meets the quorum: the change is applied (roster v2 in the ledger, then the file)', v2.status === 'approved' && v2.roster?.version === 2 && roster().version === 2 && roster().approvers.some((a) => a.id === 'dave') && P.ledgerRoster().version === 2 && P.ledgerRoster().hash === roster().hash, v2.quorum?.progress);
  check('the roster_changed entry names the request, the voters and the change', lines().some((e) => e.kind === 'roster_changed' && e.version === 2 && e.approval === addDave.id && e.prevRoster === r1.hash && e.change?.op === 'add' && e.change.id === 'dave' && /alice/.test(e.by) && /bob/.test(e.by)));
  check('dave is active now and his vote counts', T.getApprover('dave')?.roles.includes('treasurer') && (() => { const r = ask(10); A.decide(r.a.id, 'approve', 'cli:dave', as('dave')); return A.decide(r.a.id, 'approve', 'cli:carol', as('carol')).status === 'approved'; })());
  check('the stored change must still hash to the request (an edited change is denied, not applied)', (() => {
    const q = A.createApproval({ kind: 'roster', params: T.proposeRosterChange({ op: 'quorum', quorum: 'default=3' }).params, summary: 'x', valueUsd: null, reasons: [], authority: true });
    editItem(q.id, (a) => { a.roster.change.quorum = 'default=1'; });
    A.decide(q.id, 'approve', 'cli:alice', as('alice'));
    return throws(() => A.decide(q.id, 'approve', 'cli:bob', as('bob')), /edited after it was proposed/) && A.getApproval(q.id).status === 'denied' && roster().version === 2;
  })());

  /* ---------- 4. stale changes, quorum change, removal ---------- */
  const qA = await H.proposeRoster({ op: 'quorum', quorum: 'default=2;over:100=3@treasurer;kind:roster=3' });
  const qB = await H.proposeRoster({ op: 'remove', id: 'carol' });
  A.decide(qA.id, 'approve', 'cli:alice', as('alice'));
  const qAdone = A.decide(qA.id, 'approve', 'cli:dave', as('dave'));
  check('quorum change applied: roster v3 with the new rules, in force at once', qAdone.status === 'approved' && roster().version === 3 && T.formatQuorum(T.quorumRules()) === 'default=2;over:100=3@treasurer;kind:roster=3', T.formatQuorum(T.quorumRules()));
  A.decide(qB.id, 'approve', 'cli:alice', as('alice'));
  check('the rules of today raise what an older request needs (kind:roster=3 now: two votes are not enough)', A.decide(qB.id, 'approve', 'cli:bob', as('bob')).status === 'pending');
  check('a change proposed for an older roster is stale once its quorum is met: denied, nothing applied', throws(() => A.decide(qB.id, 'approve', 'cli:dave', as('dave')), /stale/) && A.getApproval(qB.id).status === 'denied' && roster().version === 3 && T.getApprover('carol'));
  check('kind:roster=3 now: a roster change needs three key votes', (() => { const r = T.proposeRosterChange({ op: 'remove', id: 'carol' }); const a = A.createApproval({ kind: 'roster', params: r.params, summary: r.summary, valueUsd: null, reasons: [], authority: true }); return a.quorum.required === 3; })());
  check('removing an approver the quorum still needs is refused (over:100=3@treasurer with 3 treasurers)', throws(() => T.proposeRosterChange({ op: 'remove', id: 'dave' }), /cannot meet/));
  const rm = await H.proposeRoster({ op: 'remove', id: 'carol' });
  for (const w of ['alice', 'bob']) A.decide(rm.id, 'approve', `cli:${w}`, as(w));
  const rmDone = A.decide(rm.id, 'approve', 'cli:dave', as('dave'));
  check('remove applied with three votes: carol disabled in roster v4, her votes stop counting', rmDone.status === 'approved' && roster().version === 4 && roster().approvers.find((a) => a.id === 'carol').disabled === true && T.getApprover('carol') === null && throws(() => A.decide(ask(10).a.id, 'approve', 'cli:carol', as('carol')), /not an active registered approver/));
  check('a disabled approver cannot be re-added under the same id', throws(() => T.proposeRosterChange({ op: 'add', id: 'carol', publicKey: spki(K.mallory) }), /already exists/));

  /* ---------- 5. the file must match the ledger (fail closed) ---------- */
  const good = fs.readFileSync(approversFile, 'utf8');
  const forged = JSON.parse(good);
  forged.approvers.push({ id: 'mallory', publicKey: spki(K.mallory), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  fs.writeFileSync(approversFile, JSON.stringify(forged, null, 2), { mode: 0o600 });
  check('an approver added to the file by hand: the roster hash fails, no vote counts (fail closed)', T.teamErrors().some((e) => /hash does not match|not the roster the ledger records/.test(e)) && T.getApprover('alice') === null && T.getApprover('mallory') === null, T.teamErrors()[0]);
  forged.hash = T.rosterHash({ version: forged.version, quorum: forged.quorum, approvers: forged.approvers });
  fs.writeFileSync(approversFile, JSON.stringify(forged, null, 4), { mode: 0o600 }); // another size: the file cache keys on size and mtime
  check('… also with a recomputed hash: it is not the roster the ledger records', T.teamErrors().some((e) => /not the roster the ledger records/.test(e)) && T.getApprover('mallory') === null);
  check('a vote while the roster is broken is refused', throws(() => A.decide(ask(10).a.id, 'approve', 'cli:alice', as('alice')), /not an active registered approver/));
  const v1file = { version: 1, quorum: 'default=2;over:100=2@treasurer', approvers: JSON.parse(good).approvers.filter((a) => a.id !== 'dave').map((a) => ({ ...a, disabled: undefined })) };
  v1file.hash = T.rosterHash(v1file);
  fs.writeFileSync(approversFile, JSON.stringify(v1file, null, 2), { mode: 0o600 });
  check('restoring an older roster (v1, carol active, no dave) is refused: the ledger records v4', T.teamErrors().some((e) => /roster v1.*not the roster the ledger records \(v4/.test(e)) && T.getApprover('carol') === null);
  fs.writeFileSync(approversFile, good, { mode: 0o600 });
  check('the matching file restores the team', T.teamErrors().length === 0 && T.getApprover('alice') && T.getApprover('dave'));

  /* ---------- 6. expiry and liveness: refused votes are logged ---------- */
  const ex = ask(10);
  editItem(ex.a.id, (a) => { a.expiresAt = new Date(Date.now() - 1000).toISOString(); });
  check('a vote on an expired request is refused and logged (vote_refused: request expired)', throws(() => A.decide(ex.a.id, 'approve', 'cli:alice', as('alice')), /already expired/) && refused(ex.a.id).some((e) => e.reason === 'request expired' && e.approver === 'alice'));
  const dn = ask(10);
  A.decide(dn.a.id, 'deny', 'cli:alice', as('alice'));
  check('a vote on a decided request is refused and logged', throws(() => A.decide(dn.a.id, 'approve', 'cli:bob', as('bob')), /already denied/) && refused(dn.a.id).some((e) => e.reason === 'request already denied' && e.approver === 'bob'));
  const rp = ask(10);
  const ref = A.voteRef(rp.a.id);
  const sig = T.signVote(K.alice.privateKey, { ...ref, decision: 'approve', approver: 'alice' });
  const pre = { approver: 'alice', decision: 'approve', via: 'key', sig };
  check('a pre-signed vote (signed elsewhere) is accepted once', A.decide(rp.a.id, 'approve', 'http:alice', { approver: 'alice', vote: pre }).quorum.approved_by.join() === 'alice');
  check('the same signed vote again is a replay: refused and logged', throws(() => A.decide(rp.a.id, 'approve', 'http:alice', { approver: 'alice', vote: pre }), /already decided/) && refused(rp.a.id).some((e) => e.reason === 'replayed vote'));
  const other = ask(10);
  check('a vote signed for another request fails its signature: refused and logged', throws(() => A.decide(other.a.id, 'approve', 'http:alice', { approver: 'alice', vote: pre }), /does not verify/) && refused(other.a.id).some((e) => e.reason === 'bad signature'));
  check('a pre-signed vote claiming another approver fails', throws(() => A.decide(other.a.id, 'approve', 'http:bob', { approver: 'bob', vote: { ...pre, approver: 'bob' } }), /does not verify/));
  check('a pre-signed vote with the decision flipped fails', throws(() => A.decide(other.a.id, 'deny', 'http:alice', { approver: 'alice', vote: { ...T.castVote({ ...A.voteRef(other.a.id), decision: 'approve', approver: 'alice', signer: K.alice.privateKey }), decision: 'deny' } }), /does not verify/));
  check('a Telegram press by a non-approver is refused and logged', /Not authorised/.test(press('mallory', `ap:${other.a.id}:${A.callbackTag(other.a.id, 'ap')}`)) && refused(other.a.id).some((e) => e.reason === 'not a registered approver' && e.by === `telegram:${TG.mallory}`));
  check('an unknown approver is refused and logged', throws(() => A.decide(other.a.id, 'approve', 'cli:mallory', as('mallory')), /not an active registered approver/) && refused(other.a.id).some((e) => e.reason === 'not an active approver' && e.approver === 'mallory'));
  check('vote_refused entries are part of the hash chain and the ledger verifies', P.verifyLedger().ok && lines().filter((e) => e.kind === 'vote_refused').every((e) => e.hash && e.prev));

  /* ---------- 7. the team HTTP API: votes from the approvers' own machines ---------- */
  const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const body = (req) => new Promise((ok, bad) => { let s = ''; req.on('data', (c) => { s += c; if (s.length > 1e6) { bad(new Error('body too large')); req.destroy(); } }); req.on('end', () => { try { ok(s ? JSON.parse(s) : undefined); } catch (e) { bad(e); } }); });
  server = http.createServer(async (req, res) => { const url = new URL(req.url, 'http://localhost'); try { if (await H.handleTeamHttp(req, res, url, { send, body })) return; send(res, 404, { error: 'not found' }); } catch (e) { if (!res.headersSent) send(res, 400, { error: e.message }); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const SRV = `http://127.0.0.1:${server.address().port}`;
  check('the client refuses plain http off this machine and URLs with credentials', /must be https/.test(H.serverUrlError('http://leeway.example.com')) && /credentials/.test(H.serverUrlError('https://u:p@leeway.example.com')) && H.serverUrlError('https://leeway.example.com') === null && H.serverUrlError(SRV) === null);
  // an Authorization given as a function is called with the exact body sent (a version 2 header binds its sha256)
  const raw = (method, p, headers = {}, payload) => { const bodyText = payload ? JSON.stringify(payload) : ''; const h = typeof headers.Authorization === 'function' ? { ...headers, Authorization: headers.Authorization(bodyText) } : headers; return realFetch(`${SRV}${p}`, { method, headers: { ...h, ...(payload && { 'Content-Type': 'application/json' }) }, ...(payload && { body: bodyText }) }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) })); };
  // a version 2 header for this server (the CLI's): method, path, host, body sha256, a fresh nonce and the time
  const sign2 = (signer, method, p, now = Date.now()) => (bodyText) => H.signAuthV2(signer, { method, path: p, host: new URL(SRV).host, body: bodyText, now });
  check('no signature: 401', (await raw('GET', '/team/approvals')).status === 401);
  {
    // version 1 headers (deprecated in 1.9.1; Round 1 report 69, hands-on review 1.9.1 F5): refused from 1.10 on every route,
    // with LEEWAY_TEAM_HOST set or not, nothing done; one stderr line per approver id and hour names the id the header claims
    const said = [], write = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => { if (/version 1 header/.test(String(chunk))) { said.push(String(chunk)); return true; } return write.call(process.stderr, chunk, ...rest); };
    const v1 = (method, p, payload) => raw(method, p, { Authorization: H.signAuth(signed('alice'), method, p) }, payload);
    const pendingBefore = readItems().filter((x) => x.status === 'pending').length;
    let r1, r2, r3, r4, r5, r6, r7;
    try {
      r1 = await v1('GET', '/team/approvals');
      r2 = await v1('GET', '/team/approvals');
      r3 = await v1('GET', '/team/roster');
      r4 = await v1('GET', '/team/intents');
      r5 = await v1('POST', '/team/roster', { change: { op: 'add', id: 'zed', publicKey: spki(keypair()), name: 'Zed' } });
      process.env.LEEWAY_TEAM_HOST = new URL(SRV).host;
      try { r6 = await v1('GET', '/team/approvals'); r7 = await raw('GET', '/team/approvals', { Authorization: sign2(signed('alice'), 'GET', '/team/approvals') }); } finally { delete process.env.LEEWAY_TEAM_HOST; }
    } finally { process.stderr.write = write; }
    const all = [r1, r2, r3, r4, r5, r6];
    check('1.10: a version 1 header is refused (401) on the approval, roster and intent routes, GET and POST', all.every((r) => r.status === 401), all.map((r) => r.status).join(' '));
    check('1.10: the refusal says version 1 is refused from 1.10 and asks for a version 2 signature', all.every((r) => /version 1 approver signatures are refused from leeway-mcp 1\.14\.0/.test(r.json?.error) && /version 2/.test(r.json?.error)), r1.json?.error);
    check('1.10: refused with LEEWAY_TEAM_HOST set too (F5), while a version 2 header for that host is accepted', r6.status === 401 && r7.status === 200, `${r6.status} ${r7.status}`);
    check('1.10: a refused version 1 roster change proposes nothing', readItems().filter((x) => x.status === 'pending').length === pendingBefore && !readItems().some((x) => x.kind === 'roster' && JSON.stringify(x).includes('zed')));
    check('1.10: the server logs the refusal once an hour per approver id, naming it as not verified', said.length === 1 && /refused a team request with a version 1 header that names approver alice \(not verified\)/.test(said[0]), JSON.stringify(said));
    // hands-on review 1.10, F5: the id is the client's choice, so the lines are capped for the whole server too: at most
    // V1_WARN_MAX an hour, one line that says the rest are not logged, and the count at the first refusal of the next hour
    {
      const lines = [];
      process.stderr.write = (chunk, ...rest) => { if (/version 1/.test(String(chunk))) { lines.push(String(chunk)); return true; } return write.call(process.stderr, chunk, ...rest); };
      const sigX = 'A'.repeat(86) + '==';
      const reqX = (id, t) => ({ method: 'GET', headers: { authorization: `Leeway-Approver ${id}:${t}:${sigX}`, host: 'team.example.com' } });
      const t0 = Date.parse('2026-12-25T10:00:00Z');
      let refused = 0;
      try {
        H.resetV1Log();
        for (let i = 0; i < 5010; i++) if (H.checkAuth(reqX(`id${i}`, t0), '/team/roster', t0 + i).v1) refused++;
        var firstHour = lines.slice();
        lines.length = 0;
        H.checkAuth(reqX('alice', t0 + 3600_000 + 5000), '/team/roster', t0 + 3600_000 + 5000);
        H.checkAuth(reqX('alice', t0 + 3600_000 + 6000), '/team/roster', t0 + 3600_000 + 6000);
      } finally { process.stderr.write = write; H.resetV1Log(); }
      const named = firstHour.filter((l) => /names approver/.test(l));
      check(`F5: 5,010 version 1 requests with rotating ids are all refused, and give at most ${H.V1_WARN_MAX} named lines plus one "not logged" line`, refused === 5010 && named.length === H.V1_WARN_MAX && firstHour.length === H.V1_WARN_MAX + 1 && /the rest are refused as well but not logged until 11:00 UTC/.test(firstHour.at(-1)), `${refused} refused, ${firstHour.length} lines: ${firstHour.at(-1)}`);
      check('F5: the next hour starts with one line counting the refusals left out, then logs again (per id once an hour)', lines.length === 2 && new RegExp(`${5010 - H.V1_WARN_MAX} more team request\\(s\\) with a version 1 header were refused and not logged`).test(lines[0]) && /names approver alice \(not verified\)/.test(lines[1]), JSON.stringify(lines));
    }
    // doctor: the deprecation row, and the team host row (Round 1 reports 69 and 59)
    const { doctor } = await import('../src/console.js');
    const rows = async (extra) => { const keep = { ...process.env }; Object.assign(process.env, extra); const o = []; try { await doctor({ out: (...l) => o.push(l.join(' ')) }); } finally { for (const k of Object.keys(extra)) { if (k in keep) process.env[k] = keep[k]; else delete process.env[k]; } } return o.join('\n'); };
    const d1 = await rows({ LEEWAY_HTTP_HOST: '0.0.0.0' }), d2 = await rows({ LEEWAY_HTTP_HOST: '0.0.0.0', LEEWAY_TEAM_HOST: 'team.example.com' }), d3 = await rows({});
    check('doctor: approver signatures are version 2 only (version 1 refused, 1.10)', /✓ approver signatures\s+version 2 only: a request signed with a version 1 header is refused on every team route/.test(d1), d1.split('\n').filter((l) => /approver sig/.test(l)).join(' | '));
    check('doctor: LEEWAY_TEAM_HOST unset on a non-loopback listener is a warning; set, a ✓ row; unset on loopback, no row', /! team host\s+LEEWAY_TEAM_HOST is unset and the HTTP listener is 0\.0\.0\.0/.test(d1) && /✓ team host\s+team\.example\.com \(LEEWAY_TEAM_HOST\)/.test(d2) && !/team host/.test(d3), [d1, d2, d3].map((d) => d.split('\n').filter((l) => /team host/.test(l)).join(' | ')).join(' || '));
  }
  check('a bearer token is not an approver: 401', (await raw('GET', '/team/approvals', { Authorization: 'Bearer o-token' })).status === 401);
  check('a signature by a key that is not in the roster: 401', (await raw('GET', '/team/approvals', { Authorization: sign2({ id: 'alice', key: K.mallory.privateKey }, 'GET', '/team/approvals') })).status === 401);
  check('a signature over another path or method: 401', (await raw('GET', '/team/approvals', { Authorization: sign2(signed('alice'), 'GET', '/team/roster') })).status === 401 && (await raw('GET', '/team/approvals', { Authorization: sign2(signed('alice'), 'POST', '/team/approvals') })).status === 401);
  check('a stale signature (5 minutes old): 401', (await raw('GET', '/team/approvals', { Authorization: sign2(signed('alice'), 'GET', '/team/approvals', Date.now() - 5 * 60_000) })).status === 401);
  check('a removed approver (carol) is refused', (await raw('GET', '/team/approvals', { Authorization: sign2(signed('carol'), 'GET', '/team/approvals') })).status === 401);
  const ro = await H.remoteRoster(SRV, signed('alice'));
  check('GET /team/roster: version, hash, quorum, approvers with fingerprints and no public keys', ro.version === 4 && ro.hash === roster().hash && ro.anchored && ro.approvers.length === 4 && ro.approvers.every((a) => a.fingerprint && !('publicKey' in a)));
  const hq = ask(150, { agentId: 'treasury' });
  const pend = await H.remotePending(SRV, signed('alice'));
  check('GET /team/approvals: pending requests of every agent with what to sign (ref: hash, use-by)', pend.approver === 'alice' && pend.pending.some((a) => a.id === hq.a.id && a.ref?.hash === readItems().find((x) => x.id === hq.a.id).paramsHash && a.ref.useBy === readItems().find((x) => x.id === hq.a.id).useBy && a.agent_id === 'treasury'));
  let shown = null;
  const rv1 = await H.remoteVote(SRV, signed('alice'), 'approvals', hq.a.id, 'approve', { show: (r) => { shown = r; } });
  check('remote vote: the client shows the request, signs over its ref with the local key, the server counts it', shown?.id === hq.a.id && rv1.status === 'pending' && rv1.quorum.approved_by.join() === 'alice' && lines().some((e) => e.kind === 'approval_vote' && e.target === hq.a.id && e.approver === 'alice' && e.via === 'key' && typeof e.sig === 'string'));
  check('remote vote: a replay of the same signed vote is 409 and logged', (await raw('POST', `/team/approvals/${hq.a.id}/vote`, { Authorization: sign2(signed('alice'), 'POST', `/team/approvals/${hq.a.id}/vote`) }, { approver: 'alice', decision: 'approve', sig: readItems().find((x) => x.id === hq.a.id).votes[0].sig })).status === 409 && refused(hq.a.id).some((e) => e.reason === 'replayed vote' && e.by === 'http:alice'));
  check('remote vote: the body cannot name another approver than the one who signed the request', (await raw('POST', `/team/approvals/${hq.a.id}/vote`, { Authorization: sign2(signed('bob'), 'POST', `/team/approvals/${hq.a.id}/vote`) }, { approver: 'alice', decision: 'approve', sig: 'A'.repeat(86) + '==' })).json?.error.includes('signed by bob'));
  check('remote vote: a signature over another request is refused (409, bad signature logged)', (await raw('POST', `/team/approvals/${hq.a.id}/vote`, { Authorization: sign2(signed('bob'), 'POST', `/team/approvals/${hq.a.id}/vote`) }, { approver: 'bob', decision: 'approve', sig: T.signVote(K.bob.privateKey, { ...A.voteRef(other.a.id), decision: 'approve', approver: 'bob' }) })).status === 409 && refused(hq.a.id).some((e) => e.reason === 'bad signature' && e.approver === 'bob'));
  const rv2 = await H.remoteVote(SRV, signed('bob'), 'approvals', hq.a.id, 'approve');
  check('remote votes meet the quorum: $150 from treasury (over:100=3@treasurer) needs a third treasurer', rv2.status === 'pending' && /1 for over:100/.test(rv2.quorum.progress), rv2.quorum.progress);
  const rv3 = await H.remoteVote(SRV, signed('dave'), 'approvals', hq.a.id, 'approve');
  check('… approved with three key-signed remote votes', rv3.status === 'approved' && rv3.quorum.approved_by.length === 3);
  check('cross-agent: the remotely approved request is usable by the agent that asked only', /another agent/.test(A.consume(hq.a.id, hq.p, 'ops') ?? '') && A.consume(hq.a.id, hq.p, 'treasury') === null);
  check('a vote after the decision over HTTP is refused and logged', (await rejects(() => H.remoteVote(SRV, signed('alice'), 'approvals', hq.a.id, 'deny'), /already approved/)) && refused(hq.a.id).some((e) => e.reason === 'request already approved'));
  check('unknown request: 404', (await raw('GET', '/team/approvals/0000000000000000', { Authorization: sign2(signed('alice'), 'GET', '/team/approvals/0000000000000000') })).status === 404);
  // a roster change proposed and voted from the approvers' machines
  const rp2 = await H.remotePropose(SRV, signed('alice'), { op: 'add', id: 'erin', publicKey: spki(keypair()), name: 'Erin' }, 120);
  check('POST /team/roster proposes a roster change (kind roster, needs 3 by key, ttl honoured)', rp2.kind === 'roster' && rp2.quorum.required === 3 && Date.parse(rp2.expires_at) - Date.now() < 125 * 60_000);
  for (const w of ['alice', 'bob']) await H.remoteVote(SRV, signed(w), 'approvals', rp2.id, 'approve');
  const rp2done = await H.remoteVote(SRV, signed('dave'), 'approvals', rp2.id, 'approve');
  check('three remote key votes apply the roster change: v5 with erin', rp2done.status === 'approved' && roster().version === 5 && roster().approvers.some((a) => a.id === 'erin') && P.ledgerRoster().version === 5);
  check('a roster change over HTTP without a valid change is 409', (await raw('POST', '/team/roster', { Authorization: sign2(signed('alice'), 'POST', '/team/roster') }, { change: { op: 'remove', id: 'nobody' } })).status === 409);
  // intent mandates over HTTP
  const mi = proposeIntent({ action: 'x402', chain: 'base-sepolia', counterparties: ['api.example.com'], max_total_usd: 10, max_per_tx_usd: 2, hours: 1, max_transactions: 5, purpose: 'team data', agent: 'ops' });
  const mv1 = await H.remoteVote(SRV, signed('alice'), 'intents', mi.id, 'approve');
  const mv2 = await H.remoteVote(SRV, signed('bob'), 'intents', mi.id, 'approve');
  check('intent mandates: two remote key votes approve the mandate', mv1.status === 'pending' && mv2.status === 'active' && getIntent(mi.id).status === 'active');
  check('intent mandates: a replayed remote vote is refused and logged', (await rejects(() => H.remoteVote(SRV, signed('alice'), 'intents', mi.id, 'approve'), /already/)) && lines().some((e) => e.kind === 'vote_refused' && e.target === mi.id && e.subject === 'mandate'));
  const mallory = await rejects(() => H.remoteVote(SRV, { id: 'mallory', key: K.mallory.privateKey }, 'approvals', other.a.id, 'approve'), /not an active registered approver/);
  check('an unknown approver cannot vote over HTTP', mallory);

  /* ---------- 8. the team log: who voted on what, signatures verified offline ---------- */
  const snap = P.ledgerSnapshot();
  const tl = TL.readTeamLog(snap.entries, { ownerKey: O.ownerPublicKeyB64() });
  check('team log: the chain verifies, every roster check passes (hash, chaining, owner signature on genesis, approved by the previous roster)', tl.ok && tl.chain.ok && tl.rosters.length === 5 && tl.rosters.every((r) => r.checks.every((c) => c.ok !== false)) && tl.rosters[0].checks.some((c) => c.name === 'owner signature' && c.ok === true), JSON.stringify(tl.rosters.flatMap((r) => r.checks.filter((c) => c.ok === false))));
  check('team log: every key vote verifies against the roster in force when it was cast, none invalid', tl.summary.verified > 10 && tl.summary.invalid === 0 && tl.votes.filter((v) => v.via === 'key').every((v) => v.signature === 'verified'), JSON.stringify(tl.summary));
  check('team log: carol\'s votes before her removal verify against roster v1-v3, and the refused votes are listed', tl.votes.some((v) => v.approver === 'carol' && v.signature === 'verified' && v.roster <= 3) && tl.refused.some((r) => r.reason === 'replayed vote') && tl.refused.some((r) => r.reason === 'not a registered approver'));
  const text = TL.formatTeamLog(tl).join('\n');
  check('team log text names requests, voters, decisions and rosters', /roster v1 .*genesis/.test(text) && /roster v2 .*add approver dave/.test(text) && /approve by alice via key  verified/.test(text) && /^OK: the first roster is signed by your owner key/m.test(text));
  // a tampered export: one vote's signature swapped for another valid one, chain re-linked
  const bad = snap.entries.map((e) => ({ ...e }));
  const vi = bad.findIndex((e) => e.kind === 'approval_vote' && e.via === 'key' && e.approver === 'alice');
  bad[vi].sig = bad.find((e, i) => e.kind === 'approval_vote' && e.via === 'key' && i !== vi).sig;
  bad[vi].sigHash = TL.sigHash(bad[vi].sig);
  let prev = TL.GENESIS;
  for (const e of bad) { e.prev = prev; e.hash = TL.entryHash(e); prev = e.hash; }
  const bl = TL.readTeamLog(bad);
  check('a rebuilt export with a swapped signature: the chain passes, the vote is invalid, the log says PROBLEMS', bl.chain.ok && !bl.ok && bl.summary.invalid === 1 && /PROBLEMS FOUND/.test(TL.formatTeamLog(bl).join('\n')));
  const rosterless = snap.entries.filter((e) => e.kind !== 'roster_changed').map((e) => ({ ...e }));
  prev = TL.GENESIS;
  for (const e of rosterless) { e.prev = prev; e.hash = TL.entryHash(e); prev = e.hash; }
  check('an export without its roster entries cannot verify a vote (unverifiable, never verified)', TL.readTeamLog(rosterless).summary.verified === 0);
  // a seq that is not an integer (text with a formula prefix and a comma, an object) is described, never echoed; an
  // integer seq in the wrong place is still named
  for (const odd of ['=1+1,x', { note: '=1+1,x' }, 2.5]) {
    const ol = snap.entries.map((e) => ({ ...e }));
    ol[1].seq = odd;
    const r = TL.readTeamLog(ol);
    check(`a team log entry whose seq is ${typeof odd === 'object' ? 'an object' : typeof odd === 'number' ? 'a fraction' : 'text'}: the error is a fixed text, nothing of the value in it or the printed log`, !r.chain.ok && r.chain.firstBadSeq === 2 && r.chain.error === 'expected seq 2, found a seq that is not an integer' && !/1\+1|2\.5/.test(TL.formatTeamLog(r).join('\n')), r.chain.error);
  }
  const wrongSeq = snap.entries.map((e) => ({ ...e })); wrongSeq[1].seq = 7;
  check('a team log entry with another integer seq: the error names that integer', TL.readTeamLog(wrongSeq).chain.error === 'expected seq 2, found 7');
  const noOwner = TL.readTeamLog(snap.entries);
  check('without --owner-key the genesis owner signature is reported as not checked, not as failed', noOwner.ok && noOwner.rosters[0].checks.some((c) => c.name === 'owner signature' && c.ok === null));
  // the CLI: `team log` and `team log verify <export>` run offline
  const run = (args, env = process.env) => new Promise((resolve) => { const c = spawn(process.execPath, ['src/index.js', ...args], { env }); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; }); c.on('close', (code) => resolve({ code, o })); });
  const cli1 = await run(['team', 'log', '--limit', '20']);
  check('`leeway-mcp team log` exits 0 and prints the summary', cli1.code === 0 && /^OK: the first roster is signed by your owner key/m.test(cli1.o) && /rosters 5/.test(cli1.o), cli1.o.split('\n').slice(-3).join(' | '));
  const exportFile = path.join(dir, 'export.jsonl');
  fs.copyFileSync(log, exportFile);
  const cli2 = await run(['team', 'log', 'verify', exportFile, '--owner-key', O.ownerPublicKeyB64()], { ...process.env, LEEWAY_APPROVERS_FILE: '', LEEWAY_LEDGER_LOG: path.join(dir, 'none.jsonl'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner.json') });
  check('`team log verify <export>` needs no configuration: exit 0 on the export, owner signature checked', cli2.code === 0 && /owner signature/.test(cli2.o) && !/✕/.test(cli2.o), cli2.o.split('\n').filter((l) => /✕|owner/.test(l)).join(' | '));
  fs.writeFileSync(exportFile, bad.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const cli3 = await run(['team', 'log', 'verify', exportFile], { ...process.env, LEEWAY_APPROVERS_FILE: '', LEEWAY_LEDGER_LOG: path.join(dir, 'none.jsonl'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner.json') });
  check('`team log verify` on the tampered export exits 1', cli3.code === 1 && /invalid/.test(cli3.o));
  // Q-1: a fabricated, self-consistent ledger (an attacker's owner key, roster and votes) must never read as OK unpinned
  const fab = (() => {
    const ownerX = keypair(), ax = keypair(), bx = keypair();
    const approvers = [{ id: 'alice', name: 'alice', publicKey: spki(ax), telegram: null, roles: ['treasurer'], disabled: false }, { id: 'bob', name: 'bob', publicKey: spki(bx), telegram: null, roles: [], disabled: false }];
    const quorum = 'default=1';
    const sign = (k, p) => crypto.sign(null, Buffer.from(TL.canonical(p)), k.privateKey).toString('base64');
    const rh = TL.rosterHash({ version: 1, quorum, approvers });
    const e1 = { seq: 1, at: '2026-01-01T00:00:00Z', kind: 'roster_changed', version: 1, rosterHash: rh, prevRoster: null, quorum, approvers, change: { op: 'init' }, proof: { via: 'owner', sig: sign(ownerX, TL.rosterPayload({ version: 1, hash: rh, prevRoster: null, quorum, approvers })) }, by: 'cli' };
    const ph = sha('x');
    const e2 = { seq: 2, at: '2026-01-01T00:01:00Z', kind: 'approval_quorum', approval: 'AAAAAAAAAAAAAAAA', paramsHash: ph, need: [{ key: 'default', n: 1, role: null }], useBy: '2026-01-02T00:00:00Z' };
    const vs = sign(ax, TL.votePayload({ subject: 'approval', id: 'AAAAAAAAAAAAAAAA', hash: ph, useBy: '2026-01-02T00:00:00Z', decision: 'approve', approver: 'alice', via: 'key' }));
    const e3 = { seq: 3, at: '2026-01-01T00:02:00Z', kind: 'approval_vote', subject: 'approval', target: 'AAAAAAAAAAAAAAAA', hash: ph, bound: ph, useBy: '2026-01-02T00:00:00Z', approver: 'alice', decision: 'approve', via: 'key', sigHash: TL.sigHash(vs), sig: vs };
    // Q-2: a roster change "approved" by two voters where the recorded need wants two TREASURERS (only alice is one)
    const approvers2 = [...approvers, { id: 'carol', name: 'carol', publicKey: spki(keypair()), telegram: null, roles: [], disabled: false }];
    const rh2 = TL.rosterHash({ version: 2, quorum, approvers: approvers2 });
    // the request's parameter hash is the change's (1.5.3: votes count for a roster change only when bound to that change)
    const ph2 = TL.rosterParamsHash({ version: 2, prevRoster: rh, rosterHash: rh2, change: { op: 'add', id: 'carol' } });
    const e4 = { seq: 4, at: '2026-01-01T00:03:00Z', kind: 'approval_quorum', approval: 'BBBBBBBBBBBBBBBB', paramsHash: ph2, need: [{ key: 'default', n: 2, role: null, via: 'key' }, { key: 'over:100', n: 2, role: 'treasurer', via: 'key' }], useBy: '2026-01-02T00:00:00Z' };
    const vote = (k, id) => { const s = sign(k, TL.votePayload({ subject: 'approval', id: 'BBBBBBBBBBBBBBBB', hash: ph2, useBy: '2026-01-02T00:00:00Z', decision: 'approve', approver: id, via: 'key' })); return { kind: 'approval_vote', subject: 'approval', target: 'BBBBBBBBBBBBBBBB', hash: ph2, bound: ph2, useBy: '2026-01-02T00:00:00Z', approver: id, decision: 'approve', via: 'key', sigHash: TL.sigHash(s), sig: s }; };
    const e5 = { seq: 5, at: '2026-01-01T00:04:00Z', ...vote(ax, 'alice') }, e6 = { seq: 6, at: '2026-01-01T00:05:00Z', ...vote(bx, 'bob') };
    const e7 = { seq: 7, at: '2026-01-01T00:06:00Z', kind: 'roster_changed', version: 2, rosterHash: rh2, prevRoster: rh, quorum, approvers: approvers2, change: { op: 'add', id: 'carol' }, approval: 'BBBBBBBBBBBBBBBB', by: 'quorum:alice,bob' };
    const all = [e1, e2, e3, e4, e5, e6, e7];
    let pv = TL.GENESIS;
    for (const e of all) { e.prev = pv; e.hash = TL.entryHash(e); pv = e.hash; }
    return { entries: all, owner: spki(ownerX), three: [e1, e2, e3].map((e) => ({ ...e })) };
  })();
  let pv = TL.GENESIS;
  for (const e of fab.three) { e.prev = pv; e.hash = TL.entryHash(e); pv = e.hash; }
  const unpinned = TL.readTeamLog(fab.three);
  check('Q-1: a fabricated self-consistent ledger without --owner-key is reported UNVERIFIED (anchor unverified, exit 2), never OK', unpinned.chain.ok && unpinned.summary.invalid === 0 && unpinned.anchor === 'unverified' && TL.exitCodeOf(unpinned) === 2 && /UNVERIFIED GENESIS/.test(TL.formatTeamLog(unpinned).join('\n')) && !/^OK/m.test(TL.formatTeamLog(unpinned).join('\n')));
  const wrongKey = TL.readTeamLog(fab.three, { ownerKey: O.ownerPublicKeyB64() });
  check('Q-1: pinned to the real owner key, the fabricated ledger fails (owner signature does not verify, exit 1)', !wrongKey.ok && wrongKey.anchor === 'wrong-key' && TL.exitCodeOf(wrongKey) === 1 && /PROBLEMS FOUND/.test(TL.formatTeamLog(wrongKey).join('\n')));
  const rightKey = TL.readTeamLog(fab.three, { ownerKey: fab.owner });
  check('Q-1: pinned to the key that signed it, it verifies (exit 0)', rightKey.ok && rightKey.anchor === 'verified' && TL.exitCodeOf(rightKey) === 0);
  check('Q-1: the real ledger pinned to the real owner key: anchor verified, exit 0; unpinned: exit 2', tl.anchor === 'verified' && TL.exitCodeOf(tl) === 0 && noOwner.anchor === 'unverified' && TL.exitCodeOf(noOwner) === 2);
  const fabFile = path.join(dir, 'fab.jsonl');
  fs.writeFileSync(fabFile, fab.three.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const noCfg = { ...process.env, LEEWAY_APPROVERS_FILE: '', LEEWAY_LEDGER_LOG: path.join(dir, 'none.jsonl'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner.json') };
  const q1a = await run(['team', 'log', 'verify', fabFile], noCfg);
  const q1b = await run(['team', 'log', 'verify', fabFile, '--owner-key', O.ownerPublicKeyB64()], noCfg);
  const q1c = await run(['team', 'log', 'verify', fabFile, '--owner-key', fab.owner], noCfg);
  check('Q-1 CLI: unpinned exit 2 with UNVERIFIED GENESIS, wrong key exit 1, right key exit 0', q1a.code === 2 && /UNVERIFIED GENESIS/.test(q1a.o) && q1b.code === 1 && /does not verify against the given owner key/.test(q1b.o) && q1c.code === 0 && /^OK: the first roster is signed/m.test(q1c.o), `${q1a.code} ${q1b.code} ${q1c.code}`);
  const q2 = TL.readTeamLog(fab.entries, { ownerKey: fab.owner });
  check('Q-2: offline roster-approval check counts per rule with roles: two voters, one treasurer, over:100=2@treasurer fails', !q2.ok && q2.rosters[1].checks.some((c) => c.name === 'approved by the previous roster' && c.ok === false && /short: over:100@treasurer/.test(c.detail)), JSON.stringify(q2.rosters[1].checks));
  // 1.5.3: the same request and votes cannot carry another change (the roster entry's change differs from what was voted on)
  const q2b = (() => { const es = fab.entries.map((e) => JSON.parse(JSON.stringify(e))); es[6].change = { op: 'add', id: 'carol', note: 'not what was voted on' }; let p = TL.GENESIS; for (const e of es) { e.prev = p; e.hash = TL.entryHash(e); p = e.hash; } return TL.readTeamLog(es, { ownerKey: fab.owner }); })();
  check('Q-2b: votes bound to one roster change do not count for an entry that records another change', !q2b.ok && q2b.rosters[1].checks.some((c) => c.name === 'approved by the previous roster' && c.ok === false && /request is for another change/.test(c.detail)), JSON.stringify(q2b.rosters[1].checks));
  check('Q-3: plain http is accepted for loopback literals only, never for the name localhost', H.serverUrlError('http://localhost:3333') !== null && H.serverUrlError('http://[::1]:3333') === null && H.serverUrlError('http://127.0.0.1:3333') === null && H.serverUrlError('http://0.0.0.0:3333') !== null);
  const cli4 = await run(['team', 'show']);
  check('`leeway-mcp team show` prints the anchored roster', cli4.code === 0 && /roster v5/.test(cli4.o) && /anchored in the ledger/.test(cli4.o) && /erin/.test(cli4.o), cli4.o.split('\n')[0]);
  const cli5 = await run(['approvers', 'add', 'zed', '--public-key', spki(K.mallory)]);
  check('`leeway-mcp approvers add` refuses once the roster is anchored', cli5.code === 1 && /needs the team's quorum/.test(cli5.o));

  /* ---------- Q-4: roster proposals are rate-limited per proposer and capped in total ---------- */
  const tKey = () => spki(keypair());
  const base = A.pendingRosterChanges();
  for (let i = 0; i < 5; i++) await H.proposeRoster({ op: 'add', id: `x${i}`, publicKey: tKey() }, { by: 'cli:erin' });
  check('Q-4: the sixth roster proposal by one approver within an hour is refused', await rejects(() => H.proposeRoster({ op: 'add', id: 'x5', publicKey: tKey() }, { by: 'cli:erin' }), /5 roster changes in the last hour/) && A.pendingRosterChanges() === base + 5);
  check('Q-4: an hour later the same approver may propose again', (await H.proposeRoster({ op: 'add', id: 'x5', publicKey: tKey() }, { by: 'cli:erin', now: Date.now() + 3600_001 })).kind === 'roster');
  for (let i = 0; A.pendingRosterChanges() < 10; i++) await H.proposeRoster({ op: 'add', id: `y${i}`, publicKey: tKey() }, { by: `cli:fill${i}` });
  check('Q-4: with 10 roster changes pending, another proposal (by anyone) is refused until they are decided or expire', A.pendingRosterChanges() === 10 && await rejects(() => H.proposeRoster({ op: 'add', id: 'z', publicKey: tKey() }, { by: 'cli:dave' }), /10 roster changes are already pending/));
  check('Q-4: the HTTP route reports the refusal as 409', (await raw('POST', '/team/roster', { Authorization: sign2(signed('dave'), 'POST', '/team/roster') }, { change: { op: 'add', id: 'z', publicKey: tKey() } })).status === 409);

  /* ---------- 9. rewind: a roster file next to an empty ledger ---------- */
  const child = `const P = await import(process.argv[1]); console.log(JSON.stringify(P.ledgerRewind()));`;
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-team10-empty-'));
  fs.copyFileSync(approversFile, path.join(emptyDir, 'approvers.json'));
  const rw = await new Promise((resolve) => { const c = spawn(process.execPath, ['--input-type=module', '-e', child, new URL('../src/policy.js', import.meta.url).href], { env: { ...process.env, LEEWAY_LEDGER_LOG: path.join(emptyDir, 'l.jsonl'), LEEWAY_LEDGER: path.join(emptyDir, 'l.json'), LEEWAY_APPROVALS: path.join(emptyDir, 'a.json'), LEEWAY_GRANTS: path.join(emptyDir, 'g.json'), LEEWAY_SESSIONS: path.join(emptyDir, 's.json'), LEEWAY_INTENTS: path.join(emptyDir, 'i.json'), LEEWAY_APPROVERS_FILE: path.join(emptyDir, 'approvers.json') } }); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; }); c.on('close', () => resolve(o.trim())); });
  check('a roster file (v5) next to an empty ledger reads as a rewind, and the roster is not used', /"rewound":true/.test(rw) && /roster v5/.test(rw), rw.slice(0, 160));
  fs.rmSync(emptyDir, { recursive: true, force: true });
} catch (e) {
  console.error(e);
  failed++;
} finally {
  server?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\nteam 1.0: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
