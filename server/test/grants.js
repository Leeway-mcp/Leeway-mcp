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
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '20', LEEWAY_MAX_MICRO_PER_HOUR: '10', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'bad.example', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_GRANT_MAX_HOURS: '', LEEWAY_GRANT_MAX_USD: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: 'test-token', LEEWAY_TELEGRAM_CHAT_ID: '4242',
  LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_APPROVAL_WEBHOOK: '',
  // grants without an owner key: since 1.3.0 that needs the opt-out (the default is tested at the end and in owner-key.js)
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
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

const { evaluate, record, report, verifyLedger, createGrant, revokeGrant, listGrants, claimGrant, swapGrantScope, policy, ledgerRewind } = await import('../src/policy.js');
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
check('grant is stored lowercased with id, expiry and origin', /^G[0-9A-F]{16}$/.test(g.id) && g.counterparty === 'api.shop' && g.status === 'active' && g.remainingUsd === 30 && g.createdVia === 'test' && fs.existsSync(process.env.LEEWAY_GRANTS), g.id);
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
// the payee checks of the field test: $1 is under the micro-allowance ("small stuff is fine"), and a grant names the payee
const PAYEE = '0x47666fab8bd0ac7003bce3f5c3585383f09486e2';
const gp = createGrant({ counterparty: PAYEE, maxUsdTotal: 10, hours: 1 });
const flagged1 = evaluate({ valueUsd: 1, recipient: PAYEE, flagged: true });
check('payee check: $1 to a counterparty flagged as malicious is denied, micro-allowance and grant notwithstanding', flagged1.decision === 'deny' && flagged1.reasons.includes('counterparty is flagged as malicious') && !flagged1.grant, flagged1.reasons.join('; '));
policy.denylist.push(PAYEE);
const listed1 = evaluate({ valueUsd: 1, recipient: PAYEE });
check('payee check: $1 to an address on the owner\'s denylist is denied, grant notwithstanding', listed1.decision === 'deny' && listed1.reasons.some((r) => /on the denylist/.test(r)) && !listed1.grant, listed1.reasons.join('; '));
policy.denylist.pop();
revokeGrant(gp.id, 'test');
check('the same spend is covered once nothing denies it', evaluate({ valueUsd: 5, merchant: 'deny.shop' }).grant === gd.id);
check('no grant for a denylisted counterparty', throws(() => createGrant({ counterparty: 'bad.example', maxUsdTotal: 5, hours: 1 }), /denylist/));
check('limits: amount above LEEWAY_GRANT_MAX_USD refused', throws(() => createGrant({ counterparty: 'x.shop', maxUsdTotal: 51, hours: 1 }), /LEEWAY_GRANT_MAX_USD/));
check('limits: duration above LEEWAY_GRANT_MAX_HOURS refused', throws(() => createGrant({ counterparty: 'x.shop', maxUsdTotal: 5, hours: 25 }), /LEEWAY_GRANT_MAX_HOURS/));
check('limits: junk counterparty, zero amount, per-tx above total refused', throws(() => createGrant({ counterparty: 'a b', maxUsdTotal: 5, hours: 1 }), /counterparty/) && throws(() => createGrant({ counterparty: 'x.shop', maxUsdTotal: 0, hours: 1 }), /positive/) && throws(() => createGrant({ counterparty: 'x.shop', maxUsdTotal: 5, maxUsdPerTx: 6, hours: 1 }), /per-transaction/));

/* ---------- revoke ---------- */
revokeGrant(gd.id, 'test');
check('revoked grant no longer covers', evaluate({ valueUsd: 5, merchant: 'deny.shop' }).decision === 'needs_approval' && listGrants().find((x) => x.id === gd.id)?.status === 'revoked' && throws(() => revokeGrant(gd.id), /already revoked/));

