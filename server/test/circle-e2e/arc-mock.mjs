// TEST-ONLY. A local stand-in for Arc testnet and Circle's Gateway API, for the offline run of the owner's live script
// (scripts/e2e-arc-testnet.mjs --mock, test/circle-e2e-arc.js). It is not an EVM and not Circle: it holds two contracts
// and answers the Gateway API paths the script's test seller calls, with the rules Circle's documentation states.
//
// JSON-RPC (POST /):
//   USDC at 0x3600…0000 (Arc's ERC-20 interface over native USDC, 6 decimals): name() "USDC", version() "2",
//   decimals() 6, symbol(), balanceOf(), allowance(), approve(spender, value) as a signed transaction
//   GatewayWallet at the testnet pin: availableBalance(token, depositor), totalBalance(), deposit(token, value) as a signed
//   transaction (needs the allowance and the balance; the deposit is "observed" `observeAfterMs` later, like Circle
//   observing a finalized block)
//   eth_chainId answers `chainId` (5042002 unless a test asks for another one: the mainnet refusal test uses 5042)
// Gateway API (https://developers.circle.com/openapi/gateway-nanopayments.yaml):
//   GET  /v1/x402/supported            kinds [{ x402Version 2, scheme exact, network eip155:<chainId>, extra { name
//                                      GatewayWalletBatched, version "1", verifyingContract, minValiditySeconds
//                                      604800, assets } }] (the figure the live Arc testnet run read on 2026-12-20)
//   POST /v1/x402/verify | /settle      { paymentPayload, paymentRequirements } -> { isValid | success, ... } with the
//                                      documented error codes: invalid_signature, amount_mismatch,
//                                      authorization_validity_too_short (validBefore < now + 7 days), self_transfer,
//                                      insufficient_balance, nonce_already_used, unsupported_scheme
//   GET  /v1/x402/transfers?nonce=&from=, GET /v1/x402/transfers/{id}   status "received" (nothing is batched here)
// Every request is logged in `calls`. Nothing here talks to any network.
import http from 'node:http';
import crypto from 'node:crypto';
import {
  decodeFunctionData, encodeFunctionResult, parseTransaction, recoverTransactionAddress, recoverTypedDataAddress,
  keccak256, toHex, getAddress, isAddressEqual, parseAbi,
} from 'viem';

export const ARC_USDC = '0x3600000000000000000000000000000000000000';
export const GW_TESTNET = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';
const USDC_ABI = parseAbi([
  'function name() view returns (string)', 'function symbol() view returns (string)', 'function version() view returns (string)',
  'function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)',
  'function approve(address spender, uint256 value) returns (bool)',
]);
const GW_ABI = parseAbi([
  'function availableBalance(address token, address depositor) view returns (uint256)', 'function totalBalance(address token, address depositor) view returns (uint256)',
  'function deposit(address token, uint256 value)',
]);
const TYPES = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] };
const lc = (s) => String(s ?? '').toLowerCase();
const word = (h) => `0x${lc(h).replace(/^0x/, '').padStart(64, '0')}`;
const MIN_VALIDITY_S = 7 * 24 * 3600; // Gateway's minimum on Arc testnet, live 2026-12-20 (docs/E2E-CIRCLE.md)
class Revert extends Error {}

