// 0.7.5 balance-diff measurement together with the 0.8 funding exemption (next/0.9): when the owner wallet the planner
// pulls from is itself measured (an account-like target of the host), the pull is funding, never an outflow of the
// owner wallet nor an offset of the sender's outflow; anything else leaving the owner wallet still counts. The answer
// is modelled by test/fixtures/sim-v1.mjs (three blocks: before-reads, transaction, after-reads).
import { encodeAbiParameters } from 'viem';
import { simulateTx } from '../src/onchain.js';
import { CHAINS } from '../src/data.js';
import { simulateV1Answer } from './fixtures/sim-v1.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const pad = (a) => '0x' + a.toLowerCase().slice(2).padStart(64, '0');
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const AGENT = '0xa9e0000000000000000000000000000000000001', OWNER = '0x0e0e000000000000000000000000000000000002';
const MERCHANT = '0x3e3e000000000000000000000000000000000003', ATTACKER = '0xbad0000000000000000000000000000000000004', PULLER = '0x9999000000000000000000000000000000000005';
const xfer = (from, to, v) => ({ address: USDC, topics: [T, pad(from), pad(to)], data: word(v) });
const u = (n) => BigInt(Math.round(n * 1e6));

async function run({ extraDrain = 0, blocks = [] } = {}) {
  const ctx = {
    CHAINS,
    rpc: async (c, method, params) => {
      if (method === 'eth_simulateV1') {
        blocks.push(params[0].blockStateCalls.length);
        return simulateV1Answer(params, (x) => {
          const to = x.to.toLowerCase();
          if (to === PULLER) return [xfer(OWNER, AGENT, u(5)), ...(extraDrain ? [xfer(OWNER, ATTACKER, u(extraDrain))] : [])]; // the funding pull (and a drain)
          if (to === USDC && x.data.startsWith('0xa9059cbb')) return [xfer(x.from, '0x' + x.data.slice(34, 74), BigInt('0x' + x.data.slice(74, 138)))];
          return [];
        });
      }
      if (method === 'eth_getCode') return '0x6080';
      if (method === 'eth_gasPrice') return '0x0';
      if (method === 'eth_call') {
        const sel = params[0].data.slice(0, 10);
        if (sel === '0x313ce567') return word(6);
        if (sel === '0x95d89b41') return encodeAbiParameters([{ type: 'string' }], ['USDC']);
        return '0x';
      }
      throw new Error(`rpc ${method}`);
    },
    getJSON: async () => ({}), tokenSecurity: async () => null, addressSecurity: async () => ({ phishing_activities: '0' }),
    accountTargets: async () => [OWNER], // the host measures the owner wallet
    knownTokens: () => [USDC],
    evaluate: (a) => ({ decision: 'allow', reasons: ['test'], counterparty: '', valueUsd: a.valueUsd }),
  };
  const data = '0xa9059cbb' + MERCHANT.slice(2).padStart(64, '0') + u(5).toString(16).padStart(64, '0');
  return simulateTx(ctx, { chain: 'base-sepolia', from: AGENT, to: USDC, data, preCalls: [{ to: PULLER, data: '0x12345678' }], funding: { from: OWNER, token: USDC, usd: 1, calls: [] } });
}

const blocks = [];
const a = await run({ blocks });
check('the balance reads run in the three-block eth_simulateV1 shape', blocks.every((n) => n === 3) && a.balances?.measured === true, `${blocks.join(',')} · ${JSON.stringify(a.balances)}`);
check('funded payment: only the $5 that leaves the sender counts (the owner-wallet pull is funding)', a.value_out_usd === 5, `${a.value_out_usd} · ${JSON.stringify(a.asset_changes)}`);
check('funded payment: no outflow is attributed to the owner wallet, no unexplained balance drop', !a.asset_changes.some((x) => x.direction === 'out' && x.account) && !a.warnings.some((w) => /dropped by more/.test(w.message)), JSON.stringify(a.warnings));
const b = await run({ extraDrain: 3 });
check('anything else leaving the owner wallet still counts ($5 payment + $3 drain)', b.value_out_usd === 8 && b.asset_changes.some((x) => x.direction === 'out' && x.account === OWNER), `${b.value_out_usd} · ${JSON.stringify(b.asset_changes)}`);

if (failed) { console.log(`\n${failed} balance-diff integration check(s) failed`); process.exit(1); }
console.log('\nall balance-diff integration checks passed');
