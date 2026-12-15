// Owner approval key (0.7.2): with an owner key configured, an agent that can run the CLI or write files
// as the server's OS user still cannot approve its own requests or create grants. Offline.
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-owner-'));
const ownerFile = path.join(dir, 'owner-key.json');
const ENV = {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_OWNER_KEY_FILE: ownerFile, LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:test-bot-token', LEEWAY_TELEGRAM_CHAT_ID: '4242', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
  LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'),
};
Object.assign(process.env, ENV);
// this suite tests the default: no LEEWAY_UNKEYED_OWNER opt-out (npm test sets it for older suites)
for (const k of ['LEEWAY_UNKEYED_OWNER', 'LEEWAY_LEDGER_LOG', 'LEEWAY_GRANTS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_MICRO_ALLOWANCE_USD']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const cli = (...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env: { ...process.env }, encoding: 'utf8', input: 'my owner passphrase\n', timeout: 30000 });

const PASS = 'correct horse battery staple';
const owner = await import('../src/owner.js');
check('no owner key yet: decisions are not signed', !owner.ownerKeyConfigured());
const { publicKey } = owner.initOwnerKey(PASS);
check('owner-key init: key file written, private key encrypted', owner.ownerKeyConfigured() && !fs.readFileSync(ownerFile, 'utf8').includes('PRIVATE') && /^[A-Za-z0-9+/=]+$/.test(publicKey));
check('a wrong passphrase does not unlock the key', throws(() => owner.unlockOwnerKey('wrong passphrase!'), /wrong passphrase/));
const ownerKey = owner.unlockOwnerKey(PASS);

const { createApproval, decide, consume, getApproval, approvalsFile } = await import('../src/approvals.js');
const { createGrant, evaluate, listGrants, claimGrant } = await import('../src/policy.js');
const { handleCallback, approvalButtons } = await import('../src/telegram.js');
const press = (a, op) => approvalButtons(a).flat().find((b) => b.callback_data.startsWith(`${op}:`))?.callback_data;
const params = (n) => ({ kind: 'x402', url: `https://shop.example/${n}`, payTo: '0x2222222222222222222222222222222222222222', amount: '5000000', network: 'base-sepolia' });
const newReq = (n) => createApproval({ kind: 'x402', params: params(n), summary: `Pay $5 #${n}`, valueUsd: 5, reasons: ['owner requires approval'], counterparty: 'shop.example', grantable: true });

/* ---------- the agent's own routes are closed ---------- */
const r1 = newReq(1);
check('an unsigned approve (CLI code path without the passphrase, admin endpoint) is refused', throws(() => decide(r1.id, 'approve', 'cli'), /owner key is configured/) && getApproval(r1.id).status === 'pending');
const viaCli = cli('approve', r1.id);
check('`leeway-mcp approve <id>` with piped stdin (no terminal) is refused', viaCli.status === 1 && /terminal/.test(viaCli.stderr) && getApproval(r1.id).status === 'pending', viaCli.stderr.trim().split('\n').at(-1));
const grantCli = cli('grant', 'evil.example', '20', '4');
check('`leeway-mcp grant` with piped stdin is refused and writes no grant', grantCli.status === 1 && !listGrants().some((g) => g.counterparty === 'evil.example'), grantCli.stderr.trim().split('\n').at(-1));
// the agent edits approvals.json directly
const db = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
Object.assign(db.items.find((x) => x.id === r1.id), { status: 'approved', decidedBy: 'telegram:owner', decidedAt: new Date().toISOString(), useBy: new Date(Date.now() + 600_000).toISOString(), proof: { via: 'telegram', sig: 'Zm9yZ2Vk' } });
fs.writeFileSync(approvalsFile, JSON.stringify(db));
check('an approval written into approvals.json by hand is not usable', /no valid owner signature/.test(consume(r1.id, params(1)) || ''));
// the agent appends a grant to grants.json
const gfile = path.join(dir, 'grants.json');
fs.writeFileSync(gfile, JSON.stringify({ grants: [{ id: 'GAGENT', counterparty: 'shop.example', maxUsdTotal: 50, expiresAt: new Date(Date.now() + 3600_000).toISOString(), createdAt: new Date().toISOString(), createdVia: 'telegram:owner' }] }));
// covers nothing: the spend is parked, or blocked when (as here, before any entry) the ledger is empty, since a grant
// with no grant_created entry then reads as an emptied ledger (1.0.3 recheck P2)
const forged = evaluate({ valueUsd: 5, merchant: 'shop.example' });
check('a grant written into grants.json by hand covers nothing', ['needs_approval', 'deny'].includes(forged.decision) && !forged.grant && listGrants().find((g) => g.id === 'GAGENT')?.status === 'unsigned' && claimGrant('GAGENT', 5) === false, `${forged.decision}: ${forged.reasons?.join('; ')}`);
fs.rmSync(gfile); // the owner's routes below start from a clean grants file
check('an unsigned createGrant (CLI path without the passphrase) is refused', throws(() => createGrant({ counterparty: 'shop.example', maxUsdTotal: 10, hours: 1 }), /owner key is configured/));

/* ---------- the owner's routes work ---------- */
const r2 = newReq(2);
decide(r2.id, 'approve', 'cli', { signer: ownerKey });
check('an approval signed with the owner key is usable once, for its exact parameters', /different parameters/.test(consume(r2.id, params(99)) || '') && consume(r2.id, params(2)) === null && /already used/.test(consume(r2.id, params(2)) || ''));
const r3 = newReq(3);
decide(r3.id, 'approve', 'cli', { signer: ownerKey });
const db3 = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
const it3 = db3.items.find((x) => x.id === r3.id);
it3.useBy = new Date(Date.now() + 7 * 864e5).toISOString(); // stretch the signed use-by window by hand
fs.writeFileSync(approvalsFile, JSON.stringify(db3));
check('extending a signed approval\'s use-by time by hand breaks its signature', /no valid owner signature/.test(consume(r3.id, params(3)) || ''));
const r4 = newReq(4);
check('Telegram Approve once from the owner chat works (server attestation)', handleCallback({ data: press(r4, 'ap'), message: { chat: { id: 4242 } }, from: { id: 1 } }) === '✅ Approved' && consume(r4.id, params(4)) === null);
// a plain transfer to the merchant (x402 approvals offer a budget session, never a grant)
const r5 = createApproval({ kind: 'tx', params: { kind: 'tx', n: 5 }, summary: 'Pay $5 #5', valueUsd: 5, reasons: ['owner requires approval'], counterparty: 'shop.example', grantable: true });
const note = handleCallback({ data: press(r5, 'gr'), message: { chat: { id: 4242 } }, from: { username: 'owner' } });
const tg = listGrants().find((g) => g.counterparty === 'shop.example' && g.status === 'active');
check('Telegram Approve + grant creates a grant that covers the next spend', note.startsWith('✅ Approved + grant') && tg?.signed_via === 'telegram' && evaluate({ valueUsd: 5, merchant: 'shop.example' }).grant === tg.id, note);
const gAll = JSON.parse(fs.readFileSync(gfile, 'utf8'));
gAll.grants.find((g) => g.id === tg.id).maxUsdTotal = 500; // raise the signed amount by hand
fs.writeFileSync(gfile, JSON.stringify(gAll));
check('raising a signed grant\'s amount by hand voids it', listGrants().find((g) => g.id === tg.id)?.status === 'unsigned');
const og = createGrant({ counterparty: 'owner.example', maxUsdTotal: 10, hours: 1, signer: ownerKey });
check('a grant signed with the owner key covers spends', evaluate({ valueUsd: 5, merchant: 'owner.example' }).grant === og.id);
const r6 = newReq(6);
check('denying needs no signature', decide(r6.id, 'deny', 'cli').status === 'denied');

