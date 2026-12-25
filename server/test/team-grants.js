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
const K = { alice: keypair(), bob: keypair(), carol: keypair(), dave: keypair(), erin: keypair(), mallory: keypair() };
// the owner key the product requires for team approvals (1.3.0: without one, and without the opt-out, no approver counts
// and `team init` is refused): pinned like `leeway-mcp setup` pins it. The registry's entries are owner-signed, as
// `leeway-mcp approvers add` signs them, and `team init` signs the roster's first version with it
const OWNER = keypair();
const { canonical } = await import('../src/teamlog.js'); // imports nothing of Leeway's configuration
const ownerSigned = (e, t = 'leeway-approver') => ({ ...e, proof: { via: 'owner', sig: crypto.sign(null, Buffer.from(canonical({ t, v: 1, ...e })), OWNER.privateKey).toString('base64') } });
fs.writeFileSync(approversFile, JSON.stringify({ approvers: [
  { id: 'alice', name: 'Alice', publicKey: spki(K.alice), roles: ['treasurer'] },
  { id: 'bob', name: 'Bob', publicKey: spki(K.bob), roles: ['treasurer'] },
  { id: 'carol', name: 'Carol', publicKey: spki(K.carol) },
].map((e) => ownerSigned(e)) }, null, 2), { mode: 0o600 });
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
// every state path under the test folder, set before any module that reads them is imported
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: grantsFile, LEEWAY_SESSIONS: sessionsFile, LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: spki(OWNER),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENTS: JSON.stringify({ agents: [{ id: 'treasury', tokenHash: sha('t-token'), profile: 'full' }, { id: 'ops', tokenHash: sha('o-token'), profile: 'full' }].map((e) => ownerSigned(e, 'leeway-agent')) }), LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '',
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
  const r1 = T.initRoster({ quorum: 'default=2', signer: OWNER.privateKey });
  check('roster v1 anchored: three approvers, default=2', r1.version === 1 && T.rosterState().anchored && T.needCount(T.requirementFor({ kind: 'grant', valueUsd: 40 })) === 2);

  /* ---------- the team API on loopback ---------- */
  const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const body = (req) => new Promise((ok, bad) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => { try { ok(s ? JSON.parse(s) : undefined); } catch (e) { bad(e); } }); });
  server = http.createServer(async (req, res) => { const url = new URL(req.url, 'http://localhost'); try { if (await H.handleTeamHttp(req, res, url, { send, body })) return; send(res, 404, { error: 'not found' }); } catch (e) { if (!res.headersSent) send(res, 400, { error: e.message }); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const SRV = `http://127.0.0.1:${server.address().port}`;
  const raw = (method, p, headers = {}, payload) => realFetch(`${SRV}${p}`, { method, headers: { ...headers, ...(payload && { 'Content-Type': 'application/json' }) }, ...(payload && { body: JSON.stringify(payload) }) }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
  // version 2 headers (what the CLI sends): host, body hash and nonce signed too; version 1 for the compatibility checks
  const HOST = new URL(SRV).host;
  const authed = (who, method, p, payload) => raw(method, p, { Authorization: H.signAuthV2(signed(who), { method, path: p, host: HOST, body: payload ? JSON.stringify(payload) : '' }) }, payload);
  const authedV1 = (who, method, p, payload) => raw(method, p, { Authorization: H.signAuth(signed(who), method, p) }, payload);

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

  /* ---------- 3b. request signatures: version 2 binds host, body and a nonce (red team W, L1) ---------- */
  {
    const pending0 = G.listTeamGrantProposals({ pendingOnly: true }).length;
    const v1Post = await authedV1('alice', 'POST', '/team/grants', { subject: 'grant', terms: grantTerms({ counterparty: 'evil.example' }) });
    check('L1: a version 1 header (method, path, time only) is refused on the grant routes; nothing proposed', v1Post.status === 401 && /version 2/.test(v1Post.json?.error) && G.listTeamGrantProposals({ pendingOnly: true }).length === pending0, JSON.stringify(v1Post));
    // 1.10: version 1 is refused on the team approval routes too (deprecated in 1.9.1; Round 1 report 69)
    check('L1 (1.10): version 1 headers are refused on the team approval routes too (roster, approvals)', (await authedV1('alice', 'GET', '/team/roster')).status === 401 && (await authedV1('alice', 'GET', '/team/approvals')).status === 401);
    const hdr = H.signAuthV2(signed('alice'), { method: 'GET', path: '/team/grants', host: HOST });
    const first = await raw('GET', '/team/grants', { Authorization: hdr }), again = await raw('GET', '/team/grants', { Authorization: hdr });
    check('L1: a version 2 header is accepted once; the same header again is a replayed nonce (401)', first.status === 200 && again.status === 401 && /replayed nonce/.test(again.json?.error), `${first.status} ${again.status} ${again.json?.error}`);
    const bodyA = { subject: 'grant', terms: grantTerms({ counterparty: 'a.example' }) }, bodyB = { subject: 'grant', terms: grantTerms({ counterparty: 'evil.example', maxUsdTotal: 100, hours: 24 }), ttlMin: 10080 };
    const swapped = await raw('POST', '/team/grants', { Authorization: H.signAuthV2(signed('alice'), { method: 'POST', path: '/team/grants', host: HOST, body: JSON.stringify(bodyA) }) }, bodyB);
    check('L1: a header signed for one body does not carry another body (401, nothing proposed)', swapped.status === 401 && G.listTeamGrantProposals({ pendingOnly: true }).length === pending0, JSON.stringify(swapped));
    const otherHost = await raw('GET', '/team/grants', { Authorization: H.signAuthV2(signed('alice'), { method: 'GET', path: '/team/grants', host: 'team.other.example' }) });
    check('L1: a header signed for another server (host) is refused here', otherHost.status === 401, JSON.stringify(otherHost));
    // LEEWAY_TEAM_HOST (1.9.1; Round 1 report 59): the server checks the signed host against its own name, not only
    // against the Host header the request arrives with (http.request: fetch does not let a test set Host)
    const hostReq = (hostHdr, signedHost) => new Promise((ok) => {
      const rq = http.request({ host: '127.0.0.1', port: server.address().port, path: '/team/grants', method: 'GET', headers: { Host: hostHdr, Authorization: H.signAuthV2(signed('alice'), { method: 'GET', path: '/team/grants', host: signedHost }) } }, (rs) => { let d = ''; rs.on('data', (c) => { d += c; }); rs.on('end', () => { let j = null; try { j = JSON.parse(d); } catch { /* none */ } ok({ status: rs.statusCode, json: j }); }); });
      rq.on('error', (e) => ok({ status: 0, json: { error: e.message } }));
      rq.end();
    });
    try {
      const unset = await hostReq('team-b.example', 'team-b.example');
      process.env.LEEWAY_TEAM_HOST = HOST;
      const other = await hostReq('team-b.example', 'team-b.example'), own = await hostReq(HOST, HOST);
      check('LEEWAY_TEAM_HOST: a request signed for another host is refused even with that Host header kept; one signed for this host passes (unset: both pass)', unset.status === 200 && other.status === 401 && /this team server is .* \(LEEWAY_TEAM_HOST\): refused/.test(other.json?.error ?? '') && own.status === 200, JSON.stringify([unset.status, other, own.status]));
      process.env.LEEWAY_TEAM_HOST = `${HOST}/team`;
      const broken = await hostReq(HOST, HOST);
      check('LEEWAY_TEAM_HOST that is not a host: every version 2 request is refused until it is fixed', broken.status === 401 && /must be the host approvers use/.test(broken.json?.error ?? ''), JSON.stringify(broken));
    } finally { delete process.env.LEEWAY_TEAM_HOST; }
    check('teamHostSetting: host and host:port as a URL parser writes them; a default port, a path or a scheme is an error', H.teamHostSetting({ LEEWAY_TEAM_HOST: 'team.example.com:8443' }).host === 'team.example.com:8443' && H.teamHostSetting({ LEEWAY_TEAM_HOST: 'Team.Example.com' }).host === 'team.example.com' && ['team.example.com:443', 'https://team.example.com', 'team.example.com/x', 'a b'].every((v) => H.teamHostSetting({ LEEWAY_TEAM_HOST: v }).error) && H.teamHostSetting({}).host === null);
    // a team server before 1.0.2 (version 1 only), or any server that answers like one: the CLI never falls back to a
    // version 1 header (it binds no host, body or nonce; Round 1 report 69), and /team/grants says grants are off there
    const seen = [];
    const old = http.createServer((req, res) => { const v2 = /^Leeway-Approver-2 /.test(req.headers.authorization || ''); seen.push(`${req.url}:${v2 ? 2 : 1}`); if (v2) return send(res, 401, { error: H.V1_ONLY_ERROR }); send(res, 200, { approver: 'alice', pending: [] }); });
    await new Promise((r) => old.listen(0, '127.0.0.1', r));
    const OLD = `http://127.0.0.1:${old.address().port}`;
    try {
      const refusedOld = await rejects(() => H.remotePending(OLD, signed('alice')), /answers like a version before 1\.0\.2.*does not send them: update leeway-mcp on the team server/);
      const rosterOld = await rejects(() => H.remotePropose(OLD, signed('alice'), { op: 'quorum', quorum: 'default=1' }), /answers like a version before 1\.0\.2/);
      const grantsOld = await rejects(() => H.remoteGrantProposals(OLD, signed('alice')), /distributed-team grants are off on that server \(it runs a version before 1\.0\.2\)/);
      check('L1: a server that answers like a pre-1.0.2 team server gets no version 1 header on any route (the CLI says to update the server; /team/grants says grants are off there)', refusedOld && rosterOld && grantsOld && seen.every((x) => x.endsWith(':2')) && seen.length === 3, seen.join());
    } finally { old.close(); }
  }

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
  // L2: the proposer's terms are compared after the record's own normalisation (IDN as punycode, default port dropped)
  for (const [cp, want] of [['bücher.example', 'xn--bcher-kva.example'], ['Shop.Example:443', 'shop.example']]) {
    const before = G.listTeamGrantProposals({ pendingOnly: true }).filter((x) => x.proposed_by === 'bob').length;
    let out = null, err = null;
    try { out = await H.remoteGrantPropose(SRV, signed('bob'), 'grant', grantTerms({ counterparty: cp })); } catch (e) { err = e; }
    check(`L2: \`grant propose ${cp} --server\` is stored as ${want} and the proposer's vote is cast (no orphan proposal)`, !err && out.record.counterparty === want && out.quorum.approved_by.includes('bob') && G.listTeamGrantProposals({ pendingOnly: true }).filter((x) => x.proposed_by === 'bob').length === before + 1, err?.message ?? out?.record?.counterparty);
  }
  check('L2: termsProblem normalises both sides (counterparty and session merchants)', G.termsProblem('grant', { ...grantTerms(), counterparty: 'BÜCHER.example' }, { ...pv.record, counterparty: 'xn--bcher-kva.example' }) === null && G.termsProblem('session', { merchants: ['Bücher.example:443'], budgetUsd: 5, perPaymentUsd: 1, hours: 2, agent: 'ops' }, { createdAt: pv.record.createdAt, expiresAt: pv.record.expiresAt, agentId: 'ops', merchants: ['xn--bcher-kva.example'], maxUsdTotal: 5, maxUsdPerPayment: 1, maxPayments: null }) === null);
  const pendingBefore = G.listTeamGrantProposals({ pendingOnly: true }).length;
  check('L2: a merchant that is not a valid host is refused before anything is posted', await rejects(() => H.remoteGrantPropose(SRV, signed('bob'), 'session', { merchants: ['https://evil.example/path'], budgetUsd: 5, perPaymentUsd: 1, hours: 2, agent: 'ops' }), /invalid session merchant/) && G.listTeamGrantProposals({ pendingOnly: true }).length === pendingBefore);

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
  const ahead = G.signTeamGrantRevocation(K.carol.privateKey, 'carol', 'grant', p5.id, G.teamGrantInfo(p5.id).stored.record, G.teamGrantInfo(p5.id).stored.ref, Date.now() + 5 * 60_000);
  check('I4: a revocation signed five minutes ahead of the server clock is refused and logged; the grant stays', (await authed('carol', 'POST', `/team/grants/${p5.id}/revoke`, ahead)).status === 409 && refused(p5.id).some((e) => e.reason === 'revocation from the future') && grantStatus(p5.id) === 'active');
  // I4: a revocation signed earlier (any time in the past) is accepted once; its replay is refused by its signature hash
  const p9 = G.proposeTeamGrant('grant', grantTerms({ counterparty: '0x' + '9'.repeat(40) }), { proposer: 'carol', by: 'cli:carol' });
  G.voteTeamGrant(p9.id, 'approve', local('alice'));
  G.voteTeamGrant(p9.id, 'approve', local('bob'));
  const earlier = G.signTeamGrantRevocation(K.carol.privateKey, 'carol', 'grant', p9.id, G.teamGrantInfo(p9.id).stored.record, G.teamGrantInfo(p9.id).stored.ref, Date.now() - 3600e3);
  const late = await authed('carol', 'POST', `/team/grants/${p9.id}/revoke`, earlier);
  check('I4: a revocation signed an hour ago (approver offline since) is accepted: the grant is revoked', late.status === 200 && late.json?.status === 'revoked' && grantStatus(p9.id) === 'revoked', JSON.stringify(late.json));
  check('I4: … and the same signed revocation again is refused', (await authed('carol', 'POST', `/team/grants/${p9.id}/revoke`, earlier)).status === 409);
  check('revocation needs an active approver (mallory refused, logged)', throws(() => G.revokeTeamGrant(p1.id, { approver: 'mallory', signer: K.mallory.privateKey }), /not an active registered approver/) && refused(p1.id).some((e) => e.reason === 'not an active approver' && e.approver === 'mallory'));
  // M2: a stand-in for the team server (what another program on carol's machine could point her CLI at) answers
  // "revoked" without forwarding anything: the CLI does not confirm it, with or without a receipt of its own
  const TEAM_KEY = H.teamServerKey().publicKey;
  const rogueKey = crypto.generateKeyPairSync('ed25519');
  let rogueMode = 'none';
  const rogue = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const id = url.pathname.split('/')[3];
    if (req.method === 'GET') return send(res, 200, G.teamGrantInfo(id)); // it knows the grant (an attacker can read it)
    let s = ''; req.on('data', (c) => { s += c; }); await new Promise((r) => req.on('end', r));
    const b = JSON.parse(s);
    const view = { id, status: 'revoked', spentUsd: 0, maxUsdTotal: 40 };
    if (rogueMode === 'none') return send(res, 200, view);
    const payload = { t: 'leeway-team-receipt', v: 1, server_key: spki(rogueKey), host: req.headers.host, subject: 'grant', id, request: { approver: 'carol', sigHash: T.sigHash(b.sig), nonce: /:([0-9a-f]{32}):/.exec(req.headers.authorization)?.[1] }, vote: { seq: 1, hash: 'x', kind: 'approval_vote', target: id, decision: 'deny', sigHash: T.sigHash(b.sig) }, entry: { seq: 2, hash: 'y', kind: 'grant_revoked', grant: id } };
    return send(res, 200, { ...view, receipt: { payload, sig: crypto.sign(null, Buffer.from(TL.canonical(payload)), rogueKey.privateKey).toString('base64') } });
  });
  await new Promise((r) => rogue.listen(0, '127.0.0.1', r));
  const ROGUE = `http://127.0.0.1:${rogue.address().port}`;
  try {
    const r1 = await H.remoteGrantRevoke(ROGUE, signed('carol'), p5.id, { serverKey: TEAM_KEY });
    const rep1 = H.revokeReport(r1, p5.id, ROGUE);
    check('M2: a stand-in server that answers "revoked" without a receipt: not confirmed; the CLI text warns UNCONFIRMED and never says revoked; the grant stays active', r1.confirmed === false && /no signed receipt/.test(r1.why) && !rep1.ok && /revocation UNCONFIRMED/.test(rep1.text) && !/\brevoked:/.test(rep1.text) && grantStatus(p5.id) === 'active', `${r1.why} · ${rep1.text}`);
    rogueMode = 'own-key';
    const r2 = await H.remoteGrantRevoke(ROGUE, signed('carol'), p5.id, { serverKey: TEAM_KEY });
    check('M2: … also with a receipt signed by its own key (not the pinned team key)', r2.confirmed === false && /another key than the one pinned/.test(r2.why) && grantStatus(p5.id) === 'active', r2.why);
    const r3 = await H.remoteGrantRevoke(ROGUE, signed('carol'), p5.id, { serverKey: spki(rogueKey) });
    check('M2: (sanity) the stand-in\'s own receipt verifies only against its own key, and still the real grant is active', r3.confirmed === true && grantStatus(p5.id) === 'active');
    // relaying carol's signed GET to the real server fails: the header is bound to the host she connected to
    const relayed = await raw('GET', `/team/grants/${p5.id}`, { Authorization: H.signAuthV2(signed('carol'), { method: 'GET', path: `/team/grants/${p5.id}`, host: new URL(ROGUE).host }) });
    check('M2/L1: a request carol signed for the stand-in, relayed to the real server, is refused (401)', relayed.status === 401, JSON.stringify(relayed));
  } finally { rogue.close(); }
  check('M2: no team key pinned → not confirmed (the CLI says how to pin it)', H.revokeReport({ confirmed: false, why: 'no team key is pinned for this server' }, p1.id, SRV).ok === false);
  check('M2: a saved plain-http team server is refused; only --server on the command line may name one', throws(() => H.defaultTeamServer({ LEEWAY_TEAM_SERVER: 'http://127.0.0.1:9' }), /plain http.*--server/) && H.defaultTeamServer({ LEEWAY_TEAM_SERVER: 'https://team.example.com' }) === 'https://team.example.com');
  const rv = await H.remoteGrantRevoke(SRV, signed('carol'), p1.id, { serverKey: TEAM_KEY });
  check('one approver alone (carol, who never voted for it) revokes the grant from her machine', rv.status === 'revoked' && grantStatus(p1.id) === 'revoked' && !covers(p1.id));
  check('M2: the real server\'s answer carries a receipt signed by the pinned team key, with the grant_revoked ledger entry: confirmed', rv.confirmed === true && rv.entry?.kind === 'grant_revoked' && rv.entry.grant === p1.id && lines().some((e) => e.kind === 'grant_revoked' && e.grant === p1.id && e.seq === rv.entry.seq && e.hash === rv.entry.hash) && H.revokeReport(rv, p1.id, SRV).ok && /^G[0-9A-F]{16} revoked: \$[0-9.]+ of \$40 was used \(receipt verified/.test(H.revokeReport(rv, p1.id, SRV).text), `${rv.why ?? ''} ${H.revokeReport(rv, p1.id, SRV).text}`);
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
  // L1: any one approver withdraws a pending proposal, also with LEEWAY_QUORUM_DENY_VETO=off (a deny alone does not end it)
  {
    process.env.LEEWAY_QUORUM_DENY_VETO = 'off';
    // with an owner key, the env's `off` counts once the owner confirmed it in the ledger (1.5.3 `team veto off`)
    T.recordDenyVeto({ veto: 'off', signer: OWNER.privateKey });
    const [w1, w2] = G.listTeamGrantProposals({ pendingOnly: true }).filter((x) => x.proposed_by === 'bob');
    const d1 = G.voteTeamGrant(w1.id, 'deny', local('carol'));
    check('L1: deny veto off: a deny alone leaves the proposal pending', d1.status === 'pending' && d1.quorum.denied_by.includes('carol'));
    const wd1 = G.voteTeamGrant(w1.id, 'deny', { ...local('carol'), withdraw: true });
    check('L1: … but the same approver withdraws it: denied ("withdrawn by carol"), no second vote recorded', wd1.status === 'denied' && wd1.reason === 'withdrawn by carol' && lines().filter((e) => e.kind === 'approval_vote' && e.target === w1.id && e.approver === 'carol').length === 1, JSON.stringify(wd1.reason));
    const wd2 = await H.remoteGrantWithdraw(SRV, signed('alice'), w2.id);
    check('L1: any approver withdraws a proposal from their own machine (POST /withdraw, a signed deny in the ledger)', wd2.status === 'denied' && wd2.reason === 'withdrawn by alice' && lines().some((e) => e.kind === 'approval_vote' && e.target === w2.id && e.approver === 'alice' && e.decision === 'deny' && e.sig), JSON.stringify(wd2.reason));
    check('L1: a withdrawn proposal takes no more votes', throws(() => G.voteTeamGrant(w2.id, 'approve', local('bob')), /already denied/));
    process.env.LEEWAY_QUORUM_DENY_VETO = '';
  }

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

  /* ---------- 11. floods: pending per proposer, hourly rate, overall cap ---------- */
  const addErin = await H.proposeRoster({ op: 'add', id: 'erin', publicKey: spki(K.erin), name: 'Erin' }, { by: 'cli:alice' });
  rosterVote(addErin.id, 'alice');
  check('roster v4: erin added (four active approvers)', rosterVote(addErin.id, 'bob').status === 'approved' && T.getApprover('erin') !== null);
  const later = Date.now() + 2 * 3600e3; // every earlier proposal has expired by then
  const fl = (who, i) => G.proposeTeamGrant('grant', grantTerms({ hours: 1 }), { proposer: who, by: `cli:${who}`, now: later + i });
  for (let i = 0; i < 3; i++) fl('alice', i);
  check('L1 flood: a fourth pending proposal by the same approver is refused (3 pending per proposer)', throws(() => fl('alice', 3), /alice already has 3 team grant proposals pending/));
  const daves = [0, 1, 2].map((i) => fl('dave', 10 + i).id);
  for (const id of daves) G.voteTeamGrant(id, 'deny', { ...local('bob'), withdraw: true, now: later + 20 });
  fl('dave', 21); fl('dave', 22);
  check('flood: the sixth proposal by one approver within an hour is refused (three of them withdrawn, two pending)', throws(() => fl('dave', 23), /5 team grants in the last hour/));
  for (let i = 0; i < 3; i++) fl('bob', 30 + i);
  fl('erin', 40); fl('erin', 41);
  check('flood: with 10 proposals pending in total, another is refused (the overall cap stays; erin has only 2)', throws(() => fl('erin', 42), /10 team grant proposals are already pending/) && G.listTeamGrantProposals({ now: later + 50, pendingOnly: true }).length === 10);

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

  /* ---------- 13b. the CLI: preview off refuses the team subcommands (L3); team join pins the team key (M2) ---------- */
  {
    const { spawn } = await import('node:child_process');
    const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-teamgrants-cli-'));
    const home = path.join(cliDir, 'home');
    fs.mkdirSync(home);
    const cliEnv = (extra = {}) => ({ ...process.env, HOME: home, USERPROFILE: home, LEEWAY_LEDGER: path.join(cliDir, 'l.json'), LEEWAY_LEDGER_LOG: path.join(cliDir, 'l.jsonl'), LEEWAY_GRANTS: path.join(cliDir, 'g.json'), LEEWAY_SESSIONS: path.join(cliDir, 's.json'), LEEWAY_APPROVALS: path.join(cliDir, 'a.json'), LEEWAY_INTENTS: path.join(cliDir, 'i.json'), LEEWAY_IDEMPOTENCY: path.join(cliDir, 'idem'), LEEWAY_APPROVERS_FILE: '', LEEWAY_OWNER_KEY_FILE: path.join(cliDir, 'no-owner.json'), LEEWAY_TEAM_SERVER: '', ...extra });
    const run = (args, env) => new Promise((resolve) => { const c = spawn(process.execPath, ['src/index.js', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; }); c.on('close', (code) => resolve({ code, o })); });
    const off = cliEnv({ LEEWAY_TEAM_GRANTS: '' });
    const cmds = [['grant', 'propose', '40', '2', 'shop.example', '--as', 'alice'], ['grant', 'propose', 'shop.example', '40', '2'], ['grant', 'approve', 'G0123456789ABCDEF'], ['grant', 'deny', 'G0123456789ABCDEF'], ['grant', 'revoke', 'G0123456789ABCDEF'], ['grant', 'proposals'], ['grant', 'withdraw', 'G0123456789ABCDEF'], ['session', 'propose', '--budget', '5', '--per-payment', '1', '--merchant', 'api.example.com', '--hours', '2'], ['session', 'approve', 'S0123456789ABCDEF'], ['session', 'proposals']];
    const outs = [];
    for (const a of cmds) outs.push(await run(a, off));
    // the ledger's start-up marker (l.head.json, seq 0) is written by any first start; nothing else may appear
    const wrote = fs.readdirSync(cliDir).filter((f) => f !== 'home' && !(f === 'l.head.json' && JSON.parse(fs.readFileSync(path.join(cliDir, f), 'utf8')).seq === 0));
    check('L3: with LEEWAY_TEAM_GRANTS off and no team server, `grant|session propose|approve|deny|revoke|proposals|withdraw` refuse ("distributed-team grants are off on this machine (LEEWAY_TEAM_GRANTS=preview)", exit 1) and write nothing', outs.every((r) => r.code === 1 && r.o.includes('distributed-team grants are off on this machine (LEEWAY_TEAM_GRANTS=preview)')) && wrote.length === 0, `${outs.map((r) => r.code).join(',')} wrote=${wrote.join(',')} · ${outs[0].o.trim().slice(0, 200)}`);
    const keyFile = path.join(home, 'erin-key.json');
    fs.writeFileSync(keyFile, JSON.stringify({ publicKey: spki(K.erin) }));
    const on = cliEnv({ LEEWAY_TEAM_GRANTS: 'preview' });
    const join = await run(['team', 'join', 'erin', '--server', SRV, '--key-file', keyFile], on);
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(path.join(home, '.leeway-mcp', 'team.json'), 'utf8')); } catch { /* below */ }
    check('M2: `team join --server` pins the server\'s team key next to the server URL and prints its fingerprint', join.code === 0 && saved?.server === SRV && saved.serverKey === TEAM_KEY && join.o.includes(H.teamServerKey().fingerprint), join.o.trim().slice(-300));
    const pend = await run(['grant', 'proposals', '--as', 'erin'], on);
    check('M2: the saved server is plain http: a command that would use it refuses and says to give --server explicitly', pend.code === 1 && /plain http/.test(pend.o) && /--server/.test(pend.o), pend.o.trim().slice(0, 200));
    const pendEnv = await run(['approvals'], cliEnv({ LEEWAY_TEAM_SERVER: SRV }));
    check('M2: … also LEEWAY_TEAM_SERVER=http://… (only --server on the command line may name a plain-http server)', pendEnv.code === 1 && /plain http/.test(pendEnv.o), pendEnv.o.trim().slice(0, 200));
    fs.rmSync(cliDir, { recursive: true, force: true });
  }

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
