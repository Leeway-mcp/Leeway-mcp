// The team-grant CLI end to end (distributed-team grants, preview; docs/TEAM.md section 7), spawned as a real process
// against a team API on loopback: exit codes on the paths that end after network and crypto work (an unconfirmed
// revocation exits 2, a refused one 1, without a libuv abort on Windows: review P2-1), GET /team/server-key only with
// the preview on (P2-2), the --server subcommands without the local flag (the server enforces it, P2-3), signed receipts
// for proposals, votes and withdrawals (verified, stripped, wrong key, edited, replayed: UNCONFIRMED exits 2), and the
// help text listing the subcommands only with the preview on (P3-3). The approver's passphrase is typed on a piped stdin
// (test/fixtures/stdin-tty.mjs). Offline: loopback only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(HERE, '..', 'src', 'index.js');
const TTY = pathToFileURL(path.join(HERE, 'fixtures', 'stdin-tty.mjs')).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-teamgrants-cli-'));
const approversFile = path.join(dir, 'approvers.json');
const keypair = () => crypto.generateKeyPairSync('ed25519');
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const K = { alice: keypair(), bob: keypair(), carol: keypair() };
fs.writeFileSync(approversFile, JSON.stringify({ approvers: ['alice', 'bob', 'carol'].map((id) => ({ id, name: id, publicKey: spki(K[id]) })) }, null, 2), { mode: 0o600 });
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENTS: JSON.stringify({ agents: [{ id: 'ops', tokenHash: sha('o-token'), profile: 'full' }] }), LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '',
  LEEWAY_APPROVERS_FILE: approversFile, LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '', LEEWAY_QUORUM_DENY_VETO: '',
  LEEWAY_POLICY_FILE: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TEAM_SERVER: '',
  LEEWAY_TEAM_GRANTS: '',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_SLACK') || k.startsWith('LEEWAY_DISCORD') || k.startsWith('LEEWAY_SMTP') || k.startsWith('LEEWAY_EMAIL') || k.startsWith('LEEWAY_DECISION')) delete process.env[k];