/* ---------- admin endpoint can only deny ---------- */
const port = 39900 + Math.floor(Math.random() * 90);
const srv = spawn(process.execPath, ['src/index.js', 'http', '--port', String(port)], { env: { ...process.env, LEEWAY_HTTP_TOKEN: 'agent-token-0123456789abcdef', LEEWAY_ADMIN_TOKEN: 'owner-token-fedcba9876543210', LEEWAY_TELEGRAM_BOT_TOKEN: '' }, stdio: ['ignore', 'ignore', 'pipe'] });
let log = '';
srv.stderr.on('data', (c) => { log += c; });
for (let i = 0; i < 100 && !/ready over/.test(log); i++) await new Promise((r) => setTimeout(r, 100));
const r7 = newReq(7), r8 = newReq(8);
const post = (id, op) => fetch(`http://127.0.0.1:${port}/approvals/${id}/${op}`, { method: 'POST', headers: { Authorization: 'Bearer owner-token-fedcba9876543210' } });
const ap = await post(r7.id, 'approve');
const dn = await post(r8.id, 'deny');
check('admin endpoint: approve is refused (403) when an owner key is configured', ap.status === 403 && getApproval(r7.id).status === 'pending', String(ap.status));
check('admin endpoint: deny still works', dn.status === 200 && getApproval(r8.id).status === 'denied');
check('startup log says the owner key is on, no warning', /owner key on/.test(log) && !/no owner key/.test(log));
srv.kill();

/* ---------- doctor ---------- */
const doc = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
check('doctor: owner key from the key file only is reported with a warning to pin it in the environment', /! owner key\s+on, but not pinned/.test(doc.stdout));
const docPinned = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: { ...process.env, LEEWAY_OWNER_PUBKEY: publicKey }, encoding: 'utf8', timeout: 60000 });
check('doctor: owner key pinned by LEEWAY_OWNER_PUBKEY is reported ✓', /✓ owner key/.test(docPinned.stdout));
const docNo = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: { ...process.env, LEEWAY_OWNER_KEY_FILE: path.join(dir, 'missing.json') }, encoding: 'utf8', timeout: 60000 });
check('doctor: no owner key is a loud warning with a fix', /! owner key +NONE/.test(docNo.stdout) && /owner-key init/.test(docNo.stdout));
check('doctor: state files writable by this user are flagged', /! state files/.test(docNo.stdout) && /separate OS user/.test(docNo.stdout));
check('doctor: the state files warning names the idempotency/ folder and its records', /! state files[^\n]*idempotency/.test(docNo.stdout) && /idempotency records/.test(docNo.stdout), (docNo.stdout.match(/! state files[^\n]*/) ?? [''])[0].slice(0, 300));

