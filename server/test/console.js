// Owner console test: `leeway-mcp doctor` checklist and exit codes, secret masking, and the
// read-only /dashboard on the HTTP transport (auth, headers, JSON shape, self-contained HTML).
// Offline except one doctor run that probes a mainnet RPC; its result does not change the outcome.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-console-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address;
const agentToken = 'agent-token-0123456789abcdef', ownerToken = 'owner-token-fedcba9876543210';
const BASE = {
  ...process.env, LEEWAY_AGENT_KEY: key, LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'),
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_EXECUTION: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_HTTP_TOKEN: '', LEEWAY_ADMIN_TOKEN: '', LEEWAY_HTTP_HOST: '', LEEWAY_COUNTERPARTY_LIMITS: 'api.example.com=5,0x000000000000000000000000000000000000dead=20',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
};
// an empty limit would read as 0, so inherited limits are removed rather than blanked
for (const k of Object.keys(BASE)) if (/^LEEWAY_(.*_USD|MAX_.*|REQUIRE_APPROVAL|LEDGER_LOG|ACCOUNT|EXECUTION_CHAINS)$/.test(k)) delete BASE[k];
// a healthy config has no LEEWAY_UNKEYED_OWNER opt-out (npm test sets it for older suites; doctor reports it)
delete BASE.LEEWAY_UNKEYED_OWNER;
const doctor = (env) => {
  const r = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: { ...BASE, ...env }, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: r.stdout + r.stderr };
};
const line = (out, mark, label) => out.split('\n').find((l) => l.trimStart().startsWith(`${mark} ${label}`));

/* ---------- sample data: the test process writes the same ledger and approval store ---------- */
Object.assign(process.env, { LEEWAY_LEDGER: BASE.LEEWAY_LEDGER, LEEWAY_GRANTS: BASE.LEEWAY_GRANTS, LEEWAY_SESSIONS: BASE.LEEWAY_SESSIONS, LEEWAY_APPROVALS: BASE.LEEWAY_APPROVALS, LEEWAY_COUNTERPARTY_LIMITS: BASE.LEEWAY_COUNTERPARTY_LIMITS });
const { record, verifyLedger } = await import('../src/policy.js');
const { createApproval, decide } = await import('../src/approvals.js');
const DAY = 864e5;
record({ valueUsd: 7.5, counterparty: 'kyberswap', memo: 'swap', now: Date.now() - 3 * DAY });
record({ valueUsd: 2, counterparty: 'api.example.com', memo: 'x402', now: Date.now() - DAY });
record({ valueUsd: 0.4, counterparty: 'api.example.com', memo: 'x402' });
record({ valueUsd: 3.1, counterparty: '0x000000000000000000000000000000000000dead', memo: 'tx' });
const pend = createApproval({ kind: 'x402', params: { u: 1 }, summary: 'Pay $12 USDC to api.example.com', valueUsd: 12, reasons: ['above per-tx'], counterparty: 'api.example.com' });
const done = createApproval({ kind: 'tx', params: { u: 2 }, summary: 'transfer → 0x000000000000000000000000000000000000dead on base-sepolia', valueUsd: 30, reasons: ['above per-tx'], counterparty: '0x000000000000000000000000000000000000dead' });
decide(done.id, 'deny', 'cli');
// red team 1.8.0 re-test N7: agent text with a bidi override and a zero-width space, and a value Leeway could not read
const odd = createApproval({ kind: 'proxy_mcp', params: { u: 3 }, summary: 'MCP w/send: amount unknown USDC to pay\u202emoc.evil', valueUsd: 0, reasons: ['no amount'], counterparty: 'a\u200bb', details: { out: [], in: [], approvals: [], value_unknown: true, warnings: [] } });
decide(odd.id, 'deny', 'cli');