/* ---------- a revoked or expired grant is reported as such, not by the x402 host (review 1.8.0, like P4-2 for sessions) ---------- */
{
  const x402At = (cp) => evaluate({ valueUsd: 5, merchant: cp, x402: true, x402Host: `${cp}:8443` });
  const uncovered = (r) => r.reasons.find((x) => /cover this payment/.test(x)) ?? '';
  const gRev = createGrant({ counterparty: 'p4g-rev.example', maxUsdTotal: 20, hours: 1, createdVia: 'test' });
  revokeGrant(gRev.id, 'test');
  const rRev = x402At('p4g-rev.example');
  check('a revoked grant, x402 payment on another port: reported as revoked, not by the host', rRev.decision === 'needs_approval' && uncovered(rRev).includes(`grant ${gRev.id} is revoked`) && !uncovered(rRev).includes('exact https host'), uncovered(rRev) || why(rRev));
  const gExp = createGrant({ counterparty: 'p4g-exp.example', maxUsdTotal: 20, hours: 1, createdVia: 'test', now: Date.now() - 2 * HOUR });
  const rExp = x402At('p4g-exp.example');
  check('an expired grant, x402 payment on another port: reported as expired, not by the host', rExp.decision === 'needs_approval' && uncovered(rExp).includes(`grant ${gExp.id} is expired`) && !uncovered(rExp).includes('exact https host'), uncovered(rExp) || why(rExp));
  const gOn = createGrant({ counterparty: 'p4g-on.example', maxUsdTotal: 20, hours: 1, createdVia: 'test' });
  const rOn = x402At('p4g-on.example');
  check('an active grant, x402 payment on another port: still the host message', rOn.decision === 'needs_approval' && !rOn.grant && uncovered(rOn).includes(`grant ${gOn.id} is for p4g-on.example; an x402 payment matches a grant only for the exact https host, without another port`), uncovered(rOn) || why(rOn));
  revokeGrant(gOn.id, 'test');
}

/* ---------- CLI ---------- */
const cli = (...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env: process.env, encoding: 'utf8' });
const made = cli('grant', 'cli.shop', '20', '2', '--per-tx', '5');
const cliId = made.stdout.match(/^(G[0-9A-F]{16}) granted/)?.[1];
check('CLI: grant <counterparty> <usd> <hours> --per-tx', made.status === 0 && Boolean(cliId) && /up to \$20 to cli\.shop \(max \$5\/tx\)/.test(made.stdout), made.stdout.trim() || made.stderr.trim());
check('CLI: with the opt-out, an unkeyed grant says loudly that it cannot be told apart from the agent', /WARNING: grant without an owner key \(LEEWAY_UNKEYED_OWNER=agent-can-approve\): no owner key: anything running as your OS user, including the agent, can approve and grant/.test(made.stderr), made.stderr.trim().slice(0, 200));
// the default (no opt-out): the field test's `grant uniswap 50 2` from the agent's shell is refused and writes nothing
const noOpt = { ...process.env }; delete noOpt.LEEWAY_UNKEYED_OWNER;
const grantsBefore = fs.readFileSync(process.env.LEEWAY_GRANTS, 'utf8');
const refusedCli = spawnSync(process.execPath, ['src/index.js', 'grant', 'uniswap', '50', '2'], { env: noOpt, encoding: 'utf8' });
check('CLI default: without an owner key `grant` refuses with one line naming owner-key init, and writes no grant', refusedCli.status === 1 && refusedCli.stderr.trim() === 'grant refused: no owner key. Run `leeway-mcp owner-key init` in your own terminal first (or run the agent in the Docker-isolated mode, docs/ISOLATION.md).' && fs.readFileSync(process.env.LEEWAY_GRANTS, 'utf8') === grantsBefore, refusedCli.stderr.trim());
const listedDefault = spawnSync(process.execPath, ['src/index.js', 'grants'], { env: noOpt, encoding: 'utf8' });
check('CLI default: grants made under the opt-out read as unsigned to a process without it (they cover nothing there)', new RegExp(`${cliId}  unsigned`).test(listedDefault.stdout), listedDefault.stdout.split('\n').find((l) => l.startsWith(cliId ?? '-')) ?? listedDefault.stderr.trim());
check('CLI grant is used by this process (created via cli)', evaluate({ valueUsd: 4, merchant: 'cli.shop' }).grant === cliId && evaluate({ valueUsd: 6, merchant: 'cli.shop' }).decision === 'needs_approval' && listGrants().find((x) => x.id === cliId)?.createdVia === 'cli');
const big = cli('grant', 'cli.shop', '999', '1');
check('CLI: grant above the limit fails with a message', big.status === 1 && /LEEWAY_GRANT_MAX_USD/.test(big.stderr), big.stderr.trim());
check('CLI: usage without arguments (exit 2)', cli('grant', 'cli.shop').status === 2);
check('CLI: grants lists it', cli('grants').stdout.includes(`${cliId}  active`));
const rv = cli('revoke-grant', cliId.toLowerCase());
check('CLI: revoke-grant <id>', rv.status === 0 && rv.stdout.startsWith(`${cliId} revoked`) && evaluate({ valueUsd: 4, merchant: 'cli.shop' }).decision === 'needs_approval', rv.stdout.trim());
check('CLI: revoke-grant of an unknown id fails', cli('revoke-grant', 'GFFFFFF').status === 1);

