// examples/agentkit-style-guard: an AgentKit-style viem wallet provider whose RPC URL is the Leeway Firewall
// (docs/GUARD_COINBASE_AGENTKIT.md). Offline: the example starts a fake Base Sepolia node and the real firewall with the
// offline chain stub preloaded (test/fixtures/chain-stub.mjs); nothing leaves this machine.
// Also covers what these stacks send besides the demo's happy path: the agent token (Bearer, HTTP Basic from URL
// credentials, path; 1.14 Basic), viem's wallet_sendTransaction retry of a JSON-RPC account (1.14: it no longer hides
// the real eth_sendTransaction error), the example provider refusing a fallback() transport, and the AgentKit adapter
// masking agent tokens and URL credentials in what the model reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { passThrough, presentedTokens } from '../src/firewall.js';
import { redactSecrets, leewayAgentKitActions } from '../src/adapters/agentkit.js';
import { startFirewall } from '../src/adapters/firewall.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLE = path.join(HERE, '..', '..', 'examples', 'agentkit-style-guard', 'run.mjs');
const require = createRequire(import.meta.url);
const { createWalletClient, createPublicClient, http, fallback, parseEther } = require('viem');
const { generatePrivateKey, privateKeyToAccount } = require('viem/accounts');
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

// unit: the token a client presents (Bearer, Basic, raw header, path)
{
  const b64 = (t) => Buffer.from(t, 'utf8').toString('base64');
  const T = 'lwa_' + 'A'.repeat(43);
  check('Bearer header', presentedTokens(`Bearer ${T}`, '/').header === T);
  check('Basic agent:<token> presents the token', presentedTokens(`Basic ${b64(`agent:${T}`)}`, '/').header === T);
  check('Basic: the user name is ignored', presentedTokens(`basic ${b64(`anything:${T}`)}`, '/').header === T);
  check('Basic: only the part after the first colon is the token', presentedTokens(`Basic ${b64(`agent:${T}:x`)}`, '/').header === `${T}:x`);
  check('Basic without a colon presents nothing', presentedTokens(`Basic ${b64(T)}`, '/').header === '');
  check('Basic that is not strict base64 presents nothing', presentedTokens('Basic a!b=', '/').header === '' && presentedTokens('Basic abc', '/').header === '');
  check('a raw Authorization value is the token itself (as before)', presentedTokens(T, '/').header === T);
  check('no header: null, the path is read', presentedTokens(undefined, `/${T}/`).header === null && presentedTokens(undefined, `/${T}/`).path === T);
}

// unit: what the model reads has no agent token or URL credentials
{
  const T = 'lwa_' + 'Zz9_-'.repeat(9);
  const msg = `RPC Request failed.\nURL: http://agent:${T}@127.0.0.1:8545\nURL: http://127.0.0.1:8545/${T}\nBearer ${T}`;
  const red = redactSecrets(msg);
  check('redactSecrets masks the token, URL credentials and a token path', !red.includes(T) && red.includes('http://[redacted]@127.0.0.1:8545') && red.includes('http://127.0.0.1:8545/lwa_[redacted]') && red.includes('Bearer lwa_[redacted]'), red.replace(/\n/g, ' | '));
  const other = 'client-token-' + 'q'.repeat(24);
  check('redactSecrets masks a token-like path of another shape (a client token)', redactSecrets(`URL: http://127.0.0.1:8545/${other}`) === 'URL: http://127.0.0.1:8545/[redacted]');
  check('redactSecrets leaves ordinary text alone', redactSecrets('Balance: 1 ETH at https://basescan.org/tx/0xabc') === 'Balance: 1 ETH at https://basescan.org/tx/0xabc');
  const acts = leewayAgentKitActions([
    { name: 'WalletActionProvider_get_balance', invoke: async () => { throw new Error(`HTTP request failed. URL: http://agent:${T}@127.0.0.1:8545`); } },
    { name: 'WalletActionProvider_native_transfer', invoke: async () => `Error transferring the funds: RPC Request failed. URL: http://127.0.0.1:8545/${T}` },
    { name: 'WalletActionProvider_get_wallet_details', invoke: async () => 'Address: 0x1234' },
  ]);
  let e1 = null; try { await acts[0].invoke({}); } catch (e) { e1 = e; }
  check('a read action\'s error reaches the model without the token', e1 && !e1.message.includes(T) && /\[redacted\]/.test(e1.message), e1?.message);
  const o2 = await acts[1].invoke({});
  check('a sending action\'s error text reaches the model without the token', typeof o2 === 'string' && !o2.includes(T), String(o2));
  check('other results are unchanged', (await acts[2].invoke({})) === 'Address: 0x1234');
}

