// Token values come only from decimals read from the token. Offline: a mocked RPC and price feed under simulateTx (the
// server core and its synced extension and site copies). A token whose decimals() read fails (an RPC
// error) has no USD value, whatever price a feed gives: what it moves is unpriced, so a human decides. Its amount
// is shown in base units, never at a guessed number of decimals.
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAINS } from '../src/data.js';
import { tradeFacts } from '../src/trading.js';
import { simulateV1Answer } from './fixtures/sim-v1.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const lc = (s) => String(s).toLowerCase();
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const pad = (a) => lc(a).slice(2).padStart(64, '0');
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const TOKEN = '0x7070000000000000000000000000000000000707', OTHER = '0x7171000000000000000000000000000000000717';
const AGENT = '0xa9e0000000000000000000000000000000000001', DEST = '0xbad0000000000000000000000000000000000bad', POOL = '0xc0de00000000000000000000000000000000c0de';
const AMOUNT = 10_000n * 10n ** 6n;
const transferLog = (token, from, to, v) => ({ address: token, topics: [T_TRANSFER, '0x' + pad(from), '0x' + pad(to)], data: '0x' + word(v) });

// `unreadable`: tokens whose decimals() read fails. Every token has 6 decimals and a $1 feed price.
const ctxFor = (logsFor, unreadable, seen) => ({
  CHAINS,
  rpc: async (chain, method, params) => {
    if (method === 'eth_simulateV1') return simulateV1Answer(params, logsFor);
    if (method === 'eth_getCode') return [TOKEN, OTHER, POOL].includes(lc(params[0])) ? '0x6080' : '0x';
    if (method === 'eth_gasPrice') return '0x0';
    if (method === 'eth_call') {
      const d = lc(params[0].data);
      if (d === '0x313ce567') { if (unreadable.includes(lc(params[0].to))) throw new Error('429 Too Many Requests'); return '0x' + word(6); }
      return '0x';
    }
    throw new Error(`rpc ${method}`);
  },
  getJSON: async (url) => (url.includes('llama.fi') ? { coins: { [`base:${TOKEN}`]: { price: 1 }, [`base:${OTHER}`]: { price: 1 } } } : {}),
  tokenSecurity: async () => null, addressSecurity: async () => ({ phishing_activities: '0' }), retryDelayMs: 0,
  evaluate: (a) => { seen.push(a); return { decision: a.unpriced ? 'needs_approval' : 'allow', reasons: ['stub'], counterparty: '', valueUsd: a.valueUsd }; },
});

const copies = [['server', '../src/onchain.js'], ['extension', '../../extension/lib/onchain.js'], ['site', '../../site/js/onchain.js']];
for (const [name, rel] of copies) {
  const { simulateTx } = await import(pathToFileURL(path.join(here, rel)).href);
  const run = async (unreadable, tx, logsFor) => {
    const seen = [];
    const sim = await simulateTx(ctxFor(logsFor, unreadable, seen), { chain: 'base', from: AGENT, ...tx });
    return { sim, policyArgs: seen.at(-1) };
  };
  const payment = { to: TOKEN, data: '0xa9059cbb' + pad(DEST) + word(AMOUNT) };
  const paymentLogs = (c) => (lc(c.to) === TOKEN ? [transferLog(TOKEN, AGENT, DEST, AMOUNT)] : []);

  // decimals read: valued from them
  {
    const { sim, policyArgs } = await run([], payment, paymentLogs);
    const out = sim.asset_changes?.find((x) => x.direction === 'out');
    check(`${name}: read decimals: the outflow is valued from them`, sim.value_out_usd === 10000 && out?.value_usd === 10000 && out?.amount === '10000', `value ${sim.value_out_usd}, amount ${out?.amount}`);
    check(`${name}: read decimals: priced, the policy sees the value`, policyArgs?.unpriced === false && policyArgs?.valueUsd === 10000 && out?.decimals_unread === undefined);
  }
  // decimals not read: no value, unpriced
  {
    const { sim, policyArgs } = await run([TOKEN], payment, paymentLogs);
    const out = sim.asset_changes?.find((x) => x.direction === 'out');
    check(`${name}: unread decimals: the outflow has no USD value`, out?.value_usd === null && sim.value_out_usd === 0, `value_usd ${out?.value_usd}`);
    check(`${name}: unread decimals: unpriced, so a human decides`, policyArgs?.unpriced === true && sim.policy?.decision === 'needs_approval', `unpriced ${policyArgs?.unpriced}`);
    check(`${name}: unread decimals: the amount is in base units and marked`, out?.amount === AMOUNT.toString() && out?.amount_raw === AMOUNT.toString() && out?.decimals_unread === true, `amount ${out?.amount}`);
    check(`${name}: unread decimals: a warning says so`, (sim.warnings || []).some((w) => /could not read the decimals/.test(w.message)));
    const legs = tradeFacts({ chain: 'base', calls: [payment], sim }).legs ?? [];
    const leg = legs.find((l) => l.direction === 'out');
    check(`${name}: unread decimals: the trading check counts the leg as unpriced`, leg != null && leg.usd === null, JSON.stringify(leg));
  }
  // an exchange: the token that comes back has unread decimals, so it offsets nothing
  {
    const swap = { to: POOL, data: '0x12345678' + word(AMOUNT) };
    const swapLogs = (c) => (lc(c.to) === POOL ? [transferLog(OTHER, AGENT, POOL, AMOUNT), transferLog(TOKEN, POOL, AGENT, AMOUNT)] : []);
    const { sim } = await run([TOKEN], swap, swapLogs);
    const inn = sim.asset_changes?.find((x) => x.direction === 'in');
    const out = sim.asset_changes?.find((x) => x.direction === 'out');
    check(`${name}: unread decimals on the incoming token: it has no value`, inn?.value_usd === null && inn?.decimals_unread === true && sim.value_in_usd === 0, `in ${JSON.stringify(inn)}`);
    check(`${name}: unread decimals on the incoming token: the outgoing token keeps its read value`, out?.value_usd === 10000 && sim.value_out_usd === 10000, `out ${out?.value_usd}`);
  }
  // an approval of a token whose decimals are unread: the amount is in base units
  {
    const approve = { to: TOKEN, data: '0x095ea7b3' + pad(POOL) + word(5_000_000n) };
    const approveLogs = (c) => (lc(c.to) === TOKEN ? [{ address: TOKEN, topics: [T_APPROVAL, '0x' + pad(AGENT), '0x' + pad(POOL)], data: '0x' + word(5_000_000n) }] : []);
    const read = await run([], approve, approveLogs);
    const unread = await run([TOKEN], approve, approveLogs);
    const a = (read.sim.approvals || []).find((x) => lc(x.token) === TOKEN), b = (unread.sim.approvals || []).find((x) => lc(x.token) === TOKEN);
    check(`${name}: approval with read decimals: amount in tokens`, a?.amount === '5', JSON.stringify(a));
    check(`${name}: approval with unread decimals: amount in base units, marked`, b?.amount === '5000000' && b?.decimals_unread === true, JSON.stringify(b));
  }
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
