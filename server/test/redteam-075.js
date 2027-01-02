// Regression tests for the internal red team on the 0.7.5 candidate (two reviews, December 2026): x402 grant
// buttons, approval ids and Telegram callbacks, ledger head checks, x402_quote, counterparty budgets in the config
// merge, rights changes inside Safe / smart-account wrappers, fail-open settings (owner key, budgets, execution,
// profiles, admin token), `to` normalisation before an approval is used, the ledger cache on coarse file clocks,
// and the local public-suffix supplement. Offline: test/fixtures/chain-stub.mjs answers RPC in-process and a local
// mock x402 merchant runs on 127.0.0.1. Nothing leaves this machine.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import crypto from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { encodeFunctionData, parseAbi, encodePacked, concat, size, isAddress } from 'viem';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const STUB = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const srcUrl = (f) => pathToFileURL(path.join(SRC, f)).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt075-'));
const log = path.join(dir, 'ledger.jsonl');
const DENY_PAYTO = '0x4444444444444444444444444444444444444444';
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0',
  LEEWAY_MAX_TX_PER_HOUR: '50', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: DENY_PAYTO, LEEWAY_COUNTERPARTY_LIMITS: 'api.shop=5,API.SHOP.=1000,api.shop:443=1000',
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:test-bot-token', LEEWAY_TELEGRAM_CHAT_ID: '4242', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ADMIN_TOKEN: '', LEEWAY_HTTP_TOKEN: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_SESSION_HTTP_LOOPBACK: 'on', LEEWAY_PROFILE: '', LEEWAY_TOOLS: '',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_TELEGRAM_SESSION_USD', 'LEEWAY_TELEGRAM_SESSION_HOURS', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_APPROVAL_USE_MIN', 'LEEWAY_APPROVAL_TTL_MIN']) delete process.env[k];

