// Allowance hygiene: list_allowances and revoke_allowance.
// Offline: calldata, unlimited detection, verdict rules, GoPlus parsing from a fixture.
// Live (Base Sepolia reads + simulation, throwaway key, nothing broadcast): revoke runs the
// send_transaction gate (execution chains, LEEWAY_EXECUTION=off, policy, approvals). When Base Sepolia is unreachable
// or rate-limited, those checks are skipped with the reason (test/fixtures/live-checks.mjs; LEEWAY_LIVE_TESTS=1 counts them).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey } from 'viem/accounts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { liveSection } from './fixtures/live-checks.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-allow-'));
const key = generatePrivateKey();
const ENV = {
  LEEWAY_AGENT_KEY: key, LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on', LEEWAY_ACCOUNT: 'eoa', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
};
Object.assign(process.env, ENV); // modules read their config at import time
const { revokeCalldata, isUnlimited, allowanceVerdict, parseGoPlusApprovals, revokeAllowance, UNLIMITED } = await import('../src/allowances.js');
const { ctx } = await import('../src/tools.js');
const { decide } = await import('../src/approvals.js');

const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const SPENDER = '0x3333333333333333333333333333333333333333';
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const attempt = (p) => p.then((v) => v, (e) => ({ error: e.message }));

/* ---------- offline ---------- */
check('approve(spender, 0) calldata', revokeCalldata(SPENDER) === '0x095ea7b3' + SPENDER.slice(2).padStart(64, '0') + '0'.repeat(64), revokeCalldata(SPENDER).slice(0, 18) + '…');
check('unlimited detection at 2^255', isUnlimited(UNLIMITED) && isUnlimited(2n ** 256n - 1n) && !isUnlimited(UNLIMITED - 1n) && !isUnlimited(null) && !isUnlimited(0n));

const V = (o) => allowanceVerdict(o).verdict;
check('verdict: unlimited to a wallet → REVOKE', V({ unlimited: true, isContract: false }) === 'REVOKE');
check('verdict: flagged spender → REVOKE (even limited)', V({ unlimited: false, isContract: true, verified: true, flags: ['phishing activities'] }) === 'REVOKE');
check('verdict: unverified contract → REVOKE', V({ unlimited: false, isContract: true, verified: false }) === 'REVOKE');
check('verdict: unlimited to a verified contract → REVIEW', V({ unlimited: true, isContract: true, verified: true }) === 'REVIEW');
check('verdict: limited approval to a wallet → REVIEW', V({ unlimited: false, isContract: false }) === 'REVIEW');
check('verdict: limited to a verified contract → OK', V({ unlimited: false, isContract: true, verified: true }) === 'OK');
check('verdict: unknown spender type, unlimited → REVIEW', V({ unlimited: true, isContract: null }) === 'REVIEW');

// trimmed real response of GET /api/v2/token_approval_security/1?addresses=<owner>
const FIXTURE = { code: 1, message: 'ok', result: [
  { token_address: '0x4D5F47FA6A74757f35C14fD3a6Ef8E3C9BC514E8', chain_id: '1', token_name: 'Aave Ethereum WETH', token_symbol: 'aEthWETH', decimals: 18, balance: '0.0001', is_open_source: 1, malicious_address: 0, malicious_behavior: [], approved_list: [
    { approved_contract: '0xd01607c3c5ecaba394d8be377a08590149325722', approved_amount: 'Unlimited', approved_time: 1759847171, address_info: { contract_name: 'WrappedTokenGatewayV3', tag: null, is_contract: 1, doubt_list: 0, malicious_behavior: [], trust_list: 0, is_open_source: 1 } },
    { approved_contract: '0x893411580e590d62ddbca8a703d61cc4a8c7b2b9', approved_amount: '13002.84334562762787022', approved_time: 1723784351, address_info: { contract_name: 'WrappedTokenGatewayV3', tag: null, is_contract: 1, doubt_list: 1, malicious_behavior: ['honeypot_related_address', 'fake_standard_interface'], trust_list: 0, is_open_source: 1 } },
  ] },
  { token_address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', chain_id: '1', token_name: 'USD Coin', token_symbol: 'USDC', decimals: 6, balance: '0', is_open_source: 1, malicious_address: 0, malicious_behavior: [], approved_list: [
    { approved_contract: '0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2', approved_amount: '25.5', approved_time: 1742550359, address_info: { contract_name: null, tag: null, is_contract: 0, doubt_list: 0, malicious_behavior: [], is_open_source: 0 } },
  ] },
] };
const rows = parseGoPlusApprovals(FIXTURE.result);
check('GoPlus fixture: one row per token/spender', rows.length === 3 && rows.every((r) => /^0x[0-9a-f]{40}$/.test(r.spender) && r.token.address === r.token.address.toLowerCase()));
check('GoPlus fixture: "Unlimited" and human amounts parsed', rows[0].unlimited && rows[0].raw === null && rows[1].raw === 13002843345627627870220n && rows[2].raw === 25500000n);
check('GoPlus fixture: spender info and flags', rows[0].is_contract && rows[0].verified && rows[1].flags.join() === 'honeypot related address,fake standard interface,doubt list' && rows[2].is_contract === false);
check('GoPlus fixture: no data / null result handled', parseGoPlusApprovals(null).length === 0 && parseGoPlusApprovals([]).length === 0);

/* ---------- revoke goes through the execution gate (Base Sepolia, nothing broadcast) ---------- */
const main = await attempt(revokeAllowance(ctx, { chain: 'ethereum', token: USDC_SEPOLIA, spender: SPENDER }));
check('revoke on a chain outside LEEWAY_EXECUTION_CHAINS is refused', /not enabled/.test(main.error || ''), (main.error || '').slice(0, 60));

