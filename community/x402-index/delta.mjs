#!/usr/bin/env node
// x402 Endpoint Facts: compares a newly built index with the published one before it is proposed (the workflow's pull
// request job). Prints a short summary for the pull request body and exits 1 when the change is large enough that a
// person should look first: a malformed new file, more than half of the endpoints gone, the number of flagged
// endpoints or of pay-to changes jumping, a method version change, or (method 2.2.0) any change of a merchant key: a
// new key on a domain is a new identity, and a domain takeover looks exactly like that.
//
// Usage: node community/x402-index/delta.mjs <published index.json> <new index.json>
import fs from 'node:fs';
import { isMain, SCHEMA } from './lib.mjs';

export const LIMITS = { removedShare: 0.5, newFlagged: 10, payToChanged: 10, merchantKeyChanged: 0 };

export function delta(oldDoc, newDoc, limits = LIMITS) {
  const problems = [];
  if (!newDoc || newDoc.schema !== SCHEMA || !Array.isArray(newDoc.endpoints)) return { problems: ['the new file is not an x402 index'], lines: [] };
  const oldEps = new Map((oldDoc?.endpoints ?? []).map((e) => [e.key, e]));
  const newEps = new Map(newDoc.endpoints.map((e) => [e.key, e]));
  const removed = [...oldEps.keys()].filter((k) => !newEps.has(k));
  const added = [...newEps.keys()].filter((k) => !oldEps.has(k));
  const flagged = (e) => Array.isArray(e?.flags) && e.flags.length > 0;
  const newlyFlagged = [...newEps.values()].filter((e) => flagged(e) && !flagged(oldEps.get(e.key)));
  const payTo = (e) => (e?.accepts ?? []).map((o) => String(o?.pay_to ?? '').toLowerCase()).sort().join(',');
  const payToChanged = [...newEps.values()].filter((e) => oldEps.has(e.key) && payTo(oldEps.get(e.key)) && payTo(e) && payTo(oldEps.get(e.key)) !== payTo(e));
  if (oldEps.size && removed.length / oldEps.size > limits.removedShare) problems.push(`${removed.length} of ${oldEps.size} endpoints removed`);
  if (newlyFlagged.length > limits.newFlagged) problems.push(`${newlyFlagged.length} endpoints newly flagged`);
  if (payToChanged.length > limits.payToChanged) problems.push(`${payToChanged.length} endpoints changed their pay-to`);
  // merchant statements: key changes (always a person's call), and endpoints whose statement facts changed status
  const oldM = oldDoc?.merchants && typeof oldDoc.merchants === 'object' ? oldDoc.merchants : {};
  const newM = newDoc.merchants && typeof newDoc.merchants === 'object' ? newDoc.merchants : {};
  const keyChanged = Object.keys(newM).filter((o) => oldM[o]?.key_fingerprint && newM[o]?.key_fingerprint && oldM[o].key_fingerprint !== newM[o].key_fingerprint).sort();
  const stmt = (e) => e?.statement?.status ?? 'none';
  const statementChanged = [...newEps.values()].filter((e) => oldEps.has(e.key) && stmt(oldEps.get(e.key)) !== stmt(e));
  const mismatched = [...newEps.values()].filter((e) => e.statement?.status === 'mismatch' && stmt(oldEps.get(e.key)) !== 'mismatch');
  if (keyChanged.length > limits.merchantKeyChanged) problems.push(`merchant key changed on ${keyChanged.length} origin(s): ${keyChanged.slice(0, 5).join(', ')}`);
  if (oldDoc?.method_version && oldDoc.method_version !== newDoc.method_version) problems.push(`method version ${oldDoc.method_version} -> ${newDoc.method_version}`);
  const lines = [
    `endpoints: ${oldEps.size} -> ${newEps.size} (+${added.length}, -${removed.length})`,
    `newly flagged: ${newlyFlagged.length}; pay-to changed: ${payToChanged.length}`,
    `merchant statements: ${Object.values(newM).filter((m) => m?.status === 'valid').length} valid of ${Object.keys(newM).length} origin(s) checked; statement status changed on ${statementChanged.length} endpoint(s), ${mismatched.length} newly mismatched; merchant key changed: ${keyChanged.length}`,
    `probed this run: ${newDoc.summary?.probed_this_run ?? '?'}, answered ${newDoc.summary?.reachable_this_run ?? '?'}, 402 ${newDoc.summary?.returned_402_this_run ?? '?'}`,
  ];
  return { problems, lines };
}

if (isMain(import.meta.url)) {
  const [a, b] = process.argv.slice(2);
  const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  const r = delta(read(a), read(b));
  for (const l of r.lines) console.log(l);
  for (const p of r.problems) console.log(`LARGE CHANGE: ${p}`);
  process.exit(r.problems.length ? 1 : 0);
}