const realFetch = globalThis.fetch;
await import('./fixtures/chain-stub.mjs');
const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const A = await import('../src/approvals.js');
const T = await import('../src/telegram.js');
const { approvalCalls, grantsAllowance, changesAuthority, simulateTx } = await import('../src/onchain.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { resolveTools } = await import('../src/profiles.js');
const { applyConfigFile } = await import('../src/configfile.js');
const { ctx: toolCtx } = await import('../src/tools.js');
const data = await import('../src/data.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re = /./) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const why = (r) => `${r?.status ?? r?.decision}: ${r?.reason ?? (r?.reasons || []).join('; ')}`;
const chat = (data) => T.handleCallback({ data, message: { chat: { id: 4242 } }, from: { username: 'owner' } });
const HOUR = 3600_000;

/* ---------- mock x402 merchant ---------- */
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const opt = { scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, maxTimeoutSeconds: 60 };
const merchant = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  if (u.pathname === '/two') return res.end(JSON.stringify({ x402Version: 1, accepts: [{ ...opt, payTo: PAY_TO, maxAmountRequired: '900000' }, { ...opt, payTo: PAY_TO, maxAmountRequired: '10000' }] }));
  if (u.pathname === '/deny') return res.end(JSON.stringify({ x402Version: 1, accepts: [{ ...opt, payTo: DENY_PAYTO, maxAmountRequired: '10000' }] }));
  const n = /^\/p\/(\d+)/.exec(u.pathname)?.[1] ?? '100000';
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ ...opt, payTo: PAY_TO, maxAmountRequired: n, resource: req.url }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const port = merchant.address().port;
const base = `http://127.0.0.1:${port}`;
const LOCAL = `127.0.0.1:${port}`;
const ctx = { evaluate: P.evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (p, extra = {}) => X.payX402(ctx, { url: base + p, fetchImpl: realFetch, ...extra });
const cents = (usd) => `/p/${Math.round(usd * 1e6)}`;
// what payX402 passes to the policy for `url`
const evX = (url, usd = 5, extra = {}) => P.evaluate({ valueUsd: usd, merchant: P.normCounterparty(new URL(url).host), x402: true, x402Host: P.sessionHostOf(url) || '', parties: [PAY_TO], ...extra });

/* ================= B-1: counterparty budgets, normalised, min on duplicates ================= */
check('B-1: duplicate counterparty budgets (case, trailing dot, port) keep the lowest', P.policy.counterpartyLimits['api.shop'] === 5, JSON.stringify(P.policy.counterpartyLimits));
const b1 = P.evaluate({ valueUsd: 20, merchant: 'api.shop' });
check('B-1: budgets(): $20 to api.shop is held by the $5 budget', b1.decision === 'needs_approval' && b1.reasons.some((r) => /above daily budget for api\.shop .* of \$5\)/.test(r)), why(b1));
const cfgFile = path.join(dir, 'cfg-b1.env');
fs.writeFileSync(cfgFile, 'LEEWAY_COUNTERPARTY_LIMITS=api.shop.=1000,API.SHOP:8443=1000,0x5555555555555555555555555555555555555555.=1000\n');
const cfgEnv = { LEEWAY_COUNTERPARTY_LIMITS: 'api.shop=5,0x5555555555555555555555555555555555555555=7' };
const cfgSt = applyConfigFile(cfgEnv, { file: cfgFile });
check('B-1: config merge normalises names before min (an untrusted file cannot raise a budget)', !cfgSt.errors.length && cfgEnv.LEEWAY_COUNTERPARTY_LIMITS === 'api.shop=5,0x5555555555555555555555555555555555555555=7', cfgEnv.LEEWAY_COUNTERPARTY_LIMITS);

/* ================= A-F2 / B-5: approval ids ================= */
const realRandom = crypto.randomBytes;
let forced = 0;
crypto.randomBytes = (k, ...r) => ((k === 3 || k === 8) && forced++ < 2 ? Buffer.alloc(k, 0xab) : realRandom.call(crypto, k, ...r));
const c1 = A.createApproval({ kind: 'tx', params: { n: 1 }, summary: 'first', valueUsd: 400, reasons: ['test'] });
const c2 = A.createApproval({ kind: 'tx', params: { n: 2 }, summary: 'second', valueUsd: 1, reasons: ['test'] });
crypto.randomBytes = realRandom;
check('A-F2: approval ids carry 8 random bytes (16 hex characters)', /^[0-9A-F]{16}$/.test(c1.id) && /^[0-9A-F]{16}$/.test(c2.id), `${c1.id} ${c2.id}`);
check('A-F2: an id that collides with a stored approval is drawn again', c1.id !== c2.id && A.getApproval(c2.id)?.summary === 'second', `${c1.id} / ${c2.id}`);
P.markApprovalUsed('CDCDCD', 'x'); P.markApprovalUsed('CDCDCDCDCDCDCDCD', 'x');
forced = 0;
crypto.randomBytes = (k, ...r) => ((k === 3 || k === 8) && forced++ < 1 ? Buffer.alloc(k, 0xcd) : realRandom.call(crypto, k, ...r));
const c3 = A.createApproval({ kind: 'tx', params: { n: 3 }, summary: 'third', valueUsd: 1, reasons: ['test'] });
crypto.randomBytes = realRandom;
check('A-F2: an id the ledger already records as used is drawn again', !/^(CD)+$/.test(c3.id), c3.id);
// two stored items with one id (a hand-edited file): ambiguous, never acted on
const db = JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8'));
const dupe = { ...db.items.find((x) => x.id === c3.id), summary: 'the other one', paramsHash: 'f'.repeat(64) };
db.items.unshift(dupe);
fs.writeFileSync(process.env.LEEWAY_APPROVALS, JSON.stringify(db));
check('A-F2: decide() refuses an id that two stored approvals share', throws(() => A.decide(c3.id, 'approve', 'test'), /ambiguous|more than one|duplicate/i));
check('A-F2: consume() refuses an id that two stored approvals share', /ambiguous|more than one|duplicate/i.test(String(A.consume(c3.id, { n: 3 }))), String(A.consume(c3.id, { n: 3 })));

// Telegram callbacks carry a tag bound to the approval's parameters
const RCPT = '0x7777777777777777777777777777777777777777';
const t1 = A.createApproval({ kind: 'tx', params: { n: 't1' }, summary: 'native transfer to 0x7777', valueUsd: 3, reasons: ['owner requires approval'], counterparty: RCPT, grantable: true });
const t1b = T.approvalButtons(t1).flat();
const apData = t1b.find((b) => b.callback_data.startsWith('ap:'))?.callback_data ?? '';
const grBtn = t1b.find((b) => b.callback_data.startsWith('gr:'));
check('A-F2: Approve once carries a parameters tag', new RegExp(`^ap:${t1.id}:[0-9a-f]{12,16}$`).test(apData), apData);
check('A-F2: Approve + grant carries a tag and shows the grant amount', new RegExp(`^gr:${t1.id}:[0-9a-f]{12,16}$`).test(grBtn?.callback_data ?? '') && /\$\d/.test(grBtn?.text ?? ''), `${grBtn?.callback_data} "${grBtn?.text}"`);
check('A-F2: all callback data fits Telegram\'s 64 bytes', t1b.every((b) => Buffer.byteLength(b.callback_data) <= 64));
const untagged = chat(`ap:${t1.id}`);
check('A-F2: an untagged ap: press for a new approval is refused', !/^✅/.test(untagged) && A.getApproval(t1.id).status === 'pending', untagged);
const badTag = chat(`ap:${t1.id}:000000000000`);
check('A-F2: an ap: press with a wrong tag is refused', !/^✅/.test(badTag) && A.getApproval(t1.id).status === 'pending', badTag);
const grUntagged = chat(`gr:${t1.id}`);
check('A-F2: an untagged gr: press is refused (no grant)', !/^✅/.test(grUntagged) && !P.listGrants().some((g) => g.counterparty === RCPT), grUntagged);
check('A-F2: the tagged Approve once works', chat(apData) === '✅ Approved' && A.getApproval(t1.id).status === 'approved');
const t2 = A.createApproval({ kind: 'tx', params: { n: 't2' }, summary: 'native transfer to 0x7777', valueUsd: 3, reasons: ['owner requires approval'], counterparty: RCPT, grantable: true });
const t2gr = T.approvalButtons(t2).flat().find((b) => b.callback_data.startsWith('gr:'));
const grNote = chat(t2gr.callback_data);
const t2g = P.listGrants().find((g) => g.counterparty === RCPT && g.status === 'active');
check('A-F2: the tagged grant button grants the amount it showed', /^✅ Approved \+ grant/.test(grNote) && t2g && t2gr.text.includes(`$${t2g.maxUsdTotal}`), `${grNote} | ${t2gr.text}`);
if (t2g) P.revokeGrant(t2g.id, 'test');
// backward compatibility: a pending approval created before the upgrade (3-byte id, untagged buttons)
const legacy = { id: 'ABC123', kind: 'tx', summary: 'legacy request', valueUsd: 1, reasons: [], counterparty: null, grantable: false, paramsHash: A.hashParams({ n: 'legacy' }), status: 'pending', used: false, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
const db2 = JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8'));
db2.items.push(legacy);
fs.writeFileSync(process.env.LEEWAY_APPROVALS, JSON.stringify(db2));
// 0.7.5 (release gate F-3): a pre-upgrade request is never approved by 0.7.5; the agent requests it again
const legacyNote = chat('ap:ABC123');
check('A-F2/F-3: a pending pre-upgrade approval (3-byte id) is not approved by its untagged button: the agent requests it again', /request it again/.test(legacyNote) && A.getApproval('ABC123').status === 'pending' && typeof A.consume('ABC123', { n: 'legacy' }) === 'string', legacyNote);
check('A-F2/F-3: ...it can still be denied from Telegram', chat('dn:ABC123') === '✕ Denied');

/* ================= A-F1: no broad grant from an x402 approval; grants never match a loose URL ================= */
const r1 = await pay(cents(1.5));
check('A-F1: a $1.50 x402 payment parks', r1.status === 'pending_approval', why(r1));
const a1 = A.getApproval(r1.approval_id);
const b1x = T.approvalButtons(a1).flat();
check('A-F1: an x402 approval offers no grant button', !b1x.some((b) => b.callback_data.startsWith('gr:')), JSON.stringify(b1x.map((b) => b.text)));
check('A-F1: it offers the session button, with its amount on it', b1x.some((b) => b.callback_data.startsWith('ss:') && /\$\d/.test(b.text)), JSON.stringify(b1x.map((b) => b.text)));
check('A-F1: approval_status says no grant is offered for x402', a1.grantable === false);
// a pre-upgrade pending x402 approval still marked grantable: the gr: press grants nothing
A.setMeta(a1.id, { grantable: true });
const legacyGr = [chat(`gr:${a1.id}`), chat(`gr:${a1.id}:0123456789ab`)];
check('A-F1: gr: on an x402 approval never creates a grant', !P.listGrants().some((g) => g.counterparty === '127.0.0.1') && A.getApproval(a1.id).status === 'pending', legacyGr.join(' | '));
// a grant the owner made for a host (CLI) only covers https, the default port, no credentials, no trailing dot
const gHost = P.createGrant({ counterparty: 'api.shop.example', maxUsdTotal: 10, hours: 1, createdVia: 'test' });
check('A-F1: control: the grant covers https://api.shop.example', evX('https://api.shop.example/x').grant === gHost.id, why(evX('https://api.shop.example/x')));
for (const u of ['http://api.shop.example/x', 'https://api.shop.example:8443/x', 'https://user:pw@api.shop.example/x', 'https://api.shop.example./x', 'http://api.shop.example:8080/x']) {
  const e = evX(u);
  check(`A-F1: the grant does not cover ${u}`, !e.grant && e.decision === 'needs_approval', why(e));
}
const gLocal = P.createGrant({ counterparty: '127.0.0.1', maxUsdTotal: 25, hours: 1, createdVia: 'test' });
const r2 = await pay(cents(20));
check('A-F1: end to end: a grant for 127.0.0.1 does not cover a plain-http payment on another port', r2.status === 'pending_approval' && !r2.approved_by, why(r2));
P.revokeGrant(gLocal.id, 'test'); P.revokeGrant(gHost.id, 'test');
// grants never waive a velocity limit (entries placed two days ahead, so the present hour stays clean)
const T0 = Date.now() + 2 * 24 * HOUR;
for (let i = 0; i < 50; i++) P.record({ valueUsd: 0.01, counterparty: 'velo.example', memo: 'velocity fixture', now: T0 - 60_000 + i });
P.createGrant({ counterparty: 'velo.example', maxUsdTotal: 10, hours: 1, createdVia: 'test', now: T0 });
const velo = P.evaluate({ valueUsd: 2, merchant: 'velo.example', now: T0 });
check('A-F1: a grant does not waive LEEWAY_MAX_TX_PER_HOUR', velo.decision === 'needs_approval' && !velo.grant && velo.reasons.some((r) => /transactions in the last hour/.test(r)), why(velo));

/* ================= A-F4: x402_quote evaluates what x402_pay would settle ================= */
const sQ = P.createSession({ merchants: [LOCAL], budgetUsd: 1, perPaymentUsd: 0.05, hours: 1 });
const q = await X.quoteX402(ctx, { url: base + '/two', fetchImpl: realFetch });
check('A-F4: the quote evaluates the first supported option ($0.90), as x402_pay settles it', q.policy?.decision === 'needs_approval' && !q.policy?.session, why(q.policy));
const qd = await X.quoteX402(ctx, { url: base + '/deny', fetchImpl: realFetch });
check('A-F4: the quote checks the pay-to against the denylist', qd.policy?.decision === 'deny', why(qd.policy));
check('A-F4: the quote says its verdict is without the pay-to reputation check', /reputation/i.test(JSON.stringify(q.policy_note ?? q.note ?? '')), JSON.stringify(q.policy_note ?? q.note ?? null));
P.endSession(sQ.id, 'test');

/* ================= B-2: rights changes inside Safe / smart-account wrappers ================= */
const SAFE = '0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe';
const MSCO = '0x9641d764fc13c8b624c04430c7356c1c7c8102e2'; // Safe MultiSendCallOnly 1.4.1
const EVIL = '0xbadbadbadbadbadbadbadbadbadbadbadbadbad0';
const AGENT = '0x' + '42'.repeat(20);
const Z = '0x0000000000000000000000000000000000000000';
const abi = parseAbi([
  'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)',
  'function addOwnerWithThreshold(address,uint256)', 'function multiSend(bytes)', 'function approveHash(bytes32)',
  'function execTransactionFromModule(address,uint256,bytes,uint8)', 'function execTransactionFromModuleReturnData(address,uint256,bytes,uint8)',
  'function executeBatch((address,uint256,bytes)[])', 'function executeBatch(address[],bytes[])', 'function executeBatch(address[],uint256[],bytes[])',
  'function installModule(uint256,address,bytes)', 'function uninstallModule(uint256,address,bytes)', 'function execute(bytes32,bytes)', 'function executeFromExecutor(bytes32,bytes)',
  'function approve(address,uint256)', 'function transfer(address,uint256)', 'function batch((address,address,uint256,bytes)[])', 'function call(address,address,uint256,bytes)',
  'function setAccountOperator(address,address,bool)', 'function setGuardian(address)',
]);
const e = (functionName, args) => encodeFunctionData({ abi, functionName, args });
const sig = '0x' + '0'.repeat(24) + AGENT.slice(2) + '00'.repeat(32) + '01';
const exec = (to, d, op) => e('execTransaction', [to, 0n, d, op, 0n, 0n, 0n, Z, Z, sig]);
const addOwner = e('addOwnerWithThreshold', [EVIL, 1n]);
const xfer = e('transfer', [AGENT, 1000n]);
const packed = (to, d, op = 0) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [op, to, 0n, BigInt(size(d)), d]);
const mode = (callType) => '0x' + callType + '00'.repeat(31);
const single = (to, d) => concat([to, '0x' + '00'.repeat(32), d]);
const evcItem = (d) => [SAFE, AGENT, 0n, d];
const grants = {
  'execTransaction(MultiSendCallOnly, delegatecall, multiSend([addOwnerWithThreshold]))': exec(MSCO, e('multiSend', [packed(SAFE, addOwner)]), 1),
  'execTransaction(any contract, delegatecall)': exec(EVIL, '0xdeadbeef', 1),
  'execTransaction(MultiSendCallOnly, delegatecall, multiSend with a nested delegatecall)': exec(MSCO, e('multiSend', [packed(USDC_SEPOLIA, xfer) + packed(EVIL, '0x', 1).slice(2)]), 1),
  'approveHash(bytes32)': e('approveHash', ['0x' + 'ab'.repeat(32)]),
  'execTransactionFromModule(self, addOwnerWithThreshold)': e('execTransactionFromModule', [SAFE, 0n, addOwner, 0]),
  'execTransactionFromModuleReturnData(any contract, delegatecall)': e('execTransactionFromModuleReturnData', [EVIL, 0n, '0x', 1]),
  'executeBatch((address,uint256,bytes)[]) with addOwnerWithThreshold': e('executeBatch', [[[SAFE, 0n, addOwner]]]),
  'executeBatch(address[],bytes[]) with addOwnerWithThreshold': encodeFunctionData({ abi, functionName: 'executeBatch', args: [[SAFE], [addOwner]] }),
  'executeBatch(address[],uint256[],bytes[]) with addOwnerWithThreshold': encodeFunctionData({ abi, functionName: 'executeBatch', args: [[SAFE], [0n], [addOwner]] }),
  'ERC-7579 installModule': e('installModule', [1n, EVIL, '0x']),
  'ERC-7579 uninstallModule': e('uninstallModule', [1n, EVIL, '0x']),
  'ERC-7579 execute(single, addOwnerWithThreshold)': e('execute', [mode('00'), single(SAFE, addOwner)]),
  'ERC-7579 execute(batch, addOwnerWithThreshold)': e('execute', [mode('01'), `0x${encodeFunctionData({ abi, functionName: 'executeBatch', args: [[[SAFE, 0n, addOwner]]] }).slice(10)}`]),
  'ERC-7579 executeFromExecutor(delegatecall)': e('executeFromExecutor', [mode('ff'), concat([EVIL, '0xdeadbeef'])]),
  'EVC batch([setAccountOperator])': e('batch', [[evcItem(e('setAccountOperator', [AGENT, EVIL, true]))]]),
  'EVC call(setAccountOperator)': e('call', evcItem(e('setAccountOperator', [AGENT, EVIL, true]))),
  'multiSend([addOwnerWithThreshold])': e('multiSend', [packed(SAFE, addOwner)]),
  'setGuardian(address)': e('setGuardian', [EVIL]),
};
for (const [label, d] of Object.entries(grants)) check(`B-2: needs a human: ${label}`, grantsAllowance(d), JSON.stringify(approvalCalls(d).map((c) => c.label)));
for (const label of ['execTransaction(MultiSendCallOnly, delegatecall, multiSend([addOwnerWithThreshold]))', 'execTransaction(any contract, delegatecall)', 'approveHash(bytes32)', 'ERC-7579 installModule', 'setGuardian(address)', 'ERC-7579 execute(single, addOwnerWithThreshold)', 'execTransactionFromModuleReturnData(any contract, delegatecall)']) {
  check(`B-2: counted as an authority change: ${label}`, changesAuthority(grants[label]));
}
const benign = {
  'execTransaction(token, call, transfer)': exec(USDC_SEPOLIA, xfer, 0),
  'execTransaction(MultiSendCallOnly, delegatecall, multiSend([transfer, transfer]))': exec(MSCO, e('multiSend', [packed(USDC_SEPOLIA, xfer) + packed(USDC_SEPOLIA, xfer).slice(2)]), 1),
  'ERC-7579 execute(single, transfer)': e('execute', [mode('00'), single(USDC_SEPOLIA, xfer)]),
  'executeBatch([transfer])': e('executeBatch', [[[USDC_SEPOLIA, 0n, xfer]]]),
};
for (const [label, d] of Object.entries(benign)) check(`B-2: control: no grant in ${label}`, !grantsAllowance(d), JSON.stringify(approvalCalls(d)));
check('B-2: a truncated multiSend payload counts as a grant', grantsAllowance(exec(MSCO, e('multiSend', [packed(USDC_SEPOLIA, xfer).slice(0, 60)]), 1)));
// authority events from any emitter (not only the sender's own account), seen in the simulated logs
const T_ADDED_OWNER = '0x9465fa0c962cc76958e6373a993326400c1c94f8be2fe3a952adfa7f60b2ea26';
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const simCtx = (logs, extra = {}) => ({
  CHAINS: data.CHAINS,
  rpc: async (chain, method, params) => {
    if (method === 'eth_simulateV1') return params[0].blockStateCalls.map((b, i) => ({ number: '0x' + (16 + i).toString(16), calls: b.calls.map(() => ({ status: '0x1', gasUsed: '0xc350', logs })) }));
    if (method === 'eth_getCode') return '0x6080604052';
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    if (method === 'eth_call') return '0x' + pad(1);
    throw new Error(`unexpected ${method}`);
  },
  getJSON: async (url) => (url.includes('llama') ? { coins: { 'coingecko:ethereum': { price: 3000 } } } : { ethereum: { usd: 3000 } }),
  tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, ...extra,
});
const logSim = await simulateTx(simCtx([{ address: SAFE, topics: [T_ADDED_OWNER, '0x' + pad(EVIL)], data: '0x' }]), { chain: 'base-sepolia', from: AGENT, to: SAFE, data: '0xdeadbeef' });
check('B-2: an AddedOwner event from the called Safe needs a human', logSim.policy.decision === 'needs_approval' && logSim.policy.reasons.some((r) => /ownership|authority|owners/i.test(r)), why(logSim.policy));
const defSim = await simulateTx(simCtx([], { contractCallCheck }), { chain: 'base-sepolia', from: AGENT, to: SAFE, data: grants['approveHash(bytes32)'] });
check('B-2: default mode: the approval message names the authority change, not only the non-allowlisted call', defSim.policy.reasons.some((r) => /changes ownership/.test(r)) && defSim.policy.reasons.some((r) => /non-allowlisted/.test(r)), why(defSim.policy));

/* ================= B-8: `to` is validated and normalised before an approval is used ================= */
const BAD_SUM = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
const UPPER = '0x' + 'ABCDEF0123456789ABCDEF0123456789ABCDEF02'.toUpperCase();
check('B-8: fixture: the mixed-case address has a bad checksum', !isAddress(BAD_SUM) && !isAddress(UPPER));
const txApproval = (to) => {
  const params = { kind: 'tx', chain: 'base-sepolia', to: to.toLowerCase(), data: '0x', value: '1' };
  const a = A.createApproval({ kind: 'tx', params, summary: `native transfer to ${to}`, valueUsd: 0.01, reasons: ['test'] });
  A.decide(a.id, 'approve', 'test');
  return a.id;
};
const idBad = txApproval(BAD_SUM);
const rBad = await X.executeTx(toolCtx, { chain: 'base-sepolia', to: BAD_SUM, valueWei: 1n, approvalId: idBad }).catch((err) => ({ status: 'threw', reason: err.message }));
check('B-8: a `to` with a bad checksum is refused before the approval is used', rBad.status === 'blocked' && A.getApproval(idBad).used === false, `${why(rBad)} · used ${A.getApproval(idBad).used}`);
const idUp = txApproval(UPPER);
const rUp = await X.executeTx(toolCtx, { chain: 'base-sepolia', to: UPPER, valueWei: 1n, approvalId: idUp }).catch((err) => ({ status: 'threw', reason: err.message }));
check('B-8: an all-upper-case `to` is normalised and reaches the broadcast (the stub refuses it)', /STUB REFUSED/.test(String(rUp.reason)) && !/address .*invalid/i.test(String(rUp.reason)), why(rUp));

/* ================= ledger cache on a coarse file clock (Windows): same size, same mtime ================= */
const sF = P.createSession({ merchants: ['api.flaky.example'], budgetUsd: 1, perPaymentUsd: 0.1, hours: 1 });
P.record({ valueUsd: 0.01, counterparty: 'other.example', memo: 'flaky-a' });
P.record({ valueUsd: 0.01, counterparty: 'other.example', memo: 'tail' });
const tick = Math.floor(Date.now() / 1000);
fs.utimesSync(log, tick, tick);
check('cache: control: the session covers', evX('https://api.flaky.example/x', 0.1).session === sF.id);
const backup = fs.readFileSync(log, 'utf8');
fs.writeFileSync(log, backup.replace('"memo":"flaky-a"', '"memo":"flaky-b"'));
fs.utimesSync(log, tick, tick);
const tampered = evX('https://api.flaky.example/x', 0.1);
check('cache: a same-size edit within one clock tick is seen (the session stops)', !verifyLedger().ok && !tampered.session, why(tampered));
fs.writeFileSync(log, backup);
fs.utimesSync(log, tick, tick);
const restored = evX('https://api.flaky.example/x', 0.1);
check('cache: the restore within the same tick is seen too (the session covers again)', P.verifyLedger().ok && restored.session === sF.id, why(restored));
function verifyLedger() { return P.verifyLedger(); }

/* ================= public suffixes not on the PSL ================= */
for (const w of ['*.modal.run', '*.gradio.live', '*.loca.lt']) check(`PSL: wildcard refused on a shared host missing from the list: ${w}`, throws(() => P.normSessionMerchant(w), /public suffix/));
check('PSL: control: an ordinary wildcard is allowed', P.normSessionMerchant('*.api.example.com') === '*.api.example.com');

/* ================= subprocesses: config errors, doctor, ledger head ================= */
const childEnv = (over = {}) => {
  const env = { ...process.env, ...over };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete env[k];
  return env;
};
const cli = (args, over = {}, opts = {}) => spawnSync(process.execPath, ['--import', STUB, path.join(SRC, 'index.js'), ...args], { env: childEnv(over), encoding: 'utf8', timeout: opts.timeout ?? 60000 });
const node = (code, over = {}) => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: childEnv(over), encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch { return { error: r.stderr.slice(0, 600) || r.stdout.slice(0, 600) }; }
};
const stateEnv = (d) => ({ LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(d, 'grants.json'), LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_APPROVALS: path.join(d, 'approvals.json') });

