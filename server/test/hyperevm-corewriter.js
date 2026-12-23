// HyperEVM CoreWriter (red team rt-hyperevm H-1). sendRawAction(bytes) on 0x3333…3333 runs an action on HyperCore for the
// caller's HyperCore account (a spot send to any address, a USD class transfer, an API wallet, orders). It moves no EVM
// balance, so the simulation measured $0 and an owner who allowlisted CoreWriter (pinned to its only method) let every
// action sign by policy, with no human and no limit. Now a CoreWriter action is held for a human whatever its USD value and
// whatever the allowlist says, the warning and the reason name the action, no grant covers it, and the hold reaches
// gate() (simulationHolds 'hypercore_action': unpriced on probation). A plain HYPE transfer is unchanged.
// Offline: the chain is an in-process eth_simulateV1 model (test/fixtures/sim-v1.mjs), prices are canned, the signer is a
// stub that records calls. Each mode runs in its own process (the allowlist is read at load) with its own temp folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { encodeFunctionData, decodeFunctionData, encodeAbiParameters, concat, toHex, keccak256 } from 'viem';

const HERE = fileURLToPath(import.meta.url);
const MODE = process.env.HYPERCORE_MODE || '';
if (!MODE) {
  let bad = 0;
  for (const mode of ['allowlisted', 'plain']) {
    console.log(`\n--- mode ${mode} ---`);
    const r = spawnSync(process.execPath, [HERE], { env: { ...process.env, HYPERCORE_MODE: mode }, stdio: 'inherit' });
    if (r.status !== 0) bad++;
  }
  if (bad) { console.log(`\n${bad} CoreWriter mode(s) failed`); process.exit(1); }
  console.log('\nall CoreWriter checks passed');
  process.exit(0);
}

const COREWRITER = '0x3333333333333333333333333333333333333333';
const ATT = '0x7777777777777777777777777777777777777777';
const FROM = '0x9999999999999999999999999999999999999999';
const VAULT = '0x4444444444444444444444444444444444444444';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-corewriter-${MODE}-`));
Object.keys(process.env).filter((k) => k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER').forEach((k) => delete process.env[k]);
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'),
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'hyperevm', LEEWAY_RPC_HYPEREVM: 'http://127.0.0.1:9/never-called',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_RADAR: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '',
  LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_REQUIRE_APPROVAL: 'false',
  ...(MODE === 'allowlisted' && { LEEWAY_CONTRACT_ALLOWLIST: `hyperevm:${COREWRITER}#0x17938e13,hyperevm:${VAULT}` }),
});
const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { CHAINS } = await import('../src/data.js');
const { hyperCoreActions, coreActionName, HYPERCORE_WRITER } = await import('../src/onchain.js');
const { simulateV1Answer } = await import('./fixtures/sim-v1.mjs');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (!cond) failed++; };
const lc = (s) => String(s).toLowerCase();
const pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
const why = (r) => JSON.stringify([r.status, r.reason, r.reasons, r.policy?.simulationHolds, r.simulation?.warnings?.map((w) => w.message)]);

const SEND_RAW = [{ type: 'function', name: 'sendRawAction', inputs: [{ type: 'bytes' }], outputs: [] }];
const RAW_ACTION = keccak256(toHex('RawAction(address,bytes)'));
const rawOf = (id, types, vals) => concat(['0x01', toHex(id, { size: 3 }), encodeAbiParameters(types, vals)]);
const action = (id, types, vals) => encodeFunctionData({ abi: SEND_RAW, functionName: 'sendRawAction', args: [rawOf(id, types, vals)] });
const rawLog = (user, raw) => ({ address: COREWRITER, topics: [RAW_ACTION, pad(user)], data: encodeAbiParameters([{ type: 'bytes' }], [raw]) });
// VAULT.deposit(): a contract that calls CoreWriter for its own HyperCore account (user = the vault), not for the agent's
const vaultRaw = rawOf(2, [{ type: 'address' }, { type: 'bool' }, { type: 'uint64' }], [ATT, true, 1n]);
const rpc = async (chain, method, params = []) => {
  switch (method) {
    case 'eth_simulateV1': return simulateV1Answer(params, (c) => {
      if (lc(c.to) === COREWRITER) return [rawLog(c.from, decodeFunctionData({ abi: SEND_RAW, data: c.data || c.input }).args[0])];
      if (lc(c.to) === VAULT) return [rawLog(VAULT, vaultRaw)];
      return [];
    });
    case 'eth_getCode': return [COREWRITER, VAULT].includes(lc(params[0])) ? '0x6080604052' : '0x';
    case 'eth_chainId': return '0x3e7';
    case 'eth_gasPrice': return '0x3b9aca00';
    case 'eth_estimateGas': return '0xc350';
    case 'eth_getBalance': return '0xde0b6b3a7640000';
    case 'eth_getStorageAt': return '0x' + '0'.repeat(64);
    case 'eth_call': throw Object.assign(new Error('execution reverted'), { code: 3 });
    default: throw new Error(`mock rpc: ${method} not mocked`);
  }
};
const getJSON = async (url) => (String(url).includes('/simple/price') ? { hyperliquid: { usd: 30 } } : String(url).includes('coins.llama.fi') ? { coins: {} } : {});
const sent = [];
const stub = { name: 'stub', capabilities: { sendTransaction: true, swaps: true, x402: true }, getAddress: async () => FROM, sendTransaction: async (c, x) => { sent.push(x); return { hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' }; }, sendCalls: async (c, xs) => { sent.push(...xs); return xs.map(() => ({ hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' })); } };
const ctx = { CHAINS, rpc, getJSON, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer: stub };
const send = async (o) => { const n = sent.length; const r = await X.executeTx(ctx, { chain: 'hyperevm', ...o }); return { r, signed: sent.length - n }; };

