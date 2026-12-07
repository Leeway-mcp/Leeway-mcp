// Owner approval key (0.7.2): with an owner key configured, an agent that can run the CLI or write files
// as the server's OS user still cannot approve its own requests or create grants. Offline.
import { spawn, spawnSync } from 'node:child_process';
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
for (const k of ['LEEWAY_LEDGER_LOG', 'LEEWAY_GRANTS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_MICRO_ALLOWANCE_USD']) delete process.env[k];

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

console.log(failed ? `\n${failed} check(s) failed` : '\nall owner key checks passed');
process.exit(failed ? 1 : 0);
