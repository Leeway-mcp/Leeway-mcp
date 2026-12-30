// One sample world (review 18ba F8): every screen that shows sample data takes its limits, agents and merchants from
// core/sample-world.js, so the Console preview, Home's product card, Insights, the Policy Lab and the sample passport
// agree. Node only, no network. Run: node site/app/core/test/sample-world.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SAMPLE_WORLD as W, limitsLine } from '../sample-world.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = path.resolve(here, '..', '..');
const imp = (p) => import(pathToFileURL(path.join(app, p)).href);
let passed = 0, failed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const money = (n) => `$${Number(n).toFixed(2)}`;
const FAKE = /0x(?:([0-9a-f])\1{39}|(?:5a){20})/i; // 0x1111…1111, 0x5a5a…5a5a

check('the world: $10 a payment, $50 a day, a phone approval cap, two agents', W.perPaymentUsd === 10 && W.dailyLimitUsd === 50 && W.phoneApproveMaxUsd >= W.perPaymentUsd && W.agents.research.name === 'Research agent' && W.agents.ops.name === 'Ops agent' && limitsLine() === '$10 a payment, $50 a day');
check('the world: example.* hosts, no fake-looking address', Object.values(W.merchants).every((m) => /\.example$/.test(m)) && !FAKE.test(W.contractor.address) && /^0x[0-9a-f]{40}$/.test(W.contractor.address));

/* Console preview and Home's product card */
{
  const S = await imp('screens/console/sample.js');
  check('Console/Home held sample: the world\'s per-payment limit, merchant and agent', S.HELD_SAMPLE.per_payment_limit_usd === W.perPaymentUsd && S.HELD_SAMPLE.counterparty === W.merchants.data && S.HELD_SAMPLE.agent_name === W.agents.research.name && S.heldReason().endsWith(money(W.perPaymentUsd)));
  const H = await imp('screens/home/model.js');
  const lead = H.leadCard(S.HELD_SAMPLE, S.heldReason(), { inTelegram: true });
  check('Home product card: its reason names the world\'s per-payment limit', lead.reason.includes(money(W.perPaymentUsd)), lead.reason);
  const demo = fs.readFileSync(path.join(app, 'screens/console/demo.js'), 'utf8');
  check('Console preview state: daily and per-payment limits, the phone cap and the agents come from the world (no figures typed in)',
    /import \{ SAMPLE_WORLD as W \} from '\.\.\/\.\.\/core\/sample-world\.js'/.test(demo) && /daily_limit_usd: W\.dailyLimitUsd, per_tx_limit_usd: W\.perPaymentUsd/.test(demo) && /approve_max_usd: W\.phoneApproveMaxUsd/.test(demo)
    && !/daily_limit_usd: \d|per_tx_limit_usd: \d|approve_max_usd: \d|'(Ops|Research) agent'|limit of \$\d/.test(demo));
}

/* Insights and the Policy Lab: one sample ledger under the world's policy */
{
  const L = await imp('screens/lab/sample.js');
  check('Lab/Insights sample policy: the world\'s limits, labelled with them', Number(L.SAMPLE_POLICY.env.LEEWAY_PER_TX_LIMIT_USD) === W.perPaymentUsd && Number(L.SAMPLE_POLICY.env.LEEWAY_DAILY_LIMIT_USD) === W.dailyLimitUsd && Number(L.SAMPLE_POLICY.env.LEEWAY_MICRO_ALLOWANCE_USD) === W.microAllowanceUsd && L.SAMPLE_POLICY.label === `Sample policy: ${limitsLine()}`);
  const ins = fs.readFileSync(path.join(app, 'screens/insights/index.js'), 'utf8');
  check('Insights reads its sample (and its daily cap) from the Lab\'s sample module', /import\('\.\.\/lab\/sample\.js'\)/.test(ins) && /LEEWAY_DAILY_LIMIT_USD/.test(ins));
  const s = L.sampleLedger({ now: Date.parse('2026-12-24T15:00:00Z') });
  const lines = s.text.trim().split('\n').filter(Boolean);
  check('sample ledger: real entries, no fake-looking address (0x1111…, 0x5a5a…), only example.* hosts', lines.length > 100 && !FAKE.test(s.text) && [...s.text.matchAll(/"host":"([^"]+)"/g)].every((m) => /\.example$/.test(m[1])), `${lines.length} lines`);
  check('sample ledger: the contractor is paid at its world address', s.text.toLowerCase().includes(W.contractor.address));
}

/* The sample passport */
{
  const P = await imp('screens/passport/sample.js');
  const C = await imp('screens/passport/passport-core.js');
  const p = C.decodeToken(P.SAMPLE_TOKEN).passport;
  check('sample passport: the world\'s Research agent with its limits', p.agent.label === W.agents.research.name && p.agent.id === W.agents.research.id && p.limits.per_payment_usd === W.perPaymentUsd && p.limits.daily_usd === W.dailyLimitUsd && p.limits.approval.above_usd === W.perPaymentUsd, JSON.stringify({ a: p.agent, l: [p.limits.per_payment_usd, p.limits.daily_usd] }));
  check('sample passport: no fake-looking wallet', p.wallets.every((x) => !FAKE.test(x)));
}

console.log(`\nsample world: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
