// Allowance Guard calldata (site/app/screens/allowances/calldata.js), offline: every revoke shape encodes as viem does
// and decodes back, leeway-mcp's own screening (server/src/sanctions-core.js revokeShape) reads each one as a revoke,
// and decode() refuses everything that is not a plain revoke (a grant, approved = true, extra bytes, a dirty address
// word, a Permit2 call to another contract). The in-wallet link round-trips and refuses tampering.
// Run: node site/app/screens/allowances/test/calldata.test.mjs   (viem from community/node_modules or server/node_modules)
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as C from '../calldata.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../../..');
const { revokeShape } = await import(pathToFileURL(path.join(root, 'server/src/sanctions-core.js')).href);
let viem = null;
for (const base of ['community', 'server']) { try { viem = await import(pathToFileURL(createRequire(path.join(root, base, 'package.json')).resolve('viem')).href); break; } catch { /* next */ } }

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); if (ok) passed++; else failed++; };
const T = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', S = '0x7a250d5630b4cf539739df2c5dacb4c659f2488d', N = '0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d', O = '0x1e0049783f008a0085193e00003d00cd54003c71';
const ABI = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'setApprovalForAll', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'bool' }], outputs: [] },
];
const P2 = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint160' }, { type: 'uint48' }], outputs: [] },
  { type: 'function', name: 'lockdown', stateMutability: 'nonpayable', inputs: [{ type: 'tuple[]', components: [{ type: 'address', name: 'token' }, { type: 'address', name: 'spender' }] }], outputs: [] },
];

const e = C.erc20Revoke(T, S), n = C.nftRevoke(N, O), p = C.permit2Revoke(T, S), l = C.permit2Lockdown([{ token: T, spender: S }, { token: N, spender: O }]);
if (viem) {
  check('selectors are the keccak of the signatures', C.SEL.approve === viem.toFunctionSelector('approve(address,uint256)') && C.SEL.setApprovalForAll === viem.toFunctionSelector('setApprovalForAll(address,bool)') && C.SEL.permit2Approve === viem.toFunctionSelector('approve(address,address,uint160,uint48)') && C.SEL.lockdown === viem.toFunctionSelector('lockdown((address,address)[])'));
  check('approve(spender, 0) = viem', e.data === viem.encodeFunctionData({ abi: ABI, functionName: 'approve', args: [S, 0n] }) && e.to === T);
  check('setApprovalForAll(operator, false) = viem', n.data === viem.encodeFunctionData({ abi: ABI, functionName: 'setApprovalForAll', args: [O, false] }) && n.to === N);
  check('Permit2 approve(token, spender, 0, 0) = viem, sent to Permit2', p.data === viem.encodeFunctionData({ abi: P2, functionName: 'approve', args: [T, S, 0n, 0] }) && p.to === C.PERMIT2);
  check('Permit2 lockdown((token, spender)[]) = viem', l.data === viem.encodeFunctionData({ abi: P2, functionName: 'lockdown', args: [[{ token: T, spender: S }, { token: N, spender: O }]] }));
  const back = viem.decodeFunctionData({ abi: P2, data: l.data });
  check('lockdown decodes back with viem (two pairs)', back.args[0].length === 2 && back.args[0][1].spender.toLowerCase() === O);
} else check('viem available for the encoding checks (community/ or server/ node_modules)', false);

check('sanctions-core revokeShape reads all four as revokes', revokeShape(e.to, e.data)?.kind === 'approve0' && revokeShape(n.to, n.data)?.kind === 'approvalForAll' && revokeShape(p.to, p.data)?.kind === 'permit2' && revokeShape(l.to, l.data)?.kind === 'lockdown' && revokeShape(l.to, l.data).pairs.length === 2);
check('decode reads each back with its arguments', C.decode(e.to, e.data).args[0].value === S && C.decode(n.to, n.data).args[1].value === 'false' && C.decode(p.to, p.data).args.map((a) => a.value).join() === `${T},${S},0,0` && C.decode(l.to, l.data).pairs[1].token === N);
check('describe: one readable line', C.describe(C.decode(e.to, e.data)) === 'approve(0x7a25…488d, 0)' && C.describe(C.decode(p.to, p.data)) === 'Permit2.approve(0xa0b8…eb48, 0x7a25…488d, 0, 0)' && C.describe(C.decode(l.to, l.data)) === 'Permit2 lockdown of 2 allowances');

