// Robinhood Chain (4663): chain config, honest "not supported" paths and the limited on-chain
// token scan run offline against a fake ctx; live read-only checks hit Robinhood's public RPC
// and skip cleanly when the network is unavailable. Nothing is signed or sent.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { generatePrivateKey } from 'viem/accounts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// a throwaway key so the execution gate gets past "no wallet" and reaches the chain check
process.env.LEEWAY_AGENT_KEY = generatePrivateKey();
// state files in a scratch folder: the policy module (imported through allowances.js) never touches ~/.leeway-mcp
{
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-robinhood-'));
  Object.assign(process.env, { LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(scratch, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(scratch, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(scratch, 'approvals.json'), LEEWAY_GRANTS: path.join(scratch, 'grants.json'), LEEWAY_SESSIONS: path.join(scratch, 'sessions.json') });
}
delete process.env.LEEWAY_EXECUTION_CHAINS;
delete process.env.LEEWAY_EXECUTION;

const data = await import('../src/data.js');
const { unsupported, onchainTokenScan, resolveToken, tokenMeta, NATIVE } = await import('../src/onchain.js');
const { listAllowances } = await import('../src/allowances.js');
const wallet = await import('../src/wallet.js');

const LEEWAY = '0x5be29ba60b02e87e50c50b7a75b28cba204ab986';
const TSLA_RH = '0x322F0929c4625eD5bAd873c95208D54E1c003b2d'; // Tesla • Robinhood Token (beacon proxy)
let failed = 0, skipped = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const skip = (name, why) => { console.log(`- ${name}  · skipped: ${why}`); skipped++; };

/* ---------------- offline: chain config ---------------- */
const rh = data.CHAINS.robinhood;
check('robinhood is a known chain with id 4663 and ETH gas', rh?.id === 4663 && rh.symbol === 'ETH' && rh.cg === 'ethereum');
check('robinhood is a mainnet (not flagged testnet)', rh && !rh.testnet);
check('robinhood RPC and Blockscout explorer are set', rh?.rpc === 'https://rpc.mainnet.chain.robinhood.com' && rh.explorer === 'https://robinhoodchain.blockscout.com');
check('robinhood is in CHAIN_NAMES (tool chain enums)', data.CHAIN_NAMES.includes('robinhood'));

/* ---------------- offline: execution stays off unless opted in ---------------- */
check('default execution chains do not include robinhood', !wallet.execution.chains.includes('robinhood'), wallet.execution.chains.join(','));
let gate = '';
try { wallet.assertCanExecute('robinhood'); } catch (e) { gate = e.message; }
check('assertCanExecute(robinhood) refuses by default and names LEEWAY_EXECUTION_CHAINS', /execution on robinhood is not enabled/.test(gate) && /LEEWAY_EXECUTION_CHAINS/.test(gate), gate.slice(0, 90));
process.env.LEEWAY_EXECUTION_CHAINS = 'robinhood';
const optIn = await import('../src/wallet.js?opt-in');
check('LEEWAY_EXECUTION_CHAINS=robinhood is the explicit opt-in', optIn.execution.chains.includes('robinhood'));
delete process.env.LEEWAY_EXECUTION_CHAINS;

/* ---------------- offline: honest unsupported paths ---------------- */
const llama = unsupported('robinhood', 'defillama_prices');
check('DefiLlama prices: "not supported on robinhood: <reason>"', /^not supported on robinhood: .*DefiLlama/.test(llama || ''), llama);
check('GoPlus approval index: "not supported on robinhood: <reason>"', /^not supported on robinhood: .+4663/.test(unsupported('robinhood', 'goplus_approvals') || ''));
check('no unsupported note for chains that are covered', unsupported('base', 'defillama_prices') === null && unsupported('robinhood', 'kyberswap') === null);

const urls = [];
const fakeCtx = (rpcImpl) => ({
  CHAINS: data.CHAINS,
  rpc: async (chain, method, params) => rpcImpl(chain, method, params),
  getJSON: async (url) => { urls.push(url); return {}; },
  tokenSecurity: async () => null, addressSecurity: async () => null,
  evaluate: () => ({ decision: 'allow', reasons: [] }),
});
const la = await listAllowances(fakeCtx(async () => '0x'), { chain: 'robinhood', owner: '0x' + '9'.repeat(40) });
check('list_allowances on robinhood does not query the GoPlus approval index', !urls.some((u) => u.includes('token_approval_security')));
check('list_allowances on robinhood says why, without "retry later"', /^not supported on robinhood/.test(la.sources?.goplus || '') && /not supported on robinhood/.test(la.warning || '') && !/retry/i.test(la.warning || ''), la.warning);

const weth = await resolveToken(fakeCtx(async () => null), 'robinhood', 'WETH');
check('WETH is curated on robinhood', weth.curated && weth.decimals === 18 && weth.address.toLowerCase() === '0x0bd7d308f8e1639fab988df18a8011f41eacad73');
check('native ETH resolves on robinhood', (await resolveToken(fakeCtx(async () => null), 'robinhood', 'ETH')).address === NATIVE);
let unk = '';
try { await resolveToken(fakeCtx(async () => null), 'robinhood', 'USDC'); } catch (e) { unk = e.message; }
check('an uncurated symbol fails with the list of known ones', /unknown token "USDC" on robinhood/.test(unk) && /ETH, WETH/.test(unk), unk);

/* ---------------- offline: limited on-chain scan ---------------- */
const word = (hex) => '0x' + hex.replace(/^0x/, '').padStart(64, '0');
const str = (s) => { const h = Buffer.from(s).toString('hex'); return '0x' + word('20').slice(2) + word(Buffer.byteLength(s).toString(16)).slice(2) + h.padEnd(64, '0'); };
const BEACON = '0x' + 'b'.repeat(40), IMPL = '0x' + 'c'.repeat(40), OWNER = '0x' + 'd'.repeat(40);
const tokenRpc = async (chain, method, [arg, slot]) => {
  if (method === 'eth_getCode') return '0x6080604052';
  if (method === 'eth_getStorageAt') return slot.startsWith('0xa3f0ad74') ? word(BEACON.slice(2)) : word('0');
  if (method === 'eth_call') {
    const sel = arg.data;
    if (arg.to === BEACON && sel === '0x5c60da1b') return word(IMPL.slice(2));
    return { '0x06fdde03': str('Mock • Robinhood Token'), '0x95d89b41': str('MOCK'), '0x313ce567': word('12'), '0x18160ddd': word((10n ** 21n).toString(16)), '0x8da5cb5b': word(OWNER.slice(2)) }[sel] ?? '0x';
  }
  throw new Error(`unexpected ${method}`);
};
const lim = await onchainTokenScan(fakeCtx(tokenRpc), 'robinhood', '0x' + 'a'.repeat(40), 'test');
check('limited scan is labelled limited and never scores', lim.limited === true && lim.risk_score === null && /^LIMITED/.test(lim.verdict));
check('limited scan reads ERC-20 metadata and totalSupply', lim.token.symbol === 'MOCK' && lim.token.name === 'Mock • Robinhood Token' && lim.token.decimals === 18 && lim.token.total_supply === '1000');
check('limited scan detects an EIP-1967 beacon proxy and resolves its implementation', lim.onchain.proxy?.beacon === BEACON && lim.onchain.proxy?.implementation === IMPL);
check('limited scan reports owner() and flags it', lim.onchain.owner === OWNER && lim.flags.some((f) => f.includes('has an owner')));
check('limited scan lists what it did not check', lim.not_checked.includes('honeypot / sell simulation') && lim.not_checked.includes('buy and sell tax'));
const eoa = await onchainTokenScan(fakeCtx(async (c, m) => (m === 'eth_getCode' ? '0x' : null)), 'robinhood', '0x' + '1'.repeat(40));
check('limited scan on an address without code says NOT_A_CONTRACT', eoa.verdict === 'NOT_A_CONTRACT' && eoa.onchain.erc20 === false);
const noDec = await onchainTokenScan(fakeCtx(async (c, m) => (m === 'eth_getCode' ? '0x60016000' : null)), 'robinhood', '0x' + '2'.repeat(40));
check('limited scan on a non-token contract says NOT_AN_ERC20', noDec.verdict === 'NOT_AN_ERC20');

/* ---------------- live, read-only (skips on network failure) ---------------- */
const NET = /fetch failed|timeout|aborted|ENOTFOUND|ECONN|EAI_AGAIN|responded (4|5)\d\d|Too Many Requests|rate/i;
let online = true;
try { online = (await data.rpc('robinhood', 'eth_chainId')) === '0x1237'; if (!online) check('public RPC serves chain 4663', false); }
catch (e) { online = false; skip('live Robinhood Chain checks', `RPC unreachable (${e.message})`); }

if (online) {
  const ctx = { CHAINS: data.CHAINS, rpc: data.rpc, getJSON: data.getJSON, tokenSecurity: data.tokenSecurity, addressSecurity: data.addressSecurity, evaluate: () => ({ decision: 'allow', reasons: [] }) };
  try {
    const m = await tokenMeta(ctx, 'robinhood', LEEWAY);
    check('token info for $LEEWAY: symbol LEEWAY, 18 decimals', m.symbol === 'LEEWAY' && m.decimals === 18, `${m.symbol} / ${m.decimals}`);
  } catch (e) { NET.test(e.message) ? skip('token info for $LEEWAY', e.message) : check('token info for $LEEWAY', false, e.message); }
  try {
    const s = await onchainTokenScan(ctx, 'robinhood', TSLA_RH);
    check('limited scan, live: Robinhood TSLA stock token is an ERC-20 behind a beacon proxy', s.onchain.erc20 && s.token.symbol === 'TSLA' && s.token.decimals === 18 && Boolean(s.onchain.proxy?.beacon), `beacon ${s.onchain.proxy?.beacon}`);
  } catch (e) { NET.test(e.message) ? skip('limited scan, live', e.message) : check('limited scan, live', false, e.message); }

  // the same calls an agent makes, through the MCP server
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-robinhood-'));
  const ENV = { ...process.env, LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '' };
  const client = new Client({ name: 'leeway-robinhood-test', version: '0.0.1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env: ENV }));
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? '';
    try { return r.isError ? { error: text } : JSON.parse(text); } catch { return { error: text }; }
  };
  const live = (name, r, cond, extra) => (r.error && NET.test(r.error) ? skip(name, r.error.slice(0, 100)) : check(name, !r.error && cond, r.error ? r.error.slice(0, 120) : extra));

  const tools = (await client.listTools()).tools;
  const chainEnum = tools.find((t) => t.name === 'get_balance')?.inputSchema?.properties?.chain?.enum ?? [];
  check('get_balance accepts chain "robinhood"', chainEnum.includes('robinhood'));

  const bal = await call('get_balance', { address: LEEWAY, chain: 'robinhood' });
  live('get_balance on robinhood returns a number', bal, Number.isFinite(Number(bal.balance)) && bal.symbol === 'ETH', `${bal.balance} ETH`);
  const gas = await call('get_gas', { chain: 'robinhood' });
  live('get_gas on robinhood returns a gas price', gas, Number.isFinite(gas.gas_gwei) && gas.gas_gwei >= 0, `${gas.gas_gwei} gwei`);
  const scan = await call('scan_token', { address: LEEWAY, chain: 'robinhood' });
  live('scan_token on robinhood identifies $LEEWAY (GoPlus, or the limited on-chain scan)', scan, scan.token?.symbol === 'LEEWAY', scan.source);
  const send = await call('send_transaction', { chain: 'robinhood', to: '0x' + '2'.repeat(40), value: '0' });
  check('send_transaction on robinhood is refused without the LEEWAY_EXECUTION_CHAINS opt-in', Boolean(send.error) && /execution on robinhood is not enabled/.test(send.error), send.error?.slice(0, 90));
  await client.close();
}

console.log(`\n${failed ? `✕ ${failed} failed` : '✓ all robinhood checks passed'}${skipped ? ` (${skipped} skipped: network)` : ''}`);
process.exit(failed ? 1 : 0);