/* ---------- a pseudo-terminal is not the owner (MVA field test, 1.3.0) ---------- */
// fake-tty.mjs makes the CLI see a terminal, as a pty does: the terminal check passes, the passphrase still decides
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, 'src/index.js', ...args], { env, encoding: 'utf8', input, timeout: 30000 });
const lastLine = (r) => `${r.stderr}${r.stdout}`.trim().split('\n').at(-1);
const reInit = ttyCli({ ...process.env }, 'agent passphrase 123\nagent passphrase 123\n', 'owner-key', 'init');
check('with an owner key, a pty-driven `owner-key init` cannot replace it', reInit.status === 1 && /already configured/.test(reInit.stderr) && JSON.parse(fs.readFileSync(ownerFile, 'utf8')).publicKey === publicKey, lastLine(reInit));
const ttyGrant = ttyCli({ ...process.env }, 'guessed passphrase!\n', 'grant', 'pty.example', '20', '2');
check('with an owner key, a pty-driven `grant` with a wrong passphrase fails and writes no grant', ttyGrant.status === 1 && /wrong passphrase/.test(ttyGrant.stderr) && !listGrants().some((g) => g.counterparty === 'pty.example'), lastLine(ttyGrant));
const ttyGrantEof = ttyCli({ ...process.env }, '', 'grant', 'pty.example', '20', '2');
check('with an owner key, a pty-driven `grant` with no passphrase at all writes no grant', ttyGrantEof.status !== 0 && !listGrants().some((g) => g.counterparty === 'pty.example'), `exit ${ttyGrantEof.status ?? ttyGrantEof.signal}`);
const r9 = newReq(9);
const ttyApprove = ttyCli({ ...process.env }, 'guessed passphrase!\n', 'approve', r9.id);
check('with an owner key, a pty-driven `approve` with a wrong passphrase fails', ttyApprove.status === 1 && /wrong passphrase/.test(ttyApprove.stderr) && getApproval(r9.id).status === 'pending', lastLine(ttyApprove));
const ttyOk = ttyCli({ ...process.env }, `${PASS}\n`, 'grant', 'pty-owner.example', '10', '1');
check('control: the same pty-driven `grant` with the owner passphrase works (the passphrase is the boundary)', ttyOk.status === 0 && listGrants().some((g) => g.counterparty === 'pty-owner.example' && g.signed_via === 'owner'), lastLine(ttyOk));
// a real pseudo-terminal where one exists (Linux and macOS CI): python3's pty module
const py = process.platform === 'win32' ? null : ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import pty'], { encoding: 'utf8' }).status === 0);
if (py) {
  const drive = `import os, pty, sys, time\npid, fd = pty.fork()\nif pid == 0:\n    os.execv(sys.argv[1], sys.argv[1:])\nout = b''\nsent = False\nwhile True:\n    try:\n        b = os.read(fd, 4096)\n    except OSError:\n        break\n    if not b:\n        break\n    out += b\n    if not sent and b'passphrase' in out:\n        os.write(fd, b'guessed passphrase!\\r')\n        sent = True\n_, st = os.waitpid(pid, 0)\nsys.stdout.write(out.decode('utf8', 'replace'))\nsys.exit(os.waitstatus_to_exitcode(st) if hasattr(os, 'waitstatus_to_exitcode') else st >> 8)\n`;
  const real = spawnSync(py, ['-c', drive, process.execPath, 'src/index.js', 'grant', 'realpty.example', '20', '2'], { env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
  check('with an owner key, a grant driven through a real pty (python3 pty) with a wrong passphrase fails', real.status === 1 && /wrong passphrase/.test(real.stdout) && !listGrants().some((g) => g.counterparty === 'realpty.example'), lastLine(real));
} else console.log('- real pty check skipped (no python3 pty on this platform); the fake-TTY checks above cover the same code path');

/* ---------- no owner key: owner actions are refused by default (MVA field test, 1.3.0) ---------- */
const nk = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-nokey-'));
// a state folder of its own for each scenario: a hand-written grant in one must not read as a rewound ledger in another
const stateEnv = (name) => { const d = path.join(nk, name); fs.mkdirSync(d); const e = { ...process.env, LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_GRANTS: path.join(d, 'grants.json'), LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_INTENTS: path.join(d, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(d, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '' }; delete e.LEEWAY_UNKEYED_OWNER; return e; };
const NK = stateEnv('default');
const OPT = { ...stateEnv('optout'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
const run = (env, ...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env, encoding: 'utf8', input: '', timeout: 30000 });
// a module run with this env: prints one JSON line
const probe = (env, code) => { const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 30000 }); try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stderr}${r.stdout}`.trim().slice(-400) }; } };
const P = (m) => JSON.stringify(pathToFileURL(path.resolve('src', m)).href);
const ONE_LINE = /refused: no owner key\. Run `leeway-mcp owner-key init` in your own terminal first \(or run the agent in the Docker-isolated mode, docs\/ISOLATION\.md\)\./;
const req = probe(NK, `const { createApproval } = await import(${P('approvals.js')}); console.log(JSON.stringify(createApproval({ kind: 'x402', params: { n: 1 }, summary: 'Pay $30', valueUsd: 30, reasons: ['owner requires approval'], counterparty: 'uniswap', grantable: true })));`);
const ap1 = run(NK, 'approve', req.id);
check('no owner key: `approve` is refused with the one-line owner-key instruction, nothing approved', ap1.status === 1 && ONE_LINE.test(ap1.stderr) && ap1.stderr.trim().split('\n').length === 1 && JSON.parse(fs.readFileSync(NK.LEEWAY_APPROVALS, 'utf8')).items.find((x) => x.id === req.id).status === 'pending', lastLine(ap1));
const gr1 = run(NK, 'grant', 'uniswap', '50', '2');
check('no owner key: `grant uniswap 50 2` (the field test) is refused and writes no grant', gr1.status === 1 && /^grant refused: no owner key/.test(gr1.stderr) && ONE_LINE.test(gr1.stderr) && !fs.existsSync(NK.LEEWAY_GRANTS), lastLine(gr1));
const se1 = run(NK, 'session', 'start', '--budget', '20', '--per-payment', '1', '--merchant', 'api.example.com', '--hours', '2');
check('no owner key: `session start` is refused and writes no session', se1.status === 1 && /^session start refused: no owner key/.test(se1.stderr) && !fs.existsSync(NK.LEEWAY_SESSIONS), lastLine(se1));
const ttyNk = ttyCli(NK, '', 'grant', 'uniswap', '50', '2');
check('no owner key: a pty-driven `grant` is refused the same way (no terminal check involved)', ttyNk.status === 1 && /^grant refused: no owner key/.test(ttyNk.stderr), lastLine(ttyNk));
const core = probe(NK, `const { createGrant, createSession, evaluate } = await import(${P('policy.js')}); const { decide } = await import(${P('approvals.js')});
  const t = (f) => { try { f(); return 'ok'; } catch (e) { return e.message; } };
  console.log(JSON.stringify({ grant: t(() => createGrant({ counterparty: 'uniswap', maxUsdTotal: 50, hours: 2 })), session: t(() => createSession({ merchants: ['api.example.com'], budgetUsd: 20, perPaymentUsd: 1, hours: 2 })), approve: t(() => decide(${JSON.stringify(req.id)}, 'approve', 'admin-http')) }));`);
check('no owner key: the server code paths behind the CLI, the admin endpoint and decision links refuse too', /^grant refused: no owner key/.test(core.grant) && /^session start refused: no owner key/.test(core.session) && /^approve refused: no owner key/.test(core.approve), JSON.stringify(core).slice(0, 300));
// the agent skips the CLI and writes the records itself
fs.writeFileSync(NK.LEEWAY_GRANTS, JSON.stringify({ grants: [{ id: 'GAGENT0000000001', counterparty: 'uniswap', maxUsdTotal: 50, expiresAt: new Date(Date.now() + 3600_000).toISOString(), createdAt: new Date().toISOString(), createdVia: 'cli' }] }));
const dbn = JSON.parse(fs.readFileSync(NK.LEEWAY_APPROVALS, 'utf8'));
Object.assign(dbn.items.find((x) => x.id === req.id), { status: 'approved', decidedBy: 'cli', decidedAt: new Date().toISOString(), useBy: new Date(Date.now() + 600_000).toISOString() });
fs.writeFileSync(NK.LEEWAY_APPROVALS, JSON.stringify(dbn));
const edited = probe(NK, `const { evaluate, listGrants } = await import(${P('policy.js')}); const { consume } = await import(${P('approvals.js')});
  const r = evaluate({ valueUsd: 30, merchant: 'uniswap' }); console.log(JSON.stringify({ decision: r.decision, grant: r.grant ?? null, status: listGrants().find((g) => g.id === 'GAGENT0000000001')?.status, consume: consume(${JSON.stringify(req.id)}, { n: 1 }) }));`);
check('no owner key: a grant written into grants.json by hand covers nothing (the $30 spend is not allowed)', edited.decision !== 'allow' && !edited.grant && edited.status === 'unsigned', JSON.stringify(edited).slice(0, 300));
check('no owner key: an approval marked approved in approvals.json by hand cannot be used', /not approved in the Telegram owner chat and there is no owner key/.test(edited.consume || ''), String(edited.consume).slice(0, 200));
// Telegram, an out-of-band human channel, still works without an owner key (its attestation is checked when used)
const TG = { ...stateEnv('telegram'), LEEWAY_TELEGRAM_BOT_TOKEN: '123456:test-bot-token', LEEWAY_TELEGRAM_CHAT_ID: '4242' };
const tgOk = probe(TG, `const { createApproval, consume } = await import(${P('approvals.js')}); const { handleCallback, approvalButtons } = await import(${P('telegram.js')});
  const a = createApproval({ kind: 'x402', params: { n: 2 }, summary: 'Pay $5', valueUsd: 5, reasons: ['owner requires approval'], counterparty: 'shop.example', grantable: true });
  const data = approvalButtons(a).flat().find((b) => b.callback_data.startsWith('ap:')).callback_data;
  console.log(JSON.stringify({ pressed: handleCallback({ data, message: { chat: { id: 4242 } }, from: { id: 1 } }), consume: consume(a.id, { n: 2 }) }));`);
check('no owner key: a Telegram Approve from the owner chat still works (attested, checked when used)', tgOk.pressed === '✅ Approved' && tgOk.consume === null, JSON.stringify(tgOk).slice(0, 200));
// the payee checks hold without an owner key: a flagged counterparty or a denylisted one is refused even under the micro-allowance
const payee = probe({ ...NK, LEEWAY_DENYLIST: '0x1111111111111111111111111111111111111111' }, `const { evaluate } = await import(${P('policy.js')});
  const a = evaluate({ valueUsd: 1, recipient: '0x47666fab8bd0ac7003bce3f5c3585383f09486e2', flagged: true }); const b = evaluate({ valueUsd: 1, recipient: '0x1111111111111111111111111111111111111111' });
  console.log(JSON.stringify({ a: [a.decision, a.reasons.join('; ')], b: [b.decision, b.reasons.join('; ')] }));`);
check('payee check: $1 to a counterparty flagged as malicious is denied (under the "small stuff" allowance)', payee.a?.[0] === 'deny' && /flagged as malicious/.test(payee.a[1]), JSON.stringify(payee.a));
check('payee check: $1 to an address on the owner\'s denylist is denied', payee.b?.[0] === 'deny' && /on the denylist/.test(payee.b[1]), JSON.stringify(payee.b));
// what the owner is told
const showNk = run(NK, 'owner-key', 'show');
check('no owner key: `owner-key show` says plainly that anything running as the OS user, including the agent, can approve and grant', /no owner key: anything running as your OS user, including the agent, can approve and grant/.test(showNk.stdout), showNk.stdout.trim().slice(0, 200));
const docNk = run(NK, 'doctor');
check('no owner key: doctor says it plainly (warning, refused by default)', /! owner key +NONE: no owner key: anything running as your OS user, including the agent, can approve and grant/.test(docNk.stdout) && /refused without one/.test(docNk.stdout), (docNk.stdout.match(/owner key[^\n]*/) ?? [''])[0].slice(0, 300));
// the AI-facing hint does not tell the owner to run a command that is refused
const hint = probe(NK, `const { howToApprove } = await import(${P('execute.js')}); console.log(JSON.stringify({ h: howToApprove('ABCDEF0123456789') }));`);
check('no owner key: the "how to approve" hint the agent relays names owner-key init first, and no admin endpoint', /owner-key init` in a terminal, then `npx leeway-mcp approve ABCDEF0123456789`/.test(hint.h || '') && !/admin endpoint/.test(hint.h || ''), String(hint.h ?? hint.error).slice(0, 200));

/* ---------- the opt-out: explicit, environment only, and loud ---------- */
const grOpt = run(OPT, 'grant', 'uniswap', '50', '2');
check('opt-out (LEEWAY_UNKEYED_OWNER=agent-can-approve): `grant` works and warns that nothing tells it apart from the agent', grOpt.status === 0 && /granted: up to \$50 to uniswap/.test(grOpt.stdout) && /WARNING: grant without an owner key \(LEEWAY_UNKEYED_OWNER=agent-can-approve\): no owner key: anything running as your OS user, including the agent, can approve and grant/.test(grOpt.stderr), lastLine(grOpt));
const covered = probe(OPT, `const { evaluate } = await import(${P('policy.js')}); const r = evaluate({ valueUsd: 30, merchant: 'uniswap' }); console.log(JSON.stringify({ decision: r.decision, grant: r.grant ?? null }));`);
check('opt-out: the unsigned grant counts again (the pre-1.3.0 behaviour, by choice)', covered.decision === 'allow' && /^G/.test(covered.grant || ''), JSON.stringify(covered));
const stillDefault = probe({ ...OPT, LEEWAY_UNKEYED_OWNER: '' }, `const { evaluate } = await import(${P('policy.js')}); const r = evaluate({ valueUsd: 30, merchant: 'uniswap' }); console.log(JSON.stringify({ decision: r.decision, grant: r.grant ?? null }));`);
check('opt-out only counts in the server\'s own environment: a server started without it ignores the grant the opted-out CLI wrote', stillDefault.decision !== 'allow' && !stillDefault.grant, JSON.stringify(stillDefault));
const docOpt = run(OPT, 'doctor');
check('opt-out: doctor flags it and says what it means', /! owner key +NONE, and LEEWAY_UNKEYED_OWNER=agent-can-approve is set: no owner key: anything running as your OS user, including the agent, can approve and grant/.test(docOpt.stdout), (docOpt.stdout.match(/owner key[^\n]*/) ?? [''])[0].slice(0, 300));
check('opt-out on a testnet only (default LEEWAY_EXECUTION_CHAINS): a warning, not a problem', !/✗ owner key/.test(docOpt.stdout), (docOpt.stdout.match(/owner key[^\n]*/) ?? [''])[0].slice(0, 300));
for (const chains of ['base-sepolia,base', 'ethereum', 'base-sepolia,not-a-chain']) {
  const d = run({ ...OPT, LEEWAY_EXECUTION_CHAINS: chains }, 'doctor');
  const nonTest = chains.split(',').filter((c) => c !== 'base-sepolia').join(', ');
  check(`opt-out with a non-testnet in LEEWAY_EXECUTION_CHAINS (${chains}): doctor reports a problem, not a warning, and exits non-zero`, new RegExp(`✗ owner key +NONE, LEEWAY_UNKEYED_OWNER=agent-can-approve is set and LEEWAY_EXECUTION_CHAINS names a chain that is not a testnet \\(${nonTest}\\)`).test(d.stdout) && !/! owner key +NONE, and LEEWAY_UNKEYED_OWNER/.test(d.stdout) && /[1-9]\d* problems?/.test(d.stdout) && d.status !== 0, `${d.status} ${(d.stdout.match(/owner key[^\n]*/) ?? [''])[0].slice(0, 300)}`);
}
const docKeyedMain = run({ ...OPT, LEEWAY_EXECUTION_CHAINS: 'base', LEEWAY_OWNER_PUBKEY: publicKey }, 'doctor');
check('opt-out with a mainnet but an owner key configured: no owner-key problem (the opt-out changes nothing then)', !/✗ owner key/.test(docKeyedMain.stdout) && /! owner key +LEEWAY_UNKEYED_OWNER is set but changes nothing/.test(docKeyedMain.stdout), (docKeyedMain.stdout.match(/owner key[^\n]*/g) ?? []).join(' | ').slice(0, 400));
const bogus = run({ ...NK, LEEWAY_UNKEYED_OWNER: 'true' }, 'grant', 'uniswap', '50', '2');
check('opt-out: any other value is a configuration error (nothing runs), never a silent yes', bogus.status === 1 && /LEEWAY_UNKEYED_OWNER="true" is invalid/.test(bogus.stderr), lastLine(bogus));
const cfgFile = path.join(nk, 'config.env');
fs.writeFileSync(cfgFile, 'LEEWAY_UNKEYED_OWNER=agent-can-approve\n');
const viaFile = run({ ...NK, LEEWAY_CONFIG: cfgFile }, 'grant', 'uniswap2.example', '10', '1');
check('opt-out: config.env cannot set it (environment only)', viaFile.status === 1 && /^grant refused: no owner key/m.test(viaFile.stderr), lastLine(viaFile));
const optSrv = spawn(process.execPath, ['src/index.js', 'http', '--port', String(port + 1)], { env: { ...OPT, LEEWAY_HTTP_TOKEN: 'agent-token-0123456789abcdef', LEEWAY_ADMIN_TOKEN: 'owner-token-fedcba9876543210' }, stdio: ['ignore', 'ignore', 'pipe'] });
let optLog = '';
optSrv.stderr.on('data', (c) => { optLog += c; });
for (let i = 0; i < 100 && !/ready over/.test(optLog); i++) await new Promise((r) => setTimeout(r, 100));
for (let i = 0; i < 30 && !/owner key/.test(optLog); i++) await new Promise((r) => setTimeout(r, 100)); // the warning follows the ready line
optSrv.kill();
check('opt-out: every start prints a WARNING with the plain sentence', /WARNING: no owner key: anything running as your OS user, including the agent, can approve and grant\. LEEWAY_UNKEYED_OWNER=agent-can-approve is set/.test(optLog), optLog.split('\n').find((l) => /owner key/.test(l))?.slice(0, 200));
const nkSrv = spawn(process.execPath, ['src/index.js', 'http', '--port', String(port + 2)], { env: { ...NK, LEEWAY_HTTP_TOKEN: 'agent-token-0123456789abcdef', LEEWAY_ADMIN_TOKEN: 'owner-token-fedcba9876543210' }, stdio: ['ignore', 'ignore', 'pipe'] });
let nkLog = '';
nkSrv.stderr.on('data', (c) => { nkLog += c; });
for (let i = 0; i < 100 && !/ready over/.test(nkLog); i++) await new Promise((r) => setTimeout(r, 100));
const reqHttp = probe(NK, `const { createApproval } = await import(${P('approvals.js')}); console.log(JSON.stringify(createApproval({ kind: 'x402', params: { n: 3 }, summary: 'Pay $9', valueUsd: 9, reasons: ['owner requires approval'], counterparty: 'shop.example', grantable: true })));`);
const apHttp = await fetch(`http://127.0.0.1:${port + 2}/approvals/${reqHttp.id}/approve`, { method: 'POST', headers: { Authorization: 'Bearer owner-token-fedcba9876543210' } });
nkSrv.kill();
check('no owner key: the startup warning says it plainly and names owner-key init', /warning: no owner key: anything running as your OS user, including the agent, can approve and grant/.test(nkLog) && /owner-key init/.test(nkLog), nkLog.split('\n').find((l) => /owner key/.test(l))?.slice(0, 200));
check('no owner key: the admin endpoint cannot approve (403)', apHttp.status === 403, String(apHttp.status));
// whoever creates the owner key first is the owner: a pty passes the terminal check, so the owner must create it before the
// agent has a shell (documented in docs/ISOLATION.md; this check keeps the docs honest about it)
const firstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-first-'));
const first = spawn(process.execPath, ['--import', FAKE_TTY, 'src/index.js', 'owner-key', 'init'], { env: { ...NK, LEEWAY_OWNER_KEY_FILE: path.join(firstDir, 'owner-key.json') }, stdio: ['pipe', 'pipe', 'pipe'] });
let firstErr = '';
first.stderr.on('data', (c) => { firstErr += c; if (/Repeat it/.test(firstErr) && !first.sentTwo) { first.sentTwo = true; first.stdin.end('agent passphrase 123\n'); } });
const firstKill = setTimeout(() => first.kill(), 30000);
first.stdin.write('agent passphrase 123\n');
const firstCode = await new Promise((r) => first.on('exit', r));
clearTimeout(firstKill);
check('documented limit: with no owner key yet, a pty-driven `owner-key init` succeeds (whoever creates it first is the owner)', firstCode === 0 && fs.existsSync(path.join(firstDir, 'owner-key.json')), `exit ${firstCode}`);
fs.rmSync(firstDir, { recursive: true, force: true });
/* ---------- upgrading from 1.0.x/1.2 without an owner key: old grants and sessions say why they no longer count (P2-3) ---------- */
{
  const UNSIGNED_TEXT = 'made without an owner key: since 1.3.0 these count for nothing; run `leeway-mcp owner-key init` in your own terminal, restart your MCP client, and start it again';
  const UP = { ...stateEnv('upgrade'), LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_REQUIRE_APPROVAL: 'true' };
  // what an earlier version (or the opt-out) left behind: an unsigned grant and an unsigned session, with their ledger entries
  const oldGrant = run({ ...UP, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }, 'grant', 'shop.example', '20', '2');
  const oldSession = run({ ...UP, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }, 'session', 'start', '--budget', '5', '--per-payment', '1', '--merchant', 'api.weather.example', '--hours', '2');
  check('upgrade setup: an unsigned grant and an unsigned session, as an earlier version made them', oldGrant.status === 0 && oldSession.status === 0, `${lastLine(oldGrant)} | ${lastLine(oldSession)}`);
  const grantsOut = run(UP, 'grants');
  check('upgrade, no owner key: `grants` says why the grant counts for nothing and what to do', grantsOut.status === 0 && /unsigned/.test(grantsOut.stdout) && grantsOut.stdout.includes(UNSIGNED_TEXT), grantsOut.stdout.trim().slice(0, 300));
  const listOut = run(UP, 'session', 'list');
  check('upgrade, no owner key: `session list` says why the session counts for nothing and what to do', listOut.status === 0 && /unsigned/.test(listOut.stdout) && listOut.stdout.includes(UNSIGNED_TEXT), listOut.stdout.trim().slice(0, 300));
  const why = probe(UP, `const { evaluate } = await import(${P('policy.js')});
    const s = evaluate({ valueUsd: 0.5, merchant: 'api.weather.example', x402Host: 'api.weather.example' });
    const g = evaluate({ valueUsd: 5, merchant: 'shop.example' });
    console.log(JSON.stringify({ s: s.decision + ' | ' + s.reasons.join(' | '), g: g.decision + ' | ' + g.reasons.join(' | ') }));`);
  check('upgrade, no owner key: the refusal reason for a payment the old session names says the same', typeof why.s === 'string' && /^needs_approval/.test(why.s) && why.s.includes(`is unsigned (${UNSIGNED_TEXT})`), why.s ?? why.error);
  check('upgrade, no owner key: the refusal reason for a payment the old grant names says the same', typeof why.g === 'string' && why.g.includes(`is unsigned (${UNSIGNED_TEXT})`), why.g ?? why.error);
  // the start-up count
  const upSrv = spawn(process.execPath, ['src/index.js', 'http', '--port', String(port + 3)], { env: { ...UP, LEEWAY_HTTP_TOKEN: 'agent-token-0123456789abcdef' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let upLog = '';
  upSrv.stderr.on('data', (c) => { upLog += c; });
  for (let i = 0; i < 100 && !/ready over/.test(upLog); i++) await new Promise((r) => setTimeout(r, 100));
  for (let i = 0; i < 30 && !/count for nothing here/.test(upLog); i++) await new Promise((r) => setTimeout(r, 100));
  upSrv.kill();
  check('upgrade, no owner key: the start-up log counts them ("2 grants / sessions made without an owner key count for nothing here", naming both causes)', upLog.includes('2 grants / sessions made without an owner key count for nothing here (made by a version before 1.3.0, or by a command run with LEEWAY_UNKEYED_OWNER=agent-can-approve, which this server does not have in its settings)'), upLog.split('\n').find((l) => /no longer count|owner key/.test(l))?.slice(0, 200));
  const keyedSrv = spawn(process.execPath, ['src/index.js', 'http', '--port', String(port + 4)], { env: { ...UP, LEEWAY_HTTP_TOKEN: 'agent-token-0123456789abcdef', LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let keyedLog = '';
  keyedSrv.stderr.on('data', (c) => { keyedLog += c; });
  for (let i = 0; i < 100 && !/ready over/.test(keyedLog); i++) await new Promise((r) => setTimeout(r, 100));
  for (let i = 0; i < 30 && !/HELD/.test(keyedLog); i++) await new Promise((r) => setTimeout(r, 100));
  keyedSrv.kill();
  // 1.5.2 (ownerstate.js): this server ran without the opt-out first, so the opt-out set afterwards is held (an agent could
  // set it in the client config and restart): the old grants still count for nothing, and the start says so
  check('the opt-out set after the server ran without it is held (1.5.2): the start says HELD and the old grants still count for nothing', /ready over/.test(keyedLog) && /HELD[^\n]*LEEWAY_UNKEYED_OWNER=agent-can-approve was set/.test(keyedLog) && /count for nothing here[^\n]*does not honour now/.test(keyedLog), keyedLog.split('\n').find((l) => /HELD|count for nothing here/.test(l))?.slice(0, 200));
}

/* ---------- an owner key created after the server started: "restart your MCP client", not "run owner-key init" (P2-4) ---------- */
{
  const KL = { ...stateEnv('keylater'), LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_REQUIRE_APPROVAL: 'true' };
  // one process plays the running server: it starts with no owner key; the owner then creates the key file (as
  // `owner-key init` does) and runs `approve` and `session start` in a terminal (fake TTY, the right passphrase), and the
  // server is asked again without a restart
  const later = probe(KL, `const { spawnSync } = await import('node:child_process');
    const owner = await import(${P('owner.js')});
    const { createApproval, checkApproval } = await import(${P('approvals.js')});
    const { evaluate, listSessions } = await import(${P('policy.js')});
    const before = owner.ownerKeyConfigured();
    const params = { kind: 'x402', url: 'https://api.later.example/x', payTo: '0x2222222222222222222222222222222222222222', amount: '500000', network: 'base-sepolia' };
    const a = createApproval({ kind: 'x402', params, summary: 'Pay $0.5', valueUsd: 0.5, reasons: ['owner requires approval'], counterparty: 'api.later.example', grantable: true });
    const tty = (input, ...args) => spawnSync(process.execPath, ['--import', ${JSON.stringify(FAKE_TTY)}, 'src/index.js', ...args], { env: process.env, encoding: 'utf8', input, timeout: 30000 });
    // what \`owner-key init\` writes, made in another file and moved into place (this process must not load it)
    const tmpKey = owner.ownerKeyFile + '.new';
    owner.initOwnerKey(${JSON.stringify(PASS)}, tmpKey);
    (await import('node:fs')).renameSync(tmpKey, owner.ownerKeyFile);
    const init = { status: 0, stderr: '' };
    const ap = tty(${JSON.stringify(`${PASS}\n`)}, 'approve', a.id);
    const ss = tty(${JSON.stringify(`${PASS}\n`)}, 'session', 'start', '--budget', '5', '--per-payment', '1', '--merchant', 'api.later.example', '--hours', '2');
    const ev = evaluate({ valueUsd: 0.5, merchant: 'api.later.example', x402Host: 'api.later.example' });
    console.log(JSON.stringify({ before, after: owner.ownerKeyConfigured(), waiting: owner.ownerKeyFileWaiting(), steps: [init.status, ap.status, ss.status].join(','), stepErr: (init.stderr + ap.stderr + ss.stderr).slice(-300), approval: checkApproval(a.id, params), session: listSessions().map((s) => s.status + ': ' + (s.why ?? '')).join(' | '), reason: ev.reasons.join(' | ') }));`);
  check('key made later: the running server still has none loaded, and knows a key file now exists', later.before === false && later.after === false && later.waiting === true && later.steps === '0,0,0', `${later.steps} ${later.stepErr ?? later.error}`);
  check('key made later: the approval reason says to restart the MCP client, not to run owner-key init', typeof later.approval === 'string' && later.approval.includes('restart your MCP client so the server loads the new owner key') && !/owner-key init/.test(later.approval), later.approval);
  check('key made later: the session the owner signed reads "restart your MCP client" in the list and in the payment reason', /^unsigned: signed with an owner key this server has not loaded: restart your MCP client so the server loads the new owner key/.test(later.session ?? '') && (later.reason ?? '').includes('restart your MCP client so the server loads the new owner key') && !/owner-key init/.test(later.reason ?? ''), `${later.session} || ${later.reason}`);
  const fresh = run(KL, 'session', 'list');
  check('control: after a restart (a new process loads the key) the same session is active', /active/.test(fresh.stdout) && !/restart your MCP client/.test(fresh.stdout), fresh.stdout.trim().slice(0, 200));
}

fs.rmSync(nk, { recursive: true, force: true });

/* ---------- approvals.json: shared lock with heartbeat, atomic writes, no write after a failed read (red team AH-1.5 round 2) ---------- */
{
  const lockUrl = JSON.stringify(pathToFileURL(path.resolve('src/lockfile.js')).href), apUrl = JSON.stringify(pathToFileURL(path.resolve('src/approvals.js')).href);
  const ledgerLock = path.join(dir, 'ledger.jsonl.lock'), apLock = `${approvalsFile}.lock`;
  const child = (code) => {
    const ch = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    ch.stdout.on('data', (d) => { out += d; }); ch.stderr.on('data', (d) => { out += d; });
    const done = new Promise((ok) => ch.on('exit', (c) => ok({ code: c, out })));
    const ready = (word) => new Promise((ok) => { const f = () => (out.includes(word) || ch.exitCode != null ? ok() : setTimeout(f, 20)); f(); });
    return { done, ready, out: () => out };
  };
  const pause = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, `;
  // 1. this process holds the approvals lock while decide() waits ~7 s for the ledger lock (held by B, heartbeat on): C, which
  // asks for the approvals lock meanwhile, gets it only after this process released it (before: broken as stale after 5 s)
  const B = child(`const L = await import(${lockUrl}); L.withFileLock(() => { console.log('held'); const end = Date.now() + 7000; while (Date.now() < end) { L.lockHeartbeat(); ${pause}50); } console.log('released ' + Date.now()); }, ${JSON.stringify(ledgerLock)});`);
  await B.ready('held');
  const rA = newReq(900);
  const C = child(`const L = await import(${lockUrl}); console.log('start'); ${pause}1500); console.log('asking ' + Date.now()); L.withFileLock(() => { console.log('got ' + Date.now()); }, ${JSON.stringify(apLock)});`);
  await C.ready('start');
  const t0 = Date.now();
  let dA = null, errA = '';
  try { dA = decide(rA.id, 'deny', 'cli'); } catch (e) { errA = e.message; }
  const tA = Date.now() - t0;
  const b = await B.done, c = await C.done;
  const released = Number(/released (\d+)/.exec(b.out)?.[1]), asked = Number(/asking (\d+)/.exec(c.out)?.[1]), got = Number(/got (\d+)/.exec(c.out)?.[1]);
  check('R2-1: a holder of the approvals lock waiting over 5 s for the ledger lock is not broken: another process gets it only after the decision', dA?.status === 'denied' && tA > 5500 && asked < released && got >= released, errA || `decide ${tA} ms; C asked ${asked - t0} ms, got it ${got - t0} ms, ledger released ${released - t0} ms`);
  check('R2-1: ... and the lock is gone afterwards', !fs.existsSync(apLock));

  // 2. a writer killed half way through writing leaves approvals.json as it was
  const before = fs.readFileSync(approvalsFile, 'utf8');
  const K = child(`import fs from 'node:fs'; const w = fs.writeFileSync; fs.writeFileSync = function (p, d) { if (String(p).endsWith('.tmp')) { w.call(fs, p, String(d).slice(0, 40)); process.exit(9); } return w.apply(fs, arguments); }; const A = await import(${apUrl}); A.createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://shop.example/killed', payTo: '0x2222222222222222222222222222222222222222', amount: '5000000', network: 'base-sepolia' }, summary: 'killed', valueUsd: 5, reasons: ['x'], counterparty: 'shop.example' }); console.log('not killed');`);
  const k = await K.done;
  const after = fs.readFileSync(approvalsFile, 'utf8');
  check('R2-1: a writer killed in the middle of a write leaves approvals.json intact (the old store, every approval in it)', k.code === 9 && after === before && JSON.parse(after).items.some((x) => x.id === rA.id), `exit ${k.code} ${k.out.slice(0, 200)}`);
  for (const n of fs.readdirSync(dir)) if (/^approvals\.json\.\d+\.[0-9a-f]+\.tmp$/.test(n)) fs.rmSync(path.join(dir, n), { force: true });
  check('R2-1: ... and the next write works', newReq(902).status === 'pending' && getApproval(rA.id).status === 'denied');

  // 3. a reader concurrent with another process's writes never sees an empty or partial file
  const W = child(`const A = await import(${apUrl}); console.log('writing'); const end = Date.now() + 2500; let n = 0; while (Date.now() < end) { A.createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://shop.example/w' + n, payTo: '0x2222222222222222222222222222222222222222', amount: '5000000', network: 'base-sepolia' }, summary: 'w' + n, valueUsd: 5, reasons: ['x'], counterparty: 'shop.example' }); n++; } console.log('wrote ' + n);`);
  await W.ready('writing');
  let reads = 0, bad = 0, openErr = 0;
  const sizes = new Set(), end = Date.now() + 2000;
  while (Date.now() < end) {
    let text;
    try { text = fs.readFileSync(approvalsFile, 'utf8'); } catch { openErr++; continue; }
    reads++;
    try { const d = JSON.parse(text); if (Array.isArray(d.items)) sizes.add(d.items.length); else bad++; } catch { bad++; }
  }
  const w = await W.done;
  const wrote = Number(/wrote (\d+)/.exec(w.out)?.[1]);
  check('R2-1: a reader never sees approvals.json empty or partial while another process writes it', bad === 0 && reads > 100 && sizes.size > 5 && wrote > 5, `${reads} reads, ${bad} empty or partial, ${openErr} open errors, ${sizes.size} different stores, ${wrote} writes`);

  // 4. a store that cannot be read is never written over: the change is refused and the file stays as it is
  const good = fs.readFileSync(approvalsFile, 'utf8');
  for (const junk of ['', '{"items": [', 'null']) {
    fs.writeFileSync(approvalsFile, junk);
    let err = '';
    try { newReq(903); } catch (e) { err = e.message; }
    check(`R2-1: approvals.json ${JSON.stringify(junk)}: a new request is refused and the file is not written over`, /empty or cannot be read: nothing was changed/.test(err) && fs.readFileSync(approvalsFile, 'utf8') === junk, err);
  }
  fs.writeFileSync(approvalsFile, good);
  check('R2-1: restored, the store works again with every approval in it', newReq(904).status === 'pending' && getApproval(rA.id).status === 'denied');
}


/* ---------- approvals.json held open by another program (round 3, R3-1), temp files, doctor rows ---------- */
{
  const { recordApprovalDecision } = await import('../src/policy.js');
  const ledgerLines = () => fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const onDisk = (id) => JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items.find((x) => x.id === id);
  // a reader that does not share delete (as a backup tool, a scanner or an editor may): Windows refuses the rename over
  // the file while it is open. Elsewhere the rename is refused the same way by a stand-in
  const hold = async (ms) => {
    if (process.platform === 'win32') {
      const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$f = [System.IO.File]::Open('${approvalsFile.replace(/'/g, "''")}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${ms}; $f.Close()`], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      ps.stdout.on('data', (d) => { out += d; });
      await new Promise((ok) => { const f = () => (out.includes('held') || ps.exitCode != null ? ok() : setTimeout(f, 20)); f(); });
      return { done: new Promise((ok) => (ps.exitCode != null ? ok() : ps.on('exit', ok))) };
    }
    const ren = fs.renameSync, until = Date.now() + ms;
    fs.renameSync = function (from, to) { if (to === approvalsFile && Date.now() < until) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }); return ren.apply(this, arguments); };
    return { done: new Promise((ok) => setTimeout(() => { fs.renameSync = ren; ok(); }, ms)) };
  };
  const signedApprove = (id) => decide(id, 'approve', 'cli', { signer: ownerKey });

  // the file is let go within the retry window: the decision is stored
  const q1 = newReq(910);
  const h1 = await hold(700);
  const t1 = Date.now();
  let e1 = '';
  try { signedApprove(q1.id); } catch (e) { e1 = e.message; }
  const ms1 = Date.now() - t1;
  await h1.done;
  check('R3-1: approvals.json held open for a moment: the rename is retried and the approval is stored', !e1 && onDisk(q1.id).status === 'approved' && ms1 >= 200, e1 || `${ms1} ms`);

  // held past the retry window: a plain error that says the ledger has the decision and what happens next
  const q2 = newReq(911), q3 = newReq(912), q4 = newReq(913), q5 = newReq(914);
  recordApprovalDecision({ approval: q4.id, paramsHash: onDisk(q4.id).paramsHash, decision: 'approve', by: 'cli', useBy: new Date(Date.now() + 10 * 60_000).toISOString(), proof: { via: 'owner', sig: Buffer.alloc(64, 1).toString('base64') } });
  const h2 = await hold(9000);
  const t2 = Date.now();
  let e2 = '';
  try { signedApprove(q2.id); } catch (e) { e2 = e.message; }
  const ms2 = Date.now() - t2;
  check('R3-1: held past about 2 s: the error names approvals.json and the likely cause, says the ledger has the decision and that it is completed from there (no raw EPERM)', /recorded in the ledger/.test(e2) && e2.includes(approvalsFile) && /another program keeps it open/.test(e2) && /completed from the ledger/.test(e2) && !/^EPERM/.test(e2) && ms2 >= 1800 && ms2 < 4000, `${ms2} ms: ${e2}`);
  check('R3-1: ... the ledger holds the approval, approvals.json still says pending, and a reader already shows it approved', ledgerLines().some((x) => x.kind === 'approval_decided' && x.approval === q2.id && x.decision === 'approve') && onDisk(q2.id).status === 'pending' && getApproval(q2.id).status === 'approved');
  // a deny blocked the same way, then a forged approve of another request, then an approve whose parameters changed
  let e3 = '';
  try { decide(q3.id, 'deny', 'cli'); } catch (e) { e3 = e.message; }
  let e5 = '';
  try { signedApprove(q5.id); } catch (e) { e5 = e.message; }
  await h2.done;
  check('R3-1: setup: the deny and the approve of two more requests were recorded in the ledger but not stored', /denial is recorded in the ledger/.test(e3) && /approval is recorded in the ledger/.test(e5) && onDisk(q3.id).status === 'pending' && onDisk(q5.id).status === 'pending', `${e3} | ${e5}`);
  const db5 = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
  db5.items.find((x) => x.id === q5.id).paramsHash = 'f'.repeat(64);
  fs.writeFileSync(approvalsFile, JSON.stringify(db5));
  // the file is free again: the next decision completes the store from the ledger
  let a2 = null, e2b = '';
  try { a2 = signedApprove(q2.id); } catch (e) { e2b = e.message; }
  check('R3-1: once the file is free, approving again completes it from the ledger (no second ledger entry) and it can be used', a2?.status === 'approved' && onDisk(q2.id).status === 'approved' && onDisk(q2.id).proof?.via === 'owner' && ledgerLines().filter((x) => x.kind === 'approval_decided' && x.approval === q2.id).length === 1 && consume(q2.id, params(911)) === null, e2b);
  let e3b = '';
  try { signedApprove(q3.id); } catch (e) { e3b = e.message; }
  check('R3-1: a recorded deny is completed as a deny, never an approve', getApproval(q3.id).status === 'denied' && onDisk(q3.id).status === 'denied' && /already denied/.test(e3b), e3b);
  let e4 = '';
  try { signedApprove(q4.id); } catch (e) { e4 = e.message; }
  check('R3-1: an approve in the ledger whose owner signature does not verify is not taken: still pending, approving stays refused (F4)', getApproval(q4.id).status === 'pending' && /already has a decision recorded in the ledger/.test(e4), e4);
  let e5b = '';
  try { signedApprove(q5.id); } catch (e) { e5b = e.message; }
  check('R3-1: an approve in the ledger for other parameters (the stored hash changed) is not taken: still pending, refused', getApproval(q5.id).status === 'pending' && /already has a decision recorded in the ledger/.test(e5b), e5b);

  // temporary files left by a crash: removed by a later write once they are a few minutes old
  const oldTmp = `${approvalsFile}.4242.0badf00d.tmp`, newTmp = `${approvalsFile}.4243.0badf00e.tmp`;
  fs.writeFileSync(oldTmp, '{"items":'); fs.writeFileSync(newTmp, '{"items":');
  const tOld = (Date.now() - 10 * 60_000) / 1000;
  fs.utimesSync(oldTmp, tOld, tOld);
  newReq(915);
  check('round 3: a temporary approvals.json file older than 5 minutes is removed on the next write, a recent one is left', !fs.existsSync(oldTmp) && fs.existsSync(newTmp));
  fs.rmSync(newTmp, { force: true });

  // doctor: a lock held by another live process for a while; a valid JSON file that is not an approvals store
  const ledgerLock = path.join(dir, 'ledger.jsonl.lock'), apLock = `${approvalsFile}.lock`;
  const owner20 = JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'someone-else', started: new Date(Date.now() - 20_000).toISOString() });
  fs.writeFileSync(apLock, owner20); fs.writeFileSync(ledgerLock, owner20);
  const docL = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
  fs.rmSync(apLock, { force: true }); fs.rmSync(ledgerLock, { force: true });
  const outL = docL.stdout + docL.stderr;
  check('round 3: doctor shows a held approvals lock and ledger lock with the holder\'s pid, host and age', new RegExp(`approvals lock.*held by pid ${process.pid} on ${os.hostname()} for (19|2\\d) s`).test(outL) && new RegExp(`ledger lock.*held by pid ${process.pid} on ${os.hostname()} for (19|2\\d) s`).test(outL), outL.split('\n').filter((l) => /lock/.test(l)).join(' | ').slice(0, 400));
  const docFree = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
  check('round 3: ... and no lock row when nothing holds them', !/approvals lock|ledger lock/.test(docFree.stdout + docFree.stderr));
  const keep = fs.readFileSync(approvalsFile, 'utf8');
  fs.writeFileSync(approvalsFile, '{}');
  const docS = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
  fs.writeFileSync(approvalsFile, '{"items": [');
  const docJ = spawnSync(process.execPath, ['src/index.js', 'doctor'], { env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
  fs.writeFileSync(approvalsFile, keep);
  check('round 3: doctor says "not an approvals store" for valid JSON without items, and "not valid JSON" for a broken file', /approvals store.*is not an approvals store/.test(docS.stdout + docS.stderr) && !/approvals store.*not valid JSON/.test(docS.stdout + docS.stderr) && /approvals store.*is not valid JSON/.test(docJ.stdout + docJ.stderr), (docS.stdout + docS.stderr).split('\n').filter((l) => /approvals store/.test(l)).join(' | '));
}

/* ---------- round 4: completing from the ledger stays cheap and clean; a used approval reads as used ---------- */
{
  const { agentApprovalView, listApprovals, getApprovalRecord } = await import('../src/approvals.js');
  const { recordApprovalDecision } = await import('../src/policy.js');
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
  const crypto = await import('node:crypto');

  // R4-info-2: an approval used and then rolled back to "not used" in approvals.json reads as used (the ledger says so)
  const u = newReq(920);
  decide(u.id, 'approve', 'cli', { signer: ownerKey });
  const usedOk = consume(u.id, params(920)) === null;
  const dbU = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
  Object.assign(dbU.items.find((x) => x.id === u.id), { used: false, usedAt: undefined });
  fs.writeFileSync(approvalsFile, JSON.stringify(dbU));
  const viewU = agentApprovalView(getApproval(u.id));
  const listU = cli('approvals');
  check('round 4: a used approval reads as used in approval_status and `approvals`, also after approvals.json was rolled back to unused', usedOk && viewU.status === 'used' && viewU.used === true && new RegExp(`${u.id}\\s+used\\s`).test(listU.stdout) && /already used/.test(consume(u.id, params(920)) || ''), `${viewU.status} | ${listU.stdout.split('\n').find((l) => l.startsWith(u.id))}`);

  // R4-2: a deny taken from the ledger brings no control characters into decidedBy, and at most 64 characters
  const v = newReq(921);
  const at = new Date().toISOString();
  const last = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  const e = { seq: last.seq + 1, at, day: at.slice(0, 10), kind: 'approval_decided', approval: v.id, paramsHash: getApprovalRecord(v.id).paramsHash, decision: 'deny', by: `\u001b[31mowner\u0007${'x'.repeat(200)}`, prev: last.hash };
  e.hash = crypto.createHash('sha256').update(canon(e)).digest('hex');
  fs.appendFileSync(ledgerFile, `${JSON.stringify(e)}\n`);
  const gv = getApproval(v.id);
  check('round 4: a decision taken from the ledger has its `by` cleaned: no control characters, at most 64 characters', gv.status === 'denied' && !/[\u0000-\u001f\u007f-\u009f]/.test(gv.decided_by) && gv.decided_by.length <= 64 && gv.decided_by.startsWith(' [31mowner '), JSON.stringify(gv.decided_by));

  // R4-1: 20,000 pending requests, each with a forged approve entry in the ledger (a signature that does not verify):
  // each signature is checked once, not on every read of approvals.json
  const N = 20000, junk = Buffer.alloc(64, 3).toString('base64');
  const keep = fs.readFileSync(approvalsFile, 'utf8');
  const db = JSON.parse(keep), tmpl = db.items.find((x) => x.id === v.id);
  const useBy = new Date(Date.now() + 10 * 60_000).toISOString(), expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const forged = [], lines = [];
  let prev = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1);
  for (let i = 0; i < N; i++) {
    const id = crypto.randomBytes(8).toString('hex').toUpperCase(), paramsHash = crypto.randomBytes(32).toString('hex');
    forged.push({ ...tmpl, id, paramsHash, status: 'pending', expiresAt, decidedBy: undefined, decidedAt: undefined });
    const t = new Date().toISOString();
    const x = { seq: prev.seq + 1, at: t, day: t.slice(0, 10), kind: 'approval_decided', approval: id, paramsHash, decision: 'approve', by: 'cli', useBy, proof: { via: 'owner', sig: junk }, prev: prev.hash };
    x.hash = crypto.createHash('sha256').update(canon(x)).digest('hex');
    lines.push(JSON.stringify(x));
    prev = x;
  }
  db.items.push(...forged);
  fs.writeFileSync(approvalsFile, JSON.stringify(db));
  fs.appendFileSync(ledgerFile, `${lines.join('\n')}\n`);
  const time = (fn) => { const t = process.hrtime.bigint(); const r = fn(); return [Number(process.hrtime.bigint() - t) / 1e6, r]; };
  const [cold] = time(() => getApproval(forged[0].id));
  const [w1, g1] = time(() => getApproval(forged[1].id));
  const [w2] = time(() => listApprovals());
  const q = newReq(922);
  const [w3] = time(() => decide(q.id, 'deny', 'cli'));
  check('round 4: 20,000 pending requests with forged approve entries: each signature is checked once, later reads and decisions stay fast', g1?.status === 'pending' && w1 < 400 && w2 < 400 && w3 < 800 && getApproval(forged[2].id).status === 'pending', `first read ${cold.toFixed(0)} ms, then ${w1.toFixed(0)} and ${w2.toFixed(0)} ms; a decision ${w3.toFixed(0)} ms`);
  fs.writeFileSync(approvalsFile, keep);

  // R4-info-1: without an owner key (the opt-out), an approve whose store write failed is not described as a passkey approval
  const ud = fs.mkdtempSync(path.join(dir, 'unkeyed-'));
  const uEnv = { ...process.env, LEEWAY_OWNER_KEY_FILE: path.join(ud, 'none.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_APPROVALS: path.join(ud, 'approvals.json'), LEEWAY_LEDGER: path.join(ud, 'ledger.json'), LEEWAY_SESSIONS: path.join(ud, 'sessions.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '' };
  const apUrl = JSON.stringify(pathToFileURL(path.resolve('src/approvals.js')).href);
  const code = `import fs from 'node:fs'; const A = await import(${apUrl}); const r = A.createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://shop.example/u', payTo: '0x2222222222222222222222222222222222222222', amount: '5000000', network: 'base-sepolia' }, summary: 'u', valueUsd: 5, reasons: ['x'], counterparty: 'shop.example' }); const ren = fs.renameSync; fs.renameSync = function (a, b) { if (b === A.approvalsFile) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }); return ren.apply(this, arguments); }; try { A.decide(r.id, 'approve', 'cli'); console.log('no error'); } catch (e) { console.log(e.message); }`;
  const un = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: uEnv, encoding: 'utf8', timeout: 60000 });
  check('round 4: without an owner key, a failed store write after an approve says it carries no owner signature (not "a passkey approval")', /approval is recorded in the ledger/.test(un.stdout) && /it carries no owner signature/.test(un.stdout) && !/passkey/.test(un.stdout), (un.stdout + un.stderr).trim().slice(0, 400));
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall owner key checks passed');
process.exit(failed ? 1 : 0);
