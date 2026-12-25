// Insights sample: a made-up ledger built on this phone, so someone without Leeway can see the screen work. It is
// labelled "Sample" wherever it shows. It is a real hash-chained ledger.jsonl (policy.js chaining), so the sample goes
// through the same chain check and the same counting as a real file. Every name is an example.* host or a dummy
// address, and every amount comes from a seeded random draw: none of it is a statistic or a real merchant.
import { GENESIS, canonical, sha256Hex } from './model.js';

const HOSTS = ['api.data.example', 'search.example.org', 'llm.example.io', 'maps.example.com', 'img.example.net', 'news.example.org'];
const ADDR = ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222'];
const AGENTS = ['research', 'research', 'ops', ''];

function rng(seed) {
  let x = 2166136261;
  for (const c of String(seed)) x = Math.imul(x ^ c.charCodeAt(0), 16777619);
  return () => { x = Math.imul(x ^ (x >>> 15), 2246822507); x = Math.imul(x ^ (x >>> 13), 3266489909); x ^= x >>> 16; return (x >>> 0) / 4294967296; };
}

/** The sample ledger.jsonl text: about two weeks up to `now`. */
export async function sampleLedger({ now = Date.now(), days = 14, seed = 'leeway-sample' } = {}) {
  const r = rng(seed);
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const hex = (n) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join('');
  const entries = [];
  let prev = GENESIS;
  const add = async (at, body) => {
    const iso = new Date(at).toISOString();
    const e = { seq: entries.length + 1, at: iso, day: iso.slice(0, 10), ...body, prev };
    e.hash = await sha256Hex(canonical(e));
    prev = e.hash;
    entries.push(e);
  };
  const start = Date.parse(`${new Date(now - (days - 1) * 86_400_000).toISOString().slice(0, 10)}T07:00:00Z`);
  for (let d = 0; d < days; d++) {
    const day0 = start + d * 86_400_000;
    let t = day0;
    const tick = (m) => { t += Math.floor((r() * m + 1) * 60_000); return Math.min(t, now - 60_000); };
    if (day0 > now) break;
    const sess = `S${hex(15).toUpperCase()}`, host = pick(HOSTS), agent = pick(AGENTS);
    const budget = pick([5, 5, 10]);
    await add(tick(30), { kind: 'session_started', session: sess, bound: hex(64), merchants: [host], maxUsdTotal: budget, maxUsdPerPayment: 1, maxPayments: 40, expiresAt: new Date(t + 12 * 3600_000).toISOString(), createdVia: 'telegram', ...(agent && { agentId: agent }) });
    const pays = 3 + Math.floor(r() * 9);
    for (let i = 0; i < pays && t < now - 120_000; i++) {
      const v = Math.round((r() * 0.6 + 0.02) * 100) / 100;
      await add(tick(50), { valueUsd: v, counterparty: host, memo: `x402 ${host}`, approvedBy: `session:${sess}`, session: sess, chain: 'base', asset: 'USDC', amount: String(v), action: { type: 'x402', chain: 'base', assets: ['USDC'] }, ...(agent && { agentId: agent }) });
    }
    if (r() < 0.55 && t < now - 600_000) {
      const id = hex(16).toUpperCase(), v = Math.round((10 + r() * 30) * 100) / 100, cp = pick([...HOSTS, ADDR[0]]);
      await add(tick(40), { kind: 'approval_requested', approval: id, usd: v, counterparty: cp, expiresAt: new Date(t + 15 * 60_000).toISOString(), reasons: [`$${v.toFixed(2)} is above the per-payment limit of $10.00`], ...(agent && { agentId: agent }) });
      const roll = r();
      if (roll > 0.1) {
        const ok = roll < 0.72;
        await add(tick(r() < 0.7 ? 3 : 25), { kind: 'approval_decided', approval: id, paramsHash: hex(64), decision: ok ? 'approve' : 'deny', by: pick(['telegram:1', 'console:3f2a9c1d', 'cli']), ...(agent && { agentId: agent }) });
        if (ok) await add(tick(1), { valueUsd: v, counterparty: cp, memo: 'approved', approvedBy: `approval:${id}`, approval: id, chain: 'base', asset: 'USDC', amount: String(v), ...(agent && { agentId: agent }) });
      }
    }
    if (r() < 0.35 && t < now - 300_000) await add(tick(60), { kind: 'policy_denied', usd: Math.round((40 + r() * 400) * 100) / 100, counterparty: ADDR[1], tool: 'tx', chain: 'base', reasons: [pick(['a recipient on the malicious-address list', 'above the hard cap of $250.00', 'daily limit of $50.00 would be exceeded'])], ...(agent && { agentId: agent }) });
    if (r() < 0.2 && t < now - 300_000) await add(tick(60), { kind: 'x402_unsupported', tool: 'x402', usd: 0, counterparty: pick(HOSTS), reasons: ['the x402 scheme "deferred" is not paid by Leeway'] });
    if (t < now - 300_000) await add(tick(90), { kind: 'session_ended', session: sess, by: 'expired' });
  }
  return `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
}