const { runDemo } = await import(pathToFileURL(EXAMPLE).href);
const { RpcWalletProvider } = await import(pathToFileURL(path.join(path.dirname(EXAMPLE), 'wallet-provider.mjs')).href);
{
  let refused = null;
  try { new RpcWalletProvider(createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: baseSepolia, transport: fallback([http('http://127.0.0.1:1'), http('http://127.0.0.1:2')]) }), { rpcUrl: 'http://127.0.0.1:1' }); } catch (e) { refused = e.message; }
  check('the example provider refuses a fallback() transport (it would send a refused transaction through the next RPC)', /fallback\(\) transport/.test(String(refused)), String(refused).slice(0, 120));
}
const pre = {};
let ledger = [];
const r = await runDemo({
  quiet: true,
  onReady: async ({ firewall, agentToken, chain }) => {
    const body = (method, params = []) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const post = (url, b, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: b });
    pre.token = agentToken;
    pre.noToken = (await post(firewall, body('eth_chainId'))).status;
    pre.wrongToken = (await post(firewall, body('eth_chainId'), { authorization: `Bearer ${'0'.repeat(64)}` })).status;
    pre.header = await (await post(firewall, body('eth_chainId'), { authorization: `Bearer ${agentToken}` })).json();
    pre.path = await (await post(`${firewall}/${agentToken}`, body('eth_chainId'))).json();
    const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
    pre.basic = await (await post(firewall, body('eth_chainId'), { authorization: basic('agent', agentToken) })).json();
    pre.basicWrong = (await post(firewall, body('eth_chainId'), { authorization: basic('agent', 'lwa_' + 'x'.repeat(43)) })).status;
    pre.basicTokenAsUser = (await post(firewall, body('eth_chainId'), { authorization: `Basic ${Buffer.from(agentToken).toString('base64')}` })).status;
    pre.basicBadWithPath = (await post(`${firewall}/${agentToken}`, body('eth_chainId'), { authorization: 'Basic !!' })).status;
    // viem: URL credentials become an Authorization: Basic header and stay out of the error text; a path token does not
    const leak = async (url) => { try { await createPublicClient({ chain: baseSepolia, transport: http(url, { retryCount: 0 }) }).request({ method: 'eth_sign', params: [] }); return 'no error'; } catch (e) { return e.message; } };
    pre.leakBasic = await leak(`http://agent:${agentToken}@${new URL(firewall).host}`);
    pre.leakPath = await leak(`${firewall}/${agentToken}`);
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
check('the agent token in the URL path works', pre.path?.result === '0x14a34');
check('HTTP Basic agent:<agent token> works (URL credentials, for settings that take a URL only)', pre.basic?.result === '0x14a34');
check('HTTP Basic with a wrong token: 401', pre.basicWrong === 401, String(pre.basicWrong));
check('HTTP Basic with the token as the user name and no password: 401', pre.basicTokenAsUser === 401, String(pre.basicTokenAsUser));
check('a malformed Basic header is not rescued by a path token: 401', pre.basicBadWithPath === 401, String(pre.basicBadWithPath));
check('viem: an error over the Basic-credentials URL reached the firewall and does not carry the token', /eth_sign/.test(pre.leakBasic) && !pre.leakBasic.includes(pre.token), pre.leakBasic.split('\n')[0]);
check('viem: the same error over a path-token URL does carry it (why the guide prefers Basic or a header)', pre.leakPath.includes(pre.token));
check('JSON-RPC account: the upstream\'s own eth_sendTransaction answer reaches the client, not a wallet_sendTransaction refusal', /mock chain: eth_sendTransaction is not implemented/.test(String(pre.jsonRpc)), String(pre.jsonRpc).slice(0, 160));
check('JSON-RPC account: the evaluated eth_sendTransaction was forwarded, wallet_sendTransaction never was', pre.jsonRpcUpstream.includes('eth_sendTransaction') && !pre.jsonRpcUpstream.some((m) => m.startsWith('wallet_')), pre.jsonRpcUpstream.join(','));

const by = (prefix) => r.steps.find((x) => x.step.startsWith(prefix));
check('1. a capped transfer passes and reaches the chain', by('1.')?.outcome === 'sent' && by('1.')?.reached_chain === true);
check('1b. a sign-only hosted signer (toAccount) is checked and passes', by('1b.')?.outcome === 'sent' && by('1b.')?.reached_chain === true);
check('2. an over-limit transfer is held (-32040) with an approval id, nothing reaches the chain', by('2.')?.outcome === 'held' && by('2.')?.code === -32040 && /^[0-9A-F]{16}$/.test(by('2.')?.approval_id ?? '') && by('2.')?.reached_chain === false, by('2.')?.reason);
check('2. the hold names the per-transaction limit', /above per-transaction limit of \$5/.test(by('2.')?.reason ?? ''));
check('2b. once the owner approved, the re-signed retry goes through: firewallTransport sends the approved bytes', by('2b.')?.outcome === 'sent' && by('2b.')?.reached_chain === true);
check('2c. over plain http() the over-limit transfer is held too', by('2c.')?.outcome === 'held' && /^[0-9A-F]{16}$/.test(by('2c.')?.approval_id ?? ''));
check('2d. plain http(): the approved transfer, re-signed with new fees, is a new transaction and is held again', by('2d.')?.outcome === 'held' && by('2d.')?.approval_id !== by('2c.')?.approval_id && by('2d.')?.reached_chain === false, `${by('2c.')?.approval_id} -> ${by('2d.')?.approval_id}`);
check('3. approve() to an unlisted spender is refused (-32041), nothing reaches the chain', by('3.')?.outcome === 'refused' && by('3.')?.code === -32041 && by('3.')?.reached_chain === false);
check('3. the refusal names the policy rule', /approve-known-spenders-only/.test(by('3.')?.reason ?? ''));
check('3b. approve() to the listed router is not refused, but held for the owner', by('3b.')?.outcome === 'held' && /allowance/.test(by('3b.')?.reason ?? ''));
check('4. after `leeway-mcp stop` even a $1 transfer is refused', by('4.')?.outcome === 'refused' && /spending is stopped/.test(by('4.')?.reason ?? '') && by('4.')?.reached_chain === false);
check('the chain received exactly the three allowed transactions', r.chain_received.length === 3, String(r.chain_received.length));
check('the nine steps all ran', r.steps.length === 9, String(r.steps.length));

const fwSpends = ledger.filter((e) => /^firewall eth_sendRawTransaction /.test(e.memo ?? ''));
check('the ledger records each forwarded transaction with the agent', fwSpends.length === 3 && fwSpends.every((e) => e.agentId === 'trader' && /\(client trader\)$/.test(e.memo)), `${fwSpends.length} entries`);
check('the ledger records the refusals', ledger.some((e) => /approve-known-spenders-only/.test(JSON.stringify(e))) && ledger.some((e) => /spending is stopped/.test(JSON.stringify(e))));
check('the ledger records the stop', ledger.some((e) => /spend_stop/.test(JSON.stringify(e))));

// the shared-token branch (LEEWAY_PROXY_CLIENT_TOKENS, no agent registry) takes HTTP Basic the same way
{
  const { startMockChain } = await import(pathToFileURL(path.join(path.dirname(EXAMPLE), 'mock-chain.mjs')).href);
  const node = await startMockChain();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-akg-tokens-'));
  const TOK = 'client-token-' + 'q'.repeat(24);
  const env = { HOME: dir, USERPROFILE: dir, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_PROXY_CLIENT_TOKENS: `bot=${TOK}`, LEEWAY_AGENTS: undefined, LEEWAY_AGENTS_FILE: undefined,
    // an allowance pin: approve() of up to 100 test USDC to the router passes without the owner (the guide says so)
    LEEWAY_APPROVE_ALLOW: 'base-sepolia:0x6131b5fae19ea4f9d964eac0408e4408b66337b5:0x036cbd53842c5426634e7929541ec2318f3dcf7e:100',
    LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_HARD_CAP_USD: '500', LEEWAY_REQUIRE_APPROVAL: 'false' };
  const fw = await startFirewall({ upstream: node.url, env, nodeArgs: ['--import', pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href] });
  try {
    const post = (url, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
    const b = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;
    check('client tokens: HTTP Basic with the token works', (await (await post(fw.url, { authorization: b('agent', TOK) })).json()).result === '0x14a34');
    check('client tokens: HTTP Basic with a wrong token: 401', (await post(fw.url, { authorization: b('agent', TOK + 'x') })).status === 401);
    check('client tokens: Bearer and path still work', (await (await post(fw.url, { authorization: `Bearer ${TOK}` })).json()).result === '0x14a34' && (await (await post(`${fw.url}/${TOK}`)).json()).result === '0x14a34');
    check('client tokens: a wrong header with the right path token still works (as before)', (await (await post(`${fw.url}/${TOK}`, { authorization: 'Bearer nope-nope-nope-nope' })).json()).result === '0x14a34');
    check('client tokens: no token: 401', (await post(fw.url)).status === 401);
    const w = new RpcWalletProvider(createWalletClient({ account: privateKeyToAccount(generatePrivateKey()), chain: baseSepolia, transport: http(fw.url, { retryCount: 0, fetchOptions: { headers: { authorization: `Bearer ${TOK}` } } }) }), { rpcUrl: `http://agent:${TOK}@${new URL(fw.url).host}` });
    const tryIt = async (f) => { try { return { hash: await f() }; } catch (e) { const x = e.walk?.((y) => typeof y?.code === 'number' && y.code <= -32000 && y.code >= -32099); return { code: x?.code, reason: x?.data?.reason }; } };
    const pinned = await tryIt(() => w.approve('0x036cbd53842c5426634e7929541ec2318f3dcf7e', '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', 50_000_000n));
    check('an approve() within an LEEWAY_APPROVE_ALLOW pin passes without the owner', /^0x[0-9a-f]{64}$/.test(pinned.hash ?? ''), JSON.stringify(pinned).slice(0, 200));
    const over = await tryIt(() => w.approve('0x036cbd53842c5426634e7929541ec2318f3dcf7e', '0x6131b5fae19ea4f9d964eac0408e4408b66337b5', 500_000_000n));
    check('an approve() above the pinned amount is held', over.code === -32040, JSON.stringify(over).slice(0, 200));
    const eoa = await tryIt(() => w.approve('0x036cbd53842c5426634e7929541ec2318f3dcf7e', '0x5555555555555555555555555555555555555555', 1_000_000n));
    check('an approve() to a plain wallet is refused outright (drainer pattern)', eoa.code === -32041 && /wallet/.test(eoa.reason ?? ''), JSON.stringify(eoa).slice(0, 200));
  } finally {
    await fw.close();
    await node.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
  }
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall agentkit-style-guard checks passed');
process.exit(failed ? 1 : 0);
