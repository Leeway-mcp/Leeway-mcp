// HyperEVM (999), Elysium (99901) and Elysium testnet (99801): chain table, RPC override names, the execution opt-in,
// honest coverage notes, scan_token without GoPlus, swap refusal on Elysium, Leeway Guard's chain names and the policy
// templates that list every mainnet. Offline: globalThis.fetch is replaced by a stub that answers a few JSON-RPC reads
// and refuses everything else, so nothing leaves this machine. Nothing is signed or sent.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { generatePrivateKey } from 'viem/accounts';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(root, '..');
// state files in a scratch folder: nothing touches ~/.leeway-mcp
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-hyperevm-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(scratch, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(scratch, 'ledger.jsonl'),
  LEEWAY_APPROVALS: path.join(scratch, 'approvals.json'), LEEWAY_GRANTS: path.join(scratch, 'grants.json'), LEEWAY_SESSIONS: path.join(scratch, 'sessions.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(scratch, 'owner-key.json'), LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(scratch, 'none.json'),
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
});

/* ---------------- the network stub: nothing leaves this machine ---------------- */
const HOSTS = { 'rpc.hyperliquid.xyz': 999, 'rpc.elysium.kinetiq.xyz': 99901, 'testnet-rpc.elysium.kinetiq.xyz': 99801 };
const seen = [];
const word = (hex) => '0x' + String(hex).replace(/^0x/, '').padStart(64, '0');
const str = (s) => '0x' + word('20').slice(2) + word(Buffer.byteLength(s).toString(16)).slice(2) + Buffer.from(s).toString('hex').padEnd(64, '0');
const TOKEN = '0x' + '7a'.repeat(20);
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  seen.push(u.href);
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (HOSTS[u.host] && init.method === 'POST') {
    const { id, method, params = [] } = JSON.parse(init.body);
    const ok = (result) => json({ jsonrpc: '2.0', id, result });
    if (method === 'eth_chainId') return ok('0x' + HOSTS[u.host].toString(16));
    if (method === 'eth_getCode') return ok(params[0]?.toLowerCase() === TOKEN ? '0x6080604052' : '0x');
    if (method === 'eth_getStorageAt') return ok(word('0'));
    if (method === 'eth_call') return ok({ '0x06fdde03': str('Stub Token'), '0x95d89b41': str('STUB'), '0x313ce567': word('12'), '0x18160ddd': word((10n ** 21n).toString(16)) }[params[0]?.data] ?? '0x');
    return json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
  throw new TypeError(`fetch failed: blocked by the test (${u.host})`);
};

const data = await import('../src/data.js');
const { RPC_ENV, rpcOverrides } = await import('../src/rpcenv.js');
const { unsupported, swapQuote, resolveToken, NATIVE } = await import('../src/onchain.js');
const { SCAN_TESTNETS } = await import('../src/scan-core.js');
const { X402_NETWORKS, NETWORK_ALIASES } = await import('../src/x402-networks.js');
const wallet = await import('../src/wallet.js');
const guard = await import('../../extension/lib/chains.js');
const community = await import('../../community/x402-index/lib.mjs');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