// refusals: anything that grants, moves or carries more
const word = (n2) => BigInt(n2).toString(16).padStart(64, '0');
const refusals = [
  ['approve with a non-zero amount (a grant)', T, `${C.SEL.approve}${word(BigInt(S))}${word(1)}`],
  ['approve with an unlimited amount', T, `${C.SEL.approve}${word(BigInt(S))}${'f'.repeat(64)}`],
  ['setApprovalForAll(operator, true)', N, `${C.SEL.setApprovalForAll}${word(BigInt(O))}${word(1)}`],
  ['extra bytes after a revoke', T, `${e.data}00`],
  ['a dirty address word', T, `${C.SEL.approve}${'1'.repeat(24)}${S.slice(2)}${word(0)}`],
  ['the zero address as spender', T, `${C.SEL.approve}${word(0)}${word(0)}`],
  ['Permit2 approve sent to another contract', T, p.data],
  ['Permit2 approve with an amount', C.PERMIT2, `${C.SEL.permit2Approve}${word(BigInt(T))}${word(BigInt(S))}${word(5)}${word(0)}`],
  ['transfer(address,uint256)', T, `0xa9059cbb${word(BigInt(S))}${word(0)}`],
  ['transferFrom', T, `0x23b872dd${word(BigInt(S))}${word(BigInt(S))}${word(0)}`],
  ['increaseAllowance', T, `0x39509351${word(BigInt(S))}${word(0)}`],
  ['lockdown with a wrong count', C.PERMIT2, l.data.slice(0, 10 + 64) + word(3) + l.data.slice(10 + 128)],
  ['not hex', T, '0xzz'],
];
check('decode refuses everything that is not a plain revoke', refusals.every(([, to, d]) => C.decode(to, d) === null), refusals.filter(([, to, d]) => C.decode(to, d) !== null).map((r) => r[0]).join('; '));
check('builders refuse bad addresses', [() => C.erc20Revoke('0x12', S), () => C.nftRevoke(N, '0x' + '0'.repeat(40)), () => C.permit2Lockdown([]), () => C.permit2Lockdown(Array.from({ length: 65 }, () => ({ token: T, spender: S })))].every((f) => { try { f(); return false; } catch { return true; } }));

// rows from the server, checked here
const row = (kind, token, spender, revoke) => ({ id: `${kind}:${token}:${spender}`, kind, token: { address: token }, spender: { address: spender }, revoke });
const good = row('erc20', T, S, { chainId: 1, to: e.to, data: e.data, value: '0x0' });
check('verifyRow: the server revoke matches the one built here', C.verifyRow(good, 1).ok && C.verifyRow(good, 1).tx.chainId === 1);
check('verifyRow: a server revoke for another spender is refused', !C.verifyRow(row('erc20', T, S, { chainId: 1, to: T, data: C.erc20Revoke(T, O).data }), 1).ok);
check('verifyRow: a server revoke on another chain is refused', !C.verifyRow(good, 8453).ok);
check('verifyRow: no revoke -> not ok', !C.verifyRow(row('erc20', T, S, null), 1).ok);

// batches: Permit2 rows of a chain go together
const items = [{ chainId: 1, row: good }, { chainId: 1, row: row('permit2', T, S) }, { chainId: 1, row: row('permit2', N, O) }, { chainId: 1, row: row('nft', N, O) }, { chainId: 8453, row: row('permit2', T, S) }];
const b = C.batchTxs(items);
check('batch: one tx per ERC-20 and NFT row, one lockdown for two Permit2 rows, a single Permit2 row is a plain approve', b.length === 4 && b.filter((t) => t.decoded.kind === 'lockdown').length === 1 && b.find((t) => t.decoded.kind === 'lockdown').rows.length === 2 && b.find((t) => t.chainId === 8453).decoded.kind === 'permit2');
check('batch: every tx decodes as a revoke', b.every((t) => t.decoded && revokeShape(t.to, t.data)));

// EIP-681
check('EIP-681: ethereum:<token>@<chain>/approve?address=<spender>&uint256=0 for ERC-20 only', C.eip681({ chainId: 1, ...e }) === `ethereum:${T}@1/approve?address=${S}&uint256=0` && C.eip681({ chainId: 1, ...n }) === null);

// the in-wallet link
const owner = '0x5eed00000000000000000000000000000000a11c';
const txs = b.map((t) => ({ chainId: t.chainId, to: t.to, data: t.data }));
const s = C.encodePayload(owner, txs);
const back = C.parsePayload(`#${s}`);
check('payload: round trip (owner, chain ids, calls)', back && back.owner === owner && back.txs.length === 4 && back.txs.every((t, i) => t.data === txs[i].data && t.chainId === txs[i].chainId));
const grant = `1-${T}-${C.SEL.approve}${word(BigInt(S))}${'f'.repeat(64)}`;
check('payload: a link with a grant among revokes is refused as a whole', C.parsePayload(`${s}~${grant}`) === null);
check('payload: tampered owner, chain id, odd characters, too many calls -> refused', C.parsePayload(s.replace(owner, '0x12')) === null && C.parsePayload(s.replace(/\.1-/, '.0-')) === null && C.parsePayload(`${s}<script>`) === null && C.parsePayload(`v1.${owner}.${Array.from({ length: C.MAX_BATCH + 1 }, () => `1-${e.to}-${e.data}`).join('~')}`) === null);
check('payload: encode refuses a non-revoke', (() => { try { C.encodePayload(owner, [{ chainId: 1, to: T, data: `${C.SEL.approve}${word(BigInt(S))}${word(1)}` }]); return false; } catch { return true; } })());
const links = C.walletLinks(`https://leeway.icu/app/screens/allowances/wallet/index.html#${s}`);
check('wallet links: MetaMask dapp link keeps path and fragment; Trust and Coinbase carry the URL encoded', links.metamask === `https://metamask.app.link/dapp/leeway.icu/app/screens/allowances/wallet/index.html#${s}` && decodeURIComponent(links.trust.split('url=')[1]).endsWith(s) && links.coinbase.startsWith('https://go.cb-w.com/dapp?cb_url=https%3A%2F%2Fleeway.icu'));
check('wallet links: a non-https page is refused (except a local test server)', (() => { try { C.walletLinks('http://leeway.icu/x'); return false; } catch { return true; } })() && Boolean(C.walletLinks('http://127.0.0.1:8080/x').metamask));

console.log(`\nAllowance Guard calldata: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
