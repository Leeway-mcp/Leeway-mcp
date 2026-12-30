// A stand-in Base Sepolia node for the offline demo (demo-offline.mjs): the signer's upstream. It answers the reads the
// signer needs to fill a transaction, and RECORDS every eth_sendRawTransaction (decoded) instead of broadcasting it.
// Nothing leaves this machine. With anvil installed, `anvil --chain-id 84532` is a real local chain you can use instead
// (demo-offline.mjs --anvil http://127.0.0.1:8545-of-anvil).
import http from 'node:http';
import { viem } from './viem.mjs';

const { parseTransaction, recoverTransactionAddress, keccak256 } = viem;

/** Starts the node on 127.0.0.1 (a free port). Resolves to { url, sent, close }. */
export async function startMockChain({ chainId = 84532 } = {}) {
  const sent = [];
  const nonces = new Map();
  const answer = async (method, params) => {
    switch (method) {
      case 'eth_chainId': return '0x' + chainId.toString(16);
      case 'eth_blockNumber': return '0x1000';
      case 'eth_getTransactionCount': return '0x' + (nonces.get(String(params[0]).toLowerCase()) ?? 0).toString(16);
      case 'eth_estimateGas': return '0x5208'; // 21000: a plain transfer
      case 'eth_gasPrice': case 'eth_maxPriorityFeePerGas': return '0x3b9aca00'; // 1 gwei
      case 'eth_getBlockByNumber': return { number: '0x1000', hash: '0x' + '11'.repeat(32), baseFeePerGas: '0x3b9aca00', gasLimit: '0x1c9c380', timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16), transactions: [] };
      case 'eth_getBalance': return '0xde0b6b3a7640000'; // 1 ETH
      case 'eth_sendRawTransaction': {
        const raw = params[0];
        const tx = parseTransaction(raw);
        const from = await recoverTransactionAddress({ serializedTransaction: raw });
        const hash = keccak256(raw);
        nonces.set(from.toLowerCase(), (nonces.get(from.toLowerCase()) ?? 0) + 1);
        sent.push({ hash, from, to: tx.to, value: tx.value ?? 0n, nonce: tx.nonce, chainId: tx.chainId });
        return hash;
      }
      case 'eth_getTransactionReceipt': {
        const t = sent.find((x) => x.hash === params[0]);
        return t ? { transactionHash: t.hash, status: '0x1', blockNumber: '0x1001', from: t.from, to: t.to, gasUsed: '0x5208', logs: [] } : null;
      }
      default: throw Object.assign(new Error(`mock chain: ${method} is not implemented`), { code: -32601 });
    }
  };
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', async () => {
      let j;
      try { j = JSON.parse(b); } catch { res.writeHead(400); return res.end(); }
      const one = async (x) => { try { return { jsonrpc: '2.0', id: x.id, result: await answer(x.method, x.params ?? []) }; } catch (e) { return { jsonrpc: '2.0', id: x.id, error: { code: e.code ?? -32000, message: e.message } }; } };
      const out = Array.isArray(j) ? await Promise.all(j.map(one)) : await one(j);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${server.address().port}`, sent, close: () => new Promise((ok) => server.close(() => ok())) };
}