/* ---------- Telegram approval message and callback ---------- */
// a plain transfer that names its real recipient (x402 approvals offer a budget session instead, never a grant)
const params = { kind: 'tx', to: 'tg.shop', amount: '8000000' };
const a = createApproval({ kind: 'tx', params, summary: 'Pay $8 USDC to tg.shop', valueUsd: 8, reasons: ['owner requires approval for non-micro spends'], counterparty: 'tg.shop', grantable: true });
const ax = createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://tg.shop/a' }, summary: 'Pay $8 USDC to tg.shop', valueUsd: 8, reasons: [], counterparty: 'tg.shop', grantable: true });
check('an x402 approval is never grantable and has no grant button', ax.grantable === false && !approvalButtons(ax).flat().some((x) => x.callback_data.startsWith('gr:')));
const btn = (appr, op) => approvalButtons(appr).flat().find((x) => x.callback_data.startsWith(`${op}:`));
const text = approvalText({ ...a, details: { out: [{ amount: '8', symbol: 'USDC', value_usd: 8 }], in: [{ amount: '0.002', symbol: 'ETH', value_usd: 7.9 }], approvals: ['8 USDC → 0xrouter'], warnings: ['gas is high'], risk: 'SAFE_TO_SIGN' } });
check('message carries the simulation summary', ['to <code>tg.shop</code>', 'Out: 8 USDC ($8.00)', 'In: 0.002 ETH ($7.90)', 'Allowances: 8 USDC → 0xrouter', 'Risk: SAFE_TO_SIGN · gas is high', 'Why: owner requires approval'].every((s) => text.includes(s)), text.split('\n').slice(3, 6).join(' | '));
const buttons = approvalButtons(a).flat().map((b) => b.callback_data);
check('buttons: Approve once, Approve + $25 grant, Deny (approve and grant carry a request tag)', new RegExp(`^ap:${a.id}:[0-9a-f]{12},gr:${a.id}:[0-9a-f]{12},dn:${a.id}$`).test(buttons.join(',')) && btn(a, 'gr').text.includes('$25'), buttons.join(','));
check('a non-grantable request has no grant button', approvalButtons({ ...a, grantable: false }).flat().length === 2);
const stranger = handleCallback({ data: btn(a, 'gr').callback_data, message: { chat: { id: 999 } }, from: { id: 1 } });
check('callbacks from another chat are refused', stranger === 'Not authorised' && getApproval(a.id).status === 'pending' && !listGrants().some((x) => x.counterparty === 'tg.shop'));
const note = handleCallback({ data: btn(a, 'gr').callback_data, message: { chat: { id: 4242 } }, from: { username: 'owner' } });
const tg = listGrants().find((x) => x.counterparty === 'tg.shop');
check('Approve + 1h grant: approves and creates the grant', note.startsWith('✅ Approved + grant') && getApproval(a.id).status === 'approved' && Boolean(tg), note);
check('grant is max(request value, per-tx limit) for 1 hour', tg?.maxUsdTotal === 25 && Math.abs(Date.parse(tg.expiresAt) - Date.parse(tg.createdAt) - HOUR) < 1000 && tg.createdVia.startsWith('telegram:owner'), `$${tg?.maxUsdTotal} until ${tg?.expiresAt}`);
check('the approval itself stays single-use and bound to its params', consume(a.id, { ...params, amount: '9' })?.includes('different parameters') && consume(a.id, params) === null && consume(a.id, params)?.includes('already used'));
check('the grant covers the next request to that counterparty', evaluate({ valueUsd: 8, merchant: 'tg.shop' }).grant === tg?.id);
const b = createApproval({ kind: 'tx', params: { n: 2 }, summary: 'call contract', valueUsd: 8, reasons: [], counterparty: '0x2222222222222222222222222222222222222222', grantable: false });
const refused = handleCallback({ data: `gr:${b.id}`, message: { chat: { id: 4242 } }, from: { id: 7 } });
check('grant button on a non-grantable request decides nothing', /No grant/.test(refused) && getApproval(b.id).status === 'pending', refused);
const c = createApproval({ kind: 'tx', params: { n: 3 }, summary: 'call contract', valueUsd: 8, reasons: [] });
check('Approve once and Deny still work', handleCallback({ data: btn(b, 'ap').callback_data, message: { chat: { id: 4242 } }, from: { id: 7 } }) === '✅ Approved' && getApproval(b.id).status === 'approved'
  && handleCallback({ data: `dn:${c.id}`, message: { chat: { id: 4242 } }, from: { id: 7 } }) === '✕ Denied' && getApproval(c.id).status === 'denied');