/* ---------------- chain table ---------------- */
const WANT = {
  hyperevm: { id: 999, rpc: 'https://rpc.hyperliquid.xyz/evm', testnet: false, env: 'LEEWAY_RPC_HYPEREVM' },
  elysium: { id: 99901, rpc: 'https://rpc.elysium.kinetiq.xyz', testnet: false, env: 'LEEWAY_RPC_ELYSIUM' },
  'elysium-testnet': { id: 99801, rpc: 'https://testnet-rpc.elysium.kinetiq.xyz', testnet: true, env: 'LEEWAY_RPC_ELYSIUM_TESTNET' },
};
for (const [name, w] of Object.entries(WANT)) {
  const c = data.CHAINS[name];
  check(`${name}: chain id ${w.id}, gas in HYPE valued at CoinGecko "hyperliquid"`, c?.id === w.id && c.symbol === 'HYPE' && c.cg === 'hyperliquid');
  check(`${name}: the RPC its docs publish, ${w.testnet ? 'flagged testnet' : 'a mainnet'}`, c?.rpc === w.rpc && Boolean(c.testnet) === w.testnet && data.RPC_DEFAULTS[name] === w.rpc);
  check(`${name}: no explorer link (none verified)`, c && c.explorer === undefined);
  check(`${name}: in CHAIN_NAMES (the tools' chain enum) with override ${w.env}`, data.CHAIN_NAMES.includes(name) && RPC_ENV[name] === w.env);
  check(`${name}: Leeway Guard knows it with the same id, RPC, symbol and price id`, guard.CHAINS[name]?.id === c.id && guard.CHAINS[name].rpc === c.rpc && guard.CHAINS[name].symbol === 'HYPE' && guard.CHAINS[name].cg === c.cg && Boolean(guard.CHAINS[name].testnet) === w.testnet);
  check(`${name}: Guard names chain id ${w.id} from a number, a decimal string and a hex string`, guard.chainName(w.id) === name && guard.chainName(String(w.id)) === name && guard.chainName('0x' + w.id.toString(16)) === name);
  check(`${name}: a CAIP-2 alias eip155:${w.id}, the same in the x402 index builder`, NETWORK_ALIASES[name] === `eip155:${w.id}` && community.NETWORK_ALIASES[name] === `eip155:${w.id}`);
  check(`${name}: x402 is not paid there (no pinned asset, not an x402 network)`, !data.X402_USDC[name] && !X402_NETWORKS[`eip155:${w.id}`] && !X402_NETWORKS[name]);
}
check('the x402 index builder uses exactly the server\'s network table', JSON.stringify(community.NETWORK_ALIASES) === JSON.stringify(NETWORK_ALIASES));
check('scan knows elysium-testnet as a testnet, and the testnets agree with data.js', JSON.stringify([...SCAN_TESTNETS].sort()) === JSON.stringify(data.CHAIN_NAMES.filter((c) => data.CHAINS[c].testnet === true).sort()));
check('Guard still has no chain id twice', new Set(Object.values(guard.CHAINS).map((c) => c.id)).size === Object.keys(guard.CHAINS).length);
check('the server still has no chain id twice', new Set(Object.values(data.CHAINS).map((c) => c.id)).size === data.CHAIN_NAMES.length);

/* ---------------- RPC overrides ---------------- */
{
  const env = { LEEWAY_RPC_ELYSIUM: 'https://elysium-mainnet.g.alchemy.example/v2/KEY', LEEWAY_RPC_HYPEREVM: 'http://127.0.0.1:8545' };
  const r = rpcOverrides(data.CHAIN_NAMES, env);
  check('LEEWAY_RPC_ELYSIUM and LEEWAY_RPC_HYPEREVM are read as overrides of their chain', r.errors.length === 0 && r.overrides.elysium === env.LEEWAY_RPC_ELYSIUM && r.overrides.hyperevm === 'http://127.0.0.1:8545/', r.errors.join('; '));
  const bad = rpcOverrides(data.CHAIN_NAMES, { LEEWAY_RPC_ELYSIUM_TESTNET: 'ws://testnet-rpc.elysium.kinetiq.xyz' });
  check('an invalid LEEWAY_RPC_ELYSIUM_TESTNET is a configuration error naming the variable', bad.errors.length === 1 && /LEEWAY_RPC_ELYSIUM_TESTNET/.test(bad.errors[0]) && !bad.overrides['elysium-testnet']);
}

/* ---------------- execution stays off unless opted in ---------------- */
check('default execution chains are unchanged (base-sepolia) and name none of the three', JSON.stringify(wallet.execution.chains) === '["base-sepolia"]', wallet.execution.chains.join(','));
for (const name of Object.keys(WANT)) {
  let gate = '';
  try { wallet.assertCanExecute(name); } catch (e) { gate = e.message; }
  check(`assertCanExecute(${name}) refuses by default and names LEEWAY_EXECUTION_CHAINS`, new RegExp(`execution on ${name} is not enabled`).test(gate) && /LEEWAY_EXECUTION_CHAINS/.test(gate), gate.slice(0, 90));
}
process.env.LEEWAY_EXECUTION_CHAINS = 'hyperevm,elysium,elysium-testnet';
const optIn = await import('../src/wallet.js?opt-in');
check('LEEWAY_EXECUTION_CHAINS=hyperevm,elysium,elysium-testnet is the explicit opt-in', ['hyperevm', 'elysium', 'elysium-testnet'].every((c) => optIn.execution.chains.includes(c)));
delete process.env.LEEWAY_EXECUTION_CHAINS;

/* ---------------- honest coverage notes ---------------- */
for (const [chain, id] of [['hyperevm', 999], ['elysium', 99901]]) {
  check(`${chain}: GoPlus token security "not supported" with the chain id`, new RegExp(`^not supported on ${chain}: GoPlus token security does not cover chain ${id}`).test(unsupported(chain, 'goplus_tokens') || ''));
  check(`${chain}: GoPlus approval index "not supported"`, new RegExp(`^not supported on ${chain}: .*${id}`).test(unsupported(chain, 'goplus_approvals') || ''));
}
check('elysium: DefiLlama prices and KyberSwap "not supported", hyperevm covered by both', /DefiLlama/.test(unsupported('elysium', 'defillama_prices') || '') && /KyberSwap/.test(unsupported('elysium', 'kyberswap') || '') && unsupported('hyperevm', 'defillama_prices') === null && unsupported('hyperevm', 'kyberswap') === null);
check('chains GoPlus covers have no note', unsupported('base', 'goplus_tokens') === null && unsupported('robinhood', 'goplus_tokens') === null);

