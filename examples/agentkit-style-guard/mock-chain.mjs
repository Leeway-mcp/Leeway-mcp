// A fake Base Sepolia node for the offline demo: it answers the reads a viem wallet makes before it sends (chain id,
// nonce, gas, fees, blocks), records every eth_sendRawTransaction it receives and returns a receipt for it. It holds
// no key and broadcasts nothing. The Leeway Firewall uses it as its upstream, so what it records is exactly what the
// firewall let through. Its base fee rises a little with every block read, as on a live chain, so a wallet that
// re-signs a retried transaction produces different bytes.
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'package.json'));
const { keccak256, parseTransaction, recoverTransactionAddress } = require('viem');

export const CHAIN_ID = 84532; // Base Sepolia
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const BASE_FEE = 1_000_000_000n; // 1 gwei, plus 1000 wei per block read
const TIP = 100_000_000n;

export async function startMockChain() {
  const sent = []; // { hash, from, to, value, data, raw }
  const methods = []; // every method the node was asked, in order
  let tick = 0;
  const baseFee = () => BASE_FEE + BigInt(tick) * 1000n;
  const nonces = new Map();
  const block = (n) => ({
    number: hex(n), hash: `0x${'ab'.repeat(32)}`, parentHash: `0x${'cd'.repeat(32)}`, timestamp: hex(Math.floor(Date.now() / 1000)),
    baseFeePerGas: hex(baseFee()), gasLimit: hex(30_000_000), gasUsed: '0x0', miner: `0x${'00'.repeat(20)}`, difficulty: '0x0', totalDifficulty: '0x0',
    extraData: '0x', logsBloom: `0x${'00'.repeat(256)}`, nonce: '0x0000000000000000', sha3Uncles: `0x${'00'.repeat(32)}`, size: '0x1',
    stateRoot: `0x${'00'.repeat(32)}`, receiptsRoot: `0x${'00'.repeat(32)}`, transactionsRoot: `0x${'00'.repeat(32)}`, mixHash: `0x${'00'.repeat(32)}`,
    transactions: [], uncles: [],
  });
  const answer = async ({ method, params = [] }) => {
    methods.push(method);
    switch (method) {
      case 'eth_chainId': return { result: hex(CHAIN_ID) };
      case 'net_version': return { result: String(CHAIN_ID) };
      case 'eth_blockNumber': return { result: hex(100 + sent.length) };
      case 'eth_getBlockByNumber': tick++; return { result: block(100 + sent.length) };
      case 'eth_gasPrice': return { result: hex(baseFee() + TIP) };
      case 'eth_maxPriorityFeePerGas': return { result: hex(TIP) };
      case 'eth_estimateGas': return { result: hex(params[0]?.data && params[0].data !== '0x' ? 60_000 : 21_000) };
      case 'eth_getTransactionCount': return { result: hex(nonces.get(String(params[0]).toLowerCase()) ?? 0) };
      case 'eth_getBalance': return { result: hex(10n ** 19n) };
      case 'eth_getCode': return { result: '0x' };
      case 'eth_call': return { result: `0x${'00'.repeat(32)}` };
      case 'eth_sendRawTransaction': {
        const raw = params[0];
        const tx = parseTransaction(raw);
        const from = (await recoverTransactionAddress({ serializedTransaction: raw })).toLowerCase();
        const hash = keccak256(raw);
        if (!sent.some((s) => s.hash === hash)) {
          sent.push({ hash, from, to: tx.to?.toLowerCase() ?? null, value: tx.value ?? 0n, data: tx.data ?? '0x', raw });
          nonces.set(from, (nonces.get(from) ?? 0) + 1);
        }
        return { result: hash };
      }
      case 'eth_getTransactionReceipt': {
        const i = sent.findIndex((s) => s.hash === params[0]);
        if (i < 0) return { result: null };
        const s = sent[i];
        return { result: {
          transactionHash: s.hash, transactionIndex: '0x0', blockHash: `0x${'ab'.repeat(32)}`, blockNumber: hex(101 + i), from: s.from, to: s.to,
          cumulativeGasUsed: '0x5208', gasUsed: '0x5208', effectiveGasPrice: hex(baseFee() + TIP), contractAddress: null, logs: [],
          logsBloom: `0x${'00'.repeat(256)}`, status: '0x1', type: '0x2',
        } };
      }
      default: return { error: { code: -32601, message: `mock chain: ${method} is not implemented` } };
    }
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      let out;
      try {
        const j = JSON.parse(body);
        out = Array.isArray(j) ? await Promise.all(j.map(async (x) => ({ jsonrpc: '2.0', id: x.id, ...(await answer(x)) })))
          : { jsonrpc: '2.0', id: j.id, ...(await answer(j)) };
      } catch (e) {
        out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: `mock chain: ${e.message}` } };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${server.address().port}`, sent, methods, close: () => new Promise((ok) => server.close(ok)) };
}