/* ---------- ledger: grant ids in the chain, old entries, cache ---------- */
const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map((s) => JSON.parse(s));
// every grant is recorded when it is created (kind grant_created, 0.7.5); spends under it carry its id too
check('ledger entries carry the grant id; others have no grant field', lines.filter((e) => e.grant === g.id && !e.kind).length === 3 && lines.some((e) => e.kind === 'grant_created' && e.grant === g.id) && lines.filter((e) => !e.kind).slice(0, 2).every((e) => !('grant' in e)));
const v = verifyLedger();
check('mixed ledger (old entries without grant + new with grant) verifies', v.ok && v.entries === lines.length, `${v.entries} entries`);
const tampered = fs.readFileSync(log, 'utf8').replace(`"grant":"${g.id}"`, '"grant":"GAAAAAA"');
const original = fs.readFileSync(log, 'utf8');
fs.writeFileSync(log, tampered);
check('changing a grant id breaks the chain', !verifyLedger().ok);
fs.writeFileSync(log, original);


/* ---------- swap grants: scoped to the sold token on one chain ---------- */
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', WETH_BASE = '0x4200000000000000000000000000000000000006';
const usdcOnBase = swapGrantScope('base', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
check('swapGrantScope: kyberswap:<chain>:<sellToken>, lowercased', usdcOnBase === `kyberswap:base:${USDC_BASE}`);
check('a bare "kyberswap" grant (every swap) can no longer be created', throws(() => createGrant({ counterparty: 'kyberswap', maxUsdTotal: 5, hours: 1 }), /scoped to the sold token/));
check('swap scope with an unknown chain or a junk token is refused', throws(() => createGrant({ counterparty: `kyberswap:moon:${USDC_BASE}`, maxUsdTotal: 5, hours: 1 }), /unknown chain/) && throws(() => createGrant({ counterparty: 'kyberswap:base:usdc', maxUsdTotal: 5, hours: 1 }), /counterparty must be/));
const gs = createGrant({ counterparty: usdcOnBase.toUpperCase().replace('KYBERSWAP:BASE', 'kyberswap:base'), maxUsdTotal: 20, hours: 1, createdVia: 'test' });
check('scoped swap grant is stored with its scope', gs.counterparty === usdcOnBase && gs.scope?.kind === 'swap' && gs.scope.chain === 'base' && gs.scope.sellToken === USDC_BASE && gs.status === 'active', JSON.stringify(gs.scope));
const sw = evaluate({ valueUsd: 10, merchant: 'kyberswap', grantScope: usdcOnBase });
check('it covers a swap selling USDC on base; limits still keyed to "kyberswap"', sw.grant === gs.id && sw.counterparty === 'kyberswap' && sw.grantScope === usdcOnBase, why(sw));
check('it does not cover selling another token on the same chain', evaluate({ valueUsd: 10, merchant: 'kyberswap', grantScope: swapGrantScope('base', WETH_BASE) }).decision === 'needs_approval');
check('it does not cover selling the same token on another chain', evaluate({ valueUsd: 10, merchant: 'kyberswap', grantScope: swapGrantScope('arbitrum', USDC_BASE) }).decision === 'needs_approval');
check('a swap evaluated without a scope is never covered', evaluate({ valueUsd: 10, merchant: 'kyberswap' }).decision === 'needs_approval');
check('passing the scope string as a merchant (policy_check) matches no grant', evaluate({ valueUsd: 10, merchant: usdcOnBase }).decision === 'needs_approval' && !evaluate({ valueUsd: 10, merchant: usdcOnBase }).grant);
policy.denylist.push('kyberswap');
check('denylisting kyberswap denies swaps despite a scoped grant, and blocks new ones', evaluate({ valueUsd: 10, merchant: 'kyberswap', grantScope: usdcOnBase }).decision === 'deny' && throws(() => createGrant({ counterparty: usdcOnBase, maxUsdTotal: 5, hours: 1 }), /denylist/));
policy.denylist.pop();

// the swap path: swapQuote evaluates with the scope of the token it sells (stubbed aggregator, no network)
const { swapQuote } = await import('../src/onchain.js');
const seen = [];
const qctx = {
  CHAINS: { base: { id: 8453, symbol: 'ETH' } },
  getJSON: async () => ({ code: 0, data: { routeSummary: { amountOut: '4000000000000000', amountInUsd: '10', amountOutUsd: '9.98', gasUsd: '0.01', route: [[{ exchange: 'uniswap-v3' }]] } } }),
  tokenSecurity: async () => null, rpc: async () => '0x0',
  evaluate: (a) => { seen.push(a); return evaluate(a); },
};
const sq = await swapQuote(qctx, { chain: 'base', sell: 'USDC', buy: 'WETH', amount: '10' });
check('swap_quote evaluates with grantScope kyberswap:base:<USDC>', seen[0]?.merchant === 'kyberswap' && seen[0]?.grantScope === usdcOnBase && sq.policy.grant === gs.id, `${seen[0]?.grantScope} · ${sq.verdict}`);
seen.length = 0;
const sq2 = await swapQuote(qctx, { chain: 'base', sell: 'WETH', buy: 'USDC', amount: '0.004' });
check('selling WETH is not covered by the USDC grant', seen[0]?.grantScope === swapGrantScope('base', WETH_BASE) && !sq2.policy.grant && sq2.verdict === 'NEEDS_APPROVAL', sq2.verdict);

// a pre-0.7.1 grant for plain "kyberswap", written by an older version: listed as unscoped, covers nothing
const legacy = { id: 'G0A0A0A', counterparty: 'kyberswap', maxUsdTotal: 20, expiresAt: new Date(Date.now() + HOUR).toISOString(), createdAt: new Date().toISOString(), createdVia: 'telegram:owner (approval ABCDEF)' };
const gfile = JSON.parse(fs.readFileSync(process.env.LEEWAY_GRANTS, 'utf8'));
fs.writeFileSync(process.env.LEEWAY_GRANTS, JSON.stringify({ grants: [...gfile.grants, legacy] }));
const lv = listGrants().find((x) => x.id === legacy.id);
check('old unscoped swap grant is listed with status "unscoped"', lv?.status === 'unscoped' && lv.scope?.kind === 'unscoped_swap', lv?.status);
check('old unscoped swap grant covers no swap, scoped or not', !evaluate({ valueUsd: 10, merchant: 'kyberswap' }).grant && evaluate({ valueUsd: 10, merchant: 'kyberswap', grantScope: swapGrantScope('base', WETH_BASE) }).decision === 'needs_approval' && claimGrant(legacy.id, 1) === false);
check('spending_report leaves it out of active grants; CLI flags it', !report().grants.some((x) => x.id === legacy.id) && cli('grants').stdout.includes(`${legacy.id}  unscoped kyberswap (pre-0.7.1 swap grant: covers nothing)`));
check('it can still be revoked', revokeGrant(legacy.id, 'test').status === 'revoked');

// Telegram "Approve + 1h grant" on a swap approval creates the scoped grant
const sa = createApproval({ kind: 'swap', params: { kind: 'swap', sell: 'weth' }, summary: 'Swap 0.004 WETH → USDC on base', valueUsd: 10, reasons: ['owner requires approval for non-micro spends'], counterparty: 'kyberswap', grantScope: swapGrantScope('base', WETH_BASE), grantable: true });
check('swap approval carries its grant scope', sa.grant_scope === swapGrantScope('base', WETH_BASE) && sa.counterparty === 'kyberswap');
const snote = handleCallback({ data: btn(sa, 'gr').callback_data, message: { chat: { id: 4242 } }, from: { username: 'owner' } });
const sg = listGrants().find((x) => x.createdVia?.includes(sa.id));
check('Telegram swap grant is scoped to selling WETH on base', snote.startsWith('✅ Approved + grant') && sg?.counterparty === swapGrantScope('base', WETH_BASE) && evaluate({ valueUsd: 10, merchant: 'kyberswap', grantScope: swapGrantScope('base', WETH_BASE) }).grant === sg.id && evaluate({ valueUsd: 10, merchant: 'kyberswap', grantScope: swapGrantScope('base', '0x1111111111111111111111111111111111111111') }).decision === 'needs_approval', snote);
const oldA = createApproval({ kind: 'swap', params: { kind: 'swap', n: 9 }, summary: 'old swap approval', valueUsd: 10, reasons: [], counterparty: 'kyberswap', grantable: true });
const onote = handleCallback({ data: btn(oldA, 'gr').callback_data, message: { chat: { id: 4242 } }, from: { username: 'owner' } });
check('an unscoped (pre-0.7.1) swap approval is approved once, without a grant', /^✅ Approved once \(no grant: swap grants are scoped/.test(onote) && getApproval(oldA.id).status === 'approved', onote);
const cliSwap = cli('grant', `kyberswap:base:${USDC_BASE}`, '5', '1');
check('CLI: grant kyberswap:<chain>:<sellToken> <usd> <hours>', cliSwap.status === 0 && cliSwap.stdout.includes(`to kyberswap:base:${USDC_BASE}`), cliSwap.stdout.trim() || cliSwap.stderr.trim());
check('CLI: bare kyberswap is refused with the scoped form', /kyberswap:<chain>:<sellTokenAddress>/.test(cli('grant', 'kyberswap', '5', '1').stderr));

/* ---------- ledger cache: external writers, rewrites (last: a rewrite is a rewind and stops grants) ---------- */
const before = report().ledger.entries;
const writer = `const p = await import(process.argv[1]); p.record({ valueUsd: 2, counterparty: 'ext.shop', memo: 'other process' });`;
execFileSync(process.execPath, ['--input-type=module', '-e', writer, pathToFileURL(path.resolve('src/policy.js')).href], { env: process.env });
const after = report();
check('cache picks up a line appended by another writer', after.ledger.entries === before + 1 && after.entries.some((e) => e.memo === 'other process') && verifyLedger().ok, `${before} → ${after.ledger.entries}`);
record({ valueUsd: 1.5, counterparty: 'ext.shop', memo: 'this process' });
check('appending after an external write keeps the chain intact', verifyLedger().ok && report().ledger.entries === before + 2);
const full = fs.readFileSync(log, 'utf8');
const trimmed = full.trim().split('\n').slice(0, 2).join('\n') + '\n';
fs.writeFileSync(log, trimmed);
check('a rewritten (shorter) log is re-read from scratch', report().ledger.entries === 2 && report().spentUsd === 0);
check('a rewritten (shorter) log is a rewind (from then on no grant covers anything in this process)', ledgerRewind().rewound);
fs.writeFileSync(log, full);
check('restored log is picked up again', report().ledger.entries === before + 2 && verifyLedger().ok);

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
