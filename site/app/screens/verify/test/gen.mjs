// Ledgers for the parity tests: deterministic (seeded), chained the way server/src/policy.js chains its entries
// (canonical JSON with sorted keys, SHA-256 over every field but `hash`, prev = the previous hash, the first prev 64
// zeros), with the entry kinds and fields the server writes, and tampered copies of each (an edited value, a removed,
// swapped, inserted or duplicated line, a reformatted line, a duplicate key, a negative or non-finite amount, a cut
// tail against its head marker, CRLF and blank lines, a byte-order mark, broken JSON, an overlong line).
import { createHash } from 'node:crypto';

export const GENESIS = '0'.repeat(64);
export const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const sha = (s) => createHash('sha256').update(s).digest('hex');
export const hashOf = (e) => { const { hash, ...rest } = e; return sha(canonical(rest)); };

export function rng(seed) {
  let h = 2166136261;
  for (const c of String(seed)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => { h = Math.imul(h ^ (h >>> 15), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); h ^= h >>> 16; return (h >>> 0) / 4294967296; };
}

const HOSTS = ['api.data.example', 'weather.example.com', 'search.example.org', 'img.example.net', 'llm.example.io'];
const ADDRS = ['0x1111111111111111111111111111111111111111', '0x2222222222222222222222222222222222222222', '0x3333333333333333333333333333333333333333'];
const CHAINS = ['base', 'polygon', 'arbitrum', 'ethereum'];
const ASSETS = ['USDC', 'USDC', 'USDC', 'ETH', 'USDG'];
const AGENTS = ['', '', 'trader', 'research'];
const hex = (r, n) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join('');
const ID = (r) => hex(r, 16).toUpperCase();

/** A ledger of `n` entries (spends, approvals, sessions, denials, refusals, grants, anchors) starting at `start` (ms). */
export function makeLedger({ seed = 'l', n = 24, start = Date.UTC(2026, 10, 3, 8) } = {}) {
  const r = rng(seed);
  const entries = [];
  let t = start;
  const pickOf = (xs) => xs[Math.floor(r() * xs.length)];
  const add = (body) => {
    t += Math.floor(r() * 5 * 3600_000) + 60_000;
    const at = new Date(t).toISOString();
    const e = { seq: entries.length + 1, at, day: at.slice(0, 10), ...body, prev: entries.at(-1)?.hash ?? GENESIS };
    e.hash = hashOf(e);
    entries.push(e);
    return e;
  };
  const usd = () => Math.round((r() < 0.6 ? r() * 0.9 + 0.01 : r() * 40 + 1) * 100) / 100;
  const sessions = [];
  while (entries.length < n) {
    const k = r();
    const agentId = pickOf(AGENTS);
    const ag = agentId ? { agentId } : {};
    if (k < 0.34) {
      const chain = pickOf(CHAINS), asset = pickOf(ASSETS), v = usd(), x402 = r() < 0.5;
      const s = sessions.length && r() < 0.3 ? pickOf(sessions) : null;
      add({ valueUsd: v, counterparty: x402 ? (s ? s.merchants[0] : pickOf(HOSTS)) : pickOf(ADDRS), memo: x402 ? `x402 ${pickOf(HOSTS)}` : `tx 0x${hex(r, 64)} on ${chain}`, approvedBy: s ? `session:${s.id}` : 'policy', ...(s && { session: s.id }), chain, tool: x402 ? 'x402' : 'tx', asset, amount: String(v), ...ag });
    } else if (k < 0.52) {
      const id = ID(r), v = usd() + 25, cp = pickOf(r() < 0.5 ? HOSTS : ADDRS);
      add({ kind: 'approval_requested', approval: id, usd: v, counterparty: cp, reasons: ['above per-transaction limit of $25'], ...ag });
      if (entries.length >= n) break;
      const approve = r() < 0.75;
      add({ kind: 'approval_decided', approval: id, paramsHash: hex(r, 64), decision: approve ? 'approve' : 'deny', by: pickOf(['cli', 'telegram:42', 'decision-link']), ...(approve && r() < 0.5 && { proof: { via: pickOf(['owner', 'telegram']), sig: 'c2ln' } }) });
      if (approve && entries.length < n) {
        add({ kind: 'approval_used', approval: id, paramsHash: hex(r, 64), ...ag });
        if (entries.length < n) add({ valueUsd: v, counterparty: cp, memo: 'approved', approvedBy: `approval:${id}`, approval: id, chain: 'base', tool: 'tx', asset: 'USDC', amount: String(v), ...ag });
      }
    } else if (k < 0.62) {
      const id = `S${hex(r, 15).toUpperCase()}`;
      const s = { id, merchants: [pickOf(HOSTS)] };
      sessions.push(s);
      add({ kind: 'session_started', session: id, bound: hex(r, 64), merchants: s.merchants, maxUsdTotal: 10, maxUsdPerPayment: 2, maxPayments: 20, expiresAt: new Date(t + 86400_000).toISOString(), createdVia: 'telegram', ...ag });
    } else if (k < 0.68 && sessions.length) {
      add({ kind: 'session_ended', session: sessions.shift().id, reason: pickOf(['expired', 'revoked', 'spent']) });
    } else if (k < 0.78) {
      add({ kind: 'policy_denied', usd: usd(), counterparty: pickOf(ADDRS), reasons: [pickOf(['exceeds hard cap of $500', 'counterparty is flagged as malicious', 'sanctioned address (OFAC SDN, list dated 2026-12-02)'])], tool: 'tx', chain: 'base', ...ag });
    } else if (k < 0.84) {
      add({ kind: 'x402_unsupported', tool: 'x402', urlKey: hex(r, 16), usd: 0, counterparty: pickOf(HOSTS), reasons: ['scheme "deferred" is not paid by Leeway'] });
    } else if (k < 0.9) {
      add({ kind: 'grant_created', grant: `G${hex(r, 15).toUpperCase()}`, scope: pickOf(HOSTS), maxUsd: 5, by: 'telegram:42' });
    } else if (k < 0.94 && entries.length > 2) {
      const target = entries[Math.floor(r() * entries.length)];
      add({ kind: 'ledger_anchor', anchor: { seq: target.seq, head: target.hash }, mode: 'recorded', chain: 'base', chainId: 8453 });
    } else {
      add({ kind: 'reservation_opened', reservation: `R${hex(r, 15).toUpperCase()}`, usd: usd(), counterparty: pickOf(HOSTS), tool: 'x402' });
    }
  }
  return entries.slice(0, n);
}

export const textOf = (entries, eol = '\n') => entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join(eol) + eol;
export const headOf = (e) => JSON.stringify({ seq: e.seq, hash: e.hash, at: e.at });
const rechain = (entries, from) => { for (let i = from; i < entries.length; i++) { entries[i] = { ...entries[i], seq: i + 1, prev: i ? entries[i - 1].hash : GENESIS }; delete entries[i].hash; entries[i].hash = hashOf(entries[i]); } return entries; };

/**
 * The cases: each { id, ledger (text), head (text|null), want: 'ok'|'broken'|'rewound' }. Valid ledgers and tampered
 * copies; `want` is what the test expects, the parity test checks the bundle and server/src give the same answer.
 */
export function cases({ seeds = 6, n = 24 } = {}) {
  const out = [];
  for (let s = 0; s < seeds; s++) {
    const E = makeLedger({ seed: `ledger-${s}`, n: n + s * 3 });
    const last = E.at(-1);
    const r = rng(`tamper-${s}`);
    const at = () => 1 + Math.floor(r() * (E.length - 2));
    const lines = E.map((e) => JSON.stringify(e));
    out.push({ id: `s${s}-ok`, ledger: textOf(E), head: headOf(last), want: 'ok' });
    out.push({ id: `s${s}-ok-nohead`, ledger: textOf(E), head: null, want: 'nohead' });
    out.push({ id: `s${s}-crlf-blank`, ledger: lines.join('\r\n') + '\r\n\r\n', head: headOf(last), want: 'ok' });
    // edited value (hash kept): the content no longer matches its hash
    { const i = at(); const c = E.map((e) => ({ ...e })); const k = 'valueUsd' in c[i] ? 'valueUsd' : 'usd' in c[i] ? 'usd' : 'counterparty'; c[i][k] = typeof c[i][k] === 'number' ? c[i][k] + 1 : `${c[i][k]}x`; out.push({ id: `s${s}-edited`, ledger: textOf(c), head: headOf(last), want: 'broken', bad: i + 1 }); }
    // edited and re-hashed in place: its hash is right, the next entry's prev is not
    { const i = at(); const c = E.map((e) => ({ ...e })); c[i].memo = 'rewritten'; c[i].hash = hashOf(c[i]); out.push({ id: `s${s}-edited-rehashed`, ledger: textOf(c), head: headOf(last), want: 'broken', bad: i + 2 }); }
    // the whole tail rewritten consistently after an edit: the chain verifies, the head marker catches it
    { const i = at(); const c = E.map((e) => ({ ...e })); c[i].memo = 'rewritten'; rechain(c, i); out.push({ id: `s${s}-rewritten-tail`, ledger: textOf(c), head: headOf(last), want: 'rewound' }); }
    { const i = at(); const c = lines.filter((_, j) => j !== i); out.push({ id: `s${s}-removed`, ledger: textOf(c), head: headOf(last), want: 'broken', bad: i + 1 }); }
    { const i = at(); const c = [...lines]; [c[i], c[i + 1]] = [c[i + 1], c[i]]; out.push({ id: `s${s}-swapped`, ledger: textOf(c), head: headOf(last), want: 'broken', bad: i + 1 }); }
    { const i = at(); const c = [...lines]; c.splice(i, 0, lines[i]); out.push({ id: `s${s}-duplicated`, ledger: textOf(c), head: headOf(last), want: 'broken', bad: i + 2 }); }
    { const i = at(); const c = [...lines]; const fake = { ...E[i], valueUsd: 9, memo: 'inserted' }; c.splice(i + 1, 0, JSON.stringify(fake)); out.push({ id: `s${s}-inserted`, ledger: textOf(c), head: headOf(last), want: 'broken', bad: i + 2 }); }
    { const i = at(); const c = [...lines]; c[i] = JSON.stringify(E[i], null, 1).replace(/\n/g, ' '); out.push({ id: `s${s}-reformatted`, ledger: textOf(c), head: headOf(last), want: 'broken', bad: i + 1 }); }
    { const i = at(); const c = [...lines]; c[i] = c[i].replace(/^\{/, `{"seq":${E[i].seq},`); out.push({ id: `s${s}-duplicate-key`, ledger: textOf(c), head: headOf(last), want: 'broken', bad: i + 1 }); }
    { const i = E.findIndex((e) => typeof e.valueUsd === 'number'); if (i >= 0) { const c = E.map((e) => ({ ...e })); c[i].valueUsd = -c[i].valueUsd; rechain(c, i); out.push({ id: `s${s}-negative`, ledger: textOf(c), head: headOf(c.at(-1)), want: 'broken', bad: i + 1 }); } }
    { const i = at(); const c = [...lines]; c[i] = c[i].slice(0, Math.floor(c[i].length / 2)); out.push({ id: `s${s}-bad-json`, ledger: textOf(c), head: headOf(last), want: 'broken', bad: i + 1 }); }
    { const cut = Math.max(1, E.length - 1 - Math.floor(r() * 4)); out.push({ id: `s${s}-truncated`, ledger: textOf(lines.slice(0, cut)), head: headOf(last), want: 'rewound' }); }
    out.push({ id: `s${s}-truncated-nohead`, ledger: textOf(lines.slice(0, E.length - 2)), head: null, want: 'nohead' });
    { const c = [...lines]; c[0] = c[0].replace('"seq":1', '"seq":2'); out.push({ id: `s${s}-wrong-seq`, ledger: textOf(c), head: headOf(last), want: 'broken', bad: 1 }); }
    if (s === 0) {
      out.push({ id: 'bom', ledger: '\ufeff' + textOf(E), head: headOf(last), want: 'broken', bad: 1 });
      out.push({ id: 'empty', ledger: '', head: null, want: 'ok' });
      out.push({ id: 'one-entry', ledger: textOf(E.slice(0, 1)), head: headOf(E[0]), want: 'ok' });
      { const c = [...lines]; c.push(JSON.stringify({ seq: E.length + 1, at: last.at, memo: 'x'.repeat(70_000), prev: last.hash })); out.push({ id: 'overlong', ledger: textOf(c), head: headOf(last), want: 'broken', bad: E.length + 1 }); }
      { const c = E.map((e) => ({ ...e })); const i = c.findIndex((e) => typeof e.valueUsd === 'number'); c[i] = { ...c[i] }; const t = textOf(c).replace(`"valueUsd":${c[i].valueUsd}`, '"valueUsd":1e999'); out.push({ id: 'non-finite', ledger: t, head: headOf(last), want: 'broken', bad: i + 1 }); }
      out.push({ id: 'head-ahead-other', ledger: textOf(E), head: JSON.stringify({ seq: E.length, hash: 'f'.repeat(64), at: last.at }), want: 'rewound' });
      out.push({ id: 'head-behind', ledger: textOf(E), head: headOf(E[E.length - 3]), want: 'ok' });
    }
  }
  return out;
}
