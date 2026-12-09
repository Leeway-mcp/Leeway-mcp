#!/usr/bin/env node
// Records the chain state an incident replay needs (src/replay/incidents/<id>.json "recorded"), for maintainers only:
// `leeway-mcp replay` itself never uses the network. Runs every case of the fixture through the real engine with a
// read-only JSON-RPC reader pinned to the fixture's recorded block (the block before the incident): each read the
// simulation makes that is not recorded yet (eth_simulateV1 of the action's calls, opening balances, eth_getCode,
// eth_call) is read once and added. Read-only: eth_simulateV1 / eth_call / eth_getBalance / eth_getCode only; nothing
// is signed or sent.
//
//   node scripts/replay-record.mjs <incident> [--rpc <url>]    (default: the fixture's recorded.rpc)
import fs from 'node:fs';
import { loadIncident, runCase } from '../src/replay.js';

const args = process.argv.slice(2);
const id = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--rpc');
if (!id) { console.error('usage: node scripts/replay-record.mjs <incident> [--rpc <url>]'); process.exit(2); }
const { file, fixture } = loadIncident(id);
const rpc = args.includes('--rpc') ? args[args.indexOf('--rpc') + 1] : fixture.recorded.rpc;
if (!/^https:\/\//.test(String(rpc))) { console.error('a https JSON-RPC url is required (--rpc or recorded.rpc)'); process.exit(2); }
for (const c of fixture.cases) {
  const r = runCase(file, c, { record: rpc });
  if (!r.ok) { console.error(`case ${c.id}: ${r.error}`); process.exit(1); }
  const f = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rec = f.recorded;
  const sims = [...(rec.sims ?? [])];
  for (const s of r.recorded.sims) if (!sims.some((x) => x.key === s.key)) sims.push(s);
  f.recorded = { ...rec, gas_price: rec.gas_price ?? r.recorded.gas_price, sims, balances: Object.fromEntries(Object.entries({ ...rec.balances, ...r.recorded.balances }).sort()), calls: Object.fromEntries(Object.entries({ ...rec.calls, ...r.recorded.calls }).sort()) };
  fs.writeFileSync(file, JSON.stringify(f, null, 2) + '\n');
  console.log(`case ${c.id}: ${r.policy.decision} (${r.simulation.verdict}); recorded ${sims.length} simulated call(s), ${Object.keys(f.recorded.balances).length} balance(s), ${Object.keys(f.recorded.calls).length} other read(s)`);
}
