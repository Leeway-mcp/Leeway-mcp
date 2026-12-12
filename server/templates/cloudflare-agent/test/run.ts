// `npm test`: the bridge in leeway-x402.ts against a fake Leeway (only Leeway pays: a parked, refused, unreachable,
// unreadable or off-terms answer sends nothing; withX402Client used directly sends nothing; an option above the cap is
// refused without asking Leeway), then the demo offline end to end against the real Leeway, with the owner approving
// from another process and hostile LEEWAY_* variables in the environment; then the testnet check.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LeewayPaymentError } from 'leeway-mcp/adapters/x402-mcp';
import { startPaidServer, PAY_TO } from '../paid-server.ts';
import { withLeeway } from '../leeway-x402.ts';
import { assertChain, TESTNETS } from '../leeway.ts';

const PROJECT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const check = (name: string, cond: unknown, extra = '') => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-cloudflare-agent-test-'));

/* ---------- 1. the bridge against a fake Leeway (no Leeway process, no key anywhere) ---------- */
const server = await startPaidServer();
const asked: any[] = [];
const fake = (answer: (args: any) => unknown) => ({ callTool: async (name: string, args: any) => { asked.push({ name, args }); const a = answer(args); if (a instanceof Error) throw a; return { content: [{ type: 'text', text: typeof a === 'string' ? a : JSON.stringify(a) }] }; } });
async function attempt(leeway: { callTool: Function }, o: { maxUsd?: number; tool?: string } = {}) {
  const mcp = new Client({ name: 'test', version: '1.0.0' });
  const paid = withLeeway(mcp, { leeway: leeway as any, serverUrl: server.url, network: 'base-sepolia', maxUsd: o.maxUsd ?? 1 });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)));
  try { return await paid.callTool(o.tool === 'deep_report' ? { name: 'deep_report', arguments: { topic: 'x402' } } : { name: 'get_weather', arguments: { city: 'Lisbon' } }); } catch (e) { return e; } finally { await mcp.close(); }
}
const sentBefore = () => server.paidRequests.length;
const cases: [string, (a: any) => unknown, string][] = [
  ['parked for the owner', () => ({ status: 'pending_approval', approval_id: 'ABCDEF0123456789', reason: 'above the micro-allowance' }), 'pending_approval'],
  ['blocked', () => ({ status: 'blocked', reason: 'denylisted host' }), 'blocked'],
  ['an unreadable answer', () => 'not json', 'refused'],
  ['Leeway unreachable', () => new Error('connect ECONNREFUSED'), 'failed'],
  ['a payment for another pay-to', (a) => ({ status: 'authorized', result: { x402Version: 2, accepted: { ...a.accepts[0], payTo: '0x3333333333333333333333333333333333333333' }, payload: { signature: '0x' } } }), 'refused'],
  ['a payment for a higher price', (a) => ({ status: 'authorized', result: { x402Version: 2, accepted: { ...a.accepts[0], amount: '999999' }, payload: { signature: '0x' } } }), 'refused'],
];
for (const [what, answer, status] of cases) {
  const n = sentBefore();
  const r: any = await attempt(fake(answer));
  check(`Leeway answers ${what}: LeewayPaymentError ${status}, nothing sent to the server`, r instanceof LeewayPaymentError && r.status === status && sentBefore() === n, r?.status ?? r?.message ?? JSON.stringify(r));
}
check('Leeway got the server\'s own options: x402_mcp_pay, server_url, tool, arguments, one exact Base Sepolia option to the server\'s pay-to', asked.length === cases.length && asked.every((a) => a.name === 'x402_mcp_pay' && a.args.server_url === server.url && a.args.tool === 'get_weather' && a.args.arguments.city === 'Lisbon' && a.args.accepts.length === 1 && a.args.accepts[0].network === 'eip155:84532' && a.args.accepts[0].payTo.toLowerCase() === PAY_TO && /^cf-/.test(a.args.idempotency_key)));
{
  asked.length = 0;
  const n = sentBefore();
  const r: any = await attempt(fake(() => ({ status: 'authorized' })), { maxUsd: 0.05, tool: 'deep_report' });
  check('an option above the client cap ($0.40 > $0.05) is refused without asking Leeway', r instanceof LeewayPaymentError && r.status === 'refused' && asked.length === 0 && sentBefore() === n, r?.message);
}
{
  // withX402Client used directly with auto-pay (null callback): its stand-in payload must never be sent
  const mcp = new Client({ name: 'test', version: '1.0.0' });
  withLeeway(mcp, { leeway: fake(() => ({})), serverUrl: server.url, network: 'base-sepolia' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)));
  const n = sentBefore();
  let err: any = null;
  try { await (mcp as any).callTool(null, { name: 'get_weather', arguments: { city: 'Lisbon' } }); } catch (e) { err = e; }
  await mcp.close();
  check('withX402Client called directly (auto-pay, no Leeway): throws, the stand-in payload is never sent', err instanceof LeewayPaymentError && sentBefore() === n && server.settlements.length === 0, err?.message);
}
await server.close();

