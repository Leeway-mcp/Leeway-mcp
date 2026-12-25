// The Policy Lab replay test's ledgers: scripted agent activity, run against server/src the way execute.js writes the
// ledger (replay-child.mjs `gen`), under an original policy; and draft policies to replay them under. Directed cases
// (the situations the Lab explains) and seeded random ones.
import { rng } from './parity-cases.mjs';

export const LOAD_AT = Date.UTC(2026, 11, 25, 12); // the engine starts here (the bundled screening lists' dates are before it)
export const DAY = 86_400_000, MIN = 60_000, HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 8, 7); // 14 days of activity, before the lists' dates: replayed with the clock moved back
const A = (c) => '0x' + c.repeat(40);
export const PAYTO = { 'data.example': A('1'), 'api.data.example': A('1'), 'news.example': A('2'), 'evil.example': A('3'), 'pay.evil.example': A('3'), 'shop.example': A('4'), 'notevil.example': A('5') };
export const KNOWN = '0x1111' + 'a'.repeat(32) + '2222';
export const LOOKALIKE = '0x1111' + 'b'.repeat(32) + '2222';
export const OTHER = '0x' + '6'.repeat(40);
const TOKEN = { base: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', arbitrum: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' };

const x402 = (usd, host, o = {}) => ({ op: 'x402', usd, host, payTo: o.payTo ?? PAYTO[host] ?? A('7'), chain: o.chain ?? 'base', owner: o.owner ?? 'approve', decideAfter: o.decideAfter ?? 4 * MIN, payAfter: o.payAfter ?? MIN });
const tx = (usd, to, o = {}) => ({ op: 'tx', usd, to, chain: o.chain ?? 'base', owner: o.owner ?? 'approve', decideAfter: o.decideAfter ?? 3 * MIN, payAfter: o.payAfter ?? MIN });
const at = (t) => ({ op: 'clock', t });

