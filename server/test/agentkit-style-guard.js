// examples/agentkit-style-guard: an AgentKit-style viem wallet provider whose RPC URL is the Leeway Firewall
// (docs/GUARD_COINBASE_AGENTKIT.md). Offline: the example starts a fake Base Sepolia node and the real firewall with the
// offline chain stub preloaded (test/fixtures/chain-stub.mjs); nothing leaves this machine.
// Also covers what these stacks send besides the demo's happy path: the agent token (header and path), viem's
// wallet_sendTransaction retry of a JSON-RPC account (1.14: it no longer hides the real eth_sendTransaction error),
// and that the provider's reads, fees and receipts go through the firewall too.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { passThrough } from '../src/firewall.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE = path.join(HERE, '..', '..', 'examples', 'agentkit-style-guard', 'run.mjs');
const require = createRequire(import.meta.url);
const { createWalletClient, http, parseEther } = require('viem');
const { baseSepolia } = require('viem/chains');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

// unit: wallet_sendTransaction is refused as "method not found", never forwarded; other wallet_* stay -32042
{
  const p = passThrough('wallet_sendTransaction');
  check('wallet_sendTransaction is not passed through', p.ok === false);
  check('wallet_sendTransaction is answered as method not found (-32601), so viem reports the eth_sendTransaction error', p.code === -32601, String(p.code));
  check('other wallet_* methods keep the default refusal code', passThrough('wallet_switchEthereumChain').ok === false && passThrough('wallet_switchEthereumChain').code === undefined);
}

const { runDemo } = await import(pathToFileURL(EXAMPLE).href);
const pre = {};
let ledger = [];
const r = await runDemo({
  quiet: true,
  onReady: async ({ firewall, agentToken, chain }) => {
    const body = (method, params = []) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const post = (url, b, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: b });
    pre.noToken = (await post(firewall, body('eth_chainId'))).status;
    pre.wrongToken = (await post(firewall, body('eth_chainId'), { authorization: `Bearer ${'0'.repeat(64)}` })).status;
    pre.header = await (await post(firewall, body('eth_chainId'), { authorization: `Bearer ${agentToken}` })).json();
    pre.path = await (await post(`${firewall}/${agentToken}`, body('eth_chainId'))).json();
    // a JSON-RPC account (the upstream would hold the key): the mock node has no eth_sendTransaction, so viem retries as
    // wallet_sendTransaction; the client must see the node's own answer, and nothing may be forwarded as wallet_*
    const before = chain.methods.length;
    const jsonRpc = createWalletClient({ account: { address: '0x000000000000000000000000000000000000dEaD', type: 'json-rpc' }, chain: baseSepolia, transport: http(firewall, { retryCount: 0, fetchOptions: { headers: { authorization: `Bearer ${agentToken}` } } }) });
    try { await jsonRpc.sendTransaction({ to: '0x1234567890123456789012345678901234567890', value: parseEther('0.0001') }); pre.jsonRpc = 'sent'; } catch (e) { pre.jsonRpc = e.details ?? e.message; }
    pre.jsonRpcUpstream = chain.methods.slice(before);
  },
  beforeCleanup: ({ dir }) => {
    try { ledger = fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { ledger = []; }
  },
});

check('the firewall runs in multi-agent mode', /auth agent tokens required/.test(r.firewall), r.firewall.slice(0, 120));
check('no agent token: 401', pre.noToken === 401, String(pre.noToken));
check('a wrong agent token: 401', pre.wrongToken === 401, String(pre.wrongToken));
check('the agent token as a Bearer header works', pre.header?.result === '0x14a34');
check('the agent token in the URL path works (AgentKit rpcUrl takes a URL only)', pre.path?.result === '0x14a34');
check('JSON-RPC account: the upstream\'s own eth_sendTransaction answer reaches the client, not a wallet_sendTransaction refusal', /mock chain: eth_sendTransaction is not implemented/.test(String(pre.jsonRpc)), String(pre.jsonRpc).slice(0, 160));
check('JSON-RPC account: the evaluated eth_sendTransaction was forwarded, wallet_sendTransaction never was', pre.jsonRpcUpstream.includes('eth_sendTransaction') && !pre.jsonRpcUpstream.some((m) => m.startsWith('wallet_')), pre.jsonRpcUpstream.join(','));

const by = (prefix) => r.steps.find((x) => x.step.startsWith(prefix));
check('1. a capped transfer passes and reaches the chain', by('1.')?.outcome === 'sent' && by('1.')?.reached_chain === true);
check('1b. a sign-only hosted signer (toAccount) is checked and passes', by('1b.')?.outcome === 'sent' && by('1b.')?.reached_chain === true);
check('2. an over-limit transfer is held (-32040) with an approval id, nothing reaches the chain', by('2.')?.outcome === 'held' && by('2.')?.code === -32040 && /^[0-9A-F]{16}$/.test(by('2.')?.approval_id ?? '') && by('2.')?.reached_chain === false, by('2.')?.reason);
check('2. the hold names the per-transaction limit', /above per-transaction limit of \$5/.test(by('2.')?.reason ?? ''));
check('2b. once the owner approved, the same transfer goes through', by('2b.')?.outcome === 'sent' && by('2b.')?.reached_chain === true);
check('3. approve() to an unlisted spender is refused (-32041), nothing reaches the chain', by('3.')?.outcome === 'refused' && by('3.')?.code === -32041 && by('3.')?.reached_chain === false);
check('3. the refusal names the policy rule', /approve-known-spenders-only/.test(by('3.')?.reason ?? ''));
check('3b. approve() to the listed router is not refused, but held for the owner', by('3b.')?.outcome === 'held' && /allowance/.test(by('3b.')?.reason ?? ''));
check('4. after `leeway-mcp stop` even a $1 transfer is refused', by('4.')?.outcome === 'refused' && /spending is stopped/.test(by('4.')?.reason ?? '') && by('4.')?.reached_chain === false);
check('the chain received exactly the three allowed transactions', r.chain_received.length === 3, String(r.chain_received.length));
check('the seven steps all ran', r.steps.length === 7, String(r.steps.length));

const fwSpends = ledger.filter((e) => /^firewall eth_sendRawTransaction /.test(e.memo ?? ''));
check('the ledger records each forwarded transaction with the agent', fwSpends.length === 3 && fwSpends.every((e) => e.agentId === 'trader' && /\(client trader\)$/.test(e.memo)), `${fwSpends.length} entries`);
check('the ledger records the refusals', ledger.some((e) => /approve-known-spenders-only/.test(JSON.stringify(e))) && ledger.some((e) => /spending is stopped/.test(JSON.stringify(e))));
check('the ledger records the stop', ledger.some((e) => /spend_stop/.test(JSON.stringify(e))));

console.log(failed ? `\n${failed} check(s) failed` : '\nall agentkit-style-guard checks passed');
process.exit(failed ? 1 : 0);
