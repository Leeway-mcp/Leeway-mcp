// Distributed-team grants and sessions (preview, LEEWAY_TEAM_GRANTS=preview; docs/design/team-grants.md): proposals
// voted on from each approver's machine through the /team API with the vote format of team approvals, creation when
// the quorum is met, revocation by any one approver, the flag off (nothing reachable, tools unchanged), and adversarial
// checks for each threat of the design note: an agent on an approver's machine, replayed votes, a roster change
// mid-vote, a removed approver voting, clock skew, a grant stored with wider terms than voted. Offline: the team API
// runs on loopback, no other network.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-teamgrants-'));
const log = path.join(dir, 'ledger.jsonl');
const approversFile = path.join(dir, 'approvers.json');
const grantsFile = path.join(dir, 'grants.json');
const sessionsFile = path.join(dir, 'sessions.json');
const proposalsFile = path.join(dir, 'team-grant-proposals.json');
const keypair = () => crypto.generateKeyPairSync('ed25519');
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const K = { alice: keypair(), bob: keypair(), carol: keypair(), dave: keypair(), mallory: keypair() };
fs.writeFileSync(approversFile, JSON.stringify({ approvers: [
  { id: 'alice', name: 'Alice', publicKey: spki(K.alice), roles: ['treasurer'] },
  { id: 'bob', name: 'Bob', publicKey: spki(K.bob), roles: ['treasurer'] },
  { id: 'carol', name: 'Carol', publicKey: spki(K.carol) },
] }, null, 2), { mode: 0o600 });
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
// every state path under the test folder, set before any module that reads them is imported
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: grantsFile, LEEWAY_SESSIONS: sessionsFile, LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENTS: JSON.stringify({ agents: [{ id: 'treasury', tokenHash: sha('t-token'), profile: 'full' }, { id: 'ops', tokenHash: sha('o-token'), profile: 'full' }] }), LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '',
  LEEWAY_APPROVERS_FILE: approversFile, LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '', LEEWAY_QUORUM_DENY_VETO: '',
  LEEWAY_POLICY_FILE: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TEAM_SERVER: '',
  LEEWAY_TEAM_GRANTS: 'preview',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_INTENT_') || k.startsWith('LEEWAY_SESSION_MAX') || k.startsWith('LEEWAY_GRANT_MAX_HOURS') || k.startsWith('LEEWAY_SLACK') || k.startsWith('LEEWAY_DISCORD') || k.startsWith('LEEWAY_SMTP') || k.startsWith('LEEWAY_EMAIL') || k.startsWith('LEEWAY_DECISION')) delete process.env[k];
// offline: only loopback requests (the team API under test) go out
const realFetch = globalThis.fetch;
globalThis.fetch = (url, opts) => (/^http:\/\/127\.0\.0\.1:/.test(String(url)) ? realFetch(url, opts) : Promise.reject(new Error(`network disabled in this test: ${url}`)));

const { configErrors } = await import('../src/config.js');
await import('../src/agents.js');
const T = await import('../src/team.js');
const TL = await import('../src/teamlog.js');
const P = await import('../src/policy.js');
const A = await import('../src/approvals.js');
const H = await import('../src/teamhttp.js');
const G = await import('../src/teamgrants.js');
const I = await import('../src/idempotency.js');
const { teamGrantPayload } = await import('../src/grantpayload.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message) || (console.log(`    (threw: ${e.message})`), false); } };
const rejects = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(e.message) || (console.log(`    (rejected: ${e.message})`), false); } };
const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const refused = (id) => lines().filter((e) => e.kind === 'vote_refused' && e.target === id);
const signed = (id) => ({ id, key: K[id].privateKey });
const CP = '0x' + '2'.repeat(40);
const grantTerms = (extra = {}) => ({ counterparty: CP, maxUsdTotal: 40, hours: 2, agent: 'ops', ...extra });
const readProposals = () => JSON.parse(fs.readFileSync(proposalsFile, 'utf8')).proposals;
const editProposal = (id, fn) => { const d = JSON.parse(fs.readFileSync(proposalsFile, 'utf8')); fn(d.proposals.find((x) => x.id === id)); fs.writeFileSync(proposalsFile, JSON.stringify(d, null, 2)); };
const editGrant = (id, fn) => { const d = JSON.parse(fs.readFileSync(grantsFile, 'utf8')); fn(d.grants.find((x) => x.id === id)); fs.writeFileSync(grantsFile, JSON.stringify(d, null, 2)); };
const grantStatus = (id) => P.listGrants({ agent: 'ops' }).find((x) => x.id === id)?.status;
const covers = (id, extra = {}) => P.evaluate({ valueUsd: 30, recipient: CP, agent: 'ops', ...extra }).grant === id;
const local = (who) => ({ approver: who, signer: K[who].privateKey, by: `cli:${who}` });
const rosterVote = (id, who) => A.decide(id, 'approve', `cli:${who}`, { signer: K[who].privateKey, approver: who });

