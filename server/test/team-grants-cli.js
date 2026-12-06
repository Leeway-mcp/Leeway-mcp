// The team-grant CLI end to end (distributed-team grants, preview; docs/TEAM.md section 7), spawned as a real process
// against a team API on loopback: exit codes on the paths that end after network and crypto work (an unconfirmed
// revocation exits 2, a refused one 1, without a libuv abort on Windows: review P2-1), GET /team/server-key only with
// the preview on (P2-2), the --server subcommands without the local flag (the server enforces it, P2-3), and the help
// text listing the subcommands only with the preview on (P3-3). The approver's passphrase is typed on a piped stdin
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