/* ---------------- tokens: nothing curated, every ERC-20 is unknown ---------------- */
const ctx = { CHAINS: data.CHAINS, rpc: data.rpc, getJSON: data.getJSON, tokenSecurity: data.tokenSecurity, addressSecurity: data.addressSecurity, evaluate: () => ({ decision: 'allow', reasons: [] }) };
for (const chain of Object.keys(WANT)) {
  let unk = '';
  try { await resolveToken(ctx, chain, 'USDC'); } catch (e) { unk = e.message; }
  check(`${chain}: USDC is not curated (a symbol other than HYPE needs an address)`, new RegExp(`unknown token "USDC" on ${chain}.*one of: HYPE$`).test(unk), unk);
}
check('HYPE resolves to the native coin on hyperevm', (await resolveToken(ctx, 'hyperevm', 'HYPE').catch(() => ({}))).address === NATIVE);

/* ---------------- swaps ---------------- */
{
  let msg = '';
  try { await swapQuote(ctx, { chain: 'elysium', sell: 'HYPE', buy: TOKEN, amount: '1' }); } catch (e) { msg = e.message; }
  check('swap_quote on elysium is refused and says why', /^swaps are not supported on "elysium": KyberSwap has no route API for Elysium$/.test(msg), msg);
  let base = '';
  try { await swapQuote(ctx, { chain: 'base-sepolia', sell: 'ETH', buy: TOKEN, amount: '1' }); } catch (e) { base = e.message; }
  check('a chain without a note keeps the old message', base === 'swaps are not supported on "base-sepolia"', base);
  const before = seen.length;
  try { await swapQuote(ctx, { chain: 'hyperevm', sell: 'HYPE', buy: TOKEN, amount: '1' }); } catch { /* the stub refuses KyberSwap */ }
  check('swap_quote on hyperevm asks KyberSwap with the slug "hyperevm"', seen.slice(before).some((u) => u.startsWith('https://aggregator-api.kyberswap.com/hyperevm/api/v1/')), seen.slice(before).join(' '));
}

/* ---------------- scan_token through the MCP server, without GoPlus ---------------- */
{
  const { createServer } = await import('../src/tools.js');
  const server = createServer();
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'leeway-hyperevm-test', version: '0.0.1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const tools = (await client.listTools()).tools;
  const chainEnum = tools.find((t) => t.name === 'get_balance')?.inputSchema?.properties?.chain?.enum ?? [];
  check('get_balance accepts hyperevm, elysium and elysium-testnet', ['hyperevm', 'elysium', 'elysium-testnet'].every((c) => chainEnum.includes(c)));
  for (const chain of ['hyperevm', 'elysium']) {
    const before = seen.length;
    const r = await client.callTool({ name: 'scan_token', arguments: { address: TOKEN, chain } });
    let out = {};
    try { out = JSON.parse(r.content?.[0]?.text ?? '{}'); } catch { /* checked below */ }
    const urls = seen.slice(before);
    check(`scan_token on ${chain}: the limited on-chain scan, never a score`, !r.isError && out.limited === true && out.risk_score === null && out.token?.symbol === 'STUB' && /^LIMITED/.test(out.verdict || ''), r.content?.[0]?.text?.slice(0, 160));
    check(`scan_token on ${chain}: says GoPlus does not cover the chain, and does not ask it`, /^not supported on .*GoPlus token security does not cover/.test(out.reason || '') && !urls.some((u) => u.includes('gopluslabs')) && urls.every((u) => new URL(u).host === new URL(data.CHAINS[chain].rpc).host), out.reason);
  }
  await client.close();
}

