// Scenario (d) and server memory (g): end-to-end MCP tool calls over stdio, as an agent framework makes them. The real
// server (src/index.js) runs as a child process with test/fixtures/chain-stub.mjs preloaded: every RPC call, price and
// reputation lookup is answered in that process by the stub (no network), and the stub records and REFUSES every
// broadcast, so a send that policy allows ends as status "failed" after it was simulated, checked, signed and handed to
// the (stub) node. A throwaway key; nothing leaves the machine.
//   start            spawn + MCP initialize (process start, module load, config checks)
//   my_budget        a read-only tool that does no policy evaluation: the stdio + JSON-RPC + zod baseline
//   policy_check     evaluate() over MCP (no recipient: no reputation lookup)
//   send_allowed     send_transaction $3 (0.001 ETH at the stub's $3,000): simulate, policy allow, sign, broadcast to the stub
//   send_refused     send_transaction $3,000: simulated, refused by policy (hard cap $500), nothing signed
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey } from 'viem/accounts';
import { argsOf, emit, measure, once, rssOfPid, stats, writeLedger } from '../lib.mjs';

const a = argsOf();
const size = a.size ?? 0;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, '..', '..', 'test', 'fixtures', 'chain-stub.mjs')).href;
const dir = path.dirname(process.env.LEEWAY_LEDGER);
writeLedger(process.env.LEEWAY_LEDGER, { entries: size, seed: a.seed ?? 42 });
const env = { ...process.env, LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', STUB_LOG: path.join(dir, 'stub.jsonl') };

const client = new Client({ name: 'leeway-bench', version: '1.0.0' });
const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER], env, stderr: 'pipe' });
let stderr = '';
transport.stderr?.on('data', (d) => { stderr += d; });
const start = await once(() => client.connect(transport));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
  const t = r.content?.[0]?.text ?? '';
  if (r.isError) throw new Error(`${name}: ${t.slice(0, 300)}`);
  return JSON.parse(t);
};
const RECIP = '0x1234567890123456789012345678901234567890';
const out = { scenario: 'e2e_stdio', size, metrics: {} };
try {
  await new Promise((r) => setTimeout(r, a.idleWaitMs ?? 1000)); // let the server finish its start-up work before reading its idle RSS
  out.server_rss_idle_mb = await rssOfPid(transport.pid);
  const s = await call('send_transaction', { chain: 'base-sepolia', to: RECIP, value: '0.001' });
  const d = await call('send_transaction', { chain: 'base-sepolia', to: RECIP, value: '1' });
  // the stub refuses every broadcast: an allowed send ends "failed" at the broadcast step, never "blocked" before it
  if (s.status !== 'failed' || !/STUB REFUSED/.test(s.reason ?? '')) throw new Error(`allowed send did not reach the stub node: ${JSON.stringify(s).slice(0, 300)}`);
  if (d.status !== 'blocked' || !/hard cap/.test(JSON.stringify(d))) throw new Error(`refused send was not refused by policy: ${JSON.stringify(d).slice(0, 300)}`);
  const it = (n) => ({ warmup: a.warmup ?? 5, iters: n });
  out.metrics.start = { n: 1, median_ms: start.ms, p95_ms: start.ms, p99_ms: start.ms, ops_s: Number((1000 / start.ms).toFixed(2)) };
  // read-only calls measured on a settled ledger: 2.5 s after the last write (policy.js SETTLE_MS, and the radar pass
  // the write started is done); the sends below write the ledger themselves
  await new Promise((r) => setTimeout(r, a.settleMs ?? 2500));
  out.metrics.my_budget = stats(await measure(() => call('my_budget', {}), it(a.iters ?? 200)));
  out.metrics.policy_check = stats(await measure(() => call('policy_check', { value_usd: 3, merchant: 'api.merchant.example' }), it(a.iters ?? 200)));
  out.metrics.send_allowed = stats(await measure(() => call('send_transaction', { chain: 'base-sepolia', to: RECIP, value: '0.001' }), it(a.sendIters ?? 100)));
  out.metrics.send_refused = stats(await measure(() => call('send_transaction', { chain: 'base-sepolia', to: RECIP, value: '1' }), it(a.sendIters ?? 100)));
  out.server_rss_after_mb = await rssOfPid(transport.pid);
} catch (e) {
  throw new Error(`${e.message}\nserver stderr: ${stderr.slice(-1500)}`);
} finally {
  await client.close();
}
emit(out);