// the MCP tool list as an agent sees it, for one profile, with the preview on or off (a separate state folder)
async function toolCount(profile, flag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-teamgrants-boot-'));
  const client = new Client({ name: 'leeway-teamgrants', version: '0.0.1' });
  const env = { ...process.env, LEEWAY_PROFILE: profile, LEEWAY_TEAM_GRANTS: flag, LEEWAY_LEDGER: path.join(d, 'l.json'), LEEWAY_LEDGER_LOG: path.join(d, 'l.jsonl'), LEEWAY_APPROVALS: path.join(d, 'a.json'), LEEWAY_GRANTS: path.join(d, 'g.json'), LEEWAY_SESSIONS: path.join(d, 's.json'), LEEWAY_INTENTS: path.join(d, 'i.json'), LEEWAY_IDEMPOTENCY: path.join(d, 'idem'), LEEWAY_APPROVERS_FILE: '', LEEWAY_AGENTS: '', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(d, 'none.json') };
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env }));
    const { tools } = await client.listTools();
    return tools.map((t) => t.name);
  } finally { await client.close().catch(() => {}); fs.rmSync(d, { recursive: true, force: true }); }
}

let server = null, fake = null;
try {
  check('start-up: no configuration error with LEEWAY_TEAM_GRANTS=preview', configErrors.length === 0, configErrors.join('; '));
  const r1 = T.initRoster({ quorum: 'default=2' });
  check('roster v1 anchored: three approvers, default=2', r1.version === 1 && T.rosterState().anchored && T.needCount(T.requirementFor({ kind: 'grant', valueUsd: 40 })) === 2);

  /* ---------- the team API on loopback ---------- */
  const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const body = (req) => new Promise((ok, bad) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => { try { ok(s ? JSON.parse(s) : undefined); } catch (e) { bad(e); } }); });
  server = http.createServer(async (req, res) => { const url = new URL(req.url, 'http://localhost'); try { if (await H.handleTeamHttp(req, res, url, { send, body })) return; send(res, 404, { error: 'not found' }); } catch (e) { if (!res.headersSent) send(res, 400, { error: e.message }); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const SRV = `http://127.0.0.1:${server.address().port}`;
  const raw = (method, p, headers = {}, payload) => realFetch(`${SRV}${p}`, { method, headers: { ...headers, ...(payload && { 'Content-Type': 'application/json' }) }, ...(payload && { body: JSON.stringify(payload) }) }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
  const authed = (who, method, p, payload) => raw(method, p, { Authorization: H.signAuth(signed(who), method, p) }, payload);

  /* ---------- 1. the flag off: nothing is reachable ---------- */
  process.env.LEEWAY_TEAM_GRANTS = '';
  check('flag off: proposing is refused (preview off)', throws(() => G.proposeTeamGrant('grant', grantTerms(), { proposer: 'alice' }), /distributed-team grants are off/));
  const off1 = await authed('alice', 'GET', '/team/grants'), off2 = await authed('alice', 'POST', '/team/grants', { subject: 'grant', terms: grantTerms() });
  check('flag off: /team/grants answers exactly like any unknown team route (404 not found), nothing stored', off1.status === 404 && off1.json?.error === 'not found' && off2.status === 404 && off2.json?.error === 'not found' && !fs.existsSync(proposalsFile));
  process.env.LEEWAY_TEAM_GRANTS = 'preview';

  /* ---------- 2. propose: the record is fixed and recorded in the ledger ---------- */
  const t0 = Date.now();
  const p1 = G.proposeTeamGrant('grant', grantTerms(), { proposer: 'alice', by: 'cli:alice' });
  const lp1 = lines().find((e) => e.kind === 'team_grant_proposed' && e.target === p1.id);
  check('propose: a pending proposal with the whole record fixed (id, window, terms) and the quorum', p1.status === 'pending' && /^G[0-9A-F]{16}$/.test(p1.id) && p1.record.counterparty === CP && p1.record.maxUsdTotal === 40 && p1.record.agentId === 'ops' && Date.parse(p1.record.expiresAt) - Date.parse(p1.record.createdAt) === 2 * 3600e3 && p1.quorum.required === 2);
  check('propose: the ledger records the payload hash, the expiry, the need and the roster (team_grant_proposed)', lp1 && lp1.bound === p1.ref.hash && lp1.useBy === p1.record.expiresAt && lp1.need.some((r) => r.key === 'default' && r.n === 2) && lp1.rosterHash === T.rosterState().hash && lp1.rosterVersion === 1 && P.verifyLedger().ok);
  check('propose: the ref hash is the hash of the grant payload (the vote `grant --as` casts)', p1.ref.hash === T.payloadHash(teamGrantPayload('grant', p1.record)) && p1.ref.useBy === p1.record.expiresAt && p1.ref.subject === 'grant');
  check('propose: a proposal grants nothing yet (no grant stored, not covered)', !fs.existsSync(grantsFile) && !covers(p1.id));
  check('propose: a non-approver cannot propose', throws(() => G.proposeTeamGrant('grant', grantTerms(), { proposer: 'mallory' }), /not an active registered approver/));
  check('propose: the same checks as `grant` (amount above LEEWAY_GRANT_MAX_USD refused, unknown agent refused)', throws(() => G.proposeTeamGrant('grant', grantTerms({ maxUsdTotal: 500 }), { proposer: 'alice' }), /above LEEWAY_GRANT_MAX_USD/) && throws(() => G.proposeTeamGrant('grant', grantTerms({ agent: 'nobody' }), { proposer: 'alice' }), /agent/));

  /* ---------- 3. votes: key-signed only, each approver once ---------- */
  const v1 = G.voteTeamGrant(p1.id, 'approve', local('alice'));
  check('one approver of two: still pending', v1.status === 'pending' && v1.quorum.approved_by.join() === 'alice' && !fs.existsSync(grantsFile));
  check('no Telegram press, link or owner key votes on a team grant (key-signed only)', throws(() => G.voteTeamGrant(p1.id, 'approve', { approver: 'bob', signer: { telegram: '222' } }), /approver's own key/) && throws(() => G.voteTeamGrant(p1.id, 'approve', { approver: 'bob' }), /approver's own key/));
  // threat: an agent on alice's machine holding alice's unlocked key
  const aliceSig = readProposals().find((x) => x.id === p1.id).votes[0].sig;
  check('agent on an approver\'s machine: alice\'s vote sent again (same signature) is a replay, refused and logged', throws(() => G.voteTeamGrant(p1.id, 'approve', { approver: 'alice', vote: { approver: 'alice', decision: 'approve', via: 'key', sig: aliceSig }, by: 'http:alice' }), /already voted/) && refused(p1.id).some((e) => e.reason === 'replayed vote' && e.approver === 'alice'));
  const forged = T.signVote(K.alice.privateKey, { ...p1.ref, decision: 'approve', approver: 'bob' });
  check('agent on an approver\'s machine: alice\'s key cannot vote as bob (bad signature, logged)', throws(() => G.voteTeamGrant(p1.id, 'approve', { approver: 'bob', vote: { approver: 'bob', decision: 'approve', via: 'key', sig: forged }, by: 'http:bob' }), /does not verify/) && refused(p1.id).some((e) => e.reason === 'bad signature' && e.approver === 'bob'));
  check('agent on an approver\'s machine: an agent\'s bearer token reaches no team route (401)', (await raw('GET', '/team/grants', { Authorization: 'Bearer o-token' })).status === 401 && (await raw('POST', `/team/grants/${p1.id}/vote`, { Authorization: 'Bearer o-token' }, { approver: 'bob', decision: 'approve', sig: forged })).status === 401);
  check('agent on an approver\'s machine: the vote body cannot name another approver than the signed request', (await authed('alice', 'POST', `/team/grants/${p1.id}/vote`, { approver: 'bob', decision: 'approve', sig: forged })).json?.error.includes('signed by alice'));
  check('a deny cannot be flipped into an approve (signature over the decision)', throws(() => G.voteTeamGrant(p1.id, 'approve', { approver: 'carol', vote: { approver: 'carol', decision: 'approve', via: 'key', sig: T.signVote(K.carol.privateKey, { ...p1.ref, decision: 'deny', approver: 'carol' }) }, by: 'http:carol' }), /does not verify/));
  // bob votes from his own machine
  const listed = await H.remoteGrantProposals(SRV, signed('bob'));
  check('GET /team/grants: the pending proposal with its record and ref', listed.pending.some((x) => x.id === p1.id && x.ref.hash === p1.ref.hash && x.record.counterparty === CP));
  let shown = null;
  const v2 = await H.remoteGrantVote(SRV, signed('bob'), p1.id, 'approve', { show: (p) => { shown = p; } });
  check('remote vote: the client shows the terms, signs over the recomputed hash, the quorum is met: approved', shown?.id === p1.id && v2.status === 'approved' && v2.quorum.approved_by.sort().join() === 'alice,bob' && v2.grant?.status === 'active', JSON.stringify(v2.quorum));
  check('created: approval_vote entries (with signatures) before grant_created, the grant stored with its votes', (() => { const L = lines(); const iv = L.filter((e) => e.kind === 'approval_vote' && e.target === p1.id && e.subject === 'grant' && e.sig); const ic = L.findIndex((e) => e.kind === 'grant_created' && e.grant === p1.id); return iv.length === 2 && ic > L.indexOf(iv[1]) && JSON.parse(fs.readFileSync(grantsFile, 'utf8')).grants.find((g) => g.id === p1.id).quorum.length === 2; })());
  check('the team grant covers a matching spend of the agent it was made for', covers(p1.id) && grantStatus(p1.id) === 'active');
  check('a vote after the decision is refused and logged', throws(() => G.voteTeamGrant(p1.id, 'approve', local('carol')), /already approved/) && refused(p1.id).some((e) => e.reason === 'proposal already approved'));

  /* ---------- 4. never overrides a deny; the same exclusions as owner grants ---------- */
  check('never overrides a deny: a flagged counterparty is denied with the grant active', P.evaluate({ valueUsd: 30, recipient: CP, agent: 'ops', flagged: true }).decision === 'deny');
  check('never covers unknown reputation, over-limit amounts or another agent', !covers(p1.id, { reputationUnavailable: true }) && !covers(p1.id, { valueUsd: 45 }) && !covers(p1.id, { agent: 'treasury' }));
  check('exclusions: a spend evaluated without grants (tokenized-stock buys, token allowances) is not covered', P.evaluate({ valueUsd: 30, recipient: CP, agent: 'ops', grants: false }).grant == null && P.evaluate({ valueUsd: 30, recipient: CP, agent: 'ops', grants: false }).decision === 'needs_approval');
  check('the agent has no write path: no MCP tool proposes, votes or revokes (tool names)', (await import('../src/profiles.js')).KNOWN_TOOLS.every((t) => !/propose_grant|team_grant|vote|revoke_grant/.test(t)));

  /* ---------- 5. idempotency: a spend under a team grant charged once per key ---------- */
  let runs = 0;
  const spend = async () => { runs++; const claim = P.claimGrant(p1.id, 10, Date.now(), 'ops'); if (!claim) return { status: 'blocked' }; P.record({ valueUsd: 10, counterparty: CP, grant: p1.id, claim, agent: 'ops' }); return { status: 'sent', tx_hash: '0x' + 'ab'.repeat(32) }; };
  const scope = I.toolScope('ops'), params = { to: CP, value_usd: 10 };
  const s1 = await I.withIdempotency({ key: 'tg-spend-1', scope, tool: 'send_transaction', params, agentId: 'ops' }, spend);
  const s2 = await I.withIdempotency({ key: 'tg-spend-1', scope, tool: 'send_transaction', params, agentId: 'ops' }, spend);
  const gv = P.listGrants({ agent: 'ops' }).find((x) => x.id === p1.id);
  check('idempotency: the same key twice runs the spend once; the team grant is charged once ($10 of $40)', s1.status === 'sent' && s2.status === 'sent' && runs === 1 && gv.spentUsd === 10 && gv.remainingUsd === 30, `${runs} ${gv.spentUsd}`);

  /* ---------- 6. replayed votes ---------- */
  const p2 = G.proposeTeamGrant('grant', grantTerms(), { proposer: 'bob', by: 'cli:bob' });
  check('replay: a vote signed for another proposal (same terms) fails its signature', throws(() => G.voteTeamGrant(p2.id, 'approve', { approver: 'alice', vote: { approver: 'alice', decision: 'approve', via: 'key', sig: aliceSig }, by: 'http:alice' }), /does not verify/) && refused(p2.id).some((e) => e.reason === 'bad signature'));
  const bobOld = readProposals().find((x) => x.id === p1.id).votes.find((v) => v.approver === 'bob').sig;
  check('replay over HTTP: bob\'s vote on the decided proposal is refused (409) and logged', (await authed('bob', 'POST', `/team/grants/${p1.id}/vote`, { approver: 'bob', decision: 'approve', sig: bobOld })).status === 409 && refused(p1.id).some((e) => e.by === 'http:bob'));

  /* ---------- 7. wider scope than voted ---------- */
  G.voteTeamGrant(p2.id, 'approve', local('bob'));
  editProposal(p2.id, (p) => { p.record.maxUsdTotal = 90; });
  check('wider scope: a proposal widened in the file after a vote is denied at the next vote (it no longer matches the ledger)', throws(() => G.voteTeamGrant(p2.id, 'approve', local('alice')), /changed after it was proposed/) && readProposals().find((x) => x.id === p2.id).status === 'denied' && refused(p2.id).some((e) => e.reason === 'proposal changed') && !P.listGrants({ agent: 'ops' }).some((g) => g.id === p2.id));
  const p3 = G.proposeTeamGrant('grant', grantTerms(), { proposer: 'carol', by: 'cli:carol' });
  editProposal(p3.id, (p) => { p.record.maxUsdTotal = 90; p.hash = T.payloadHash(teamGrantPayload('grant', p.record)); });
  check('wider scope: … also with the hash recomputed in the file (the ledger holds the proposed hash)', throws(() => G.voteTeamGrant(p3.id, 'approve', local('alice')), /changed after it was proposed/));
  editGrant(p1.id, (g) => { g.maxUsdTotal = 90; });
  check('wider scope: a stored team grant widened in grants.json covers nothing (unsigned)', grantStatus(p1.id) === 'unsigned' && !covers(p1.id));
  editGrant(p1.id, (g) => { g.maxUsdTotal = 40; });
  check('… restored, it covers again', grantStatus(p1.id) === 'active' && covers(p1.id));
  // the approver's CLI: the hash it signs is the hash of the terms it shows
  const pv = G.proposeTeamGrant('grant', grantTerms(), { proposer: 'alice', by: 'cli:alice' });
  const wide = { ...pv.record, maxUsdTotal: 90 };
  check('client: a server that shows narrow terms but asks for the hash of wider ones is refused', /not the hash of the terms it shows/.test(G.refProblem('grant', pv.id, pv.record, { ...pv.ref, hash: T.payloadHash(teamGrantPayload('grant', wide)) })) && throws(() => G.signTeamGrantVote(K.bob.privateKey, 'bob', 'grant', pv.id, pv.record, { ...pv.ref, hash: T.payloadHash(teamGrantPayload('grant', wide)) }, 'approve'), /not the hash/));
  check('client: a matching reference is signed', G.refProblem('grant', pv.id, pv.record, pv.ref) === null);
  check('client: the proposer sees a stored record wider than asked (amount, counterparty, agent, duration)', /amount \$90/.test(G.termsProblem('grant', grantTerms(), wide)) && /counterparty/.test(G.termsProblem('grant', grantTerms({ counterparty: '0x' + '3'.repeat(40) }), pv.record)) && /agent/.test(G.termsProblem('grant', grantTerms({ agent: null }), pv.record)) && /duration/.test(G.termsProblem('grant', grantTerms({ hours: 1 }), pv.record)) && G.termsProblem('grant', grantTerms(), pv.record) === null);
  // a malicious team server widens the proposal it stores: the proposer's CLI refuses to vote
  let fakeVotes = 0;
  fake = http.createServer(async (req, res) => { if (req.method === 'POST' && req.url === '/team/grants') { send(res, 200, { ...pv, record: wide, ref: { ...pv.ref, hash: T.payloadHash(teamGrantPayload('grant', wide)) } }); return; } fakeVotes++; send(res, 200, {}); });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const FAKE = `http://127.0.0.1:${fake.address().port}`;
  check('client: against a server that stores wider terms, `grant propose --server` refuses to vote', await rejects(() => H.remoteGrantPropose(FAKE, signed('alice'), 'grant', grantTerms()), /stored other terms/) && fakeVotes === 0);

  /* ---------- 8. clock skew ---------- */
  const now = Date.now();
  const shifted = { ...pv.record, createdAt: new Date(Date.parse(pv.record.createdAt) + 3600e3).toISOString(), expiresAt: new Date(Date.parse(pv.record.expiresAt) + 3600e3).toISOString() };
  check('clock skew: a server clock an hour ahead (window shifted into the future) is refused by the voting CLI', /later than its duration/.test(G.refProblem('grant', pv.id, shifted, { ...pv.ref, hash: T.payloadHash(teamGrantPayload('grant', shifted)), useBy: shifted.expiresAt }, now)));
  check('clock skew: a window already over by the approver\'s clock is refused; three minutes of skew is accepted', /already over/.test(G.refProblem('grant', pv.id, pv.record, pv.ref, Date.parse(pv.record.expiresAt) + 1000)) && G.refProblem('grant', pv.id, pv.record, pv.ref, now - 3 * 60_000) === null);
  const pe = G.proposeTeamGrant('grant', grantTerms(), { proposer: 'bob', by: 'cli:bob', ttlMin: 1 });
  check('clock: a vote after the proposal\'s expiry (server clock) is refused and logged; the proposal is expired', throws(() => G.voteTeamGrant(pe.id, 'approve', { ...local('alice'), now: Date.now() + 2 * 60_000 }), /expired/) && refused(pe.id).some((e) => e.reason === 'proposal expired') && readProposals().find((x) => x.id === pe.id).status === 'expired');
  check('clock: the proposal never outlives the grant window (ttl capped by the grant\'s expiry)', Date.parse(G.proposeTeamGrant('grant', grantTerms({ hours: 1 }), { proposer: 'carol', by: 'cli:carol', ttlMin: 600 }).expires_at) <= Date.now() + 3600e3 + 1000);

  /* ---------- 9. revocation by any one approver ---------- */
  const p5 = G.proposeTeamGrant('grant', grantTerms({ counterparty: '0x' + '5'.repeat(40) }), { proposer: 'alice', by: 'cli:alice' });
  G.voteTeamGrant(p5.id, 'approve', local('alice'));
  G.voteTeamGrant(p5.id, 'approve', local('bob'));
  const stale = G.signTeamGrantRevocation(K.carol.privateKey, 'carol', 'grant', p5.id, G.teamGrantInfo(p5.id).stored.record, G.teamGrantInfo(p5.id).stored.ref, Date.now() - 5 * 60_000);
  check('clock skew: a revocation signed five minutes ago is refused (stale) and logged; the grant stays', (await authed('carol', 'POST', `/team/grants/${p5.id}/revoke`, stale)).status === 409 && refused(p5.id).some((e) => e.reason === 'stale revocation') && grantStatus(p5.id) === 'active');
  check('revocation needs an active approver (mallory refused, logged)', throws(() => G.revokeTeamGrant(p1.id, { approver: 'mallory', signer: K.mallory.privateKey }), /not an active registered approver/) && refused(p1.id).some((e) => e.reason === 'not an active approver' && e.approver === 'mallory'));
  const rv = await H.remoteGrantRevoke(SRV, signed('carol'), p1.id);
  check('one approver alone (carol, who never voted for it) revokes the grant from her machine', rv.status === 'revoked' && grantStatus(p1.id) === 'revoked' && !covers(p1.id));
  check('the revocation is in the ledger: a signed deny bound to the payload hash with its own time, then grant_revoked', (() => { const L = lines(); const d = L.find((e) => e.kind === 'approval_vote' && e.target === p1.id && e.decision === 'deny' && e.approver === 'carol'); const g = L.find((e) => e.kind === 'grant_revoked' && e.grant === p1.id); return d && d.sig && d.bound === p1.ref.hash && d.useBy !== p1.record.expiresAt && g && L.indexOf(g) > L.indexOf(d) && g.by === 'team:carol'; })());
  const carolRev = lines().find((e) => e.kind === 'approval_vote' && e.target === p1.id && e.decision === 'deny').sig;
  check('replay: the same signed revocation again is refused (409) and logged', (await authed('carol', 'POST', `/team/grants/${p1.id}/revoke`, { approver: 'carol', sig: carolRev, at: new Date().toISOString() })).status === 409 && refused(p1.id).some((e) => /already revoked|replayed vote|bad signature/.test(e.reason)));
  check('replay: a revocation signed for one grant does not revoke another', throws(() => G.revokeTeamGrant(p5.id, { approver: 'carol', vote: { approver: 'carol', sig: carolRev, at: lines().find((e) => e.sig === carolRev).useBy } }), /does not verify/) && grantStatus(p5.id) === 'active');
  editGrant(p1.id, (g) => { delete g.revokedAt; delete g.revokedBy; });
  check('restoring grants.json (revokedAt removed) does not bring the grant back: the ledger entry stands', grantStatus(p1.id) === 'revoked' && !covers(p1.id));
  // sessions: proposed, voted, ended by one approver
  const ps = G.proposeTeamGrant('session', { merchants: ['api.example.com'], budgetUsd: 5, perPaymentUsd: 1, hours: 2, agent: 'ops' }, { proposer: 'bob', by: 'cli:bob' });
  G.voteTeamGrant(ps.id, 'approve', local('bob'));
  const vs = await H.remoteGrantVote(SRV, signed('carol'), ps.id, 'approve');
  check('session: proposed, two votes (one remote): an active budget session for the agent', /^S[0-9A-F]{16}$/.test(ps.id) && vs.status === 'approved' && vs.session?.status === 'active' && P.listSessions({ agent: 'ops' }).find((x) => x.id === ps.id)?.status === 'active' && lines().some((e) => e.kind === 'session_started' && e.session === ps.id));
  const ended = G.revokeTeamGrant(ps.id, local('alice'));
  check('session: one approver ends it alone; session_ended and the signed deny are in the ledger', ended.status === 'ended' && lines().some((e) => e.kind === 'session_ended' && e.session === ps.id && e.by === 'team:alice') && lines().some((e) => e.kind === 'approval_vote' && e.subject === 'session' && e.target === ps.id && e.decision === 'deny'));
  check('a deny while voting ends a proposal (deny veto)', (() => { const pd = G.proposeTeamGrant('grant', grantTerms(), { proposer: 'carol', by: 'cli:carol' }); return G.voteTeamGrant(pd.id, 'deny', local('alice')).status === 'denied'; })());

  /* ---------- 10. roster change mid-vote, removed approver ---------- */
  const p6 = G.proposeTeamGrant('grant', grantTerms(), { proposer: 'alice', by: 'cli:alice' });
  G.voteTeamGrant(p6.id, 'approve', local('alice'));
  const p7 = G.proposeTeamGrant('grant', grantTerms({ counterparty: '0x' + '7'.repeat(40) }), { proposer: 'carol', by: 'cli:carol' });
  G.voteTeamGrant(p7.id, 'approve', local('alice'));
  check('a grant approved by alice and carol', G.voteTeamGrant(p7.id, 'approve', local('carol')).status === 'approved' && grantStatus(p7.id) === 'active');
  const addDave = await H.proposeRoster({ op: 'add', id: 'dave', publicKey: spki(K.dave), name: 'Dave' }, { by: 'cli:alice' });
  rosterVote(addDave.id, 'alice');
  check('roster v2 (dave added) while a proposal is open', rosterVote(addDave.id, 'bob').status === 'approved' && T.rosterState().version === 2);
  check('roster change mid-vote: the next vote is refused and the proposal denied as stale (votes never carry over)', throws(() => G.voteTeamGrant(p6.id, 'approve', local('bob')), /roster changed/) && readProposals().find((x) => x.id === p6.id).status === 'denied' && refused(p6.id).some((e) => e.reason === 'roster changed') && !P.listGrants({ agent: 'ops' }).some((g) => g.id === p6.id));
  const rmCarol = await H.proposeRoster({ op: 'remove', id: 'carol' }, { by: 'cli:alice' });
  rosterVote(rmCarol.id, 'alice');
  check('roster v3: carol removed', rosterVote(rmCarol.id, 'bob').status === 'approved' && T.getApprover('carol') === null);
  check('removed approver: a stored grant she voted for loses her vote at once (unsigned, covers nothing)', grantStatus(p7.id) === 'unsigned');
  const p8 = G.proposeTeamGrant('grant', grantTerms(), { proposer: 'alice', by: 'cli:alice' });
  check('removed approver: her vote on a new proposal is refused and logged', throws(() => G.voteTeamGrant(p8.id, 'approve', local('carol')), /not an active registered approver/) && refused(p8.id).some((e) => e.reason === 'not an active approver' && e.approver === 'carol'));
  check('removed approver: her pre-signed vote does not count and her API requests get 401', throws(() => G.voteTeamGrant(p8.id, 'approve', { approver: 'carol', vote: { approver: 'carol', decision: 'approve', via: 'key', sig: T.signVote(K.carol.privateKey, { ...p8.ref, decision: 'approve', approver: 'carol' }) } }), /not an active/) && (await authed('carol', 'GET', '/team/grants')).status === 401);
  check('removed approver: she cannot revoke either', throws(() => G.revokeTeamGrant(p5.id, local('carol')), /not an active/) && grantStatus(p5.id) === 'active');
  check('the new approver (dave) votes on a proposal made under the current roster', (await H.remoteGrantVote(SRV, signed('dave'), p8.id, 'approve')).quorum.approved_by.includes('dave'));

  /* ---------- 11. floods: per-proposer rate and pending cap ---------- */
  for (let i = 0; i < 5; i++) G.proposeTeamGrant('grant', grantTerms(), { proposer: 'dave', by: 'cli:dave' });
  check('flood: the sixth proposal by one approver within an hour is refused', throws(() => G.proposeTeamGrant('grant', grantTerms(), { proposer: 'dave' }), /5 team grants in the last hour/));
  const later = Date.now() + 2 * 3600e3;
  let capped = false;
  for (let i = 0; i < 20 && !capped; i++) { try { G.proposeTeamGrant('grant', grantTerms({ hours: 1 }), { proposer: ['alice', 'bob', 'dave'][i % 3], now: later + i }); } catch (e) { capped = /already pending/.test(e.message); } }
  check('flood: with 10 proposals pending, another is refused', capped && G.listTeamGrantProposals({ now: later + 30, pendingOnly: true }).length === 10);

  /* ---------- 12. the team log verifies every grant vote and revocation offline ---------- */
  const tl = TL.readTeamLog(P.ledgerSnapshot().entries);
  const gvotes = tl.votes.filter((v) => v.subject === 'grant' || v.subject === 'session');
  check('team log: the chain verifies; every grant / session vote and revocation verifies against the roster of its time', tl.chain.ok && gvotes.length === lines().filter((e) => e.kind === 'approval_vote' && (e.subject === 'grant' || e.subject === 'session')).length && gvotes.length >= 14 && gvotes.every((v) => v.signature === 'verified') && tl.summary.invalid === 0, JSON.stringify(tl.summary));

  /* ---------- 13. flag off again: unreachable, and a revocation in the ledger still stands ---------- */
  process.env.LEEWAY_TEAM_GRANTS = '';
  check('flag off: votes and revocations are refused, routes are 404 not found', throws(() => G.voteTeamGrant(p8.id, 'approve', local('bob')), /are off/) && throws(() => G.revokeTeamGrant(p5.id, local('bob')), /are off/) && (await authed('bob', 'GET', `/team/grants/${p8.id}`)).json?.error === 'not found');
  check('flag off: the revoked team grant stays revoked (the ledger entry is honoured), the other stays active', grantStatus(p1.id) === 'revoked' && grantStatus(p5.id) === 'active');
  check('the ledger verifies end to end', P.verifyLedger().ok);
  process.env.LEEWAY_TEAM_GRANTS = 'preview';

  /* ---------- 14. tools/list is the same with the preview on and off ---------- */
  const counts = {};
  for (const prof of ['readonly', 'payments', 'full']) for (const f of ['', 'preview']) counts[`${prof}/${f || 'off'}`] = await toolCount(prof, f);
  const same = ['readonly', 'payments', 'full'].every((p) => counts[`${p}/off`].join() === counts[`${p}/preview`].join());
  check('tools/list: 26 / 32 / 36 by profile, identical (names and order) with LEEWAY_TEAM_GRANTS=preview and off', same && counts['readonly/off'].length === 26 && counts['payments/off'].length === 32 && counts['full/off'].length === 36, Object.entries(counts).map(([k, v]) => `${k}=${v.length}`).join(' '));
} catch (e) {
  console.error(e);
  failed++;
} finally {
  server?.close();
  fake?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\nteam grants (preview): ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