const { configErrors } = await import('../src/config.js');
await import('../src/agents.js');
const T = await import('../src/team.js');
const H = await import('../src/teamhttp.js');
const G = await import('../src/teamgrants.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const local = (who) => ({ approver: who, signer: K[who].privateKey, by: `cli:${who}` });
const signed = (id) => ({ id, key: K[id].privateKey });
const terms = (cp) => ({ counterparty: '0x' + cp.repeat(40), maxUsdTotal: 40, hours: 2, agent: 'ops' });

// carol's approver key file on her machine, encrypted with her passphrase (the format of owner.js initOwnerKey)
const PASS = 'carol-passphrase-123';
function keyFile(k, pass, file) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pass.normalize('NFKC'), salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(k.privateKey.export({ format: 'der', type: 'pkcs8' })), c.final()]);
  fs.writeFileSync(file, JSON.stringify({ v: 1, alg: 'ed25519', publicKey: spki(k), kdf: { name: 'scrypt', N: 2 ** 15, r: 8, p: 1, salt: salt.toString('base64') }, cipher: { name: 'aes-256-gcm', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') } }), { mode: 0o600 });
  return file;
}

// the CLI on carol's machine: its own home and state, no roster, the preview OFF there unless a test sets it
const cliDir = path.join(dir, 'carol');
fs.mkdirSync(cliDir);
const carolKey = keyFile(K.carol, PASS, path.join(cliDir, 'carol-key.json'));
const cliEnv = (extra = {}) => ({ ...process.env, HOME: cliDir, USERPROFILE: cliDir, LEEWAY_LEDGER: path.join(cliDir, 'l.json'), LEEWAY_LEDGER_LOG: path.join(cliDir, 'l.jsonl'), LEEWAY_GRANTS: path.join(cliDir, 'g.json'), LEEWAY_SESSIONS: path.join(cliDir, 's.json'), LEEWAY_APPROVALS: path.join(cliDir, 'a.json'), LEEWAY_INTENTS: path.join(cliDir, 'i.json'), LEEWAY_IDEMPOTENCY: path.join(cliDir, 'idem'), LEEWAY_APPROVERS_FILE: '', LEEWAY_OWNER_KEY_FILE: path.join(cliDir, 'no-owner.json'), LEEWAY_TEAM_SERVER: '', LEEWAY_TEAM_GRANTS: '', ...extra });
const run = (args, { env = cliEnv(), input = `${PASS}\n` } = {}) => new Promise((resolve) => {
  const c = spawn(process.execPath, ['--import', TTY, INDEX, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  const timer = setTimeout(() => c.kill(), 60_000);
  c.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err, all: out + err }); });
  c.stdin.end(input);
});
// a libuv abort on Windows (exit 0xC0000409 with "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)")
const clean = (r) => !/Assertion failed|UV_HANDLE_CLOSING/.test(r.all) && r.code !== null && r.code < 256;

let server = null, stub = null;
try {
  check('start-up: no configuration error', configErrors.length === 0, configErrors.join('; '));
  T.initRoster({ quorum: 'default=2' });

  const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  server = http.createServer(async (req, res) => { const url = new URL(req.url, 'http://localhost'); try { if (await H.handleTeamHttp(req, res, url, { send })) return; send(res, 404, { error: 'not found' }); } catch (e) { if (!res.headersSent) send(res, 400, { error: e.message }); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const SRV = `http://127.0.0.1:${server.address().port}`;

  /* ---------- P2-2: GET /team/server-key only with the preview on ---------- */
  const keyPath = H.teamServerKeyFile();
  const off = await fetch(`${SRV}/team/server-key`).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
  check('P2-2: preview off: GET /team/server-key answers 404 and creates no team-server-key.json', off.status === 404 && !fs.existsSync(keyPath), `${off.status} ${JSON.stringify(off.json)} exists=${fs.existsSync(keyPath)}`);
  process.env.LEEWAY_TEAM_GRANTS = 'preview';
  const on = await fetch(`${SRV}/team/server-key`).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
  const TEAM_KEY = H.teamServerKey().publicKey;
  check('P2-2: preview on: it answers 200 with the team key (created on first use)', on.status === 200 && on.json?.public_key === TEAM_KEY && fs.existsSync(keyPath));

  // two stored team grants (alice proposes, alice and bob vote): one to revoke through the stub, one directly
  const stored = (cp) => { const p = G.proposeTeamGrant('grant', { counterparty: cp, maxUsdTotal: 40, hours: 2, agent: 'ops' }, { proposer: 'alice', by: 'cli:alice' }); G.voteTeamGrant(p.id, 'approve', local('alice')); G.voteTeamGrant(p.id, 'approve', local('bob')); return p.id; };
  const g1 = stored('0x' + '1'.repeat(40)), g2 = stored('0x' + '2'.repeat(40));
  const status = (id) => G.teamGrantInfo(id)?.stored?.status;
  check('setup: two active team grants', status(g1) === 'active' && status(g2) === 'active', `${status(g1)} ${status(g2)}`);

  // a stub between the CLI and the server that forwards everything and strips the receipt from the answers
  stub = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const up = http.request({ host: '127.0.0.1', port: server.address().port, path: req.url, method: req.method, headers: req.headers }, (r) => {
        const out = [];
        r.on('data', (c) => out.push(c));
        r.on('end', () => {
          let s = Buffer.concat(out).toString('utf8');
          try { const j = JSON.parse(s); if (j && typeof j === 'object' && 'receipt' in j) delete j.receipt; s = JSON.stringify(j); } catch { /* not JSON: as is */ }
          res.writeHead(r.statusCode, { 'Content-Type': 'application/json' });
          res.end(s);
        });
      });
      up.end(Buffer.concat(chunks));
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const STUB = `http://127.0.0.1:${stub.address().port}`;
  const as = ['--as', 'carol', '--key-file', carolKey];

  /* ---------- P2-1: exit codes after network and crypto work ---------- */
  const unconf = await run(['grant', 'revoke', g1, ...as, '--server', STUB, '--server-key', TEAM_KEY]);
  check('P2-1: `grant revoke --server` through a stub that strips the receipt exits 2 with the UNCONFIRMED warning, no "Assertion failed"', unconf.code === 2 && /revocation UNCONFIRMED/.test(unconf.err) && /no signed receipt/.test(unconf.err) && !/\brevoked:/.test(unconf.out) && clean(unconf), `exit ${unconf.code} · ${unconf.all.trim().slice(-300)}`);
  const again = await run(['grant', 'revoke', g1, ...as, '--server', SRV, '--server-key', TEAM_KEY]);
  check('P2-1: revoking an already-revoked grant exits 1 with the server\'s reason, no "Assertion failed"', again.code === 1 && /already revoked/.test(again.err) && clean(again), `exit ${again.code} · ${again.all.trim().slice(-300)}`);
  const conf = await run(['grant', 'revoke', g2, ...as, '--server', SRV, '--server-key', TEAM_KEY]);
  check('P2-1: a confirmed revocation exits 0 ("receipt verified")', conf.code === 0 && /revoked: .*receipt verified/.test(conf.out) && status(g2) === 'revoked' && clean(conf), `exit ${conf.code} · ${conf.all.trim().slice(-300)}`);

  /* ---------- P2-3: --server subcommands without the local flag; the server enforces the preview ---------- */
  check('P2-3: the revocations above ran with LEEWAY_TEAM_GRANTS off on carol\'s machine (the server has it on)', cliEnv().LEEWAY_TEAM_GRANTS === '' && conf.code === 0);
  const list = await run(['grant', 'proposals', ...as, '--server', SRV]);
  check('P2-3: `grant proposals --server` runs without the local flag', list.code === 0 && /No pending team grant proposals/.test(list.out), `exit ${list.code} · ${list.all.trim().slice(-200)}`);
  process.env.LEEWAY_TEAM_GRANTS = '';
  const srvOff = await run(['grant', 'proposals', ...as, '--server', SRV]);
  const srvOffRevoke = await run(['session', 'revoke', 'S0123456789ABCDEF', ...as, '--server', SRV]);
  check('P2-3: the server with the preview off: "distributed-team grants are off on that server", exit 1, no "Assertion failed"', [srvOff, srvOffRevoke].every((r) => r.code === 1 && /distributed-team grants are off on that server/.test(r.err) && clean(r)), `${srvOff.code},${srvOffRevoke.code} · ${srvOff.err.trim().slice(-200)}`);
  process.env.LEEWAY_TEAM_GRANTS = 'preview';
  const here = await run(['grant', 'proposals', '--as', 'carol']);
  const herePropose = await run(['session', 'propose', '--budget', '5', '--per-payment', '1', '--merchant', 'api.example.com', '--hours', '2', '--as', 'carol']);
  check('P2-3: without a server and with the flag off here, the subcommands refuse "on this machine" (exit 1) before any passphrase', [here, herePropose].every((r) => r.code === 1 && r.err.includes('distributed-team grants are off on this machine (LEEWAY_TEAM_GRANTS=preview)') && !/Passphrase/.test(r.err)), `${here.code},${herePropose.code} · ${here.err.trim()}`);

  /* ---------- receipts beyond revocations: proposals, votes and withdrawals (the API, in process) ---------- */
  {
    const PIN = H.teamServerKey().publicKey;
    const L = () => fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const HOST = new URL(SRV).host;
    const statusOfP = (id) => G.teamGrantInfo(id)?.proposal?.status;
    const inLedger = (e) => e && L().some((x) => x.seq === e.seq && x.hash === e.hash && x.kind === e.kind);
    const pr = await H.remoteGrantPropose(SRV, signed('bob'), 'grant', terms('d'), { serverKey: PIN });
    check('receipt: `grant propose --server`: the proposal receipt verifies (team_grant_proposed entry bound to the checked terms, in the ledger)', pr.proposal?.confirmed === true && pr.proposal.entry.kind === 'team_grant_proposed' && pr.proposal.entry.target === pr.id && pr.proposal.entry.bound === pr.ref.hash && inLedger(pr.proposal.entry), JSON.stringify(pr.proposal));
    check('receipt: … and the proposer\'s own vote receipt (the approval_vote entry of that signature)', pr.confirmed === true && pr.entry.kind === 'approval_vote' && pr.entry.approver === 'bob' && pr.entry.decision === 'approve' && inLedger(pr.entry) && H.recordedReport('vote', pr, pr.id, SRV).ok && /^G[0-9A-F]{16}: vote recorded \(receipt verified: ledger entry #\d+\)$/.test(H.recordedReport('vote', pr, pr.id, SRV).text), H.recordedReport('vote', pr, pr.id, SRV).text);
    const vb = await H.remoteGrantVote(SRV, signed('alice'), pr.id, 'approve', { serverKey: PIN });
    check('receipt: the vote that meets the quorum: confirmed, with the grant_created entry it caused', vb.status === 'approved' && vb.confirmed === true && vb.entry.approver === 'alice' && vb.created?.kind === 'grant_created' && vb.created.grant === pr.id && inLedger(vb.created) && /grant_created ledger entry #\d+/.test(H.recordedReport('vote', vb, pr.id, SRV).text), JSON.stringify(vb.created));
    const pw = G.proposeTeamGrant('grant', terms('e'), { proposer: 'carol', by: 'cli:carol' });
    const wd = await H.remoteGrantWithdraw(SRV, signed('alice'), pw.id, { serverKey: PIN });
    check('receipt: a withdrawal: confirmed (the signed deny in the ledger, status denied)', wd.status === 'denied' && wd.confirmed === true && wd.entry.decision === 'deny' && wd.entry.approver === 'alice' && inLedger(wd.entry) && /withdrawal recorded \(receipt verified: ledger entry #\d+\)/.test(H.recordedReport('withdrawal', wd, pw.id, SRV).text));
    // a relay between the CLI and the server (forwarding the Host header it was called with, so the server accepts the
    // signed requests) that changes the answers
    let mode = 'strip', lastReceipt = null, fakeId = null;
    const relay = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => {
        const up = http.request({ host: '127.0.0.1', port: server.address().port, path: req.url, method: req.method, headers: req.headers }, (r) => {
          const out = [];
          r.on('data', (d) => out.push(d));
          r.on('end', () => {
            let j = null;
            try { j = JSON.parse(Buffer.concat(out).toString('utf8')); } catch { /* as is */ }
            if (j && j.receipt) {
              const mine = JSON.parse(JSON.stringify(j.receipt));
              if (mode === 'strip') delete j.receipt;
              if (mode === 'status') j.status = 'approved';
              if (mode === 'tamper') j.receipt.payload.vote.seq += 1;
              if (mode === 'old' && lastReceipt) j.receipt = lastReceipt;
              // Z-N1: the unsigned parts of a genuine answer rewritten (the receipt itself untouched)
              if (mode === 'id' && /\/vote$/.test(req.url)) j.id = fakeId;
              if (mode === 'record') j.record = { ...j.record, maxUsdTotal: 90 };
              if (mode === 'nostatus') delete j.status;
              lastReceipt = mine;
            }
            res.writeHead(r.statusCode, { 'Content-Type': 'application/json' });
            res.end(j ? JSON.stringify(j) : Buffer.concat(out));
          });
        });
        up.end(Buffer.concat(chunks));
      });
    });
    await new Promise((r) => relay.listen(0, '127.0.0.1', r));
    const RELAY = `http://127.0.0.1:${relay.address().port}`;
    try {
      const mk = (cp, who = 'carol') => G.proposeTeamGrant('grant', terms(cp), { proposer: who, by: `cli:${who}` });
      const q1 = mk('a');
      const s1 = await H.remoteGrantVote(RELAY, signed('alice'), q1.id, 'deny', { serverKey: PIN });
      const r1 = H.recordedReport('vote', s1, q1.id, RELAY);
      check('receipt: a relay that strips the receipt: the vote is UNCONFIRMED (the report warns, never says recorded)', s1.confirmed === false && /no signed receipt/.test(s1.why) && !r1.ok && /vote UNCONFIRMED/.test(r1.text) && !/recorded \(/.test(r1.text) && /1\.0\.2 signs receipts for revocations only/.test(r1.text), r1.text);
      check('receipt: (the server did record that vote: the warning is about what the CLI can prove)', statusOfP(q1.id) === 'denied');
      const q2 = mk('b', 'bob');
      const s2 = await H.remoteGrantVote(SRV, signed('alice'), q2.id, 'approve', { serverKey: spki(keypair()) });
      check('receipt: pinned to another key (a wrong --server-key): UNCONFIRMED', s2.confirmed === false && /another key than the one pinned/.test(s2.why), s2.why);
      const s3 = await H.remoteGrantVote(SRV, signed('carol'), q2.id, 'approve');
      check('receipt: no key pinned for the server: UNCONFIRMED, and the CLI says how to pin it', s3.confirmed === false && /no team key is pinned/.test(s3.why) && /team join/.test(s3.why));
      mode = 'status';
      const q4 = mk('f');
      const s4 = await H.remoteGrantVote(RELAY, signed('alice'), q4.id, 'approve', { serverKey: PIN });
      check('receipt: an answer that claims "approved" while the receipt signs "pending": UNCONFIRMED', s4.confirmed === false && /the answer says approved, the receipt says pending/.test(s4.why), s4.why);
      mode = 'tamper';
      const s5 = await H.remoteGrantWithdraw(RELAY, signed('bob'), q4.id, { serverKey: PIN });
      check('receipt: a receipt edited on the way (one field changed): the signature fails, UNCONFIRMED', s5.confirmed === false && /signature does not verify/.test(s5.why), s5.why);
      mode = 'old';
      const s6 = await H.remoteGrantPropose(RELAY, signed('bob'), 'grant', terms('8'), { serverKey: PIN });
      check('receipt: an earlier genuine receipt replayed for another request: UNCONFIRMED (another kind of request, another nonce)', s6.proposal.confirmed === false && s6.confirmed === false && /another (kind of )?request/.test(s6.proposal.why) && /another request|another kind/.test(s6.why), `${s6.proposal.why} · ${s6.why}`);
      G.voteTeamGrant(s6.id, 'deny', { ...local('alice'), withdraw: true });
      // Z-N1: every id, record and status the CLI prints comes from what the receipt verifies
      mode = 'id'; fakeId = pr.id;
      const s7 = await H.remoteGrantPropose(RELAY, signed('bob'), 'grant', terms('7'), { serverKey: PIN });
      const r7 = [H.recordedReport('proposal', s7.proposal, s7.id, RELAY), H.recordedReport('vote', s7, s7.id, RELAY)];
      check('Z-N1: a relay that rewrites the id of a genuine vote answer: the vote is UNCONFIRMED and nothing printed names the other proposal', s7.proposal.confirmed === true && s7.confirmed === false && /another proposal|names/.test(s7.why) && s7.id === s7.proposal.receiptId && s7.id !== pr.id && !r7[1].ok && r7.every((r) => !r.text.includes(pr.id)), `${s7.why} · ${r7.map((r) => r.text).join(' | ')}`);
      mode = 'record';
      const qx = mk('6', 'alice');
      const s8 = await H.remoteGrantVote(RELAY, signed('bob'), qx.id, 'approve', { serverKey: PIN });
      check('Z-N1: a genuine receipt with the terms in the answer rewritten (a wider amount): UNCONFIRMED', s8.confirmed === false && /terms/.test(s8.why), s8.why);
      mode = 'nostatus';
      const s9 = await H.remoteGrantWithdraw(RELAY, signed('carol'), qx.id, { serverKey: PIN });
      check('Z-N1: a genuine receipt with the status in the answer removed: UNCONFIRMED (the status is required)', s9.confirmed === false && /status/.test(s9.why), s9.why);
      // the same genuine receipt checked as another action, or for another approver, does not confirm either
      const good = await (async () => { mode = 'none'; const q = mk('9'); const nonce = 'f'.repeat(32); const sig = G.signTeamGrantVote(K.bob.privateKey, 'bob', 'grant', q.id, q.record, q.ref, 'deny').sig; const r = await fetch(`${SRV}/team/grants/${q.id}/vote`, { method: 'POST', headers: { Authorization: H.signAuthV2(signed('bob'), { method: 'POST', path: `/team/grants/${q.id}/vote`, host: HOST, body: JSON.stringify({ approver: 'bob', decision: 'deny', sig }), nonce }), 'Content-Type': 'application/json' }, body: JSON.stringify({ approver: 'bob', decision: 'deny', sig }) }).then((x) => x.json()); return { q, r, sig, nonce }; })();
      const base = { pin: PIN, host: HOST, subject: 'grant', id: good.q.id, approver: 'bob', sig: good.sig, nonce: good.nonce, decision: 'deny', hash: good.q.ref.hash, status: good.r.status };
      check('receipt: (sanity) a genuine vote receipt verifies as the vote it is', H.verifyTeamReceipt(good.r.receipt, { ...base, action: 'vote' }).confirmed === true);
      check('receipt: … but not as a withdrawal, a revocation, for another approver or another decision', H.verifyTeamReceipt(good.r.receipt, { ...base, action: 'withdraw' }).confirmed === false && H.verifyTeamReceipt(good.r.receipt, { ...base, action: 'revoke' }).confirmed === false && H.verifyTeamReceipt(good.r.receipt, { ...base, action: 'vote', approver: 'alice' }).confirmed === false && H.verifyTeamReceipt(good.r.receipt, { ...base, action: 'vote', decision: 'approve' }).confirmed === false);
      check('receipt: the receipt format: action, host, request (approver, signature hash, nonce), status, the ledger entries', good.r.receipt.payload.action === 'vote' && good.r.receipt.payload.host === HOST && good.r.receipt.payload.request.approver === 'bob' && good.r.receipt.payload.request.nonce === good.nonce && good.r.receipt.payload.status === 'denied' && good.r.receipt.payload.vote.bound === good.q.ref.hash && good.r.receipt.payload.server_key === PIN);
    } finally { relay.close(); }
  }

  /* ---------- receipts: `grant approve | deny | propose | withdraw --server` as a process, exit codes ---------- */
  {
    const pending = (cp, who) => { const p = G.proposeTeamGrant('grant', terms(cp), { proposer: who, by: `cli:${who}` }); G.voteTeamGrant(p.id, 'approve', local(who)); return p.id; };
    const a1 = pending('3', 'alice');
    const stripped = await run(['grant', 'approve', a1, ...as, '--server', STUB, '--server-key', TEAM_KEY]);
    check('receipt CLI: `grant approve --server` through a stub that strips the receipt: exit 2, "vote UNCONFIRMED", never "recorded", no "Assertion failed"', stripped.code === 2 && /vote UNCONFIRMED/.test(stripped.err) && /no signed receipt/.test(stripped.err) && !/recorded \(/.test(stripped.out) && clean(stripped), `exit ${stripped.code} · ${stripped.all.trim().slice(-300)}`);
    const b1 = pending('4', 'bob');
    const voted = await run(['grant', 'approve', b1, ...as, '--server', SRV, '--server-key', TEAM_KEY]);
    check('receipt CLI: a verified vote: exit 0, "vote recorded (receipt verified: ledger entry #N)" and the grant_created entry it caused', voted.code === 0 && new RegExp(`${b1}: vote recorded \\(receipt verified: ledger entry #\\d+\\); grant_created ledger entry #\\d+`).test(voted.out) && status(b1) === 'active' && clean(voted), `exit ${voted.code} · ${voted.all.trim().slice(-300)}`);
    const a2 = pending('5', 'alice');
    const wrong = await run(['grant', 'deny', a2, ...as, '--server', SRV, '--server-key', spki(keypair())]);
    check('receipt CLI: a receipt signed by another key than the one given: exit 2, UNCONFIRMED', wrong.code === 2 && /vote UNCONFIRMED/.test(wrong.err) && /another key than the one pinned/.test(wrong.err) && clean(wrong), `exit ${wrong.code} · ${wrong.all.trim().slice(-300)}`);
    const prop = await run(['grant', 'propose', '0x' + '6'.repeat(40), '40', '2', '--agent', 'ops', ...as, '--server', SRV, '--server-key', TEAM_KEY]);
    const pid = /\b(G[0-9A-F]{16}) pending/.exec(prop.out)?.[1];
    check('receipt CLI: `grant propose --server`: exit 0, the proposal and the proposer\'s vote both "recorded (receipt verified: …)"', prop.code === 0 && pid && new RegExp(`${pid}: proposal recorded \\(receipt verified: ledger entry #\\d+\\)`).test(prop.out) && new RegExp(`${pid}: vote recorded \\(receipt verified: ledger entry #\\d+\\)`).test(prop.out) && clean(prop), `exit ${prop.code} · ${prop.all.trim().slice(-300)}`);
    const wd = await run(['grant', 'withdraw', pid ?? 'G0000000000000000', ...as, '--server', SRV, '--server-key', TEAM_KEY]);
    check('receipt CLI: `grant withdraw --server`: exit 0, "withdrawal recorded (receipt verified: …)"', wd.code === 0 && /withdrawal recorded \(receipt verified: ledger entry #\d+\)/.test(wd.out) && G.teamGrantInfo(pid)?.proposal?.status === 'denied' && clean(wd), `exit ${wd.code} · ${wd.all.trim().slice(-300)}`);
  }

  /* ---------- P3-3: the help text lists the subcommands only with the preview on ---------- */
  const subs = /grant propose <counterparty>[\s\S]*grant approve\|deny\|withdraw\|revoke <id>[\s\S]*grant proposals[\s\S]*session propose --budget[\s\S]*session approve\|deny\|withdraw\|revoke <id>[\s\S]*session proposals/;
  const helpOn = await run(['--help'], { env: cliEnv({ LEEWAY_TEAM_GRANTS: 'preview' }), input: '' });
  const grantHelpOn = await run(['grant', '--help'], { env: cliEnv({ LEEWAY_TEAM_GRANTS: 'preview' }), input: '' });
  check('P3-3: with LEEWAY_TEAM_GRANTS=preview, `--help` lists grant|session propose|approve|deny|withdraw|revoke|proposals', helpOn.code === 0 && subs.test(helpOn.out), helpOn.out.slice(0, 200));
  check('P3-3: … and `grant --help` lists the grant ones', grantHelpOn.code === 0 && /grant propose </.test(grantHelpOn.out) && /grant approve\|deny\|withdraw\|revoke <id>/.test(grantHelpOn.out) && /grant proposals/.test(grantHelpOn.out) && /usage: leeway-mcp grant <counterparty>/.test(grantHelpOn.out), grantHelpOn.out);
  const helpOff = await run(['--help'], { input: '' });
  const grantHelpOff = await run(['grant', '--help'], { input: '' });
  check('P3-3: with the preview off, neither lists them', helpOff.code === 0 && grantHelpOff.code === 0 && !/(grant|session) (propose|approve|proposals)|withdraw/.test(helpOff.out + grantHelpOff.out) && /usage: leeway-mcp grant <counterparty>/.test(grantHelpOff.out), grantHelpOff.out);
} catch (e) {
  console.error(e);
  failed++;
} finally {
  server?.close();
  stub?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\nteam grants CLI (preview): ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
