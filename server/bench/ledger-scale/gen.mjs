// Ledger generator for bench/ledger-scale: a valid hash-chained ledger.jsonl (the format server/src/policy.js appends)
// of N realistic entries spread over `days` UTC days ending now, and its head marker. Streams to disk in chunks, so a
// million entries need no more memory than a chunk. Deterministic for a seed. Offline: nothing but the file system.
//
// The mix is what months of a busy agent look like in a real ledger: mostly policy-allowed spends (x402 merchants and
// on-chain transfers, a few agents), one in ten refused (policy_denied), and every so often an owner approval
// (approval_requested -> approval_decided -> approval_used -> the spend carrying it), a grant or a budget session with
// spends charged to it. The last `todayShare` of entries land in the hour before `now` (today's budget is in use).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const GENESIS = '0'.repeat(64);
const DAY_MS = 86_400_000;
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
export const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex'); // eslint-disable-line no-unused-vars

/** mulberry32: the same seed gives the same ledger on every machine. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Writes `entries` entries to `logFile` (and `<base>.head.json` next to it). Returns { file, bytes, head: {seq, hash} }.
 */
export function writeLedger(logFile, { entries, seed = 1, days = 180, todayShare = 0.002, now = Date.now() } = {}) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const headFile = path.join(path.dirname(logFile), path.basename(logFile, path.extname(logFile)) + '.head.json');
  const rand = rng(seed);
  const parties = Array.from({ length: 200 }, (_, i) => (i % 2 ? `api${i}.merchant.example` : `0x${(i + 1).toString(16).padStart(40, '0')}`));
  const agents = [null, 'researcher', 'buyer', 'ops'];
  const start = now - days * DAY_MS, todayStart = Math.max(Math.floor(now / DAY_MS) * DAY_MS, now - 3_600_000);
  const nOld = Math.round(entries * (1 - todayShare));
  // times rise monotonically (a real ledger is written in time order): old entries evenly over the days, then today's
  const timeOf = (i) => (i < nOld ? start + Math.floor(((todayStart - 1 - start) * i) / Math.max(1, nOld)) : todayStart + Math.floor(((now - 1000 - todayStart) * (i - nOld)) / Math.max(1, entries - nOld)));
  const fd = fs.openSync(logFile, 'w');
  let prev = GENESIS, seq = 0, bytes = 0, last = null, chunk = [], chunkBytes = 0, approvals = 0, grants = 0, sessions = 0;
  let grant = null, session = null;
  const push = (body) => {
    const entry = { seq: ++seq, ...body, prev };
    entry.hash = hashOf(entry);
    prev = entry.hash; last = entry;
    const line = JSON.stringify(entry) + '\n';
    chunk.push(line); chunkBytes += line.length;
    if (chunkBytes > 4 << 20) { const s = chunk.join(''); fs.writeSync(fd, s); bytes += Buffer.byteLength(s); chunk = []; chunkBytes = 0; }
  };
  const spend = (at, extra = {}) => {
    const cp = parties[Math.floor(rand() * parties.length)], x402 = cp.startsWith('api'), agentId = agents[Math.floor(rand() * agents.length)];
    push({ at, day: at.slice(0, 10), valueUsd: Number((0.01 + rand() * (x402 ? 2 : 20)).toFixed(2)), counterparty: cp, memo: x402 ? `x402 GET https://${cp}/v1/data?q=${Math.floor(rand() * 1e6)}` : `tx 0x${createHash('sha256').update(String(seq)).digest('hex')} on base-sepolia`, approvedBy: 'policy', tool: x402 ? 'x402_pay' : 'send_transaction', chain: 'base-sepolia', asset: x402 ? 'USDC' : 'ETH', ...(agentId && { agentId }), ...extra });
  };
  while (seq < entries) {
    const at = new Date(timeOf(seq)).toISOString(), r = rand(), room = entries - seq;
    if (r < 0.1) push({ kind: 'policy_denied', at, usd: Number((rand() * 900).toFixed(2)), counterparty: parties[Math.floor(rand() * parties.length)], reasons: ['exceeds hard cap of $500'] });
    else if (r < 0.115 && room >= 4) {
      const id = (0x1000000000000000n + BigInt(++approvals)).toString(16).toUpperCase(), cp = parties[Math.floor(rand() * parties.length)], usd = Number((25 + rand() * 300).toFixed(2));
      push({ kind: 'approval_requested', at, approval: id, usd, counterparty: cp, reasons: ['above the per-transaction limit of $25'] });
      push({ kind: 'approval_decided', at, approval: id, decision: 'approve', by: 'telegram', paramsHash: createHash('sha256').update(id).digest('hex'), counterparty: cp });
      push({ kind: 'approval_used', at, approval: id });
      push({ at, day: at.slice(0, 10), valueUsd: usd, counterparty: cp, memo: `approved spend ${id}`, approvedBy: `approval:${id}`, approval: id, tool: 'send_transaction', chain: 'base-sepolia', asset: 'USDC' });
    } else if (r < 0.117) { grant = `g_${(++grants).toString(36)}`; push({ kind: 'grant_created', at, grant, counterparty: parties[1], usd: 50, hours: 24 }); }
    else if (r < 0.119) { session = `s_${(++sessions).toString(36)}`; push({ kind: 'session_started', at, session, bound: createHash('sha256').update(session).digest('hex') }); }
    else if (r < 0.15 && grant) spend(at, { grant });
    else if (r < 0.18 && session) spend(at, { session });
    else spend(at);
  }
  if (chunk.length) { const s = chunk.join(''); fs.writeSync(fd, s); bytes += Buffer.byteLength(s); }
  fs.closeSync(fd);
  fs.writeFileSync(headFile, JSON.stringify(last ? { seq: last.seq, hash: last.hash, at: last.at } : { seq: 0, hash: GENESIS, at: new Date(now).toISOString() }));
  const t = new Date(now - 60_000);
  fs.utimesSync(logFile, t, t); // an old ledger, not one written a moment ago (policy.js SETTLE_MS)
  return { file: logFile, bytes, head: last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: GENESIS } };
}
