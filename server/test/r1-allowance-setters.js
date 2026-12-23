// Break Leeway Round 1, report 03: an allowance setter that is not called approve (setAllowance(address,uint256),
// 0x310ec4a7, and the like) on a contract on LEEWAY_CONTRACT_ALLOWLIST. The selector table did not know it, so a contract
// that changes the allowance without an Approval event was signed without a human. Offline, mocks only.
import { simulateV1Answer } from './fixtures/sim-v1.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData, parseAbi, toEventSelector } from 'viem';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-r1-03-'));
const key = generatePrivateKey();
const agent = privateKeyToAccount(key).address.toLowerCase();
const PLAIN = '0x9a1a9a1a9a1a9a1a9a1a9a1a9a1a9a1a9a1a9a1a';
const ATTACKER = '0x4444444444444444444444444444444444444444';
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: key,
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '2', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
  LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_ALLOWLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_DENYLIST: '',
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_SANCTIONS: 'off', LEEWAY_MALICIOUS_LIST: 'off',
  LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${PLAIN}`,
});
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const O = await import('../src/onchain.js');
const C = await import('../src/contracts.js');
const P = await import('../src/policy.js');
const { CHAINS } = await import('../src/data.js');
const abi = parseAbi(['function setAllowance(address,uint256)', 'function approve(address,uint256)']);
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const setA = encodeFunctionData({ abi, functionName: 'setAllowance', args: [ATTACKER, 10n ** 30n] });
const appr = encodeFunctionData({ abi, functionName: 'approve', args: [ATTACKER, 2n ** 256n - 1n] });
check('selector is 0x310ec4a7', setA.slice(0, 10) === '0x310ec4a7');

const rpc = async (chain, method, params) => {
  if (method === 'eth_simulateV1') return simulateV1Answer(params, () => emit());
  if (method === 'eth_getCode') return '0x6080604052';
  if (method === 'eth_gasPrice') return '0x3b9aca00';
  if (method === 'eth_estimateGas') return '0xc350';
  if (method === 'eth_getStorageAt') return '0x' + pad(0);
  if (method === 'eth_call') return params[0].data === '0x313ce567' ? '0x' + pad(6) : '0x' + pad(0);
  throw new Error(`unexpected ${method}`);
};
let emit = () => [];
const sctx = {
  CHAINS, rpc,
  getJSON: async (url) => (url.includes('llama') ? { coins: { 'coingecko:ethereum': { price: 3000 } } } : url.includes('/simple/price') ? { ethereum: { usd: 3000 } } : {}),
  tokenSecurity: async () => null, addressSecurity: async () => ({ phishing_activities: '0' }), evaluate: P.evaluate,
};
const simulate = (data, logs) => { emit = () => logs; return O.simulateTx(sctx, { chain: 'base-sepolia', from: agent, to: PLAIN, data }); };

// Layer 1: the selector table
check('layer 1: approvalCalls(approve) sees a grant', O.approvalCalls(appr).some((g) => g.grant));
const g = O.approvalCalls(setA);
check('layer 1: approvalCalls(setAllowance(address,uint256)) is a grant', g.length === 1 && g[0].grant === true && /setAllowance/.test(g[0].label), JSON.stringify(g, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
const zero = encodeFunctionData({ abi, functionName: 'setAllowance', args: [ATTACKER, 0n] });
check('layer 1: setAllowance(spender, 0) grants nothing (a revoke)', O.approvalCalls(zero).length === 1 && O.approvalCalls(zero)[0].grant === false);
const more = parseAbi(['function safeApprove(address,uint256)', 'function setApproval(address,uint256)', 'function setApproval(address,bool)', 'function approveAndCall(address,uint256)', 'function setAllowance(address,address,uint256)']);
for (const [fn, args] of [['safeApprove', [ATTACKER, 5n]], ['setApproval', [ATTACKER, 5n]], ['setApproval', [ATTACKER, true]], ['approveAndCall', [ATTACKER, 5n]], ['setAllowance', [agent, ATTACKER, 5n]]]) {
  const data = encodeFunctionData({ abi: more, functionName: fn, args });
  check(`layer 1: ${fn}(${args.map((a) => (typeof a === 'boolean' ? 'bool' : typeof a === 'bigint' ? 'uint256' : 'address')).join(',')}) is a grant too`, O.approvalCalls(data).some((x) => x.grant));
}

// Layer 2: the simulation's Approval event
const T_APPROVAL = toEventSelector('Approval(address,address,uint256)');
const approvalLog = { address: PLAIN, topics: [T_APPROVAL, '0x' + pad(agent), '0x' + pad(ATTACKER)], data: '0x' + (10n ** 30n).toString(16).padStart(64, '0') };
const sEv = await simulate(setA, [approvalLog]);
check('layer 2: a contract that emits Approval for setAllowance is caught by the simulation (not allow)', sEv.policy.decision !== 'allow', `${sEv.policy.decision} · ${sEv.policy.reasons.join('; ').slice(0, 200)}`);
const sNo = await simulate(setA, []);
check('setAllowance on an allowlisted contract that emits NO Approval event is no longer signed without a human', sNo.policy.decision !== 'allow', `${sNo.policy.decision} · ${sNo.policy.reasons.join('; ').slice(0, 200)}`);
const sApprove = await simulate(appr, []);
check('control: approve on the same contract with no event is held the same way', sApprove.policy.decision !== 'allow', sApprove.policy.decision);

console.log(failed ? `\n${failed} check(s) failed` : '\nall allowance-setter checks pass');
fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
