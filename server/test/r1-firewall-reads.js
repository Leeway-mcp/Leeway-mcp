// Break Leeway Round 1, report 88: the Firewall passed through every eth_* / net_* / web3_* method (a prefix pattern), so
// eth_decrypt, eth_getEncryptionPublicKey (they use the node's key), eth_cancelPrivateTransaction and eth_submitWork
// reached the key-holding upstream ungated. Now only an explicit list of reads passes. In process and through the real
// proxy (test/fixtures/proxy-harness.mjs: fake upstream, throwaway key, isolated state; offline).
import { proxyHarness } from './fixtures/proxy-harness.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const { passThrough } = await import('../src/firewall.js');
for (const m of ['eth_decrypt', 'eth_getEncryptionPublicKey', 'eth_cancelPrivateTransaction', 'eth_submitWork', 'eth_submitHashrate', 'eth_sendBundle', 'eth_callBundle', 'eth_unknownMethod', 'net_addPeer', 'web3_anything']) {
  check(`${m} is not passed through`, !passThrough(m).ok, passThrough(m).why);
}
for (const m of ['eth_chainId', 'eth_blockNumber', 'eth_call', 'eth_getLogs', 'eth_getBalance', 'eth_getCode', 'eth_estimateGas', 'eth_feeHistory', 'eth_gasPrice', 'eth_getTransactionReceipt', 'eth_getTransactionCount', 'eth_simulateV1', 'eth_accounts', 'net_version', 'web3_clientVersion', 'debug_traceTransaction', 'trace_block', 'wallet_getCapabilities']) {
  check(`the read ${m} still passes`, passThrough(m).ok);
}

const h = await proxyHarness('leeway-r1-reads-');
try {
  const A = await h.start('a');
  for (const m of ['eth_decrypt', 'eth_getEncryptionPublicKey', 'eth_cancelPrivateTransaction', 'eth_submitWork']) {
    const before = h.seen.length;
    const r = await h.rpc(A.port, m, m === 'eth_decrypt' ? ['0x00', h.sender] : [h.sender]);
    check(`proxy: ${m} is refused (-32042) and never forwarded`, !h.seen.slice(before).includes(m) && r.error?.code === -32042, JSON.stringify(r.error?.message ?? r.result).slice(0, 200));
  }
  const b0 = h.seen.length;
  const rd = await h.rpc(A.port, 'eth_getBalance', [h.sender, 'latest']);
  check('proxy: a read (eth_getBalance) is still forwarded', h.seen.slice(b0).includes('eth_getBalance') && rd.result === '0x0', JSON.stringify(rd));
} finally { await h.close(); }

console.log(failed ? `\n${failed} check(s) failed` : '\nall Firewall read-list checks pass');
// exitCode, not process.exit(): the fetch client's sockets close on their own (an exit while they close can trip a libuv assertion on Windows)
process.exitCode = failed ? 1 : 0;