export async function startArcMock({ chainId = 5042002, observeAfterMs = 0, log = () => {} } = {}) {
  const usdc = lc(ARC_USDC), gw = lc(GW_TESTNET);
  const balances = new Map(), allowances = new Map(), deposits = new Map(), pending = [];
  const nonces = new Map(), txs = new Map(), usedNonces = new Set(), transfers = [];
  const calls = [];
  let block = 5000n;
  const bal = (a) => balances.get(lc(a)) ?? 0n;
  const dep = (a) => deposits.get(lc(a)) ?? 0n;
  const observe = () => { const t = Date.now(); for (let i = pending.length - 1; i >= 0; i--) if (pending[i].at <= t) { const p = pending.splice(i, 1)[0]; deposits.set(p.who, dep(p.who) + p.value); } };

  function ethCall({ to, data }) {
    observe();
    if (lc(to) === usdc) {
      const d = decodeFunctionData({ abi: USDC_ABI, data });
      const out = (v) => encodeFunctionResult({ abi: USDC_ABI, functionName: d.functionName, result: v });
      switch (d.functionName) {
        case 'name': return out('USDC');
        case 'symbol': return out('USDC');
        case 'version': return out('2');
        case 'decimals': return out(6);
        case 'balanceOf': return out(bal(d.args[0]));
        case 'allowance': return out(allowances.get(`${lc(d.args[0])}:${lc(d.args[1])}`) ?? 0n);
        default: throw new Revert('');
      }
    }
    if (lc(to) === gw) {
      const d = decodeFunctionData({ abi: GW_ABI, data });
      const out = (v) => encodeFunctionResult({ abi: GW_ABI, functionName: d.functionName, result: v });
      if (d.functionName === 'availableBalance' || d.functionName === 'totalBalance') return out(lc(d.args[0]) === usdc ? dep(d.args[1]) : 0n);
      throw new Revert('');
    }
    return '0x';
  }

  async function sendRaw(raw) {
    const tx = parseTransaction(raw);
    const from = lc(await recoverTransactionAddress({ serializedTransaction: raw }));
    if (Number(tx.chainId) !== chainId) throw Object.assign(new Error('invalid chain id'), { code: -32000 });
    const expected = nonces.get(from) ?? 0;
    if (Number(tx.nonce ?? 0) !== expected) throw Object.assign(new Error('nonce mismatch'), { code: -32000 });
    if ((tx.maxFeePerGas ?? tx.gasPrice ?? 0n) < 20_000_000_000n) throw Object.assign(new Error('transaction underpriced: maxFeePerGas below 20 gwei'), { code: -32000 });
    nonces.set(from, expected + 1);
    const hash = keccak256(raw);
    block += 1n;
    let status = '0x1';
    try {
      if (lc(tx.to) === usdc) {
        const d = decodeFunctionData({ abi: USDC_ABI, data: tx.data });
        if (d.functionName !== 'approve') throw new Revert('only approve is executed on USDC here');
        allowances.set(`${from}:${lc(d.args[0])}`, d.args[1]);
      } else if (lc(tx.to) === gw) {
        const d = decodeFunctionData({ abi: GW_ABI, data: tx.data });
        if (d.functionName !== 'deposit') throw new Revert('only deposit is executed on the GatewayWallet here');
        const [token, value] = d.args;
        if (lc(token) !== usdc) throw new Revert('unsupported token');
        const k = `${from}:${gw}`;
        if ((allowances.get(k) ?? 0n) < value) throw new Revert('ERC20: insufficient allowance');
        if (bal(from) < value) throw new Revert('ERC20: transfer amount exceeds balance');
        allowances.set(k, (allowances.get(k) ?? 0n) - value);
        balances.set(from, bal(from) - value);
        pending.push({ who: from, value, at: Date.now() + observeAfterMs });
      } else throw new Revert('no code at target');
    } catch (e) {
      if (!(e instanceof Revert)) throw e;
      status = '0x0';
      log(`arc mock: tx ${hash} reverted: ${e.message}`);
    }
    const receipt = { transactionHash: hash, transactionIndex: '0x0', blockHash: word(toHex(block)), blockNumber: toHex(block), from, to: lc(tx.to), cumulativeGasUsed: '0x186a0', gasUsed: '0x186a0', effectiveGasPrice: toHex(20_000_000_000n), contractAddress: null, logs: [], logsBloom: `0x${'0'.repeat(512)}`, status, type: '0x2' };
    txs.set(hash, receipt);
    return hash;
  }

  const blockObj = () => ({ number: toHex(block), hash: word(toHex(block)), parentHash: word(toHex(block - 1n)), timestamp: toHex(Math.floor(Date.now() / 1000)), baseFeePerGas: toHex(20_000_000_000n), gasLimit: '0x1c9c380', gasUsed: '0x0', miner: `0x${'0'.repeat(40)}`, transactions: [], difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', logsBloom: `0x${'0'.repeat(512)}`, nonce: '0x0000000000000000', sha3Uncles: word('0x0'), size: '0x0', stateRoot: word('0x0'), transactionsRoot: word('0x0'), receiptsRoot: word('0x0'), uncles: [], mixHash: word('0x0') });
  async function rpc(m) {
    const p = m.params ?? [];
    switch (m.method) {
      case 'eth_chainId': return toHex(chainId);
      case 'net_version': return String(chainId);
      case 'eth_blockNumber': return toHex(block);
      case 'eth_getBlockByNumber': return blockObj();
      case 'eth_gasPrice': return toHex(20_000_000_000n);
      case 'eth_maxPriorityFeePerGas': return toHex(1_000_000_000n);
      case 'eth_getBalance': return toHex(bal(p[0]) * 10n ** 12n); // native USDC, 18 decimals
      case 'eth_getCode': return [usdc, gw].includes(lc(p[0])) ? '0x6080604052' : '0x';
      case 'eth_getTransactionCount': return toHex(nonces.get(lc(p[0])) ?? 0);
      case 'eth_estimateGas': return '0x186a0';
      case 'eth_call': return ethCall({ to: p[0].to, data: p[0].data ?? p[0].input });
      case 'eth_sendRawTransaction': return sendRaw(p[0]);
      case 'eth_getTransactionReceipt': return txs.get(lc(p[0])) ?? null;
      default: throw Object.assign(new Error(`arc mock: ${m.method} not implemented`), { code: -32601 });
    }
  }

  /* ---------------- Gateway API ---------------- */
  const network = `eip155:${chainId}`;
  async function check(body, settle) {
    const pp = body?.paymentPayload, req = body?.paymentRequirements;
    const fail = (reason) => (settle ? { success: false, errorReason: reason, transaction: '', network } : { isValid: false, invalidReason: reason });
    if (!pp || !req || pp.x402Version !== 2) return fail('invalid_payload');
    if (req.scheme !== 'exact' || req.extra?.name !== 'GatewayWalletBatched') return fail('unsupported_scheme');
    const a = pp.payload?.authorization, sig = pp.payload?.signature;
    if (!a || typeof sig !== 'string') return fail('invalid_payload');
    let signer;
    try {
      signer = await recoverTypedDataAddress({ domain: { name: 'GatewayWalletBatched', version: '1', chainId, verifyingContract: getAddress(GW_TESTNET) }, types: TYPES, primaryType: 'TransferWithAuthorization', message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce }, signature: sig });
    } catch { return fail('invalid_signature'); }
    if (!isAddressEqual(signer, a.from)) return fail('invalid_signature');
    if (String(a.value) !== String(req.amount)) return fail('amount_mismatch');
    if (lc(a.to) !== lc(req.payTo)) return fail('invalid_payload');
    if (lc(a.from) === lc(a.to)) return fail('self_transfer');
    if (Number(a.validBefore) < Math.floor(Date.now() / 1000) + MIN_VALIDITY_S) return fail('authorization_validity_too_short');
    if (usedNonces.has(`${lc(a.from)}:${lc(a.nonce)}`)) return fail('nonce_already_used');
    observe();
    if (dep(a.from) < BigInt(a.value)) return fail('insufficient_balance');
    if (!settle) return { isValid: true, payer: getAddress(a.from) };
    usedNonces.add(`${lc(a.from)}:${lc(a.nonce)}`);
    deposits.set(lc(a.from), dep(a.from) - BigInt(a.value));
    const t = { id: crypto.randomUUID(), status: 'received', from: getAddress(a.from), to: getAddress(a.to), value: String(a.value), nonce: lc(a.nonce), network, token: 'USDC', createdAt: new Date().toISOString() };
    transfers.push(t);
    return { success: true, transaction: t.id, network, payer: getAddress(a.from) };
  }
  async function gatewayApi(method, url, body) {
    if (method === 'GET' && url.pathname === '/v1/x402/supported') return { kinds: [{ x402Version: 2, scheme: 'exact', network, extra: { name: 'GatewayWalletBatched', version: '1', verifyingContract: GW_TESTNET, minValiditySeconds: MIN_VALIDITY_S, assets: [{ address: ARC_USDC, symbol: 'USDC', decimals: 6 }] } }] };
    if (method === 'POST' && url.pathname === '/v1/x402/verify') return check(body, false);
    if (method === 'POST' && url.pathname === '/v1/x402/settle') return check(body, true);
    if (method === 'GET' && url.pathname === '/v1/x402/transfers') {
      const q = url.searchParams;
      return { transfers: transfers.filter((t) => (!q.get('nonce') || t.nonce === lc(q.get('nonce'))) && (!q.get('from') || lc(t.from) === lc(q.get('from')))) };
    }
    const m = /^\/v1\/x402\/transfers\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (method === 'GET' && m) return transfers.find((t) => t.id === m[1]) ?? null;
    return undefined;
  }

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { res.writeHead(400).end(); return; }
      if (url.pathname.startsWith('/v1/x402/')) {
        calls.push({ api: `${req.method} ${url.pathname}` });
        const out = await gatewayApi(req.method, url, body);
        if (out === undefined || out === null) { res.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"not found"}'); return; }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
        return;
      }
      const one = async (m) => {
        calls.push({ method: m.method });
        try { return { jsonrpc: '2.0', id: m.id, result: await rpc(m) }; } catch (e) {
          if (e instanceof Revert) return { jsonrpc: '2.0', id: m.id, error: { code: 3, message: `execution reverted${e.message ? `: ${e.message}` : ''}`, data: '0x' } };
          return { jsonrpc: '2.0', id: m.id, error: { code: e.code ?? -32603, message: String(e.message ?? e) } };
        }
      };
      const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  log(`arc mock: chain ${chainId} and Gateway API on ${url}`);
  return {
    url, chainId, calls, transfers,
    mint: (a, amount) => { balances.set(lc(a), bal(a) + BigInt(amount)); },
    state: () => ({ balances: Object.fromEntries([...balances].map(([k, v]) => [k, v.toString()])), deposits: Object.fromEntries([...deposits].map(([k, v]) => [k, v.toString()])), transfers: transfers.length }),
    close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}