/* ---------- doctor: healthy config ---------- */
const good = doctor({ LEEWAY_HTTP_TOKEN: agentToken, LEEWAY_ADMIN_TOKEN: ownerToken });
check('doctor: healthy config exits 0', good.code === 0, good.out.trim().split('\n').at(-1));
check('doctor: node, limits, velocity and budgets reported', ['node', 'policy limits', 'velocity limits', 'counterparty budgets'].every((l) => line(good.out, '✓', l)) && /api\.example\.com \$5\.00/.test(good.out));
check('doctor: wallet address shown, key never printed', line(good.out, '✓', 'wallet')?.includes(agent) && !good.out.includes(key.slice(2)) && !good.out.includes(key.slice(10, 30)), line(good.out, '✓', 'wallet')?.trim());
check('doctor: ledger verified with today\'s spend', /chain intact/.test(line(good.out, '✓', 'ledger') || '') && /\$3\.50 of \$50\.00/.test(line(good.out, '✓', 'today') || ''));
check('doctor: approvals store with pending count', /1 pending/.test(line(good.out, '✓', 'approvals store') || ''));
check('doctor: local dashboard URL with masked token', /\/dashboard\?token=<LEEWAY_ADMIN_TOKEN> · token owne…/.test(line(good.out, '✓', 'local dashboard') || ''));
check('doctor: tokens masked to 4 chars', !good.out.includes(agentToken) && !good.out.includes(ownerToken) && good.out.includes('agen…'));
check('doctor: CLI-only approvals is a warning with a fix', Boolean(line(good.out, '!', 'approval channel')) && /fix: (?:run `leeway-mcp owner-key init`[^\n]*and )?set LEEWAY_TELEGRAM_BOT_TOKEN/.test(good.out));
// no owner key and no opt-out: the CLI refuses to approve, so "CLI only" alone would promise a channel that does not work
check('doctor, no owner key: the approval-channel row says the CLI needs an owner key, and the fix starts with owner-key init', /CLI only, and the CLI needs an owner key/.test(line(good.out, '!', 'approval channel') || '') && /fix: run `leeway-mcp owner-key init` in your own terminal/.test(good.out), line(good.out, '!', 'approval channel'));
const optRow = line(doctor({ LEEWAY_HTTP_TOKEN: agentToken, LEEWAY_ADMIN_TOKEN: ownerToken, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }).out, '!', 'approval channel') || '';
check('doctor, opt-out: the row stays "CLI only: `leeway-mcp approve <id>` on this machine"', /CLI only: `leeway-mcp approve <id>` on this machine/.test(optRow) && !/needs an owner key/.test(optRow), optRow);

/* ---------- doctor: problems ---------- */
const lines = fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n');
const tampered = path.join(dir, 'tampered.jsonl');
fs.writeFileSync(tampered, [lines[0], lines[1].replace('"valueUsd":2', '"valueUsd":0.2'), ...lines.slice(2)].join('\n'));
const tg = '987654321:AAH-secret-telegram-token-value';
const badRun = doctor({
  LEEWAY_LEDGER_LOG: tampered, LEEWAY_DAILY_LIMIT_USD: 'lots', LEEWAY_TELEGRAM_BOT_TOKEN: tg, LEEWAY_HTTP_TOKEN: 'short-token',
  LEEWAY_HTTP_HOST: '0.0.0.0', LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base,nowhere', LEEWAY_APPROVAL_WEBHOOK: 'http://hooks.example.com/secret/path?k=1',
});
check('doctor: problems exit 1', badRun.code === 1, badRun.out.trim().split('\n').at(-1));
check('doctor: broken ledger names the first bad seq', /broken at seq 2/.test(line(badRun.out, '✗', 'ledger') || ''), line(badRun.out, '✗', 'ledger')?.split('·').at(-1)?.trim());
check('doctor: invalid limit is a problem', /LEEWAY_DAILY_LIMIT_USD/.test(line(badRun.out, '✗', 'policy limits') || ''));
check('doctor: telegram without chat id, token masked', /bot token 9876… set, chat id missing/.test(line(badRun.out, '✗', 'telegram') || '') && !badRun.out.includes(tg) && !badRun.out.includes('secret-telegram'));
check('doctor: short agent token is a problem', Boolean(line(badRun.out, '✗', 'http transport')) && !badRun.out.includes('short-token'));
check('doctor: 0.0.0.0 without owner token warns', Boolean(line(badRun.out, '!', 'http bind')));
check('doctor: mainnet execution warns, unknown chain flagged', /! execution +base · MAINNET enabled: base/.test(badRun.out) && /unknown, ignored: nowhere/.test(badRun.out));
check('doctor: RPC probed per enabled chain', /rpc base /.test(badRun.out), (line(badRun.out, '✓', 'rpc base') || line(badRun.out, '✗', 'rpc base') || '').trim());
check('doctor: webhook path and query hidden, plain http warned', /http:\/\/hooks\.example\.com\/… is not https/.test(badRun.out) && !badRun.out.includes('secret/path'));
check('doctor: every problem has a fix line', badRun.out.split('\n').every((l, i, a) => !/^\s+[✗!] /.test(l) || /^\s+fix: /.test(a[i + 1] || '')));
check('the doctor run left the ledger valid', verifyLedger().ok);

