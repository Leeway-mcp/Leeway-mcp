// Approve once (1.4): what a budget session has left, shown the same way wherever the agent or the owner looks:
// "$0.40 of $0.50 left (2 of 5 payments left)". Checked on the real outputs: my_budget and list_sessions over MCP (an
// in-memory client against createServer), `session list` (the CLI), the approval request (every channel's text, the
// Telegram message and the MCP Apps card data) and the owner console's data. The session is signed with an owner key
// (1.3.0 owner-key rule; no opt-out). Offline; one scratch state folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-session-vis-'));
for (const k of Object.keys(process.env)) if (/^LEEWAY_/.test(k)) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'), LEEWAY_RADAR: 'off',
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'off',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_PROFILE: 'full',
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const WANT = '$0.40 of $0.50 left (2 of 5 payments left)';

const { sessionLeftText, usdText, sessionLine } = await import('../src/sessiontext.js');
// 1.3.0: owner actions need an owner key (no LEEWAY_UNKEYED_OWNER opt-out here): the session below is signed with it
const owner = await import('../src/owner.js');
owner.initOwnerKey('owner-passphrase-for-session-visibility', process.env.LEEWAY_OWNER_KEY_FILE);
const OWNER_SIGNER = owner.unlockOwnerKey('owner-passphrase-for-session-visibility');
const P = await import('../src/policy.js');
const { createApproval, getApproval } = await import('../src/approvals.js');
const { approvalLines, formats, plainOf } = await import('../src/content.js');
const { approvalText } = await import('../src/telegram.js');
const { approvalCard } = await import('../src/card.js');
const { createServer } = await import('../src/tools.js');
const { serveDashboard } = await import('../src/console.js');

/* ---------- the format ---------- */
check('format: the exact line', sessionLeftText({ remainingUsd: 0.4, maxUsdTotal: 0.5, paymentsLeft: 2, maxPayments: 5 }) === WANT, sessionLeftText({ remainingUsd: 0.4, maxUsdTotal: 0.5, paymentsLeft: 2, maxPayments: 5 }));
check('format: sub-cent amounts stay exact, whole dollars get two decimals', usdText(0.005) === '$0.005' && usdText(12) === '$12.00' && usdText(0.1) === '$0.10' && usdText('x') === '$?');
check('I-6 format: a positive amount too small for six decimals is never shown as $0.00, a huge one never as a bare exponent', usdText(1e-9) === 'under $0.000001' && usdText(0) === '$0.00' && usdText(1e21) === '$1.000e+21' && usdText(999999999999) === '$999999999999.00');
check('I-5 format: a session that ended covers nothing more, and the line never says "left"', (() => { const t = sessionLine({ id: 'S1', status: 'ended', remainingUsd: 0.4, maxUsdTotal: 0.5, spentUsd: 0.1, payments: 1, maxPayments: 5, paymentsLeft: 4, maxUsdPerPayment: 0.1 }); return t === 'S1 [ended]: covers nothing more ($0.10 of $0.50 used in 1 payment)' && !/left/.test(t); })());
check('format: a session without a payment count says so', sessionLeftText({ remainingUsd: 1, maxUsdTotal: 1, payments: 0, maxPayments: null }) === '$1.00 of $1.00 left (0 payments made, no payment count limit)');

/* ---------- a session with three payments made ---------- */
const HOST = 'api.weather.example';
const s = P.createSession({ merchants: [HOST], budgetUsd: 0.5, perPaymentUsd: 0.1, hours: 2, maxPayments: 5, createdVia: 'test', signer: OWNER_SIGNER });
for (const usd of [0.04, 0.03, 0.03]) P.record({ valueUsd: usd, counterparty: HOST, memo: `x402 ${HOST} paid`, session: s.id, meta: { tool: 'x402', chain: 'base-sepolia', asset: 'USDC' } });
const view = P.listSessions().find((x) => x.id === s.id);
check('the session view carries the line', view?.left === WANT, view?.left);
check('the session_started entry records the terms and their hash (the ledger is the record)', (() => { const e = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.kind === 'session_started'); return e && /^[0-9a-f]{64}$/.test(e.bound) && e.merchants?.[0] === HOST && e.maxUsdTotal === 0.5 && e.maxUsdPerPayment === 0.1 && e.maxPayments === 5 && e.expiresAt === s.expiresAt; })());