const sepolia = liveSection(check, 'allowances');
await sepolia.probe('https://base-sepolia-rpc.publicnode.com', { rpc: true });
const none = await attempt(revokeAllowance(ctx, { chain: 'base-sepolia', token: USDC_SEPOLIA, spender: SPENDER }));
sepolia('zero allowance: nothing_to_revoke, nothing signed', none.status === 'nothing_to_revoke' && !none.hash && none.revoke?.previous_allowance === '0', none.error || none.note);

// pretend the agent granted an unlimited allowance, so the revoke reaches simulation + policy
const granted = { ...ctx, rpc: (chain, method, params) => (method === 'eth_call' && params[0]?.data?.startsWith('0xdd62ed3e') ? Promise.resolve('0x' + 'f'.repeat(64)) : ctx.rpc(chain, method, params)) };
const asking = { ...granted, evaluate: (a) => ({ ...ctx.evaluate(a), decision: 'needs_approval', reasons: ['owner requires approval for every signing action'] }) };
const pend = await attempt(revokeAllowance(asking, { chain: 'base-sepolia', token: USDC_SEPOLIA, spender: SPENDER }));
sepolia('revoke is simulated and parks as pending_approval when policy asks', pend.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(pend.approval_id) && pend.simulation?.status === 'success' && !pend.hash && /signing action/.test(pend.note || ''), pend.error || `id ${pend.approval_id} · ${pend.simulation?.method} · prev ${pend.revoke?.previous_allowance}`);
if (pend.approval_id) {
  decide(pend.approval_id, 'approve', 'test');
  const other = await attempt(revokeAllowance(asking, { chain: 'base-sepolia', token: USDC_SEPOLIA, spender: '0x4444444444444444444444444444444444444444', approvalId: pend.approval_id }));
  sepolia('approval is bound to the exact revoke (other spender refused)', other.status === 'blocked' && /different parameters/.test(other.reason || ''), other.error || other.reason);
}
const denying = { ...granted, evaluate: () => ({ decision: 'deny', reasons: ['token is on the denylist'], remainingTodayUsd: 0 }) };
const den = await attempt(revokeAllowance(denying, { chain: 'base-sepolia', token: USDC_SEPOLIA, spender: SPENDER }));
// the reason names the verdict and the policy reason (the deny is also recorded for spend radar)
sepolia('policy deny blocks the revoke before signing', den.status === 'blocked' && /^DO_NOT_SIGN: policy denied: token is on the denylist/.test(den.reason) && !den.hash, den.error || den.reason);

/* ---------- MCP surface ---------- */
const connect = async (extra = {}) => {
  const client = new Client({ name: 'leeway-allow-test', version: '0.0.1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: { ...process.env, ...extra } }));
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? '';
    try { return r.isError ? { error: text } : JSON.parse(text); } catch { return { error: text }; }
  };
  return { client, call };
};
const off = await connect({ LEEWAY_EXECUTION: 'off' });
const { tools } = await off.client.listTools();
const names = tools.map((t) => t.name);
check('list_allowances and revoke_allowance are registered', names.includes('list_allowances') && names.includes('revoke_allowance'));
check('revoke_allowance is annotated destructive, list_allowances read-only', tools.find((t) => t.name === 'revoke_allowance')?.annotations?.destructiveHint === true && tools.find((t) => t.name === 'list_allowances')?.annotations?.readOnlyHint === true);
const offRes = await off.call('revoke_allowance', { chain: 'base-sepolia', token: USDC_SEPOLIA, spender: SPENDER });
check('LEEWAY_EXECUTION=off refuses revoke_allowance', /turned off/.test(offRes.error || ''), (offRes.error || '').slice(7, 60));
const testnet = await off.call('list_allowances', { chain: 'base-sepolia', pairs: [{ token: USDC_SEPOLIA, spender: SPENDER }] });
check('list_allowances on a testnet: RPC pairs, no-data handled', testnet.summary?.active === 0 && testnet.sources?.rpc_pairs === 1 && /no data|unavailable/.test(testnet.sources?.goplus || '') && !testnet.warning, testnet.error || testnet.sources?.goplus);
await off.client.close();

// GoPlus live (network; may be slow or rate-limited): a public mainnet wallet with known approvals
const live = await connect();
const mainnet = await live.call('list_allowances', { chain: 'ethereum', owner: '0x176F3DAb24a159341c0509bB36B833E7fdd0a132' });
const valid = (r) => ['REVOKE', 'REVIEW', 'OK'].includes(r.verdict) && r.token?.symbol && r.allowance?.human && (typeof r.spender_risk?.flagged === 'boolean' || (r.spender_risk?.flagged === null && r.spender_risk.reputation === 'unavailable' && r.verdict !== 'OK')); // unknown reputation is null, never OK
if (mainnet.warning) console.log(`– list_allowances on Ethereum via GoPlus skipped (network)  · ${mainnet.sources.goplus}; handled as a warning`);
else check('list_allowances on Ethereum via GoPlus + live reads (network)', mainnet.summary && mainnet.allowances.every(valid) && /^ok/.test(mainnet.sources.goplus), mainnet.error || `${mainnet.sources.goplus} · ${mainnet.summary.active} active: ${mainnet.summary.revoke} revoke / ${mainnet.summary.review} review / ${mainnet.summary.ok} ok`);
await live.client.close();
sepolia.summary();

console.log(failed ? `\n${failed} check(s) failed` : '\nall allowance checks passed');
process.exit(failed ? 1 : 0);