/* ---------- doctor: isolation signals (docs/ISOLATION.md) ---------- */
const { isolationSignals } = await import('../src/console.js');
const erofs = () => { const e = new Error('read-only'); e.code = 'EROFS'; throw e; };
const none = () => false, noCgroup = () => { throw new Error('ENOENT'); };
const dock = isolationSignals({ env: {}, exists: (f) => f === '/.dockerenv', read: noCgroup, access: erofs });
check('isolation: /.dockerenv is a container, EROFS means a read-only root', dock.container === 'docker (/.dockerenv)' && dock.rootFs === 'read-only' && dock.dockerSocket === null);
// `docker run --read-only` as uid 65532: "/" is bind-remounted ro, the overlay superblock stays rw, so access(2)
// answers EACCES (permissions come first), not EROFS. The mount table must still report a read-only root.
const { rootMountReadOnly } = await import('../src/console.js');
const roMounts = '1180 1100 0:290 / / ro,relatime master:640 - overlay overlay rw,lowerdir=/l,upperdir=/u,workdir=/w\n1181 1180 0:293 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw\n1190 1180 0:300 / /data rw,relatime - ext4 /dev/sda1 rw\n';
const rwMounts = roMounts.replace('/ / ro,relatime', '/ / rw,relatime');
const eacces = () => { const e = new Error('denied'); e.code = 'EACCES'; throw e; };
const readMounts = (text) => (f) => { if (f === '/proc/self/mountinfo') return text; throw new Error('ENOENT'); };
check('rootMountReadOnly: per-mount ro, superblock ro, rw, the last entry for "/" wins, no entry is null',
  rootMountReadOnly(roMounts) === true && rootMountReadOnly(rwMounts) === false
  && rootMountReadOnly('22 1 8:1 / / rw,relatime - ext4 /dev/sda1 ro,errors=remount-ro\n') === true
  && rootMountReadOnly(`${roMounts}1300 1180 0:310 / / rw,relatime - overlay overlay rw\n`) === false
  && rootMountReadOnly('1181 1180 0:293 / /proc rw - proc proc rw\n') === null && rootMountReadOnly('') === null);
check('isolation: docker --read-only as a non-root user (EACCES on "/") is a read-only root, from the mount table',
  isolationSignals({ env: {}, exists: (f) => f === '/.dockerenv', read: readMounts(roMounts), access: eacces }).rootFs === 'read-only');
check('isolation: a read-write root this user cannot write stays "not writable by this user"',
  isolationSignals({ env: {}, exists: (f) => f === '/.dockerenv', read: readMounts(rwMounts), access: eacces }).rootFs === 'not writable by this user'
  && isolationSignals({ env: {}, exists: (f) => f === '/.dockerenv', read: readMounts(rwMounts), access: () => {} }).rootFs === 'writable');
