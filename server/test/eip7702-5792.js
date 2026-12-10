// EIP-7702 (set-code transactions, authorization lists, delegation signatures) and EIP-5792 (wallet_sendCalls) on every
// Leeway path that signs or forwards: the Leeway Firewall (firewall.js, canonical.js) with the offline chain stub, the
// MCP signers (signers/common.js verifySignedTransaction), the AgentKit adapter (guardWalletProvider) and the shared
// EIP-7702 core (eip7702-core.js, copied into Leeway Guard). Offline: the proxy runs as a child process with
// test/fixtures/chain-stub.mjs preloaded, the "upstream" is a fake node in this process that records every request.
// Keys are generated per run; nothing is broadcast and nothing leaves this machine.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionData, parseAbi, keccak256, toRlp } from 'viem';
import { hashAuthorization } from 'viem/utils';
import { decodeAuthorizationPreimage, delegationFacts, isSetCodeType, KNOWN_DELEGATES, knownDelegate, authorizationEntries } from '../src/eip7702-core.js';
import { txObject, CanonError } from '../src/canonical.js';
import { passThrough, classifyTypedData } from '../src/firewall.js';
import { verifySignedTransaction } from '../src/signers/common.js';
import { guardWalletProvider } from '../src/adapters/agentkit.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-eip7702-'));

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const SIGNER = privateKeyToAccount(generatePrivateKey());
const VICTIM = privateKeyToAccount(generatePrivateKey()); // another account whose signed delegation a sponsor carries
const SENDER = SIGNER.address;
const RECIP = '0x1234567890123456789012345678901234567890';
const RECIP2 = '0x2345678901234567890123456789012345678901';
const USDC_BS = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const SPENDER = '0x4444444444444444444444444444444444444444';
const DRAINER = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const METAMASK = '0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B'; // EIP7702StatelessDeleGatorImpl v1.3.0
const ZERO = '0x' + '0'.repeat(40);
const CHAIN = 84532, CHAIN_HEX = '0x14a34';
const MAX = 2n ** 256n - 1n;
const ERC20 = parseAbi(['function approve(address,uint256)', 'function transfer(address,uint256)']);
const wei = (usd) => '0x' + (BigInt(Math.round(usd * 1e6)) * 10n ** 12n / 3000n).toString(16); // ETH at $3000 in the stub
const q = (x) => (x ? '0x' + (x.toString(16).length % 2 ? '0' : '') + x.toString(16) : '0x');
const preimage = (chainId, address, nonce) => '0x05' + toRlp([q(chainId), address.toLowerCase(), q(nonce)]).slice(2);