// B-3: an owner key that is configured but unusable stops the server; doctor names it
const k1 = cli(['grants'], { LEEWAY_OWNER_PUBKEY: 'bm90IGEga2V5' });
check('B-3: an invalid LEEWAY_OWNER_PUBKEY refuses to start', k1.status === 1 && /LEEWAY_OWNER_PUBKEY/.test(k1.stderr), `${k1.status} ${k1.stderr.trim().split('\n').slice(0, 2).join(' / ')}`);
const brokenKey = path.join(dir, 'broken-owner-key.json');
fs.writeFileSync(brokenKey, '{"v":1,"publicKey":');
const k2 = cli(['grants'], { LEEWAY_OWNER_KEY_FILE: brokenKey });
check('B-3: a corrupt owner key file refuses to start', k2.status === 1 && /owner key/i.test(k2.stderr), `${k2.status} ${k2.stderr.trim().split('\n').slice(0, 2).join(' / ')}`);
fs.writeFileSync(brokenKey, JSON.stringify({ v: 1, publicKey: 'AAAA' }));
const k3 = cli(['grants'], { LEEWAY_OWNER_KEY_FILE: brokenKey });
check('B-3: an owner key file with an unusable public key refuses to start', k3.status === 1 && /owner key/i.test(k3.stderr), `${k3.status}`);
const k4 = cli(['doctor'], { LEEWAY_OWNER_PUBKEY: 'bm90IGEga2V5' });
check('B-3: doctor names the invalid owner key', k4.status === 1 && /✗.*LEEWAY_OWNER_PUBKEY/.test(k4.stdout), k4.stdout.split('\n').filter((l) => /owner/i.test(l)).join(' / '));
const k5 = cli(['grants'], { LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-such-key.json') });
check('B-3: control: no owner key file at all is not an error', k5.status === 0, k5.stderr.trim());

// B-4: a malformed counterparty budget and an unknown LEEWAY_EXECUTION word are configuration errors
const b4 = node(`const { configErrors } = await import(${JSON.stringify(srcUrl('config.js'))}); const { policy } = await import(${JSON.stringify(srcUrl('policy.js'))}); const { execution } = await import(${JSON.stringify(srcUrl('wallet.js'))}); console.log(JSON.stringify({ configErrors, limits: policy.counterpartyLimits, execution: execution.enabled }));`, { LEEWAY_COUNTERPARTY_LIMITS: 'api.shop=$5,0x5555555555555555555555555555555555555555:10', LEEWAY_EXECUTION: 'disabled' });
check('B-4: a malformed counterparty budget entry is a configuration error', (b4.configErrors || []).some((x) => /LEEWAY_COUNTERPARTY_LIMITS/.test(x) && /api\.shop=\$5/.test(x)) && (b4.configErrors || []).some((x) => /0x5555.*:10/.test(x)), JSON.stringify(b4));
check('B-4: LEEWAY_EXECUTION=disabled is a configuration error and execution stays off', (b4.configErrors || []).some((x) => /LEEWAY_EXECUTION/.test(x)) && b4.execution === false, JSON.stringify(b4));
const b4b = node(`const { configErrors } = await import(${JSON.stringify(srcUrl('config.js'))}); const { execution } = await import(${JSON.stringify(srcUrl('wallet.js'))}); console.log(JSON.stringify({ configErrors, execution: execution.enabled }));`, { LEEWAY_EXECUTION: 'No' });
check('B-4: control: LEEWAY_EXECUTION=No turns execution off without an error', b4b.execution === false && !(b4b.configErrors || []).length, JSON.stringify(b4b));

// B-6: prototype keys as a profile name
let rt = null;
try { rt = resolveTools({ LEEWAY_PROFILE: 'constructor' }); } catch (err) { rt = { thrown: err.message }; }
check('B-6: LEEWAY_PROFILE=constructor is reported, never thrown', rt && !rt.thrown && rt.errors.length === 1 && rt.tools.length === 0, JSON.stringify(rt));
const p6 = cli(['doctor'], { LEEWAY_PROFILE: '__proto__' });
check('B-6: doctor survives LEEWAY_PROFILE=__proto__ and names it', !/TypeError/.test(p6.stderr) && /✗.*LEEWAY_PROFILE/.test(p6.stdout), `${p6.status} ${p6.stderr.split('\n')[0]}`);
const p6i = cli(['init'], { LEEWAY_PROFILE: 'constructor' });
check('B-6: init survives LEEWAY_PROFILE=constructor', !/TypeError/.test(p6i.stderr) && p6i.status !== null, `${p6i.status} ${p6i.stderr.split('\n')[0]}`);

// B-7: admin token length, failed-auth throttle, masking
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const AGENT_TOKEN = 'agent-token-0123456789abcdef';
const h1 = cli(['http', '--port', String(await freePort())], { LEEWAY_HTTP_TOKEN: AGENT_TOKEN, LEEWAY_ADMIN_TOKEN: 'short' }, { timeout: 30000 }); // exits at once; the cap only stops a server that starts
check('B-7: an admin token under 16 characters refuses to start', h1.status === 1 && /LEEWAY_ADMIN_TOKEN/.test(h1.stderr), `${h1.status} ${h1.signal ?? ''} ${h1.stderr.trim().split('\n').pop()}`);
const hp = await freePort();
const ADMIN = 'admin-token-0123456789abcdef';
const srv = spawn(process.execPath, ['--import', STUB, path.join(SRC, 'index.js'), 'http', '--port', String(hp)], { env: childEnv({ LEEWAY_HTTP_TOKEN: AGENT_TOKEN, LEEWAY_ADMIN_TOKEN: ADMIN, ...stateEnv(fs.mkdtempSync(path.join(dir, 'http-'))) }), stdio: ['ignore', 'ignore', 'pipe'] });
await new Promise((ok) => { let s = ''; srv.stderr.on('data', (d) => { s += d; if (/ready over/.test(s)) ok(); }); setTimeout(ok, 15000); });
const hit = (pathName, token) => realFetch(`http://127.0.0.1:${hp}${pathName}`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.status).catch(() => 0);
const codes = [];
for (let i = 0; i < 14; i++) codes.push(await hit('/approvals', `wrong-token-${i}-0123456789`));
check('B-7: failed admin auth is throttled (429 after repeated failures)', codes.includes(429) && codes[0] === 401, codes.join(','));
check('B-7: the throttle covers the dashboard for wrong tokens', (await hit('/dashboard/data', `wrong-${Date.now()}-0123456789`)) === 429);
check('C-4: the right token is never throttled (no lockout of the owner by a local process)', (await hit('/approvals', ADMIN)) === 200 && (await hit('/dashboard/data', ADMIN)) === 200);
srv.kill();
const m7 = cli(['doctor'], { LEEWAY_ADMIN_TOKEN: 'Zq9short-tok', LEEWAY_HTTP_TOKEN: 'Yx7also-short' });
check('B-7: doctor fully masks tokens under 16 characters', !/Zq9s|Yx7a/.test(m7.stdout) && /owner token|local dashboard/.test(m7.stdout), m7.stdout.split('\n').filter((l) => /token/.test(l)).join(' / '));

// A-F3: the payment path checks the head marker like ledgerRewind does
const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
const rebuild = (file, keep, padTo = 0) => {
  const kept = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter(keep);
  while (kept.length < padTo) kept.push({ at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), kind: 'approval_used', approval: 'PAD' + kept.length, paramsHash: '0' });
  let prev = '0'.repeat(64);
  fs.writeFileSync(file, kept.map((x, i) => { const { hash, ...r } = { ...x, seq: i + 1, prev }; const out = { ...r, hash: createHash('sha256').update(canon(r)).digest('hex') }; prev = out.hash; return JSON.stringify(out); }).join('\n') + '\n');
};
const dropEnded = (file) => { const sf = JSON.parse(fs.readFileSync(file, 'utf8')); for (const x of sf.sessions) { delete x.endedAt; delete x.endedBy; } fs.writeFileSync(file, JSON.stringify(sf)); };
const POL = JSON.stringify(srcUrl('policy.js'));
const setupEndedSession = (d) => node(`const P = await import(${POL}); const s = P.createSession({ merchants: ['api.f3.example'], budgetUsd: 1, perPaymentUsd: 0.5, hours: 2 }); P.record({ valueUsd: 0.5, counterparty: 'api.f3.example', session: s.id }); P.record({ valueUsd: 0.5, counterparty: 'api.f3.example', session: s.id }); P.endSession(s.id, 'owner'); console.log(JSON.stringify({ id: s.id, head: JSON.parse((await import('node:fs')).readFileSync(P.stateFiles.ledgerHead, 'utf8')) }));`, stateEnv(d));
const probe = (d) => node(`const P = await import(${POL}); const url = 'https://api.f3.example/x'; const e = P.evaluate({ valueUsd: 0.5, merchant: P.normCounterparty(new URL(url).host), x402: true, x402Host: P.sessionHostOf(url) }); const fs = await import('node:fs'); console.log(JSON.stringify({ decision: e.decision, session: e.session ?? null, rewind: P.ledgerRewind(), verify: P.verifyLedger().ok, marker: fs.existsSync(P.stateFiles.ledgerHead) }));`, stateEnv(d));
const d3a = fs.mkdtempSync(path.join(dir, 'f3a-'));
const s3a = setupEndedSession(d3a);
rebuild(path.join(d3a, 'ledger.jsonl'), (x) => x.session !== s3a.id, (s3a.head?.seq ?? 0) + 3);
dropEnded(path.join(d3a, 'sessions.json'));
const o3a = probe(d3a);
check('A-F3: a ledger rebuilt and padded past the head marker revives no session in a fresh process', o3a.verify === true && o3a.session === null && o3a.rewind?.rewound === true, JSON.stringify(o3a));
const d3b = fs.mkdtempSync(path.join(dir, 'f3b-'));
const s3b = setupEndedSession(d3b);
rebuild(path.join(d3b, 'ledger.jsonl'), (x) => x.session !== s3b.id);
fs.rmSync(path.join(d3b, 'ledger.head.json'));
dropEnded(path.join(d3b, 'sessions.json'));
const o3b = probe(d3b);
check('A-F3: a ledger emptied of the session, with its head marker removed, counts as a rewind', o3b.session === null && o3b.rewind?.rewound === true && o3b.marker === false, JSON.stringify(o3b));
const d3e = fs.mkdtempSync(path.join(dir, 'f3e-'));
const s3e = setupEndedSession(d3e);
rebuild(path.join(d3e, 'ledger.jsonl'), (x) => x.session !== s3e.id, 4);
fs.rmSync(path.join(d3e, 'ledger.head.json'));
dropEnded(path.join(d3e, 'sessions.json'));
const o3e = probe(d3e);
check('A-F3: a ledger with entries but no head marker counts as a rewind (no marker is written for it)', o3e.session === null && o3e.rewind?.rewound === true && o3e.marker === false, JSON.stringify(o3e));
const d3c = fs.mkdtempSync(path.join(dir, 'f3c-'));
node(`const P = await import(${POL}); P.record({ valueUsd: 1, counterparty: 'pre.example', memo: 'written before the head marker existed' }); console.log('{}');`, stateEnv(d3c));
// as a version before head markers wrote it: no envDigest (written since 1.0, which writes markers: then a missing
// marker stays a rewind, release review P3-2, test/redteam-ae.js spends-only-no-marker), and no ledger marker `lw`
// (written since 1.12, which writes head markers too)
rebuild(path.join(d3c, 'ledger.jsonl'), (x) => { delete x.envDigest; delete x.lw; return true; });
fs.rmSync(path.join(d3c, 'ledger.head.json'), { force: true });
const o3c = probe(d3c);
check('A-F3: first start after the upgrade (entries, no marker, no sessions): the marker is written, no rewind', o3c.marker === true && o3c.rewind?.rewound === false, JSON.stringify(o3c));
const d3d = fs.mkdtempSync(path.join(dir, 'f3d-'));
const s3d = setupEndedSession(d3d);
dropEnded(path.join(d3d, 'sessions.json'));
const doc3 = cli(['doctor'], stateEnv(d3d));
check('A-F3: doctor flags a session the ledger records as ended whose endedAt is gone', doc3.status === 1 && new RegExp(`✗.*${s3d.id}`).test(doc3.stdout), doc3.stdout.split('\n').filter((l) => /session/i.test(l)).join(' / '));

merchant.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall 0.7.5 red-team regression checks passed');
process.exit(failed ? 1 : 0);
