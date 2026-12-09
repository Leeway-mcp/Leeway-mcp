#!/usr/bin/env node
// Makes a sample ledger for `policy replay` in CI from a real Leeway ledger (ledger.jsonl), without what a repository
// should not hold: memos, transaction hashes, approval and grant ids, rule hashes, everything but the fields replay reads
// (time, USD value, counterparty, the action context, the agent). The result is re-chained (seq, prev, hash) so that
// replay reads it as an intact ledger; that chain proves nothing about the original.
//
//   node actions/policy-check/src/anonymise.mjs <ledger.jsonl> <out.jsonl> [--since YYYY-MM-DD] [--no-agents]
//     [--no-counterparties]
//
// Counterparties stay by default: rules match on them (hosts, recipients). --no-counterparties replaces each with a
// stable pseudonym (cp-1.invalid, 0x...0001), which keeps per-counterparty budgets meaningful but no longer matches a
// rule that names a counterparty. Entries written before 0.9 carry no action: their type and chain come from the memo,
// as replay reads them, and the memo is dropped.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GENESIS = '0'.repeat(64);
const ACTION_KEYS = ['type', 'chain', 'assets', 'contract', 'method', 'slippageBps', 'protocol', 'parties', 'approvals', 'x402Index'];
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => crypto.createHash('sha256').update(canonical(rest)).digest('hex');

/** Spend bodies ({at, valueUsd, counterparty, action?, agentId?}) as a hash-chained ledger, one JSON line each. */
export function chainLedger(bodies) {
  let prev = GENESIS;
  return bodies.map((b, i) => {
    const e = { seq: i + 1, at: b.at, day: String(b.at).slice(0, 10), valueUsd: b.valueUsd, counterparty: b.counterparty ?? '', ...(b.action && { action: b.action }), ...(b.agentId != null && { agentId: b.agentId }), prev };
    e.hash = hashOf(e);
    prev = e.hash;
    return JSON.stringify(e);
  }).join('\n') + (bodies.length ? '\n' : '');
}

/** The spend entries of a ledger's text, reduced to what replay reads. */
export function anonymise(text, { since = null, agents = true, counterparties = true } = {}) {
  const out = [], pseudo = new Map();
  const alias = (x) => {
    if (!x || counterparties) return x;
    if (!pseudo.has(x)) { const n = pseudo.size + 1; pseudo.set(x, /^0x[0-9a-f]{40}$/i.test(x) ? `0x${n.toString(16).padStart(40, '0')}` : `cp-${n}.invalid`); }
    return pseudo.get(x);
  };
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e.valueUsd !== 'number' || !(e.valueUsd >= 0) || (e.kind && e.kind !== 'mandate_used')) continue;
    if (typeof e.at !== 'string' || !Number.isFinite(Date.parse(e.at))) continue;
    if (since != null && Date.parse(e.at) < since) continue;
    let action = null;
    if (e.action && typeof e.action === 'object') {
      action = {};
      for (const k of ACTION_KEYS) if (e.action[k] != null) action[k] = e.action[k];
      if (action.parties) action.parties = action.parties.map(alias);
    } else {
      const memo = String(e.memo ?? '');
      const type = /^x402 /.test(memo) ? 'x402' : /^swap /.test(memo) ? 'swap' : null;
      const chain = / on ([a-z0-9-]+)(?:[:\s]|$)/.exec(memo)?.[1] ?? null;
      if (type || chain) action = { ...(type && { type }), ...(chain && { chain }) };
    }
    out.push({ at: e.at, valueUsd: e.valueUsd, counterparty: alias(String(e.counterparty ?? '')), ...(action && Object.keys(action).length && { action }), ...(agents && e.agentId != null && { agentId: String(e.agentId) }) });
  }
  return chainLedger(out);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const files = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--since');
  if (files.length !== 2) { console.error('usage: node anonymise.mjs <ledger.jsonl> <out.jsonl> [--since YYYY-MM-DD] [--no-agents] [--no-counterparties]'); process.exit(2); }
  const si = args.indexOf('--since');
  const since = si >= 0 ? Date.parse(`${args[si + 1]}T00:00:00Z`) : null;
  if (si >= 0 && !Number.isFinite(since)) { console.error('--since must be YYYY-MM-DD'); process.exit(2); }
  if (fs.existsSync(files[1])) { console.error(`${files[1]} exists; refusing to overwrite it`); process.exit(1); }
  const text = anonymise(fs.readFileSync(files[0], 'utf8'), { since, agents: !args.includes('--no-agents'), counterparties: !args.includes('--no-counterparties') });
  fs.writeFileSync(files[1], text, { flag: 'wx' });
  console.log(`wrote ${files[1]}: ${text ? text.trim().split('\n').length : 0} spend(s)`);
}
