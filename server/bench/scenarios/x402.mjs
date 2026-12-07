// Scenario (f): x402_quote on a 402 answer, in process (src/execute.js quoteX402 / readPaymentRequired). The merchant is
// a local function that returns a ready Response (no socket, no network): what is measured is Leeway's own work.
//   parse_v1      readPaymentRequired() on an x402 v1 402 (JSON body)
//   parse_v2      readPaymentRequired() on an x402 v2 402 (base64 PAYMENT-REQUIRED header)
//   quote_v1/v2   quoteX402(): parse, check every option against the pinned USDC, price it, and the policy decision
// The Response is built before each timed call (untimed).
import { argsOf, emit, measure, stats } from '../lib.mjs';

const a = argsOf();
const { quoteX402, readPaymentRequired } = await import('../../src/execute.js');
const { evaluate } = await import('../../src/policy.js');
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };

const USDC_BS = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const URL1 = 'https://api.merchant.example/v1/report';
const v1 = { x402Version: 1, error: 'payment required', accepts: [
  { scheme: 'exact', network: 'base-sepolia', maxAmountRequired: '10000', resource: URL1, description: 'one report', mimeType: 'application/json', payTo: PAY_TO, maxTimeoutSeconds: 60, asset: USDC_BS, extra: { name: 'USDC', version: '2' } },
  { scheme: 'exact', network: 'solana-devnet', maxAmountRequired: '10000', resource: URL1, payTo: 'So1anaAddre55', maxTimeoutSeconds: 60, asset: 'EPjFWdd5' },
] };
const v2 = { x402Version: 2, resource: { url: URL1, description: 'one report' }, accepts: [
  { scheme: 'exact', network: 'eip155:84532', amount: '10000', asset: USDC_BS, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } },
  { scheme: 'exact', network: 'eip155:1', amount: '10000', asset: '0x0000000000000000000000000000000000000001', payTo: PAY_TO, maxTimeoutSeconds: 60 },
] };
const r1 = () => new Response(JSON.stringify(v1), { status: 402, headers: { 'content-type': 'application/json' } });
const r2 = () => new Response('{}', { status: 402, headers: { 'content-type': 'application/json', 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(v2)).toString('base64') } });

const check1 = await quoteX402(ctx, { url: URL1, fetchImpl: async () => r1() });
const check2 = await quoteX402(ctx, { url: URL1, fetchImpl: async () => r2() });
if (!check1.settles || !check2.settles || !check1.policy?.decision) throw new Error(`quote did not price the USDC option: ${JSON.stringify(check1).slice(0, 300)}`);

const it = { warmup: a.warmup ?? 50, iters: a.iters ?? 1000 };
const out = { scenario: 'x402', metrics: {} };
out.metrics.parse_v1 = stats(await measure((res) => readPaymentRequired(res), { ...it, setup: r1 }));
out.metrics.parse_v2 = stats(await measure((res) => readPaymentRequired(res), { ...it, setup: r2 }));
out.metrics.quote_v1 = stats(await measure((res) => quoteX402(ctx, { url: URL1, fetchImpl: async () => res }), { ...it, setup: r1 }));
out.metrics.quote_v2 = stats(await measure((res) => quoteX402(ctx, { url: URL1, fetchImpl: async () => res }), { ...it, setup: r2 }));
out.decision = check1.policy.decision;
emit(out);