/* ---------------- policy files: what they refuse on other mainnets they refuse here ---------------- */
{
  const MAINNETS = data.CHAIN_NAMES.filter((c) => !data.CHAINS[c].testnet);
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.json$/.test(e.name) && e.name !== 'cases.json') files.push(p); } };
  walk(path.join(repo, 'examples', 'policies'));
  const lists = [];
  for (const f of files) {
    let doc; try { doc = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    for (const r of doc.rules ?? []) if (Array.isArray(r.when?.chain)) lists.push({ f: path.relative(repo, f), rule: r.name, chains: r.when.chain });
  }
  // a list that names every mainnet but Base (or every mainnet but Robinhood Chain) is a "refuse other chains" list
  const wide = lists.filter((l) => MAINNETS.filter((c) => !l.chains.includes(c)).every((c) => ['base', 'robinhood', 'hyperevm', 'elysium'].includes(c)) && l.chains.includes('gnosis'));
  check('the policy files list chains in 6 "every other mainnet" rules', wide.length === 6, wide.map((l) => `${l.f}#${l.rule}`).join(', '));
  for (const l of wide) check(`${l.f} (${l.rule}) names hyperevm and elysium`, l.chains.includes('hyperevm') && l.chains.includes('elysium'));
  for (const l of wide.filter((x) => x.chains.includes('polygon-amoy'))) check(`${l.f} (${l.rule}) names elysium-testnet next to the other testnets`, l.chains.includes('elysium-testnet'));
  const env = { ...process.env, LEEWAY_CONFIG: 'none' };
  const t = spawnSync(process.execPath, ['src/index.js', 'policy', 'test', path.join(repo, 'examples', 'policies', 'templates', 'testnet-only')], { cwd: root, encoding: 'utf8', env, timeout: 60000 });
  check('testnet-only template: every case passes (HyperEVM and Elysium refused, Elysium testnet allowed)', t.status === 0 && /all 11 policy cases passed/.test(t.stdout + t.stderr), (t.stdout + t.stderr).trim().split('\n').slice(-2).join(' | '));
}

/* ---------------- doctor: the HyperEVM simulation gap (offline: the chain stub blocks every real host) ---------------- */
{
  const dir = fs.mkdtempSync(path.join(scratch, 'doctor-'));
  const env = { ...process.env, LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION_CHAINS: 'hyperevm', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json') };
  const doctor = (extra) => { const r = spawnSync(process.execPath, ['--import', './test/fixtures/rpc-override-stub.mjs', 'src/index.js', 'doctor'], { cwd: root, encoding: 'utf8', env: { ...env, ...extra }, timeout: 90000 }); return `${r.stdout}\n${r.stderr}`; };
  const pub = doctor({});
  check('doctor with hyperevm enabled warns that the public RPC does not simulate', /! hyperevm\s+the public RPC does not support eth_simulateV1; every transaction will need a human, plain HYPE transfers too/.test(pub) && /LEEWAY_RPC_HYPEREVM can point at a node/.test(pub), pub.split('\n').find((l) => /hyperevm/.test(l) && /simulate/.test(l))?.trim());
  const ovr = doctor({ LEEWAY_RPC_HYPEREVM: 'https://999.fork.test/' });
  check('...and not when LEEWAY_RPC_HYPEREVM points elsewhere (the override is probed: chain id 999)', !/! hyperevm\s+the public RPC/.test(ovr) && /✓ rpc hyperevm\s+chainId 999/.test(ovr), ovr.split('\n').find((l) => /rpc hyperevm/.test(l))?.trim());
  check('...with an override, a notice that the node must answer eth_simulateV1 for transactions to be decided automatically', /✓ hyperevm\s+LEEWAY_RPC_HYPEREVM is set: transactions are decided automatically only if that node answers eth_simulateV1/.test(ovr));
}

/* ---------------- the Claude plugin skill lists every chain name ---------------- */
{
  const skill = fs.readFileSync(path.join(repo, 'claude-plugin', 'skills', 'policy-from-goal', 'SKILL.md'), 'utf8');
  const row = skill.split('\n').find((l) => l.startsWith('| `chain` |')) ?? '';
  check('policy-from-goal names hyperevm, elysium and elysium-testnet', ['hyperevm', 'elysium', 'elysium-testnet'].every((c) => row.includes(`\`${c}\``)));
}

// the stub answered or refused every request; the only hosts asked are the three RPCs, KyberSwap (swap_quote on hyperevm)
// and GoPlus once, for the risk scan of the token swap_quote would buy (no data there: token_risk fails, high risk)
const hosts = [...new Set(seen.map((u) => new URL(u).host))];
check('requests went only to the three RPCs, KyberSwap and the swap risk scan (all stubbed)', hosts.every((h) => HOSTS[h] || h === 'aggregator-api.kyberswap.com' || h === 'api.gopluslabs.io') && seen.filter((u) => u.includes('gopluslabs')).length === 1, hosts.join(', '));
fs.rmSync(scratch, { recursive: true, force: true });
console.log(`\n${failed ? `✕ ${failed} failed` : '✓ all hyperevm / elysium checks passed'} (${passed} passed)`);
process.exit(failed ? 1 : 0);