/* ---------- my_budget and list_sessions, as the agent sees them over MCP ---------- */
const server = createServer({});
const [a, b] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'session-vis-test', version: '0.0.1' });
await Promise.all([server.connect(a), client.connect(b)]);
const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
const mb = await call('my_budget');
check('my_budget: the active session with the line', mb.sessions?.length === 1 && mb.sessions[0].id === s.id && mb.sessions[0].left === WANT && mb.sessions[0].merchants[0] === HOST, JSON.stringify(mb.sessions));
const ls = await call('list_sessions');
check('list_sessions: the line on the session', ls.sessions?.find((x) => x.id === s.id)?.left === WANT);
const tools = (await client.listTools()).tools;
check('tool descriptions are unchanged (my_budget does not mention sessions)', !/session/i.test(tools.find((t) => t.name === 'my_budget')?.description ?? 'session'));

/* ---------- the CLI ---------- */
const cli = spawnSync(process.execPath, ['src/index.js', 'session', 'list'], { env: process.env, encoding: 'utf8', timeout: 60000 });
check('`session list` prints the line', cli.status === 0 && cli.stdout.includes(WANT), (cli.stdout + cli.stderr).trim().split('\n').at(-1));

/* ---------- the approval request: every channel, Telegram, the card ---------- */
const req = createApproval({ kind: 'x402', params: { kind: 'x402', url: `https://${HOST}/forecast`, payTo: '0x2222222222222222222222222222222222222222', amount: '200000', network: 'base-sepolia' }, summary: `Pay $0.2 USDC to ${HOST}`, valueUsd: 0.2, reasons: ['above the per-payment cap of $0.1'], counterparty: HOST, sessionHost: HOST });
const pub = getApproval(req.id);
check('the pending request carries the session for its merchant', pub.sessions?.length === 1 && pub.sessions[0].left === WANT);
const plain = approvalLines(pub, formats.plain).join('\n');
const sline = (t) => t.split('\n').find((l) => l.includes('for this merchant'));
check('plain (email, webhook, decision page): the session line, saying first that it did not cover this request (I-5)', plain.includes(`Not covered by your session for this merchant (see Why): ${s.id}: ${WANT}, max $0.10 per payment`), sline(plain));
const tg = plainOf(approvalText(pub), 'telegram');
check('Telegram shows the same line', tg.includes(`${s.id}: ${WANT}`));
for (const f of ['slack', 'discord']) check(`${f}: the same line`, plainOf(approvalLines(pub, formats[f]).join('\n'), f).includes(`${s.id}: ${WANT}`));
check('parity: the session line is the same text on every channel', Boolean(sline(tg)) && ['slack', 'discord', 'plain'].every((f) => sline(plainOf(approvalLines(pub, formats[f]).join('\n'), f)) === sline(tg)));
const cd = approvalCard(pub);
check('the MCP Apps card data carries the line', Array.isArray(cd.sessions) && cd.sessions[0] === sessionLine(pub.sessions[0]) && cd.sessions[0].includes(WANT));
const other = createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://api.other.example/x', payTo: '0x2222222222222222222222222222222222222222', amount: '200000', network: 'base-sepolia' }, summary: 'Pay', valueUsd: 0.2, reasons: ['x'], counterparty: 'api.other.example', sessionHost: 'api.other.example' });
check('a request for another merchant shows no session line', !getApproval(other.id).sessions && !approvalLines(getApproval(other.id)).some((l) => l.includes('for this merchant')));
const send = createApproval({ kind: 'transfer', params: { to: '0x3333333333333333333333333333333333333333' }, summary: 'Send', valueUsd: 30, reasons: ['x'], counterparty: HOST });
check('a request that is not x402 shows no session line', !getApproval(send.id).sessions);

/* ---------- the owner console ---------- */
const OWNER = 'owner-token-for-the-session-visibility-test';
const web = http.createServer((q, r) => serveDashboard(q, r, new URL(q.url, 'http://127.0.0.1'), OWNER, 'test'));
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const data = await (await fetch(`http://127.0.0.1:${web.address().port}/dashboard/data`, { headers: { Authorization: `Bearer ${OWNER}` } })).json();
check('console data: the session with the line', data.sessions?.find((x) => x.id === s.id)?.left === WANT, JSON.stringify(data.sessions?.[0] ?? null));
const page = await (await fetch(`http://127.0.0.1:${web.address().port}/dashboard?token=${OWNER}`)).text();
check('console page renders the line (x.left)', /x\.left\?esc\(x\.left\)/.test(page));
web.closeAllConnections?.();
await new Promise((r) => web.close(r));

/* ---------- covered payments say what was left ---------- */
const cov = P.evaluate({ valueUsd: 0.05, merchant: HOST, x402Host: HOST });
check('a covered payment names the session and what was left before it', cov.decision === 'allow' && cov.session === s.id && cov.reasons[0].includes(`before this payment: ${WANT}`), cov.reasons[0]);

await client.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
