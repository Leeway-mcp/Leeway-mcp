// HyperEVM on the 1.9.0 money path: the new chains add no spend path of their own, so a transaction on hyperevm goes
// through the same executor gate as every chain (limits, approvals, the stop switch), and adding the chain to
// LEEWAY_EXECUTION_CHAINS after the owner state was anchored is a loosening the owner state holds; without an owner key
// (the opt-out) the server does not start with execution on hyperevm or elysium (mainnets). Offline:
// test/fixtures/chain-stub.mjs answers RPC (LEEWAY_RPC_HYPEREVM points at a host it answers, chain id 999, and
// STUB_NO_SIMV1=1 like HyperEVM's public RPC) and refuses every broadcast; HYPE is priced at $25 by a local answer.
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-hyperevm-money-'));
const HYPE_RPC = 'https://hyperevm-rpc.publicnode.com';
const stateEnv = (dir) => ({
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_CONFIG: 'none',
  // HOME and the OS state folders too: nothing this suite runs may reach the real ~/.leeway-mcp
  HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'localappdata'),
});
const dirA = path.join(root, 'a');
fs.mkdirSync(path.join(dirA, 'home'), { recursive: true });
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
const STUB_LOG = path.join(root, 'stub.jsonl');
Object.assign(process.env, {
  ...stateEnv(dirA),
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_NEW_RECIPIENT: 'off',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dirA, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'hyperevm', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_RPC_HYPEREVM: HYPE_RPC, STUB_NO_SIMV1: '1', STUB_LOG,
});

await import('./fixtures/chain-stub.mjs');
// the stub's chain id for this host is 999, and HYPE is priced at $25 (CoinGecko "hyperliquid", DefiLlama coingecko:hyperliquid)
const stubFetch = globalThis.fetch;
const jsonRes = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  if (url.origin === HYPE_RPC && init.body) {
    const body = JSON.parse(init.body);
    const one = (b) => (b?.method === 'eth_chainId' ? { jsonrpc: '2.0', id: b.id, result: '0x3e7' } : null);
    if (!Array.isArray(body) && one(body)) return jsonRes(one(body));
    if (Array.isArray(body) && body.some(one)) {
      const rest = body.filter((b) => !one(b));
      const r = rest.length ? await (await stubFetch(input, { ...init, body: JSON.stringify(rest) })).json() : [];
      return jsonRes(body.map((b) => one(b) ?? r.find((x) => x.id === b.id)));
    }
  }
  if (url.host === 'api.coingecko.com' && url.pathname.includes('simple/price') && /hyperliquid/.test(url.search)) return jsonRes({ hyperliquid: { usd: 25 }, ethereum: { usd: 3000 } });
  if (url.host === 'coins.llama.fi' && /coingecko:hyperliquid/.test(decodeURIComponent(url.pathname))) return jsonRes({ coins: { 'coingecko:hyperliquid': { price: 25 } } });
  return stubFetch(input, init);
};

