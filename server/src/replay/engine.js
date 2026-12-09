// Incident replay engine: runs ONE case of ONE fixture through the real simulation and policy path, in a process of its
// own. replay.js starts it with a scratch environment: the case's configuration as LEEWAY_* variables (policy.js and
// contracts.js read them at import, as in the server), every state file in a fresh empty directory, no config file.
//
//   node engine.js <fixture.json> <case id>                    offline: the network is off for this process
//   node engine.js <fixture.json> <case id> --record <rpc url> recording only (scripts/replay-record.mjs): reads the
//                                                             recorded block's state over read-only JSON-RPC
//
// The path is the one send_transaction takes before anything is signed (execute.js executeTx): onchain.js simulateTx
// with the server's context (strict contract calls, account targets, known tokens) and policy.js evaluate(), at the
// incident's time. Prices come from the fixture (cited); reputation lookups answer "no flags" (labels an explorer added
// after the incident are not used). Prints one JSON line on stdout. Nothing is signed, recorded in a ledger or sent.
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';

const argv = process.argv.slice(2);
const [fixtureFile, caseId] = argv;
const recordUrl = argv.includes('--record') ? argv[argv.indexOf('--record') + 1] : null;
const print = (o) => process.stdout.write(JSON.stringify(o, (k, v) => (typeof v === 'bigint' ? v.toString() : v)) + '\n');
const fail = (error) => { print({ ok: false, error }); process.exit(1); };
if (!fixtureFile || !caseId) fail('usage: node engine.js <fixture.json> <case id> [--record <rpc url>]');

// Offline means offline: any socket, DNS lookup or fetch is an error, never a silent fallback to a live answer.
const realFetch = globalThis.fetch;
const offline = (what) => { throw new Error(`replay is offline: refused ${what}`); };
globalThis.fetch = async (url, init) => {
  if (recordUrl && String(url) === recordUrl && init?.method === 'POST') return realFetch(url, init);
  return offline(`a network call to ${String(url).slice(0, 80)}`);
};
if (!recordUrl) {
  net.Socket.prototype.connect = function () { offline('a socket connection'); };
  tls.connect = () => offline('a TLS connection');
  dns.lookup = (h, ...rest) => { const cb = rest.at(-1); if (typeof cb === 'function') cb(new Error(`replay is offline: refused a DNS lookup of ${h}`)); };
}

let fx;
try { fx = JSON.parse(fs.readFileSync(fixtureFile, 'utf8')); } catch (e) { fail(`fixture: ${e.message}`); }
const c = (fx.cases || []).find((x) => x.id === caseId);
if (!c) fail(`fixture ${fx.id}: no case "${caseId}"`);

const { configErrors } = await import('../config.js');
const { evaluate, policy } = await import('../policy.js');
const { simulateTx } = await import('../onchain.js');
const { contractCallCheck, accountTargets, knownTokenList, touchedOnlyTokenList, strictContractCalls } = await import('../contracts.js');
const { CHAINS } = await import('../data.js');
const { recordedChain, recordedPrices } = await import('./chain.js');
if (configErrors.length) fail(`case ${caseId}: invalid configuration: ${configErrors.join('; ')}`);

let live = null;
if (recordUrl) {
  live = async (method, params) => {
    const res = await realFetch(recordUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const j = await res.json();
    if (j.error) throw Object.assign(new Error(`RPC error: ${j.error.message}`), { code: j.error.code });
    return j.result;
  };
}
const chain = recordedChain(fx.recorded ?? {}, { chain: fx.chain, live });
const at = Date.parse(fx.transaction.timestamp);
const ctx = {
  CHAINS, rpc: chain.rpc, getJSON: recordedPrices(fx.prices),
  addressSecurity: async () => ({}), tokenSecurity: async () => ({}),
  evaluate: (args) => evaluate({ ...args, now: at }),
  contractCallCheck, accountTargets, knownTokens: knownTokenList, touchedOnlyTokens: touchedOnlyTokenList,
};
const a = fx.action;
let sim;
try {
  sim = await simulateTx(ctx, { chain: fx.chain, from: a.from, to: a.to, data: a.data || '0x', valueWei: BigInt(a.value_wei || '0') });
} catch (e) { fail(`simulation threw: ${e.message}`); }

const p = sim.policy || {};
print({
  ok: true,
  case: c.id,
  config: {
    per_tx_usd: policy.perTxLimitUsd, daily_usd: policy.dailyLimitUsd, hard_cap_usd: policy.hardCapUsd, micro_usd: policy.microAllowanceUsd,
    require_approval: policy.requireApproval, allowlist: policy.allowlist, denylist: policy.denylist, counterparty_limits: { ...policy.counterpartyLimits },
    strict_contract_calls: strictContractCalls, contract_allowlist: process.env.LEEWAY_CONTRACT_ALLOWLIST || '',
  },
  simulation: {
    status: sim.status, verdict: sim.verdict, method: sim.method, block: sim.block, value_out_usd: sim.value_out_usd,
    asset_changes: sim.asset_changes, warnings: sim.warnings, simulated_with: sim.simulated_with, ...(sim.error && { error: sim.error }),
  },
  policy: { decision: p.decision, reasons: p.reasons ?? [], counterparty: p.counterparty ?? null, ...(p.lookalike && { lookalike: p.lookalike }), ...(p.sanctioned && { sanctioned: p.sanctioned }) },
  ...(recordUrl && { recorded: chain.recorded() }),
});
