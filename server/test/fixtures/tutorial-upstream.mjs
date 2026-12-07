// Test fixture for test/tutorials.js: a local stand-in for the public Base Sepolia node the tutorials name
// (https://base-sepolia-rpc.publicnode.com), as the Leeway Firewall's upstream. It answers what that node answers:
// the chain id, a few reads, and "unknown account" for an eth_sendTransaction (the node holds no keys).
// Runs as its own process (the test runs commands synchronously) and prints its port on the first line.
import http from 'node:http';

const ANSWERS = {
  eth_chainId: { result: '0x14a34' }, eth_blockNumber: { result: '0x1000' }, eth_getTransactionCount: { result: '0x0' },
  eth_gasPrice: { result: '0x3b9aca00' }, eth_maxPriorityFeePerGas: { result: '0x3b9aca00' }, eth_estimateGas: { result: '0x5208' },
  eth_getBalance: { result: '0xde0b6b3a7640000' }, eth_getBlockByNumber: { result: { number: '0x1000', baseFeePerGas: '0x3b9aca00', timestamp: '0x1' } },
  eth_sendTransaction: { error: { code: -32602, message: 'unknown account' } },
};
const server = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(b); } catch { /* answered below */ }
    const r = ANSWERS[j.method] ?? { error: { code: -32601, message: `the method ${j.method} does not exist/is not available` } };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id ?? null, ...r }));
  });
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
process.stdin.on('end', () => process.exit(0)); // the test closes stdin (or exits): stop
process.stdin.resume();