/* ---------- 2. the demo, offline, with the owner approving from another process ---------- */
const state = path.join(scratch, 'state');
const hostile = { LEEWAY_MCP_URL: 'http://127.0.0.1:9/mcp', LEEWAY_HTTP_TOKEN: 'o'.repeat(32), LEEWAY_EXECUTION_CHAINS: 'base', LEEWAY_MICRO_ALLOWANCE_USD: '50', LEEWAY_PAID_MCP: 'off', LEEWAY_CONFIG: path.join(scratch, 'nope.env'), ALLOW_MAINNET: 'true', CHAIN: 'base' };
const [cmd, ...args] = [process.execPath, '--disable-warning=ExperimentalWarning', 'agent.ts', '--offline', '--no-prompt'];
const child = spawn(cmd, args, { cwd: PROJECT, env: { ...process.env, ...hostile, LEEWAY_DEMO_STATE: state }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let out = '', err = '', ownerOut = '', approved = false;
child.stdout.on('data', (d) => {
  out += d;
  const m = /node owner\.ts approve ([0-9A-F]{16}) --state "(.+)"/.exec(out);
  if (m && !approved) {
    approved = true;
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'owner.ts', 'approve', m[1], '--state', m[2]], { cwd: PROJECT, encoding: 'utf8', env: process.env, windowsHide: true });
    ownerOut = `${r.stdout}${r.stderr}`;
  }
});
child.stderr.on('data', (d) => { err += d; });
const code = await new Promise<number | null>((ok) => { const t = setTimeout(() => child.kill(), 300_000); child.on('exit', (c) => { clearTimeout(t); ok(c); }); });
check('agent.ts --offline exits 0', code === 0, `${out.slice(-1500)}\n${err.slice(-1500)}`);
check('get_weather: paid through Leeway under the micro-allowance, settled on paper', /get_weather \{"paid":true,"content":"\{\\"city\\":\\"Lisbon\\"/.test(out) && /"settlement":"0x[0-9a-f]{64}"/.test(out));
check('deep_report: parked for the owner, nothing signed', /parked for the owner \(approval [0-9A-F]{16}\)/.test(out));
check('the owner approved it from another process (owner.ts)', approved && /[0-9A-F]{16} approved/.test(ownerOut), ownerOut);
check('the retry with the same key and the approval was paid', /deep_report \{"paid":true,"content":"\{\\"topic\\":\\"x402\\"/.test(out));
check('ledger verify: OK', /ledger OK: \d+ entries, hash chain intact/.test(out));
check('the paid server settled exactly two payments: 0.01 and 0.4 USDC', /settled 2 payment\(s\) on paper: 0\.01 USDC, 0\.4 USDC/.test(out));
check('LEEWAY_* in the environment changed nothing (Base Sepolia, this project\'s Leeway, paid MCP on)', /testnet: base-sepolia/.test(out) && !/base,|chain base\b/.test(out));
let key = '';
try { key = JSON.parse(fs.readFileSync(path.join(state, '.leeway-mcp', 'agent-key.json'), 'utf8')).privateKey; } catch { /* checked */ }
const hex = key.replace(/^0x/, '').toLowerCase();
check('the throwaway key is in the state folder, never printed', /^[0-9a-f]{64}$/.test(hex) && !`${out}${err}${ownerOut}`.toLowerCase().includes(hex));
check('...and in no project file', ![...fs.readdirSync(PROJECT), ...fs.readdirSync(path.join(PROJECT, 'test')).map((f) => `test/${f}`)].some((f) => { try { return fs.statSync(path.join(PROJECT, f)).isFile() && fs.readFileSync(path.join(PROJECT, f), 'utf8').toLowerCase().includes(hex); } catch { return false; } }));

/* ---------- 3. testnet only ---------- */
check('TESTNETS: Base Sepolia, Sepolia, Polygon Amoy', JSON.stringify(TESTNETS) === '["base-sepolia","sepolia","polygon-amoy"]');
const refused = (c: unknown, a: unknown) => { try { assertChain(c, a); return false; } catch { return true; } };
check('a mainnet CHAIN is refused unless ALLOW_MAINNET is exactly true', refused('base', false) && refused('base', 'true') && refused('base', 1) && !refused('base', true) && !refused('base-sepolia', false) && refused('../x', true));

fs.rmSync(scratch, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall cloudflare-agent checks passed');
process.exit(failed ? 1 : 0);