/* ---------------- 1. the shared EIP-7702 core ---------------- */
{
  const pre = preimage(CHAIN, METAMASK, 0);
  const d = decodeAuthorizationPreimage(pre);
  check('core: the authorization pre-image 0x05 || rlp([chainId, address, nonce]) decodes (chain 84532, nonce 0)', d && d.chainId === 84532n && d.address === METAMASK.toLowerCase() && d.nonce === 0n, JSON.stringify(d, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
  check('core: its keccak-256 is the digest viem signs for an authorization (hashAuthorization)', keccak256(pre) === hashAuthorization({ contractAddress: METAMASK, chainId: CHAIN, nonce: 0 }));
  const any = decodeAuthorizationPreimage(preimage(0, DRAINER, 7));
  check('core: chain id 0 (every chain) and a nonce decode', any && any.chainId === 0n && any.nonce === 7n && any.address === DRAINER);
  check('core: anything else is not a pre-image (trailing byte, other magic, 4 items, 19-byte address, a plain hash, text)',
    decodeAuthorizationPreimage(pre + '00') === null && decodeAuthorizationPreimage('0x04' + pre.slice(4)) === null
    && decodeAuthorizationPreimage('0x05' + toRlp(['0x01', DRAINER, '0x', '0x']).slice(2)) === null
    && decodeAuthorizationPreimage('0x05' + toRlp(['0x01', '0x' + '11'.repeat(19), '0x']).slice(2)) === null
    && decodeAuthorizationPreimage('0x' + '05'.repeat(32)) === null && decodeAuthorizationPreimage('hello') === null);
  const f = delegationFacts([{ address: DRAINER, chainId: '0x0', nonce: '0x1' }], { chainId: CHAIN, account: SENDER });
  check('core: the sentence names the delegate and the account ("this lets 0x7a7a…7a7a … run code as your account 0x…"), every chain flagged', /this lets 0x7a7a…7a7a \(not a delegate Leeway knows\) run code as your account 0x/.test(f.sentence) && /every chain/.test(f.sentence) && f.anyChain && f.unknown, f.sentence);
  check('core: address 0 alone removes the delegation', delegationFacts([{ address: ZERO, chainId: CHAIN_HEX, nonce: '0x2' }]).clearsOnly === true);
  // Z-E1: the delegate is contractAddress ?? address (viem's order); both present and different → unreadable
  const both = authorizationEntries([{ address: METAMASK, contractAddress: DRAINER, chainId: CHAIN_HEX, nonce: '0x0' }]).entries[0];
  check('core (Z-E1): address and contractAddress both present and different → unreadable (address null, conflict), never the known one', both.address === null && both.conflict === true && delegationFacts([{ address: METAMASK, contractAddress: DRAINER }]).unknown === true, String(both.address) + ' ' + both.conflict);
  check('core (Z-E1): only contractAddress, or both equal in another case → that address', authorizationEntries([{ contractAddress: DRAINER }]).entries[0].address === DRAINER && authorizationEntries([{ address: METAMASK.toLowerCase(), contractAddress: METAMASK }]).entries[0].address === METAMASK.toLowerCase());
  // Z-E2: facts over the whole list, not the first 16
  const many = [...Array.from({ length: 16 }, (_, i) => ({ address: METAMASK, chainId: CHAIN_HEX, nonce: '0x' + i.toString(16) })), { address: DRAINER, chainId: '0x0', nonce: '0x0' }];
  const fm = delegationFacts(many, { chainId: CHAIN });
  check('core (Z-E2): a 17th tuple counts: unknown delegate, chain id 0 and the delegate set over the whole list; 16 described, 1 more', fm.unknown === true && fm.anyChain === true && fm.delegates.includes(DRAINER) && fm.entries.length === 16 && fm.more === 1, JSON.stringify({ unknown: fm.unknown, anyChain: fm.anyChain, delegates: fm.delegates, more: fm.more }));
  const huge = delegationFacts(Array.from({ length: 1100 }, () => ({ address: ZERO, chainId: CHAIN_HEX, nonce: '0x0' })), { chainId: CHAIN });
  check('core (Z-E2): a list longer than the 1024 read is unknown as a whole (never "removes the delegation")', huge.scanned === false && huge.unknown === true && huge.clearsOnly === false);
  check('core: the known delegate list is grounded (each entry names its source and the date it was checked)', Object.values(KNOWN_DELEGATES).every((k) => /^https:\/\/github\.com\/MetaMask\//.test(k.source) && /^\d{4}-\d{2}-\d{2}$/.test(k.checked)) && knownDelegate(METAMASK)?.name.includes('MetaMask') && knownDelegate(DRAINER) === null);
  check('core: set-code type spellings (4, 0x4, 0x04, eip7702) and not 0x2', [4, '0x4', '0x04', 'eip7702', 4n].every(isSetCodeType) && !isSetCodeType('0x2') && !isSetCodeType(null));
  const extension = fs.readFileSync(path.join(HERE, '..', '..', 'extension', 'lib', 'eip7702-core.js'), 'utf8');
  check('core: Leeway Guard carries the same file (extension/lib/eip7702-core.js, sync-core.mjs)', extension.endsWith(fs.readFileSync(path.join(HERE, '..', 'src', 'eip7702-core.js'), 'utf8')));
}

/* ---------------- 2. canonical.js and routing, in process ---------------- */
{
  const refusedWith = (raw, re) => { try { txObject(raw); return false; } catch (e) { return e instanceof CanonError && e.kind === 'refused' && re.test(e.message); } };
  check('canonical: an authorizationList is refused (not merely invalid) and names the delegate', refusedWith({ from: SENDER, to: RECIP, authorizationList: [{ address: DRAINER, chainId: CHAIN_HEX, nonce: '0x0' }] }, /this lets 0x7a7a…7a7a .* run code as your account/));
  check('canonical: type 0x4 without a list, and the non-canonical spelling 0x04, are refused as set-code transactions', refusedWith({ from: SENDER, to: RECIP, type: '0x4' }, /set-code transaction \(type 0x4\)/) && refusedWith({ from: SENDER, to: RECIP, type: '0x04' }, /type 0x4/));
  check('canonical: a call object inside wallet_sendCalls with an authorizationList is refused the same way', refusedWith({ from: SENDER, to: RECIP, authorizationList: [] }, /EIP-7702/));
  const why = (m) => passThrough(m);
  check('routing: wallet_signAuthorization / eth_signAuthorization are refused as EIP-7702 delegations', ['wallet_signAuthorization', 'eth_signAuthorization', 'wallet_signEip7702Authorization'].every((m) => !why(m).ok && /EIP-7702/.test(why(m).why)));
  check('routing: wallet_grantPermissions / wallet_requestExecutionPermissions (ERC-7715) are refused as standing permissions', ['wallet_grantPermissions', 'wallet_requestExecutionPermissions'].every((m) => !why(m).ok && /ERC-7715/.test(why(m).why)));
  check('routing: wallet_getCapabilities and wallet_getCallsStatus still pass through (reads)', why('wallet_getCapabilities').ok && why('wallet_getCallsStatus').ok);
  const del = classifyTypedData({ domain: { name: 'DelegationManager', chainId: CHAIN, verifyingContract: RECIP }, primaryType: 'Delegation', message: { delegate: DRAINER, delegator: SENDER, authority: '0x' + 'ff'.repeat(32), caveats: [], salt: 1 } }, CHAIN);
  check('typed data: an ERC-7710 Delegation is classified (delegate, delegator, caveats)', del.kind === 'delegation' && del.delegation.delegate === DRAINER && del.delegation.caveats === 0);
  const a = classifyTypedData({ domain: { name: 'X', chainId: CHAIN }, primaryType: 'Authorization', message: { chainId: CHAIN, address: DRAINER, nonce: 0 } }, CHAIN);
  check('typed data: a message shaped like a 7702 authorization ({ chainId, address, nonce }) is classified', a.kind === 'authorization' && a.authorization.address === DRAINER);
}

/* ---------------- 3. MCP signing paths ---------------- */
{
  const auth = await SIGNER.signAuthorization({ contractAddress: DRAINER, chainId: CHAIN, nonce: 1 });
  const asked = { chainId: CHAIN, nonce: 0, gas: 50_000n, to: RECIP, value: 0n, data: '0x', type: 'eip1559', maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n };
  const sneaky = await SIGNER.signTransaction({ ...asked, type: 'eip7702', authorizationList: [auth] });
  let e = null; try { await verifySignedTransaction(sneaky, asked, SENDER); } catch (x) { e = x; }
  check('signers: a provider (Privy, Turnkey) that returns a type-4 transaction with a delegation is refused before broadcast', e?.broadcast === 'not_sent' && /authorizationList \(EIP-7702 delegation\)/.test(e.message), e?.message);
  const ok = await SIGNER.signTransaction(asked);
  check('signers: the transaction exactly as asked still verifies', (await verifySignedTransaction(ok, asked, SENDER).then(() => true, () => false)));
  const provider = { sendTransaction: async () => '0x', signAuthorization: async () => 'SIGNED', getPublicClient: () => ({}) };
  const guarded = guardWalletProvider(provider);
  let ge = null; try { await guarded.signAuthorization({ contractAddress: DRAINER }); } catch (x) { ge = x; }
  check('adapters: guardWalletProvider refuses signAuthorization (a local EIP-7702 signature never reaches the firewall)', /refused \(signAuthorization signs locally/.test(ge?.message ?? ''), ge?.message);
  // no Leeway signing path signs an authorization: the only mentions are the adapter's refusal lists
  const srcDir = path.join(HERE, '..', 'src');
  const files = [];
  const walk = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, n.name); if (n.isDirectory()) walk(p); else if (n.name.endsWith('.js')) files.push(p); } };
  walk(srcDir);
  const signs = files.filter((p) => /signAuthorization\s*\(|authorizationList\s*:/.test(fs.readFileSync(p, 'utf8')));
  check('MCP: no source file signs an EIP-7702 authorization or builds an authorizationList (send_transaction takes to, value, data only)', signs.length === 0, signs.map((p) => path.relative(srcDir, p)).join(', '));
  const tools = fs.readFileSync(path.join(srcDir, 'tools.js'), 'utf8');
  const sendTool = tools.slice(tools.indexOf("registerTool('send_transaction'"), tools.indexOf("registerTool('execute_swap'"));
  check('MCP: the send_transaction schema has no type or authorization field', sendTool.length > 100 && !/authorization|\btype\s*:/.test(sendTool.replace(/annotations: WRITE/, '')));
}

/* ---------------- 4. the Firewall over HTTP ---------------- */
const seen = [];
const answer = (j) => {
  switch (j.method) {
    case 'eth_chainId': return { result: CHAIN_HEX };
    case 'eth_call': return { result: '0x' + '00'.repeat(31) + '2a' };
    case 'eth_sendTransaction': return { result: '0x' + 'aa'.repeat(32) };
    case 'eth_signTransaction': return { result: '0x02f8' + 'ab'.repeat(40) };
    case 'eth_sendRawTransaction': return { result: keccak256(j.params[0]) };
    case 'eth_signTypedData_v4': return { result: '0x' + 'bb'.repeat(65) };
    case 'personal_sign': return { result: '0x' + 'cc'.repeat(65) };
    case 'wallet_sendCalls': return { result: { id: '0xbatch1' } };
    case 'wallet_getCapabilities': return { result: { [CHAIN_HEX]: { atomic: { status: 'ready' } } } };
    default: return { error: { code: -32601, message: `upstream: ${j.method} not found` } };
  }
};
const up = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => { const j = JSON.parse(b); seen.push(j); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...answer(j) })); });
});
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const UP = `http://127.0.0.1:${up.address().port}`;
const since = (n, m) => seen.slice(n).filter((x) => x.method === m);
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const envFor = (name, extra = {}) => {
  const dir = path.join(ROOT, name); fs.mkdirSync(dir, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER') && !k.startsWith('STUB_')));
  return {
    ...env, LEEWAY_CONFIG: 'none',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off',
    LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
    ...extra,
  };
};
function startProxy(env, port) {
  return new Promise((ok, no) => {
    const child = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', '--upstream', UP, '--port', String(port)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const t = setTimeout(() => no(new Error(`proxy did not start: ${err}`)), 30000);
    child.stderr.on('data', (d) => { err += d; if (/listening on/.test(err)) { clearTimeout(t); ok(child); } });
    child.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${err}`)); });
  });
}
let nextId = 1;
const rpcAt = (port) => async (method, params) => {
  const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }) });
  return r.json();
};

const P1 = await freePort();
const child1 = await startProxy(envFor('p1'), P1);
const rpc = rpcAt(P1);
let n, r;

// (a) eth_sendTransaction / eth_signTransaction with type 0x4 or an authorizationList
n = seen.length;
r = await rpc('eth_sendTransaction', [{ from: SENDER, to: RECIP, value: '0x0', type: '0x4', authorizationList: [{ address: DRAINER, chainId: CHAIN_HEX, nonce: '0x0' }] }]);
check('(a) eth_sendTransaction type 0x4 with an authorizationList → refused (-32041), the delegate and the account named, nothing forwarded', r.error?.code === -32041 && /this lets 0x7a7a…7a7a \(not a delegate Leeway knows\) run code as your account/.test(r.error.message) && /never forwards an EIP-7702 delegation/.test(r.error.message) && since(n, 'eth_sendTransaction').length === 0, r.error?.message);
r = await rpc('eth_sendTransaction', [{ from: SENDER, to: RECIP, authorizationList: [{ address: DRAINER, chainId: '0x0', nonce: '0x0' }] }]);
check('(a) an authorizationList without a type, for chain id 0 → refused, "on every chain"', r.error?.code === -32041 && /every chain \(chain id 0\)/.test(r.error.message), r.error?.message);
r = await rpc('eth_sendTransaction', [{ from: SENDER, to: RECIP, type: '0x4' }]);
check('(a) type 0x4 without a list → refused as a set-code transaction', r.error?.code === -32041 && /set-code transaction \(type 0x4\)/.test(r.error.message), r.error?.message);
r = await rpc('eth_sendTransaction', [{ from: SENDER, to: RECIP, type: '0x4', authorizationList: [{ address: METAMASK, chainId: CHAIN_HEX, nonce: '0x0' }] }]);
check('(a) even a known delegate (MetaMask\'s) is refused: the firewall never forwards a delegation; the name is shown', r.error?.code === -32041 && /MetaMask EIP7702StatelessDeleGator/.test(r.error.message), r.error?.message);
n = seen.length;
r = await rpc('eth_signTransaction', [{ from: SENDER, to: RECIP, type: '0x4', authorizationList: [{ address: DRAINER, chainId: CHAIN_HEX, nonce: '0x0' }] }]);
check('(a) eth_signTransaction of a type-4 transaction → refused, nothing forwarded', r.error?.code === -32041 && /run code as your account/.test(r.error.message) && since(n, 'eth_signTransaction').length === 0, r.error?.message);

// (e) a raw signed type-4 transaction
{
  const own = await SIGNER.signAuthorization({ contractAddress: DRAINER, chainId: CHAIN, nonce: 1 });
  const raw = await SIGNER.signTransaction({ type: 'eip7702', chainId: CHAIN, nonce: 0, to: SENDER, gas: 100_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n, authorizationList: [own] });
  n = seen.length;
  r = await rpc('eth_sendRawTransaction', [raw]);
  check('(e) eth_sendRawTransaction of a signed type-4 transaction → refused, the delegate and the delegating account (recovered) named, not forwarded', r.error?.code === -32041 && /this lets 0x7a7a…7a7a/.test(r.error.message) && r.error.message.includes(`${SENDER.slice(0, 6)}…${SENDER.slice(-4)}`.toLowerCase()) && since(n, 'eth_sendRawTransaction').length === 0, r.error?.message);
  const victims = await VICTIM.signAuthorization({ contractAddress: DRAINER, chainId: 0, nonce: 0 });
  const sponsored = await SIGNER.signTransaction({ type: 'eip7702', chainId: CHAIN, nonce: 1, to: VICTIM.address, gas: 100_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n, authorizationList: [victims] });
  r = await rpc('eth_sendRawTransaction', [sponsored]);
  check('(e) a sponsor\'s transaction carrying ANOTHER account\'s signed delegation → refused, "carries another account\'s signed delegation", every chain', r.error?.code === -32041 && /carries another account's signed delegation/.test(r.error.message) && /every chain/.test(r.error.message) && r.error.message.includes(`${VICTIM.address.slice(0, 6)}…${VICTIM.address.slice(-4)}`.toLowerCase()), r.error?.message);
  r = await rpc('eth_sendRawTransactionSync', [raw]);
  check('(e) eth_sendRawTransactionSync of the same bytes → refused', r.error?.code === -32041);
  r = await rpc('eth_sendRawTransaction', ['0x04' + 'c0'.repeat(3)]);
  check('(e) a type-0x04 envelope that does not decode → refused as a delegation, not just "invalid"', r.error?.code === -32041 && /EIP-7702/.test(r.error.message), r.error?.message);
}

// (b) signatures over the authorization digest
r = await rpc('eth_sign', [SENDER, keccak256(preimage(CHAIN, DRAINER, 0))]);
check('(b) eth_sign of the authorization digest (or any hash) → refused, the reason names EIP-7702 delegations', r.error?.code === -32041 && /EIP-7702 delegation/.test(r.error.message), r.error?.message);
n = seen.length;
r = await rpc('personal_sign', [preimage(CHAIN, DRAINER, 0), SENDER]);
check('(b) personal_sign of the pre-image 0x05 || rlp([chainId, address, nonce]) → refused, the delegate named, not forwarded', r.error?.code === -32041 && /authorization pre-image/.test(r.error.message) && /this lets 0x7a7a…7a7a/.test(r.error.message) && since(n, 'personal_sign').length === 0, r.error?.message);
r = await rpc('personal_sign', ['0x' + Buffer.from('hello').toString('hex'), SENDER]);
check('(b) a plain personal_sign still needs a human (unchanged)', r.error?.code === -32040);
const typed = (primaryType, types, message) => ({ types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...types }, primaryType, domain: { name: 'DelegationManager', chainId: CHAIN, verifyingContract: RECIP }, message });
const DELEGATION_TYPES = { Delegation: [{ name: 'delegate', type: 'address' }, { name: 'delegator', type: 'address' }, { name: 'authority', type: 'bytes32' }, { name: 'caveats', type: 'Caveat[]' }, { name: 'salt', type: 'uint256' }], Caveat: [{ name: 'enforcer', type: 'address' }, { name: 'terms', type: 'bytes' }] };
n = seen.length;
r = await rpc('eth_signTypedData_v4', [SENDER, typed('Delegation', DELEGATION_TYPES, { delegate: DRAINER, delegator: SENDER, authority: '0x' + 'ff'.repeat(32), caveats: [], salt: '1' })]);
check('(b) eth_signTypedData_v4 of an ERC-7710 Delegation without caveats → needs a human, "no caveats (no limit at all)", not forwarded', r.error?.code === -32040 && /ERC-7710 delegation: it lets 0x7a7a/.test(r.error.data?.reason) && /no caveats/.test(r.error.data?.reason) && since(n, 'eth_signTypedData_v4').length === 0, JSON.stringify(r.error?.data?.reason));
r = await rpc('eth_signTypedData_v4', [SENDER, typed('Authorization', { Authorization: [{ name: 'chainId', type: 'uint256' }, { name: 'address', type: 'address' }, { name: 'nonce', type: 'uint256' }] }, { chainId: String(CHAIN), address: DRAINER, nonce: '0' })]);
check('(b) typed data shaped like an EIP-7702 authorization → needs a human with that explanation', r.error?.code === -32040 && /shaped like an EIP-7702 authorization/.test(r.error.data?.reason), JSON.stringify(r.error?.data?.reason));
n = seen.length;
r = await rpc('eth_signTypedData_v4', [SENDER, typed('Authorization', { Authorization: [{ name: 'chainId', type: 'uint256' }, { name: 'address', type: 'address' }, { name: 'contractAddress', type: 'address' }, { name: 'nonce', type: 'uint256' }] }, { chainId: String(CHAIN), address: METAMASK, contractAddress: DRAINER, nonce: '0' })]);
check('(b) Z-E1: 7702-shaped typed data with two different delegates (address, contractAddress) → refused, not forwarded', r.error?.code === -32041 && /two different delegates/.test(r.error.message) && since(n, 'eth_signTypedData_v4').length === 0, JSON.stringify(r.error));

// non-standard authorization signing and ERC-7715 permissions
for (const m of ['wallet_signAuthorization', 'eth_signAuthorization']) {
  n = seen.length;
  r = await rpc(m, [{ contractAddress: DRAINER, chainId: CHAIN, nonce: 0 }]);
  check(`(b) ${m} → refused (-32042) as an EIP-7702 authorization, never passed through`, r.error?.code === -32042 && /EIP-7702 authorization/.test(r.error.message) && since(n, m).length === 0, r.error?.message);
}
for (const m of ['wallet_grantPermissions', 'wallet_requestExecutionPermissions']) {
  n = seen.length;
  r = await rpc(m, [{ chainId: CHAIN_HEX, from: SENDER, to: DRAINER, permission: { type: 'native-token-allowance', data: { allowance: '0x1' } }, rules: [] }]);
  check(`(d) ${m} (ERC-7715) → refused (-32042), never passed through`, r.error?.code === -32042 && /ERC-7715/.test(r.error.message) && since(n, m).length === 0, r.error?.message);
}
r = await rpc('wallet_getCapabilities', [SENDER, [CHAIN_HEX]]);
check('wallet_getCapabilities still passes through (a read)', r.result?.[CHAIN_HEX]?.atomic?.status === 'ready');

// (c) wallet_sendCalls
const batch = (o) => [{ version: '2.0.0', chainId: CHAIN_HEX, from: SENDER, atomicRequired: true, calls: [{ to: RECIP, value: wei(0.25) }], ...o }];
n = seen.length;
r = await rpc('wallet_sendCalls', batch({ atomicRequired: false }));
check('(c) atomicRequired: false → refused (the wallet could stop half way), nothing forwarded', r.error?.code === -32041 && /atomicRequired:false/.test(r.error.message) && since(n, 'wallet_sendCalls').length === 0, r.error?.message);
n = seen.length;
r = await rpc('wallet_sendCalls', [{ version: '2.0.0', chainId: CHAIN_HEX, from: SENDER, calls: [{ to: RECIP, value: wei(0.25) }, { to: RECIP2, value: wei(0.25) }] }]);
const fwd = since(n, 'wallet_sendCalls')[0];
check('(c) a batch without atomicRequired is forwarded WITH atomicRequired: true (decided as one bundle, run as one or refused by the wallet)', r.result?.id === '0xbatch1' && fwd?.params?.[0]?.atomicRequired === true && fwd.params[0].calls.length === 2, JSON.stringify(fwd?.params?.[0] ?? r.error));
n = seen.length;
r = await rpc('wallet_sendCalls', batch({ capabilities: { paymasterService: { url: 'https://paymaster.example/api/key123', optional: true } } }));
check('(c) a paymasterService capability → refused: not trusted for pricing, not forwarded (and the URL with its key is not echoed)', r.error?.code === -32041 && /paymasterService lets the app choose the gas sponsor/.test(r.error.message) && !/key123/.test(r.error.message) && since(n, 'wallet_sendCalls').length === 0, r.error?.message);
r = await rpc('wallet_sendCalls', batch({ calls: [{ to: RECIP, value: wei(0.25), capabilities: { paymasterService: { url: 'https://paymaster.example' } } }] }));
check('(c) a per-call paymasterService capability → refused the same way', r.error?.code === -32041 && /paymasterService/.test(r.error.message), r.error?.message);
r = await rpc('wallet_sendCalls', batch({ capabilities: { auxiliaryFunds: { supported: true } } }));
check('(c) an auxiliaryFunds capability → refused (funds the firewall cannot see)', r.error?.code === -32041 && /auxiliaryFunds/.test(r.error.message), r.error?.message);
r = await rpc('wallet_sendCalls', batch({ calls: [{ to: RECIP, value: '0x1', authorizationList: [{ address: DRAINER, chainId: CHAIN_HEX, nonce: '0x0' }] }] }));
check('(c) a call that carries an authorizationList → refused as a delegation', r.error?.code === -32041 && /run code as your account/.test(r.error.message), r.error?.message);
r = await rpc('wallet_sendCalls', batch({ calls: Array.from({ length: 33 }, () => ({ to: RECIP, value: '0x1' })) }));
check('(c) 33 calls → refused (above the 32-call bound)', r.error?.code === -32041 && /limit of 32/.test(r.error.message), r.error?.message);
n = seen.length;
r = await rpc('wallet_sendCalls', batch({ calls: [{ to: RECIP, value: wei(0.1) }, { to: USDC_BS, data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [SPENDER, MAX] }) }, { to: RECIP2, value: wei(0.1) }] }));
check('(c) the worst call drives the verdict: two clean transfers around an unlimited approve → needs a human (allowance), not forwarded', r.error?.code === -32040 && /allowance/.test(r.error.data?.reason) && since(n, 'wallet_sendCalls').length === 0, JSON.stringify(r.error?.data?.reason));
n = seen.length;
r = await rpc('wallet_sendCalls', batch({ calls: [{ to: RECIP, value: wei(3) }, { to: RECIP2, value: wei(3) }] }));
check('(c) the batch is valued as one bundle: two $3 transfers under a $5 per-transaction limit → parked ($6 together)', r.error?.code === -32040 && /per-transaction limit/.test(r.error.data?.reason) && since(n, 'wallet_sendCalls').length === 0, JSON.stringify(r.error?.data?.reason));
r = await rpc('wallet_sendCalls', batch({ calls: [{ to: RECIP, value: wei(0.1) }, { to: SENDER, data: '0xdeadbeef' }] }));
check('(c) a call into the sending account itself (its delegated code) → refused', r.error?.code === -32041 && /sending account itself/.test(r.error.message), r.error?.message);
// Z-E3: only EIP-5792 2.x batches are forwarded (a 1.x wallet ignores atomicRequired), and only for the simulated chain
n = seen.length;
r = await rpc('wallet_sendCalls', batch({ version: '1.0' }));
check('(c) Z-E3: version "1.0" → refused (a 1.x wallet ignores atomicRequired), nothing forwarded', r.error?.code === -32041 && /version "1\.0" is refused/.test(r.error.message) && since(n, 'wallet_sendCalls').length === 0, JSON.stringify(r.error));
r = await rpc('wallet_sendCalls', batch({ version: '20.0.0' }));
check('(c) Z-E3: version "20.0.0" → refused (not 2.x)', r.error?.code === -32041 && since(n, 'wallet_sendCalls').length === 0, JSON.stringify(r.error));
const { chainId: _c, ...noChain } = batch()[0];
r = await rpc('wallet_sendCalls', [noChain]);
check('(c) Z-E3: no chainId → refused, nothing forwarded', r.error && /"chainId" is required/.test(r.error.message) && since(n, 'wallet_sendCalls').length === 0, JSON.stringify(r.error));
const { version: _v, ...noVersion } = batch()[0];
r = await rpc('wallet_sendCalls', [noVersion]);
const fwdV = since(n, 'wallet_sendCalls')[0];
check('(c) Z-E3: no version → forwarded as version "2.0.0" with atomicRequired: true and the chain id', r.result?.id === '0xbatch1' && fwdV?.params?.[0]?.version === '2.0.0' && fwdV.params[0].atomicRequired === true && fwdV.params[0].chainId === CHAIN_HEX, JSON.stringify(fwdV?.params?.[0]));
n = seen.length;
r = await rpc('wallet_sendCalls', batch({ version: '2.1.0' }));
check('(c) Z-E3: version "2.1.0" → forwarded as sent', r.result?.id === '0xbatch1' && since(n, 'wallet_sendCalls')[0]?.params?.[0]?.version === '2.1.0', JSON.stringify(r));

child1.kill();

// LEEWAY_PROXY_TYPED_DATA=refuse: delegations in typed data are refused outright
{
  const P2 = await freePort();
  const child2 = await startProxy(envFor('p2', { LEEWAY_PROXY_TYPED_DATA: 'refuse' }), P2);
  const r2 = await rpcAt(P2)('eth_signTypedData_v4', [SENDER, typed('Delegation', DELEGATION_TYPES, { delegate: DRAINER, delegator: SENDER, authority: '0x' + 'ff'.repeat(32), caveats: [{ enforcer: RECIP, terms: '0x' }], salt: '1' })]);
  check('LEEWAY_PROXY_TYPED_DATA=refuse: an ERC-7710 delegation is refused outright', r2.error?.code === -32041 && /ERC-7710/.test(r2.error.message), r2.error?.message);
  child2.kill();
}

up.close();
fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} EIP-7702 / EIP-5792 checks passed`);
process.exit(failed ? 1 : 0);
