#!/usr/bin/env node
// The public-executor table's pin (server/src/public-executors.js, PUBLIC_EXECUTORS_SHA256). Not part of CI.
//
//   node scripts/public-executors-pin.mjs --digest   offline: the table's SHA-256 (payees.js publicExecutorsDigest) next
//                                                    to the pinned value, and the table's shape problems. Exit 1 if they
//                                                    differ. After an edit to the table, the printed digest is the new
//                                                    pin: put it in public-executors.js and in test/public-executors.js.
//   node scripts/public-executors-pin.mjs --verify   read-only network: eth_getCode for every deployment from the chain's
//                                                    public RPC (data.js CHAINS, circle.js ARC_CHAINS), its keccak256
//                                                    against the table. Nothing is signed or sent. Exit 1 on a mismatch
//                                                    or a read that failed.
//
// Reads the table as data, without payees.js (which refuses to load a table that does not match its pin), so it works on
// a table being edited.
import { createHash } from 'node:crypto';
import { keccak256 } from 'viem';
import { PUBLIC_EXECUTORS, PUBLIC_EXECUTORS_SHA256 } from '../src/public-executors.js';

const mode = process.argv[2];
if (mode !== '--digest' && mode !== '--verify') {
  console.error('usage: node scripts/public-executors-pin.mjs --digest | --verify');
  process.exit(2);
}

// the same lines as payees.js publicExecutorsDigest (test/public-executors.js checks both agree on the shipped table)
const lines = [];
for (const e of PUBLIC_EXECUTORS) for (const [address, chains] of Object.entries(e.deployments)) for (const [chain, hash] of Object.entries(chains)) lines.push([e.name, e.how, e.anyCall, address, chain, hash].join('\t'));
const digest = createHash('sha256').update(lines.sort().join('\n')).digest('hex');

if (mode === '--digest') {
  console.log(`deployments  ${lines.length}`);
  console.log(`digest       ${digest}`);
  console.log(`pinned       ${PUBLIC_EXECUTORS_SHA256}`);
  // the shape checks need payees.js, which loads only when the pin matches
  if (digest === PUBLIC_EXECUTORS_SHA256) {
    const { publicExecutorProblems } = await import('../src/payees.js');
    const problems = publicExecutorProblems(PUBLIC_EXECUTORS, PUBLIC_EXECUTORS_SHA256);
    for (const p of problems) console.log(`problem      ${p}`);
    console.log(problems.length ? 'the table has problems' : 'the pin matches and the table is sound');
    process.exit(problems.length ? 1 : 0);
  }
  console.log('the pin does not match: if the edit is intended, put the digest above in public-executors.js (PUBLIC_EXECUTORS_SHA256) and in test/public-executors.js (PIN)');
  process.exit(1);
}

const { CHAINS } = await import('../src/data.js');
const { ARC_CHAINS } = await import('../src/circle.js');
const rpcs = { ...CHAINS, ...ARC_CHAINS };
async function getCode(url, address) {
  for (let t = 0; t < 3; t++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [address, 'latest'] }), signal: AbortSignal.timeout(20000) });
      const j = await r.json();
      if (j.error) throw new Error(j.error.message ?? JSON.stringify(j.error));
      return j.result;
    } catch (e) { if (t === 2) throw e; await new Promise((ok) => setTimeout(ok, 1000 * (t + 1))); }
  }
}
const byChain = {};
for (const e of PUBLIC_EXECUTORS) for (const [address, chains] of Object.entries(e.deployments)) for (const [chain, hash] of Object.entries(chains)) (byChain[chain] ??= []).push({ name: e.name, address, hash });
let bad = 0, good = 0;
await Promise.all(Object.entries(byChain).map(async ([chain, list]) => {
  const url = rpcs[chain]?.rpc;
  for (const d of list) {
    let line;
    try {
      if (!url) throw new Error('no RPC for this chain');
      const code = await getCode(url, d.address);
      const live = code && code !== '0x' ? keccak256(code) : 'no code';
      if (live === d.hash) { good++; continue; }
      line = `MISMATCH ${chain} ${d.address} ${d.name}: the table has ${d.hash}, the chain has ${live}`;
    } catch (e) { line = `FAILED   ${chain} ${d.address} ${d.name}: ${String(e?.message ?? e).slice(0, 120)}`; }
    bad++;
    console.log(line);
  }
}));
console.log(`${good} of ${good + bad} deployments match the chain${bad ? `; ${bad} do not or could not be read` : ''}`);
process.exit(bad ? 1 : 0);