const sock = isolationSignals({ env: {}, exists: (f) => f === '/.dockerenv' || f === '/var/run/docker.sock', read: noCgroup, access: () => {} });
check('isolation: writable root and a mounted Docker socket are reported', sock.rootFs === 'writable' && sock.dockerSocket === '/var/run/docker.sock');
const cg = isolationSignals({ env: {}, exists: none, read: () => '0::/system.slice/docker-abc.scope\n', access: erofs });
check('isolation: cgroup and podman markers count, a plain host does not', cg.container === 'docker (/proc/1/cgroup)'
  && isolationSignals({ env: {}, exists: (f) => f === '/run/.containerenv', read: noCgroup, access: erofs }).container?.startsWith('podman')
  && isolationSignals({ env: {}, exists: none, read: () => '0::/user.slice/session-2.scope\n', access: () => {} }).container === null);
if (typeof process.getuid === 'function') {
  const me = process.getuid();
  check('isolation: started via sudo by another uid is a separate user, by the same uid is not',
    isolationSignals({ env: { SUDO_UID: String(me + 1), SUDO_USER: 'owner', USER: 'leeway' }, exists: none, read: noCgroup }).separateUser?.from === me + 1
    && isolationSignals({ env: { SUDO_UID: String(me) }, exists: none, read: noCgroup }).separateUser === null);
}
const ctr = doctor({ container: 'podman', LEEWAY_HTTP_TOKEN: agentToken, LEEWAY_ADMIN_TOKEN: ownerToken });
const ctrLine = line(ctr.out, '✓', 'isolation') || line(ctr.out, '!', 'isolation') || '';
check('doctor: a container signal is reported, never as a guarantee', /container: podman \(\$container\)/.test(ctrLine) && /Docker daemon|read-only root|non-root/.test(ctr.out), ctrLine.trim());
const host = isolationSignals();
if (!host.container && !host.separateUser) check('doctor: no signal is a warning that points to the isolation guide', /no container or separate-user signal/.test(line(good.out, '!', 'isolation') || '') && /ISOLATION\.md/.test(good.out));