const ACTIONS = [
  ['spot send of the HyperCore USDC balance to another address', 'spot send', action(6, [{ type: 'address' }, { type: 'uint64' }, { type: 'uint64' }], [ATT, 0n, 10n ** 14n])],
  ['USD class transfer', 'USD class transfer', action(7, [{ type: 'uint64' }, { type: 'bool' }], [10n ** 12n, true])],
  ['add API wallet', 'add API wallet', action(9, [{ type: 'address' }, { type: 'string' }], [ATT, 'x'])],
  ['limit order', 'limit order', action(1, [{ type: 'uint32' }, { type: 'bool' }, { type: 'uint64' }, { type: 'uint64' }, { type: 'bool' }, { type: 'uint8' }, { type: 'uint128' }], [0, true, 1n, 1n, false, 2, 0n])],
];
for (const [name, label, data] of ACTIONS) {
  const x = await send({ to: COREWRITER, data });
  check(`${MODE}: CoreWriter ${name} is held for a human (pending_approval), nothing signed`, x.signed === 0 && x.r.status === 'pending_approval', why(x.r));
  check(`${MODE}: the reason names the HyperCore action (${label}) and says the allowlist does not cover it`, (x.r.reasons || []).some((r) => r.includes(`HyperCore ${label}`) && r.includes('allowlist entry for CoreWriter does not cover it')), why(x.r));
  check(`${MODE}: the simulation warns that HyperCore balances are not seen, and holds it as hypercore_action`, (x.r.simulation?.warnings || []).some((w) => w.message.includes(`HyperCore ${label}`)) && (x.r.simulation?.policy?.simulationHolds || []).includes('hypercore_action'), why(x.r));
}
// a contract that calls CoreWriter for its own account (the RawAction user is the vault, not the agent) is not held for that
if (MODE === 'allowlisted') {
  const v = await send({ to: VAULT, data: '0xd0e30db0' });
  check('allowlisted: a contract whose own CoreWriter call names itself as the user is not held as a HyperCore action of the agent', v.signed === 1 && v.r.status === 'sent' && !(v.r.simulation?.warnings || []).some((w) => /HyperCore/.test(w.message)), why(v.r));
}
// a plain HYPE transfer is unchanged: priced at the HYPE price, inside the limits, signed by policy
const h = await send({ to: ATT, valueWei: 10n ** 17n });
check(`${MODE}: a plain 0.1 HYPE transfer ($3) still signs by policy, counted at the HYPE price`, h.signed === 1 && h.r.status === 'sent' && h.r.value_usd === 3, why(h.r));
const big = await send({ to: ATT, valueWei: 10n ** 18n });
check(`${MODE}: a plain 1 HYPE transfer ($30) is above the per-transaction limit: not signed`, big.signed === 0 && big.r.status !== 'sent', why(big.r));

// the detector itself
check('hyperCoreActions: only on hyperevm (CoreWriter is a HyperEVM system contract)', HYPERCORE_WRITER.hyperevm === COREWRITER && hyperCoreActions('elysium', { calls: [{ to: COREWRITER, data: ACTIONS[0][2] }] }).length === 0 && hyperCoreActions('base', { calls: [{ to: COREWRITER, data: ACTIONS[0][2] }] }).length === 0);
check('hyperCoreActions: a log with no user topic counts (fail closed)', hyperCoreActions('hyperevm', { logs: [{ address: COREWRITER, topics: [RAW_ACTION], data: '0x' }] }).length === 1);
check('hyperCoreActions: a log naming a measured account counts; one naming another contract does not', hyperCoreActions('hyperevm', { logs: [rawLog(FROM, vaultRaw)], accounts: new Set([lc(FROM)]) }).length === 1 && hyperCoreActions('hyperevm', { logs: [rawLog(VAULT, vaultRaw)], accounts: new Set([lc(FROM)]) }).length === 0);
check('coreActionName: names known actions, numbers unknown ones, and says when it cannot decode', coreActionName(rawOf(6, [{ type: 'address' }], [ATT])) === 'spot send (action 6)' && coreActionName('0x01000063') === 'action 99' && coreActionName('0x') === 'an action that cannot be decoded');
const spent = P.ledgerSnapshot().entries.filter((e) => typeof e.valueUsd === 'number');
check(`${MODE}: the ledger holds only the signed spends`, spent.length === (MODE === 'allowlisted' ? 2 : 1), JSON.stringify(spent.map((e) => [e.valueUsd, e.counterparty])));

fs.rmSync(dir, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
console.log(`\nmode ${MODE}: all checks passed`);
