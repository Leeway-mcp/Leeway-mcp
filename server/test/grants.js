// Spend grants test: owner pre-approvals that turn needs_approval into allow, within room, per-tx cap
// and expiry; never over a deny. Also the CLI, the Telegram callback, grant ids in the hash-chained
// ledger and the incremental ledger cache. Offline; all files live in a temp dir.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-grants-'));
const log = path.join(dir, 'ledger.jsonl');
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '20', LEEWAY_MAX_MICRO_PER_HOUR: '10', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'bad.example', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_GRANT_MAX_HOURS: '', LEEWAY_GRANT_MAX_USD: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: 'test-token', LEEWAY_TELEGRAM_CHAT_ID: '4242',
  LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_APPROVAL_WEBHOOK: '',
});
delete process.env.LEEWAY_GRANT_MAX_HOURS; delete process.env.LEEWAY_GRANT_MAX_USD;

// two entries in the pre-0.7 format (no `grant` field), written before the module ever reads the log
const canon = (o) => `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(o[k])}`).join(',')}}`;
let prev = '0'.repeat(64);
const old = [1, 2].map((seq) => {
  const e = { seq, at: `2026-01-0${seq}T10:00:00.000Z`, day: `2026-01-0${seq}`, valueUsd: 3, counterparty: 'old.example', memo: `old ${seq}`, prev };
  e.hash = createHash('sha256').update(canon(e)).digest('hex');
  prev = e.hash;
  return JSON.stringify(e);
});
fs.writeFileSync(log, old.join('\n') + '\n');

const { evaluate, record, report, verifyLedger, createGrant, revokeGrant, listGrants, claimGrant, policy } = await import('../src/policy.js');
const { createApproval, getApproval, consume } = await import('../src/approvals.js');
const { handleCallback, approvalText, approvalButtons } = await import('../src/telegram.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const HOUR = 3600_000;
const why = (r) => `${r.decision}: ${r.reasons.join('; ')}`;

check('defaults: grants up to 24h and up to the daily limit', policy.grantMaxHours === 24 && policy.grantMaxUsd === 50);

/* ---------- a grant converts needs_approval to allow, within its room ---------- */
check('without a grant a $10 spend needs approval', evaluate({ valueUsd: 10, merchant: 'api.shop' }).decision === 'needs_approval');
const g = createGrant({ counterparty: 'API.Shop', maxUsdTotal: 30, maxUsdPerTx: 12, hours: 2, createdVia: 'test' });
check('grant is stored lowercased with id, expiry and origin', /^G[0-9A-F]{6}$/.test(g.id) && g.counterparty === 'api.shop' && g.status === 'active' && g.remainingUsd === 30 && g.createdVia === 'test' && fs.existsSync(process.env.LEEWAY_GRANTS), g.id);
const r1 = evaluate({ valueUsd: 10, merchant: 'api.shop' });
check('grant covers a matching spend', r1.decision === 'allow' && r1.grant === g.id && new RegExp(`^covered by grant ${g.id} \\(\\$30\\.00 of \\$30 left, expires \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\)$`).test(r1.reasons[0]), r1.reasons[0]);
check('the waived reasons stay visible', r1.coveredReasons?.includes('owner requires approval for non-micro spends'), r1.coveredReasons?.join('; '));
check('per-tx cap: $15 is not covered by a $12/tx grant', evaluate({ valueUsd: 15, merchant: 'api.shop' }).decision === 'needs_approval');
check('other counterparties are not covered', evaluate({ valueUsd: 10, merchant: 'other.shop' }).decision === 'needs_approval' && !evaluate({ valueUsd: 10, recipient: '0x1111111111111111111111111111111111111111' }).grant);
check('grants: false ignores grants (equity path)', evaluate({ valueUsd: 10, merchant: 'api.shop', grants: false }).decision === 'needs_approval');
check('micro-payments stay on the allowance, not the grant', !evaluate({ valueUsd: 0.5, merchant: 'api.shop' }).grant);

record({ valueUsd: 10, counterparty: 'api.shop', memo: 'g1', grant: g.id });
record({ valueUsd: 10, counterparty: 'api.shop', memo: 'g2', grant: g.id });
const r2 = evaluate({ valueUsd: 10, merchant: 'api.shop' });
check('room shrinks with spends recorded under the grant', r2.decision === 'allow' && r2.reasons[0].includes('($10.00 of $30 left'), why(r2));
check('a spend larger than the room left is not covered', evaluate({ valueUsd: 11, merchant: 'api.shop' }).decision === 'needs_approval');
record({ valueUsd: 10, counterparty: 'api.shop', memo: 'g3', grant: g.id });
check('grant stops once its room is used', evaluate({ valueUsd: 5, merchant: 'api.shop' }).decision === 'needs_approval');
check('list_grants view: used up, $30 spent', listGrants().find((x) => x.id === g.id)?.status === 'used_up' && listGrants().find((x) => x.id === g.id)?.spentUsd === 30);
check('daily total still counts grant spends', report().spentUsd === 30);

/* ---------- in-flight claims ---------- */
const gc = createGrant({ counterparty: 'claim.shop', maxUsdTotal: 10, hours: 1 });
check('claim reserves room before signing', claimGrant(gc.id, 8) && evaluate({ valueUsd: 5, merchant: 'claim.shop' }).decision === 'needs_approval' && !claimGrant(gc.id, 5));
record({ valueUsd: 8, counterparty: 'claim.shop', grant: gc.id });
check('record releases the claim: $2 left', listGrants().find((x) => x.id === gc.id)?.remainingUsd === 2 && evaluate({ valueUsd: 2, merchant: 'claim.shop' }).grant === gc.id);

/* ---------- expiry ---------- */
const ge = createGrant({ counterparty: 'soon.shop', maxUsdTotal: 20, hours: 1 });
check('grant covers inside its window', evaluate({ valueUsd: 5, merchant: 'soon.shop', now: Date.now() + 0.5 * HOUR }).grant === ge.id);
check('expired grants are ignored', evaluate({ valueUsd: 5, merchant: 'soon.shop', now: Date.now() + 2 * HOUR }).decision === 'needs_approval' && listGrants({ now: Date.now() + 2 * HOUR }).find((x) => x.id === ge.id)?.status === 'expired');
check('recently expired grants are still listed, older ones drop off', Boolean(listGrants({ now: Date.now() + 2 * HOUR }).find((x) => x.id === ge.id)) && !listGrants({ now: Date.now() + 30 * HOUR }).find((x) => x.id === ge.id));

/* ---------- never overrides deny ---------- */
const gd = createGrant({ counterparty: 'deny.shop', maxUsdTotal: 50, hours: 1 });
check('flagged counterparty is denied despite a grant', evaluate({ valueUsd: 5, merchant: 'deny.shop', flagged: true }).decision === 'deny');
policy.denylist.push('deny.shop');
check('denylisted counterparty is denied despite a grant', evaluate({ valueUsd: 5, merchant: 'deny.shop' }).decision === 'deny');
policy.denylist.pop();
const cap = policy.hardCapUsd; policy.hardCapUsd = 4;
check('hard cap is enforced despite a grant', evaluate({ valueUsd: 5, merchant: 'deny.shop' }).decision === 'deny');
policy.hardCapUsd = cap;
policy.allowlist.push('elsewhere.shop');
check('allowlist miss is denied despite a grant', evaluate({ valueUsd: 5, merchant: 'deny.shop' }).decision === 'deny');
policy.allowlist.pop();
check('the same spend is covered once nothing denies it', evaluate({ valueUsd: 5, merchant: 'deny.shop' }).grant === gd.id);
check('no grant for a denylisted counterparty', throws(() => createGrant({ counterparty: 'bad.example', maxUsdTotal: 5, hours: 1 }), /denylist/));
check('limits: amount above LEEWAY_GRANT_MAX_USD refused', throws(() => createGrant({ counterparty: 'x.shop', maxUsdTotal: 51, hours: 1 }), /LEEWAY_GRANT_MAX_USD/));
check('limits: duration above LEEWAY_GRANT_MAX_HOURS refused', throws(() => createGrant({ counterparty: 'x.shop', maxUsdTotal: 5, hours: 25 }), /LEEWAY_GRANT_MAX_HOURS/));
check('limits: junk counterparty, zero amount, per-tx above total refused', throws(() => createGrant({ counterparty: 'a b', maxUsdTotal: 5, hours: 1 }), /counterparty/) && throws(() => createGrant({ counterparty: 'x.shop', maxUsdTotal: 0, hours: 1 }), /positive/) && throws(() => createGrant({ counterparty: 'x.shop', maxUsdTotal: 5, maxUsdPerTx: 6, hours: 1 }), /per-transaction/));

/* ---------- revoke ---------- */
revokeGrant(gd.id, 'test');
check('revoked grant no longer covers', evaluate({ valueUsd: 5, merchant: 'deny.shop' }).decision === 'needs_approval' && listGrants().find((x) => x.id === gd.id)?.status === 'revoked' && throws(() => revokeGrant(gd.id), /already revoked/));

/* ---------- CLI ---------- */
const cli = (...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env: process.env, encoding: 'utf8' });
const made = cli('grant', 'cli.shop', '20', '2', '--per-tx', '5');
const cliId = made.stdout.match(/^(G[0-9A-F]{6}) granted/)?.[1];
check('CLI: grant <counterparty> <usd> <hours> --per-tx', made.status === 0 && Boolean(cliId) && /up to \$20 to cli\.shop \(max \$5\/tx\)/.test(made.stdout), made.stdout.trim() || made.stderr.trim());
check('CLI grant is used by this process (created via cli)', evaluate({ valueUsd: 4, merchant: 'cli.shop' }).grant === cliId && evaluate({ valueUsd: 6, merchant: 'cli.shop' }).decision === 'needs_approval' && listGrants().find((x) => x.id === cliId)?.createdVia === 'cli');
const big = cli('grant', 'cli.shop', '999', '1');
check('CLI: grant above the limit fails with a message', big.status === 1 && /LEEWAY_GRANT_MAX_USD/.test(big.stderr), big.stderr.trim());
check('CLI: usage without arguments', cli('grant', 'cli.shop').status === 1);
check('CLI: grants lists it', cli('grants').stdout.includes(`${cliId}  active`));
const rv = cli('revoke-grant', cliId.toLowerCase());
check('CLI: revoke-grant <id>', rv.status === 0 && rv.stdout.startsWith(`${cliId} revoked`) && evaluate({ valueUsd: 4, merchant: 'cli.shop' }).decision === 'needs_approval', rv.stdout.trim());
check('CLI: revoke-grant of an unknown id fails', cli('revoke-grant', 'GFFFFFF').status === 1);

/* ---------- Telegram approval message and callback ---------- */
const params = { kind: 'x402', url: 'https://tg.shop/a', amount: '8000000' };
const a = createApproval({ kind: 'x402', params, summary: 'Pay $8 USDC to tg.shop', valueUsd: 8, reasons: ['owner requires approval for non-micro spends'], counterparty: 'tg.shop', grantable: true });
const text = approvalText({ ...a, details: { out: [{ amount: '8', symbol: 'USDC', value_usd: 8 }], in: [{ amount: '0.002', symbol: 'ETH', value_usd: 7.9 }], approvals: ['8 USDC → 0xrouter'], warnings: ['gas is high'], risk: 'SAFE_TO_SIGN' } });
check('message carries the simulation summary', ['to <code>tg.shop</code>', 'Out: 8 USDC ($8.00)', 'In: 0.002 ETH ($7.90)', 'Allowances: 8 USDC → 0xrouter', 'Risk: SAFE_TO_SIGN · gas is high', 'Why: owner requires approval'].every((s) => text.includes(s)), text.split('\n').slice(3, 6).join(' | '));
const buttons = approvalButtons(a).flat().map((b) => b.callback_data);
check('buttons: Approve once, Approve + 1h grant, Deny', buttons.join(',') === `ap:${a.id},gr:${a.id},dn:${a.id}`);
check('a non-grantable request has no grant button', approvalButtons({ ...a, grantable: false }).flat().length === 2);
const stranger = handleCallback({ data: `gr:${a.id}`, message: { chat: { id: 999 } }, from: { id: 1 } });
check('callbacks from another chat are refused', stranger === 'Not authorised' && getApproval(a.id).status === 'pending' && !listGrants().some((x) => x.counterparty === 'tg.shop'));
const note = handleCallback({ data: `gr:${a.id}`, message: { chat: { id: 4242 } }, from: { username: 'owner' } });
const tg = listGrants().find((x) => x.counterparty === 'tg.shop');
check('Approve + 1h grant: approves and creates the grant', note.startsWith('✅ Approved + grant') && getApproval(a.id).status === 'approved' && Boolean(tg), note);
check('grant is max(request value, per-tx limit) for 1 hour', tg?.maxUsdTotal === 25 && Math.abs(Date.parse(tg.expiresAt) - Date.parse(tg.createdAt) - HOUR) < 1000 && tg.createdVia.startsWith('telegram:owner'), `$${tg?.maxUsdTotal} until ${tg?.expiresAt}`);
check('the approval itself stays single-use and bound to its params', consume(a.id, { ...params, amount: '9' })?.includes('different parameters') && consume(a.id, params) === null && consume(a.id, params)?.includes('already used'));
check('the grant covers the next request to that counterparty', evaluate({ valueUsd: 8, merchant: 'tg.shop' }).grant === tg?.id);
const b = createApproval({ kind: 'tx', params: { n: 2 }, summary: 'call contract', valueUsd: 8, reasons: [], counterparty: '0x2222222222222222222222222222222222222222', grantable: false });
const refused = handleCallback({ data: `gr:${b.id}`, message: { chat: { id: 4242 } }, from: { id: 7 } });
check('grant button on a non-grantable request decides nothing', /No grant/.test(refused) && getApproval(b.id).status === 'pending', refused);
const c = createApproval({ kind: 'tx', params: { n: 3 }, summary: 'call contract', valueUsd: 8, reasons: [] });
check('Approve once and Deny still work', handleCallback({ data: `ap:${b.id}`, message: { chat: { id: 4242 } }, from: { id: 7 } }) === '✅ Approved' && getApproval(b.id).status === 'approved'
  && handleCallback({ data: `dn:${c.id}`, message: { chat: { id: 4242 } }, from: { id: 7 } }) === '✕ Denied' && getApproval(c.id).status === 'denied');

/* ---------- ledger: grant ids in the chain, old entries, cache ---------- */
const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map((s) => JSON.parse(s));
check('ledger entries carry the grant id; others have no grant field', lines.filter((e) => e.grant === g.id).length === 3 && !('grant' in lines[0]) && !('grant' in lines[1]));
const v = verifyLedger();
check('mixed ledger (old entries without grant + new with grant) verifies', v.ok && v.entries === lines.length, `${v.entries} entries`);
const tampered = fs.readFileSync(log, 'utf8').replace(`"grant":"${g.id}"`, '"grant":"GAAAAAA"');
const original = fs.readFileSync(log, 'utf8');
fs.writeFileSync(log, tampered);
check('changing a grant id breaks the chain', !verifyLedger().ok);
fs.writeFileSync(log, original);

const before = report().ledger.entries;
const writer = `const p = await import(process.argv[1]); p.record({ valueUsd: 2, counterparty: 'ext.shop', memo: 'other process' });`;
execFileSync(process.execPath, ['--input-type=module', '-e', writer, pathToFileURL(path.resolve('src/policy.js')).href], { env: process.env });
const after = report();
check('cache picks up a line appended by another writer', after.ledger.entries === before + 1 && after.entries.some((e) => e.memo === 'other process') && verifyLedger().ok, `${before} → ${after.ledger.entries}`);
record({ valueUsd: 1.5, counterparty: 'ext.shop', memo: 'this process' });
check('appending after an external write keeps the chain intact', verifyLedger().ok && report().ledger.entries === before + 2);
const trimmed = fs.readFileSync(log, 'utf8').trim().split('\n').slice(0, 2).join('\n') + '\n';
fs.writeFileSync(log, trimmed);
check('a rewritten (shorter) log is re-read from scratch', report().ledger.entries === 2 && report().spentUsd === 0);
fs.writeFileSync(log, original);
check('restored log is picked up again', report().ledger.entries === lines.length && verifyLedger().ok);

/* ---------- MCP surface: one read-only grant tool, nothing that writes grants ---------- */
const client = new Client({ name: 'leeway-grants-test', version: '0.0.1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: { ...process.env, LEEWAY_TELEGRAM_BOT_TOKEN: '' } }));
const { tools } = await client.listTools();
const grantTools = tools.filter((t) => /grant/i.test(t.name));
check('only list_grants touches grants, and it is read-only', grantTools.length === 1 && grantTools[0].name === 'list_grants' && grantTools[0].annotations?.readOnlyHint === true && Object.keys(grantTools[0].inputSchema.properties ?? {}).length === 0);
const lg = JSON.parse((await client.callTool({ name: 'list_grants', arguments: {} })).content[0].text);
check('list_grants shows active grants with remaining room', lg.grants.some((x) => x.id === tg?.id && x.status === 'active' && x.remainingUsd === 25) && lg.limits.maxHours === 24, `${lg.grants.length} grants`);
const sr = JSON.parse((await client.callTool({ name: 'spending_report', arguments: {} })).content[0].text);
check('spending_report includes active grants', Array.isArray(sr.grants) && sr.grants.some((x) => x.id === tg?.id) && sr.grants.every((x) => x.status === 'active'));
await client.close();

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\ngrant checks passed');
process.exit(failed ? 1 : 0);
