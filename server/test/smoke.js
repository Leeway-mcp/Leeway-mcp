// Smoke test: spawns the server over stdio as a real MCP client would, then calls every tool.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import os from 'node:os';
import path from 'node:path';

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['src/index.js'],
  env: { ...process.env, LEEWAY_LEDGER: path.join(os.tmpdir(), 'leeway-test-ledger.json'), LEEWAY_GRANTS: path.join(os.tmpdir(), 'leeway-test-ledger-grants.json'), LEEWAY_SESSIONS: path.join(os.tmpdir(), 'leeway-test-ledger-sessions.json'), LEEWAY_ALLOWLIST: 'uniswap' },
});
const client = new Client({ name: 'leeway-smoke', version: '0.0.1' });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(`tools (${tools.length}):`, tools.map((t) => t.name).join(', '));

const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const calls = [
  ['get_price', { tokens: ['ETH', 'TAO', 'bitcoin'] }],
  ['trending_tokens', {}],
  ['get_gas', { chain: 'base' }],
  ['get_balance', { address: VITALIK, chain: 'ethereum' }],
  ['scan_token', { address: USDC_BASE, chain: 'base' }],
  ['check_address', { address: VITALIK }],
  ['swap_quote', { chain: 'base', sell: 'ETH', buy: 'USDC', amount: '0.05', sender: VITALIK, fund_sender: true }],
  ['swap_quote', { chain: 'ethereum', sell: 'USDC', buy: '0x6982508145454Ce325dDbE47a25d4ec3d2311933', amount: '30' }],
  // unlimited USDC approval to a plain wallet: the classic drainer pattern
  ['simulate_tx', { chain: 'base', from: VITALIK, to: USDC_BASE, data: '0x095ea7b30000000000000000000000002222222222222222222222222222222222222222ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' }],
  ['simulate_tx', { chain: 'ethereum', from: VITALIK, to: '0x2222222222222222222222222222222222222222', value: '0.01' }],
  // USDC transfer from an empty wallet: must report WILL_REVERT with the reason
  ['simulate_tx', { chain: 'base', from: '0x7d3a1b2c9e8f4a5b6c7d8e9f0a1b2c3d4e5f6a7b', to: USDC_BASE, data: '0xa9059cbb000000000000000000000000222222222222222222222222222222222222222200000000000000000000000000000000000000000000000000000000004c4b40' }],
  ['policy_check', { value_usd: 0.02, merchant: 'api.example.com' }],
  ['policy_check', { value_usd: 40, merchant: 'uniswap' }],
  ['policy_check', { value_usd: 900, merchant: 'unknown-dex' }],
  ['get_balance', { address: 'not-an-address' }],
  ['spending_report', {}],
];
let failed = 0;
for (const [name, args] of calls) {
  try {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? '';
    console.log(`\n▸ ${name} ${JSON.stringify(args)} ${r.isError ? '(isError)' : ''}\n${text.slice(0, process.env.FULL ? 4000 : 600)}`);
  } catch (e) {
    // invalid input is rejected by schema validation: expected for the bad-address case
    console.log(`\n▸ ${name} threw: ${e.message.slice(0, 200)}`);
    if (args.address !== 'not-an-address') failed++;
  }
}
await client.close();
console.log(failed ? `\n${failed} unexpected failure(s)` : '\nall calls completed');
process.exit(failed ? 1 : 0);
