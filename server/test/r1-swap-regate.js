// Round 1 regression (report 30): execute_swap rebuilds its route right before sending, and the rebuilt route's own USD
// value must pass the limits again (THREAT_MODEL L4). Before the fix the fresh quote's policy line was dropped and the
// gated (older) value was reserved and recorded, so a route that grew in value between the two quotes was sent past the
// daily limit or a grant's cap, and the ledger kept the lower value.
// Offline: test/fixtures/chain-stub.mjs answers RPC and KyberSwap (fetch replaced), the second /routes answer (the
// rebuilt route) is priced higher, and a test signer records what would be sent (nothing is signed or broadcast).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-r1-swap-'));
const AGENT = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_POLICY_FILE: '',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '5', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_NEW_RECIPIENT: 'off',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base', LEEWAY_ACCOUNT: 'eoa',
});
await import('./fixtures/chain-stub.mjs');
const { ctx: toolsCtx } = await import('../src/tools.js');
const { executeSwap } = await import('../src/execute.js');
const { report, createGrant, swapGrantScope } = await import('../src/policy.js');

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${ok ? '' : ` (${detail})`}`); if (!ok) failed++; };
const sent = [];
const signer = {
  name: 'test', cfg: { errors: [] }, capabilities: { swaps: true },
  getAddress: async () => AGENT,
  sendTransaction: async () => { throw new Error('not used'); },
  sendCalls: async (chain, calls) => { sent.push(calls); return calls.map((_, i) => ({ hash: '0x' + String(sent.length).padStart(2, '0').repeat(32), onchain_status: 'success', step: i + 1 })); },
};
// the n-th /routes answer of one swap is priced `factor[n]` times what the stub says (0: the gated quote, 1: the rebuild)
let factors = [1, 1], routeCalls = 0;
const getJSON = async (url, init) => {
  const out = await toolsCtx.getJSON(url, init);
  if (String(url).includes('/routes?')) {
    const k = factors[Math.min(routeCalls++, factors.length - 1)];
    const r = out?.data?.routeSummary;
    if (r) { r.amountInUsd = String(Number(r.amountInUsd) * k); r.amountOutUsd = String(Number(r.amountOutUsd) * k); }
  }
  return out;
};
const ctx = { ...toolsCtx, getJSON, signer };
const swap = async (amount, f) => { factors = f; routeCalls = 0; const before = sent.length; const r = await executeSwap(ctx, { chain: 'base', sell: 'ETH', buy: 'USDC', amount }); return { r, sentNow: sent.length - before }; };
const spends = () => report({}).entries.filter((e) => e.valueUsd > 0).map((e) => Math.round(e.valueUsd * 1000) / 1000);
const claims = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'ledger.claims.json'), 'utf8')).claims.filter((c) => c.until > Date.now()).length; } catch { return 0; } };

// 0.0003 ETH at $3,000 = $0.90: inside the $1 micro-allowance, no human
let { r, sentNow } = await swap('0.0003', [1, 1]);
check('control: an unchanged route is sent and recorded at its value', r.status === 'sent' && sentNow === 1 && spends().join(',') === '0.9', `${r.status} ${r.reason ?? ''} ${spends()}`);

({ r, sentNow } = await swap('0.0003', [1, 1.05]));
check('a route that grew a little (still within the limits) is sent', r.status === 'sent' && sentNow === 1, `${r.status} ${r.reason ?? ''}`);
check('... and the ledger records the value of the route that was sent ($0.945), not the older $0.90', spends().join(',') === '0.9,0.945', spends().join(','));

({ r, sentNow } = await swap('0.0003', [1, 10]));
check('a route that grew past the micro-allowance and the daily limit ($9) is not sent', r.status === 'blocked' && sentNow === 0 && /rebuilt route is worth \$9.*more than the \$0.9/.test(r.reason ?? ''), `${r.status} ${r.reason ?? ''}`);
check('... nothing recorded for it, and no reservation left behind', spends().length === 2 && claims() === 0, `${spends()} claims ${claims()}`);

// a grant for selling ETH on base with $1.50 of room covers a $1.20 swap (above the micro-allowance), not $2.40
createGrant({ counterparty: swapGrantScope('base', '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'), maxUsdTotal: 1.5, hours: 1 });
({ r, sentNow } = await swap('0.0004', [1, 2]));
check('a grant-covered swap whose rebuilt route exceeds the grant\'s room is not sent', r.status === 'blocked' && sentNow === 0 && /rebuilt route is worth \$2.4/.test(r.reason ?? ''), `${r.status} ${r.approved_by ?? ''} ${r.reason ?? ''}`);
({ r, sentNow } = await swap('0.0004', [1, 1]));
check('... while the same swap at its gated value is covered by the grant', r.status === 'sent' && sentNow === 1 && /^grant:/.test(r.approved_by ?? ''), `${r.status} ${r.approved_by} ${r.reason ?? ''}`);

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall swap re-gate checks passed');
process.exit(failed ? 1 : 0);