/** Directed cases: { name, env, policyText?, ops, drafts: [{ name, env, policyText? }] } */
export function directed({ policyText }) {
  const d = (n, h = 9, m = 0) => T0 + n * DAY + h * HOUR + m * MIN;
  const cases = [];
  {
    // split payments against $5 a payment and $25 a day, across UTC days; one day goes over the cap
    const ops = [];
    for (let n = 0; n < 6; n++) {
      ops.push(at(d(n, 8)));
      const k = n === 3 ? 9 : 4;
      for (let i = 0; i < k; i++) { ops.push(at(d(n, 8, 7 * i + 1)), x402(i % 3 === 0 ? 4.5 : 3, i % 2 ? 'data.example' : 'news.example')); }
      ops.push(at(d(n, 23, 50)), x402(6, 'data.example', { owner: n % 2 ? 'deny' : 'approve' }));
    }
    cases.push({ name: 'daily cap and per-payment limit over six UTC days, approvals approved and denied', env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '25', LEEWAY_MICRO_ALLOWANCE_USD: '0.5', LEEWAY_REQUIRE_APPROVAL: 'false' }, ops,
      drafts: [
        { name: '$15 a day', env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '15', LEEWAY_MICRO_ALLOWANCE_USD: '0.5', LEEWAY_REQUIRE_APPROVAL: 'false' } },
        { name: '$4 a payment, $40 a day', env: { LEEWAY_PER_TX_LIMIT_USD: '4', LEEWAY_DAILY_LIMIT_USD: '40', LEEWAY_MICRO_ALLOWANCE_USD: '0.5', LEEWAY_REQUIRE_APPROVAL: 'false' } },
      ] });
  }
  {
    // a denylisted merchant family, a budget session, velocity
    const ops = [at(d(0, 9)), { op: 'session', merchants: ['*.data.example'], budgetUsd: 6, perPaymentUsd: 2, hours: 2, maxPayments: 3 }];
    for (let i = 0; i < 6; i++) ops.push(at(d(0, 9, 5 * i + 1)), x402(2, 'api.data.example'));
    ops.push(at(d(0, 12)), x402(1, 'evil.example'), x402(1, 'pay.evil.example'), x402(1, 'notevil.example'));
    for (let i = 0; i < 7; i++) ops.push(at(d(1, 10, 3 * i)), x402(0.4, 'news.example'));
    ops.push(at(d(2, 10)), { op: 'session', merchants: ['shop.example'], budgetUsd: 10, perPaymentUsd: 5, hours: 30 }, x402(4, 'shop.example'), at(d(2, 11)), { op: 'endSession', slot: 1 }, x402(4, 'shop.example'));
    cases.push({ name: 'denylist, budget sessions (one ended early), micro-payments and the hourly limit', env: { LEEWAY_PER_TX_LIMIT_USD: '1', LEEWAY_DAILY_LIMIT_USD: '30', LEEWAY_MICRO_ALLOWANCE_USD: '0.5', LEEWAY_MAX_MICRO_PER_HOUR: '5', LEEWAY_DENYLIST: 'evil.example' }, ops,
      drafts: [
        { name: 'no denylist, 3 micro-payments an hour', env: { LEEWAY_PER_TX_LIMIT_USD: '1', LEEWAY_DAILY_LIMIT_USD: '30', LEEWAY_MICRO_ALLOWANCE_USD: '0.5', LEEWAY_MAX_MICRO_PER_HOUR: '3' } },
        { name: 'denylist news.example too', env: { LEEWAY_PER_TX_LIMIT_USD: '1', LEEWAY_DAILY_LIMIT_USD: '30', LEEWAY_MICRO_ALLOWANCE_USD: '0.5', LEEWAY_MAX_MICRO_PER_HOUR: '5', LEEWAY_DENYLIST: 'evil.example,news.example' } },
      ] });
  }
  {
    // transfers: a known address, then a look-alike; a counterparty budget; chains
    const ops = [at(d(0, 9)), tx(2, KNOWN), at(d(1, 9)), tx(2, KNOWN), at(d(2, 9)), tx(2, LOOKALIKE), tx(0.3, LOOKALIKE, { owner: 'deny' }), tx(3, OTHER, { chain: 'arbitrum' }), tx(3, OTHER, { chain: 'arbitrum' }), at(d(3, 9)), x402(3, 'data.example'), x402(3, 'data.example'), x402(3, 'data.example')];
    cases.push({ name: 'transfers: a known address, a look-alike, a counterparty budget across chains', env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_COUNTERPARTY_LIMITS: `data.example=7,${OTHER}=5` }, ops,
      drafts: [{ name: 'counterparty budgets off', env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_REQUIRE_APPROVAL: 'false' } }] });
  }
  {
    // a policy file (chains and a daily ceiling) as the original; drafts loosen and tighten it
    const ops = [];
    for (let n = 0; n < 4; n++) { ops.push(at(d(n, 9))); for (let i = 0; i < 6; i++) ops.push(at(d(n, 9, 9 * i)), x402(2.5, 'data.example', { chain: i % 3 === 2 ? 'arbitrum' : 'base' })); }
    cases.push({ name: 'a policy file: allowed chains and a daily ceiling', env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_REQUIRE_APPROVAL: 'false' }, policyText: policyText({ chains: ['base'], ceiling: 10 }), ops,
      drafts: [
        { name: 'no policy file', env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_REQUIRE_APPROVAL: 'false' } },
        { name: 'base and arbitrum, $12 a day', env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_REQUIRE_APPROVAL: 'false' }, policyText: policyText({ chains: ['base', 'arbitrum'], ceiling: 12 }) },
      ] });
  }
  {
    // a grant (its terms are not in the ledger: kept as recorded), then a stop
    const ops = [at(d(0, 9)), { op: 'grant', counterparty: 'data.example', maxUsdTotal: 20, hours: 20 }, x402(8, 'data.example'), x402(8, 'data.example'), at(d(1, 9)), x402(1, 'news.example'), { op: 'stop' }, at(d(1, 10)), x402(1, 'news.example'), x402(9, 'news.example')];
    cases.push({ name: 'a grant is kept as recorded; a stop keeps its refusals', env: { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '40', LEEWAY_GRANT_MAX_USD: '20' }, ops,
      drafts: [{ name: 'stricter: $2 a payment', env: { LEEWAY_PER_TX_LIMIT_USD: '2', LEEWAY_DAILY_LIMIT_USD: '40', LEEWAY_GRANT_MAX_USD: '20' } }] });
  }
  return cases;
}

