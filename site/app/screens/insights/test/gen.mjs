// Ledgers for the Insights tests: deterministic (seeded), chained the way server/src/policy.js chains entries
// (canonical JSON with sorted keys, SHA-256 over every field but `hash`, prev = the previous hash, the first prev 64
// zeros), with the kinds and fields the server writes (spends with sessions and approvals, approval requests and
// decisions, denials, refusals, sessions, stops, grants). Every name is an example.* host or a dummy address.
import { createHash } from 'node:crypto';

export const GENESIS = '0'.repeat(64);
export const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const sha = (s) => createHash('sha256').update(s).digest('hex');
export const hashOf = (e) => { const { hash, ...rest } = e; return sha(canonical(rest)); };
export const shaSync = async (s) => sha(s);

export function rng(seed) {
  let h = 2166136261;
  for (const c of String(seed)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => { h = Math.imul(h ^ (h >>> 15), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); h ^= h >>> 16; return (h >>> 0) / 4294967296; };
}
export const HOSTS = ['api.data.example', 'weather.example.com', 'search.example.org', 'img.example.net', 'llm.example.io', 'maps.example.com', 'news.example.org'];
export const ADDRS = ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222', '0x3333333333333333333333333333333333333333'];
const CHAINS = ['base', 'base', 'polygon', 'arbitrum', 'ethereum'];
const ASSETS = ['USDC', 'USDC', 'USDC', 'ETH', 'USDG'];
const AGENTS = ['', '', 'trader', 'research'];
const REASONS = ['$NN is above the per-payment limit of $10.00', 'a recipient this agent has never paid', 'daily limit of $50.00 would be exceeded'];
const DENY = ['exceeds hard cap of $500', 'counterparty is flagged as malicious', 'sanctioned address (OFAC SDN, list dated 2026-12-02)'];
const hex = (r, n) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join('');

/** A ledger of about `n` entries over `days` days ending before `end` (ms). -> entries (chained). */
export function makeLedger({ seed = 'l', n = 80, days = 21, end = Date.UTC(2026, 11, 24, 20) } = {}) {
  const r = rng(seed);
  const entries = [];
  const span = days * 86_400_000;
  let t = end - span;
  const step = span / n;
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const add = (body, dt = Math.floor(r() * step * 1.6) + 1000) => {
    t += dt;
    const at = new Date(t).toISOString();
    const e = { seq: entries.length + 1, at, day: at.slice(0, 10), ...body, prev: entries.at(-1)?.hash ?? GENESIS };
    e.hash = hashOf(e);
    entries.push(e);
    return e;
  };
  const usd = () => Math.round((r() < 0.6 ? r() * 0.9 + 0.01 : r() * 9 + 1) * 1000) / 1000;
  const sessions = [];
  while (entries.length < n) {
    const k = r();
    const agentId = pick(AGENTS);
    const ag = agentId ? { agentId } : {};
    if (k < 0.4) {
      const chain = pick(CHAINS), asset = pick(ASSETS), v = usd(), x402 = r() < 0.6;
      const s = sessions.length && r() < 0.4 ? pick(sessions) : null;
      const cp = s ? s.merchants[0] : x402 ? pick(HOSTS) : pick(ADDRS);
      add({ valueUsd: v, counterparty: cp, memo: x402 ? `x402 ${cp}` : `tx 0x${hex(r, 64)} on ${chain}`, approvedBy: s ? `session:${s.id}` : 'policy', ...(s && { session: s.id }), chain, asset, amount: String(v), action: { type: x402 ? 'x402' : 'tx', chain, assets: [asset] }, ...ag });
    } else if (k < 0.56) {
      const id = hex(r, 16).toUpperCase(), v = Math.round((usd() + 10) * 100) / 100, cp = pick(r() < 0.5 ? HOSTS : ADDRS);
      const unpriced = r() < 0.08;
      add({ kind: 'approval_requested', approval: id, usd: unpriced ? 0 : v, ...(unpriced && { unpriced: true }), counterparty: cp, expiresAt: new Date(t + 15 * 60_000).toISOString(), reasons: [pick(REASONS).replace('NN', v.toFixed(2))], ...ag });
      if (entries.length >= n) break;
      const roll = r();
      if (roll < 0.12) continue; // never decided: it expires
      const approve = roll < 0.7;
      add({ kind: 'approval_decided', approval: id, paramsHash: hex(r, 64), decision: approve ? 'approve' : 'deny', by: pick(['cli', 'telegram:42', 'decision-link', 'console:abcd1234']), ...ag }, Math.floor(r() * 600_000) + 5_000);
      if (approve && entries.length < n) {
        add({ kind: 'approval_used', approval: id, paramsHash: hex(r, 64), ...ag }, 2000);
        if (entries.length < n) add({ valueUsd: v, counterparty: cp, memo: 'approved', approvedBy: `approval:${id}`, approval: id, chain: 'base', tool: 'tx', asset: 'USDC', amount: String(v), ...ag }, 3000);
      }
    } else if (k < 0.64) {
      const id = `S${hex(r, 15).toUpperCase()}`;
      const s = { id, merchants: [pick(HOSTS)] };
      sessions.push(s);
      add({ kind: 'session_started', session: id, bound: hex(r, 64), merchants: s.merchants, maxUsdTotal: pick([5, 10, 2.5]), maxUsdPerPayment: 2, maxPayments: 20, expiresAt: new Date(t + 86_400_000).toISOString(), createdVia: 'telegram', ...ag });
    } else if (k < 0.69 && sessions.length) {
      add({ kind: 'session_ended', session: sessions.shift().id, by: 'owner' });
    } else if (k < 0.8) {
      add({ kind: 'policy_denied', usd: usd() + 1, counterparty: pick(ADDRS), reasons: [pick(DENY)], tool: 'tx', chain: 'base', ...ag });
    } else if (k < 0.85) {
      add({ kind: 'x402_unsupported', tool: 'x402', urlKey: hex(r, 16), usd: 0, counterparty: pick(HOSTS), reasons: ['scheme "deferred" is not paid by Leeway'] });
    } else if (k < 0.88) {
      add({ kind: 'outbound_refused', tool: 'x402', counterparty: pick(HOSTS), guard: 'private', stage: 'address', reasons: ['resolves to a private address'] });
    } else if (k < 0.92) {
      add({ kind: 'grant_created', grant: `G${hex(r, 15).toUpperCase()}`, scope: pick(HOSTS), maxUsd: 5, by: 'telegram:42' });
    } else if (k < 0.94) {
      add({ kind: 'spend_stop', by: 'cli', reason: 'checking a bill' });
    } else {
      add({ kind: 'reservation_opened', reservation: `R${hex(r, 15).toUpperCase()}`, usd: usd(), counterparty: pick(HOSTS), tool: 'x402' });
    }
  }
  // the draws above end somewhere before `end`: move the whole ledger so its last entry is just before `end`, then chain
  const out = entries.slice(0, n);
  const off = out.length ? end - Date.parse(out.at(-1).at) : 0;
  const shift = (v) => new Date(Date.parse(v) + off).toISOString();
  let prev = GENESIS;
  return out.map((e) => {
    const { hash, ...rest } = e;
    const x = { ...rest, at: shift(e.at), prev };
    x.day = x.at.slice(0, 10);
    if (typeof x.expiresAt === 'string') x.expiresAt = shift(x.expiresAt);
    x.hash = hashOf(x);
    prev = x.hash;
    return x;
  });
}

export const textOf = (entries, eol = '\n') => (entries.length ? entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join(eol) + eol : '');
const rechain = (entries, from) => { for (let i = from; i < entries.length; i++) { entries[i] = { ...entries[i], seq: i + 1, prev: i ? entries[i - 1].hash : GENESIS }; delete entries[i].hash; entries[i].hash = hashOf(entries[i]); } return entries; };

/** Tampered copies of a ledger: { id, text, bad } (bad = the first entry that must fail). */
export function tampered(E, seed = 't') {
  const r = rng(seed);
  const at = () => 1 + Math.floor(r() * (E.length - 2));
  const lines = E.map((e) => JSON.stringify(e));
  const out = [];
  { const i = E.findIndex((e) => typeof e.valueUsd === 'number'); const c = E.map((e) => ({ ...e })); c[i].valueUsd += 100; out.push({ id: 'edited-amount', text: textOf(c), bad: i + 1 }); }
  { const i = at(); const c = E.map((e) => ({ ...e })); c[i].memo = 'rewritten'; c[i].hash = hashOf(c[i]); out.push({ id: 'edited-rehashed', text: textOf(c), bad: i + 2 }); }
  { const i = at(); out.push({ id: 'removed', text: textOf(lines.filter((_, j) => j !== i)), bad: i + 1 }); }
  { const i = at(); const c = [...lines]; [c[i], c[i + 1]] = [c[i + 1], c[i]]; out.push({ id: 'swapped', text: textOf(c), bad: i + 1 }); }
  { const i = at(); const c = [...lines]; c.splice(i, 0, lines[i]); out.push({ id: 'duplicated', text: textOf(c), bad: i + 2 }); }
  { const i = at(); const c = [...lines]; c[i] = JSON.stringify(E[i], null, 1).replace(/\n/g, ' '); out.push({ id: 'reformatted', text: textOf(c), bad: i + 1 }); }
  { const i = at(); const c = [...lines]; c[i] = c[i].replace(/^\{/, `{"seq":${E[i].seq},`); out.push({ id: 'duplicate-key', text: textOf(c), bad: i + 1 }); }
  { const i = E.findIndex((e) => typeof e.valueUsd === 'number'); const c = E.map((e) => ({ ...e })); c[i].valueUsd = -c[i].valueUsd; rechain(c, i); out.push({ id: 'negative-rechained', text: textOf(c), bad: i + 1 }); }
  { const i = at(); const c = [...lines]; c[i] = c[i].slice(0, Math.floor(c[i].length / 2)); out.push({ id: 'bad-json', text: textOf(c), bad: i + 1 }); }
  { const c = [...lines]; c[0] = c[0].replace('"seq":1', '"seq":2'); out.push({ id: 'wrong-seq', text: textOf(c), bad: 1 }); }
  out.push({ id: 'bom', text: `\ufeff${textOf(E)}`, bad: 1 });
  return out;
}