/* ---------- dashboard over HTTP ---------- */
const startHttp = async (env) => {
  const port = 39500 + Math.floor(Math.random() * 400);
  const srv = spawn(process.execPath, ['src/index.js', 'http', '--port', String(port)], { env: { ...BASE, LEEWAY_HTTP_TOKEN: agentToken, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  await new Promise((r, j) => { srv.stderr.on('data', (d) => { if (String(d).includes('ready')) r(); }); setTimeout(() => j(new Error('http server did not start')), 40000); });
  return { srv, url: `http://127.0.0.1:${port}` };
};

const off = await startHttp({});
const r404 = await fetch(`${off.url}/dashboard`), d404 = await fetch(`${off.url}/dashboard/data`, { headers: { Authorization: `Bearer ${agentToken}` } });
check('dashboard: 404 when no owner token is configured', r404.status === 404 && d404.status === 404);

/* ---------- doctor --health (the Docker HEALTHCHECK) ---------- */
const health = (env, extra = []) => { const r = spawnSync(process.execPath, ['src/index.js', 'doctor', '--health', ...extra], { env: { ...BASE, ...env }, encoding: 'utf8', timeout: 60000 }); return { code: r.status, out: r.stdout + r.stderr }; };
const offPort = new URL(off.url).port;
const hOk = health({ LEEWAY_HTTP_TOKEN: agentToken, PORT: offPort, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_TELEGRAM_BOT_TOKEN: tg, LEEWAY_TELEGRAM_CHAT_ID: '1' });
check('doctor --health: healthy against the running HTTP server, offline (no RPC, no Telegram), prints only problems', hOk.code === 0 && /doctor --health/.test(hOk.out) && !/rpc base-sepolia|telegram|✓|^\s+! /m.test(hOk.out) && !hOk.out.includes(tg), hOk.out.trim().split('\n').at(-1));
const hDown = health({ LEEWAY_HTTP_TOKEN: agentToken, PORT: '1' });
check('doctor --health: nothing answering on the HTTP port is unhealthy (exit 1)', hDown.code === 1 && /✗ health .*unreachable/.test(hDown.out));
const hProbe = health({}, ['--probe', `${off.url}/health`]);
const hBadProbe = health({}, ['--probe', 'http://example.com/health']);
check('doctor --health --probe: a loopback URL is probed, any other is refused', hProbe.code === 0 && hBadProbe.code === 1 && /not an http URL on this machine/.test(hBadProbe.out));
check('doctor --health in stdio mode: offline checks only, healthy', health({}).code === 0);
const hBadCfg = health({ LEEWAY_DAILY_LIMIT_USD: 'lots' });
check('doctor --health: an invalid setting is unhealthy and named', hBadCfg.code === 1 && /LEEWAY_DAILY_LIMIT_USD/.test(hBadCfg.out));
off.srv.kill();

const on = await startHttp({ LEEWAY_ADMIN_TOKEN: ownerToken });
const u = on.url;
const noTok = await fetch(`${u}/dashboard/data`);
const wrong = await fetch(`${u}/dashboard/data`, { headers: { Authorization: 'Bearer owner-token-wrong-guess-000' } });
const asAgent = await fetch(`${u}/dashboard/data`, { headers: { Authorization: `Bearer ${agentToken}` } });
const viaQuery = await fetch(`${u}/dashboard/data?token=${ownerToken}`);
check('dashboard data: 401 without, with a wrong, or with the agent token', noTok.status === 401 && wrong.status === 401 && asAgent.status === 401);
check('dashboard data: the token is not accepted in the query', viaQuery.status === 401);
const loginPage = await fetch(`${u}/dashboard`);
const loginHtml = await loginPage.text();
check('dashboard page: 401 without token, no data in the body', loginPage.status === 401 && !loginHtml.includes(dir) && !loginHtml.includes(agent) && !loginHtml.includes('kyberswap'));

const res = await fetch(`${u}/dashboard/data`, { headers: { Authorization: `Bearer ${ownerToken}` } });
const d = await res.json();
const keys = ['version', 'generated_at', 'today', 'counterparties', 'velocity', 'history', 'ledger', 'approvals', 'wallet', 'policy', 'grants'];
check('dashboard data: 200 with every section', res.status === 200 && keys.every((k) => k in d), Object.keys(d).join(', '));
check('dashboard data: today vs daily limit', Math.abs(d.today.spentUsd - 3.5) < 1e-9 && d.today.limitUsd === 50 && Math.abs(d.today.remainingUsd - 46.5) < 1e-9, `$${d.today.spentUsd} of $${d.today.limitUsd}`);
const cp = Object.fromEntries(d.counterparties.map((c) => [c.counterparty, c]));
check('dashboard data: per-counterparty spend vs budget', cp['0x000000000000000000000000000000000000dead']?.spentUsd === 3.1 && cp['0x000000000000000000000000000000000000dead'].limitUsd === 20 && cp['api.example.com']?.limitUsd === 5 && Math.abs(cp['api.example.com'].spentUsd - 0.4) < 1e-9);
check('dashboard data: velocity vs maxima', d.velocity.transactions === 2 && d.velocity.maxTransactions === 20 && d.velocity.maxMicroPayments === 10);
check('dashboard data: 30-day history, oldest first', d.history.length === 30 && d.history.at(-1).day === d.today.day && d.history.at(-4).spentUsd === 7.5);
// 4 spends + the owner's two denials (approval_decided, 0.7.5) + owner_state_anchored (1.5.2: the first server start anchored the
// owner state on a ledger that already had entries, as on an upgrade) + owner_trust_seen and owner_limits_recorded (1.9.0:
// the first start of 1.9.0 on this state folder, and the limits in force at a server start)
check('dashboard data: ledger integrity', d.ledger.ok === true && d.ledger.entries === 9 && d.ledger.head.length === 12, `${d.ledger.entries} entries`);
check('dashboard data: pending and recent approvals with counterparty', d.approvals.pending[0]?.id === pend.id && d.approvals.pending[0].counterparty === 'api.example.com' && d.approvals.recent[0]?.status === 'denied');
const oddRow = [...d.approvals.pending, ...d.approvals.recent].find((a) => a.id === odd.id);
check('N7 dashboard data: agent text in the summary and counterparty is escaped (\\u202e, \\u200b), never raw', oddRow && oddRow.summary.includes('\\u202e') && !oddRow.summary.includes('\u202e') && oddRow.counterparty === 'a\\u200bb', JSON.stringify(oddRow && { s: oddRow.summary, c: oddRow.counterparty }));
check('dashboard data: wallet address and chains, no key', d.wallet.address === agent && Array.isArray(d.wallet.chains) && !JSON.stringify(d).includes(key.slice(2, 30)));
check('dashboard data: grants hidden until policy.js exports listGrants', d.grants === null || Array.isArray(d.grants));
for (const [name, r] of [['data', res], ['page 401', loginPage]]) {
  check(`headers (${name}): no-store, nosniff, no-referrer`, r.headers.get('cache-control') === 'no-store' && r.headers.get('x-content-type-options') === 'nosniff' && r.headers.get('referrer-policy') === 'no-referrer');
}

const page = await fetch(`${u}/dashboard?token=${encodeURIComponent(ownerToken)}`);
const html = await page.text();
const cspH = page.headers.get('content-security-policy') || '';
const nonce = (cspH.match(/'nonce-([^']+)'/) || [])[1];
check('dashboard page: 200 with ?token=', page.status === 200 && /text\/html/.test(page.headers.get('content-type')));
check('dashboard page: strict CSP with a per-response nonce', /default-src 'self'/.test(cspH) && /frame-ancestors 'none'/.test(cspH) && !/unsafe-inline/.test(cspH) && Boolean(nonce) && html.includes(`<script nonce="${nonce}">`) && html.includes(`<style nonce="${nonce}">`), cspH.slice(0, 60));
check('N7 dashboard page: a value Leeway could not read renders as unknown, not $0.00', html.includes("a.details&&a.details.value_unknown?'unknown'"));
check('dashboard page: no-store, nosniff, no-referrer', page.headers.get('cache-control') === 'no-store' && page.headers.get('x-content-type-options') === 'nosniff' && page.headers.get('referrer-policy') === 'no-referrer');
// the per-response CSP nonce is base64 and may contain "//x": take it out before looking for URLs
check('dashboard page: self-contained, no external URLs', !/(https?:)?\/\/[a-z0-9]/i.test(html.replace(/<!--[\s\S]*?-->/g, '').split(nonce || '\u0000').join('')) && !/\bsrc=/.test(html) && !/<link\b/i.test(html));
check('dashboard page: strips the token from the URL, keeps it in sessionStorage', html.includes('history.replaceState') && html.includes('sessionStorage') && !html.includes(ownerToken));
check('dashboard page: read-only, nothing that posts', !/method=["']?post/i.test(html) && !/method\s*:\s*['"]POST/i.test(html));
check('dashboard page: auto-refresh every 10 s', /setInterval\(load,10000\)/.test(html));
const post = await fetch(`${u}/dashboard/data`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });
check('dashboard: POST is refused (405)', post.status === 405);
const adm = await fetch(`${u}/approvals`, { headers: { Authorization: `Bearer ${ownerToken}` } });
check('owner endpoint /approvals still works', adm.status === 200);
on.srv.kill();

console.log(failed ? `\n${failed} check(s) failed` : '\nall console checks passed');
process.exit(failed ? 1 : 0);