const one = (r, xs) => xs[Math.floor(r() * xs.length)];
/** A random original policy, 14 days of activity and three random drafts. */
export function randomCase(seed, { policyText }) {
  const r = rng(seed);
  const maybe = (p, v) => (r() < p ? v : undefined);
  const envOf = () => {
    const e = {
      LEEWAY_PER_TX_LIMIT_USD: String(one(r, [1, 2.5, 5, 5, 10])),
      LEEWAY_DAILY_LIMIT_USD: String(one(r, [10, 20, 25, 50])),
      LEEWAY_MICRO_ALLOWANCE_USD: String(one(r, [0, 0.5, 1])),
      LEEWAY_MICRO_DAILY_USD: maybe(0.3, String(one(r, [2, 5]))),
      LEEWAY_REQUIRE_APPROVAL: one(r, ['true', 'false', 'false']),
      LEEWAY_MAX_TX_PER_HOUR: maybe(0.4, String(one(r, [3, 6]))),
      LEEWAY_MAX_MICRO_PER_HOUR: maybe(0.3, String(one(r, [2, 4]))),
      LEEWAY_DENYLIST: maybe(0.4, 'evil.example'),
      LEEWAY_ALLOWLIST: maybe(0.15, 'data.example,api.data.example,news.example,' + KNOWN),
      LEEWAY_COUNTERPARTY_LIMITS: maybe(0.35, `data.example=${one(r, [4, 6])},${OTHER}=3`),
      LEEWAY_NEW_RECIPIENT: maybe(0.2, one(r, ['approve', 'deny'])),
      LEEWAY_GRANT_MAX_USD: maybe(0.3, String(one(r, [10, 20]))),
    };
    for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
    return e;
  };
  const pf = () => (r() < 0.25 ? policyText({ chains: one(r, [['base'], ['base', 'arbitrum']]), ceiling: one(r, [null, 8, 15]) }) : '');
  const env = envOf();
  const text = pf();
  const ops = [];
  let t = T0 + Math.floor(r() * 60) * MIN, sessions = 0;
  for (let day = 0; day < 14; day++) {
    t = Math.max(t, T0 + day * DAY + Math.floor(r() * 120) * MIN);
    ops.push(at(t));
    const n = 2 + Math.floor(r() * 9);
    for (let k = 0; k < n; k++) {
      t += one(r, [MIN, 5 * MIN, 20 * MIN, 61 * MIN, 3 * HOUR]);
      ops.push(at(t));
      const x = r();
      const owner = one(r, ['approve', 'approve', 'approve', 'deny', null]);
      if (x < 0.66) ops.push(x402(one(r, [0.25, 0.5, 1, 2, 3, 4.99, 5, 6, 8, 12, 25]), one(r, ['data.example', 'api.data.example', 'news.example', 'evil.example', 'pay.evil.example', 'shop.example']), { chain: one(r, ['base', 'base', 'arbitrum']), owner }));
      else if (x < 0.82) ops.push(tx(one(r, [0.3, 1, 2, 3, 5, 9]), one(r, [KNOWN, KNOWN, LOOKALIKE, OTHER]), { chain: one(r, ['base', 'arbitrum']), owner }));
      else if (x < 0.88) { ops.push({ op: 'session', merchants: [one(r, ['*.data.example', 'news.example', 'shop.example'])], budgetUsd: one(r, [3, 6, 10]), perPaymentUsd: one(r, [1, 2, 5]), hours: one(r, [1, 4, 30]), ...(r() < 0.4 && { maxPayments: one(r, [2, 4]) }) }); sessions++; }
      else if (x < 0.9 && sessions) ops.push({ op: 'endSession', slot: Math.floor(r() * sessions) });
      else if (x < 0.92) ops.push({ op: 'grant', counterparty: one(r, ['data.example', 'news.example']), maxUsdTotal: one(r, [5, 10]), hours: one(r, [2, 24]) });
      else ops.push(x402(one(r, [0.5, 1, 2]), one(r, ['data.example', 'news.example'])));
    }
  }
  const drafts = [0, 1, 2].map((i) => ({ name: `random draft ${i + 1}`, env: envOf(), policyText: pf() }));
  return { name: `random ledger (seed ${seed})`, env, policyText: text, ops, drafts };
}

export { TOKEN };