const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const { CHAINS } = await import('../src/data.js');
const { ctx } = await import('../src/tools.js'); // the server's own context: the same pricing, screening and evaluate
const { decide } = await import('../src/approvals.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const broadcasts = () => { try { return fs.readFileSync(STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'BROADCAST_ATTEMPT_REFUSED'); } catch { return []; } };
const EOA = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x4444444444444444444444444444444444444444';
const SPENDER = '0x3333333333333333333333333333333333333333';
const approveData = `0x095ea7b3${SPENDER.slice(2).padStart(64, '0')}${(10n ** 18n).toString(16).padStart(64, '0')}`;
const hype = (x) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;
const tx = (o) => X.executeTx(ctx, { chain: 'hyperevm', ...o }).catch((e) => ({ status: 'threw', reason: e.message }));

try {
  check('setup: hyperevm uses the stubbed override RPC, execution opted in', CHAINS.hyperevm.rpcOverride === `${HYPE_RPC}/` || CHAINS.hyperevm.rpc.startsWith(HYPE_RPC), JSON.stringify(CHAINS.hyperevm));

  /* ---------- limits: what the gate does on every chain ---------- */
  const big = await tx({ to: EOA, valueWei: hype(2) }); // $50: above the $25 per-transaction limit
  check('2 HYPE ($50, above the $25 per-transaction limit) to an EOA: not signed (owner approval or refused)', ['pending_approval', 'blocked'].includes(big.status) && broadcasts().length === 0, JSON.stringify(big).slice(0, 400));
  const huge = await tx({ to: EOA, valueWei: hype(30) }); // $750: above the $500 hard cap
  check('30 HYPE ($750, above the $500 hard cap): refused outright, no approval offered', huge.status === 'blocked' && !huge.approval_id && broadcasts().length === 0, JSON.stringify(huge).slice(0, 400));
  // HyperEVM's public RPC has no eth_simulateV1: nothing leaving is traced, the verdict is REVIEW, and the executor parks
  // every REVIEW for a human, a plain HYPE transfer within the micro-allowance included (fail closed)
  const small = await tx({ to: EOA, valueWei: hype(0.02) }); // $0.50
  check('0.02 HYPE ($0.50, within the micro-allowance) on the public RPC: parked for the owner (balances not measured), nothing signed', small.status === 'pending_approval' && small.simulation?.balances?.measured === false && small.reasons?.includes('simulation raised warnings') && broadcasts().length === 0, JSON.stringify(small).slice(0, 400));
  decide(small.approval_id, 'approve', 'cli');
  const signed = await tx({ to: EOA, valueWei: hype(0.02), approvalId: small.approval_id });
  const b1 = broadcasts();
  check('... approved by the owner: the retry with its approval_id is signed for chain 999 (the stub refuses the broadcast)', b1.length === 1 && b1[0].tx?.chainId === 999 && b1[0].tx?.value === String(hype(0.02)), JSON.stringify(signed).slice(0, 300) + JSON.stringify(b1));

  /* ---------- a contract call needs the owner too ---------- */
  const call = await tx({ to: TOKEN, data: approveData, valueWei: 0n });
  check('an approve() call on hyperevm without eth_simulateV1: parked for the owner (could not measure balances), nothing signed', call.status === 'pending_approval' && (call.reasons ?? []).some((r) => /could not measure account balances/.test(r)) && broadcasts().length === 1, JSON.stringify(call).slice(0, 400));

  /* ---------- the stop switch refuses a spend on hyperevm like on every chain, an owner approval included ---------- */
  const req = await tx({ to: EOA, valueWei: hype(0.03) });
  decide(req.approval_id, 'approve', 'cli');
  P.stopSpending({ by: 'cli', reason: 'hyperevm drill' });
  const stopped = await tx({ to: EOA, valueWei: hype(0.03), approvalId: req.approval_id });
  check('with a stop in force: an owner-approved 0.03 HYPE transfer is refused and nothing is signed', stopped.status === 'blocked' && /spending is stopped/.test(JSON.stringify(stopped)) && broadcasts().length === 1, JSON.stringify(stopped).slice(0, 400));
  P.resumeSpending({ signer: null });
  check('after resume (opt-out, unsigned): spendStop() is null again', P.spendStop() === null);
  const again = await tx({ to: EOA, valueWei: hype(0.03), approvalId: req.approval_id });
  check('... and the approved transfer is signed again (the stub refuses the broadcast)', broadcasts().length === 2 && broadcasts()[1].tx?.chainId === 999, JSON.stringify(again).slice(0, 300));
} catch (e) {
  check(`no exception (${e.message})`, false, e.stack);
}

/* ---------- the owner state: hyperevm added to LEEWAY_EXECUTION_CHAINS later is held ---------- */
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], cwd: SERVER, env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'hyperevm-moneypath', version: '1' });
  try {
    await client.connect(transport);
    const budget = JSON.parse((await client.callTool({ name: 'my_budget', arguments: {} })).content[0].text);
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, budget };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
}
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_')));
const stateOf = (name) => { const d = path.join(root, name); fs.mkdirSync(path.join(d, 'home'), { recursive: true }); return { dir: d, env: { ...base, ...stateEnv(d), LEEWAY_EXECUTION: 'on', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(d, 'none.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '' } }; };
{
  // 1.9.0 owner-first: without an owner key (the LEEWAY_UNKEYED_OWNER opt-out) execution may not sign on a mainnet;
  // hyperevm and elysium are mainnets, elysium-testnet is not
  const O = stateOf('optout');
  const m = await serve({ ...O.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_EXECUTION_CHAINS: 'hyperevm' });
  check('opt-out (no owner key) with execution on hyperevm: the server refuses to start (a mainnet needs an owner key)', !m.budget && /owner-key init/.test(m.err), m.err.slice(-300));
  const e = await serve({ ...stateOf('optout-ely').env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_EXECUTION_CHAINS: 'elysium' });
  check('... the same on elysium', !e.budget && /owner-key init/.test(e.err), e.err.slice(-300));
  const t = await serve({ ...stateOf('optout-elyt').env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_EXECUTION_CHAINS: 'elysium-testnet' });
  check('... while elysium-testnet (a testnet) starts like base-sepolia', Boolean(t.budget), t.err.slice(-300));
}
{
  // an owner key made before the first start (what `setup` does): the first start anchors execution on base-sepolia;
  // adding hyperevm afterwards is a loosening the owner state holds until the owner confirms it
  const K = stateOf('keyed');
  const { spawnSync } = await import('node:child_process');
  const mk = spawnSync(process.execPath, ['--input-type=module', '-e', `const O = await import(${JSON.stringify(new URL('../src/owner.js', import.meta.url).href)}); console.log(JSON.stringify(O.initOwnerKey('hyperevm owner passphrase 1')));`], { cwd: SERVER, env: K.env, encoding: 'utf8', timeout: 60000 });
  let pub = null; try { pub = JSON.parse(mk.stdout.trim().split('\n').at(-1)).publicKey; } catch { /* checked below */ }
  const env = { ...K.env, LEEWAY_OWNER_PUBKEY: pub ?? '' };
  const s1 = await serve({ ...env, LEEWAY_EXECUTION_CHAINS: 'base-sepolia' });
  check('owner key: the first start anchors execution on base-sepolia only', Boolean(pub) && Boolean(s1.budget) && !/HELD/.test(s1.err), `${mk.stderr}${s1.err}`.slice(-400));
  const s2 = await serve({ ...env, LEEWAY_EXECUTION_CHAINS: 'base-sepolia,hyperevm' });
  const held = (s2.err.match(/owner change C[0-9A-F]{16} HELD[^\n]*/) ?? [''])[0];
  check('adding hyperevm to LEEWAY_EXECUTION_CHAINS afterwards: the start HOLDS the change (a loosening the owner must confirm)', /hyperevm/.test(held), (s2.err.match(/WARNING[^\n]*/g) ?? [s2.err.slice(-400)]).join(' | ').slice(0, 600));
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
