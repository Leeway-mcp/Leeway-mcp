// A minimal ERC-4337 bundler for the fork run (EntryPoint v0.6, which Coinbase Smart Wallet v1.1 uses).
// It is NOT a production bundler: no mempool, no ERC-7562 validation rules, no reputation, one user operation per
// bundle. It exists so Leeway's smart account mode (wallet.js: viem bundler client, LEEWAY_BUNDLER_URL) runs unchanged
// against the anvil fork: every user operation Leeway signs is executed by the real EntryPoint deployed on Base Sepolia
// (EntryPoint.handleOps, sent from an anvil dev account acting as the bundler), exactly as a public bundler would.
//
//   eth_chainId, eth_supportedEntryPoints
//   eth_estimateUserOperationGas   fixed, generous limits (the account prefunds them; unused gas stays in its deposit)
//   eth_sendUserOperation          eth_call of handleOps first (a validation failure is a JSON-RPC error, nothing is
//                                  mined, like a bundler refusing it), then the handleOps transaction; returns the hash
//   eth_getUserOperationReceipt    built from the handleOps receipt and its UserOperationEvent
//   eth_getUserOperationByHash     the stored operation
import http from 'node:http';
import { createPublicClient, http as viemHttp, encodeFunctionData, decodeEventLog, decodeErrorResult, concat, toHex } from 'viem';
import { entryPoint06Abi, entryPoint06Address, getUserOperationHash } from 'viem/account-abstraction';

const GAS = { preVerificationGas: 100_000n, verificationGasLimit: 1_500_000n, callGasLimit: 2_000_000n };

/** Starts the bundler. `rpc`: the anvil URL; `bundlerAccount`: an unlocked anvil dev account (sends handleOps, gets the fees). */
export async function startBundler({ rpc, chainId, bundlerAccount, log = () => {} }) {
  const client = createPublicClient({ transport: viemHttp(rpc, { timeout: 60_000 }) });
  const ops = new Map(); // userOpHash -> { op, txHash }
  const node = (method, params = []) => client.request({ method, params });

  const toStruct = (u) => ({
    sender: u.sender, nonce: BigInt(u.nonce),
    initCode: u.initCode ?? (u.factory ? concat([u.factory, u.factoryData || '0x']) : '0x'),
    callData: u.callData, callGasLimit: BigInt(u.callGasLimit), verificationGasLimit: BigInt(u.verificationGasLimit),
    preVerificationGas: BigInt(u.preVerificationGas), maxFeePerGas: BigInt(u.maxFeePerGas), maxPriorityFeePerGas: BigInt(u.maxPriorityFeePerGas),
    paymasterAndData: u.paymasterAndData ?? '0x', signature: u.signature,
  });
  const failedOp = (e) => {
    for (let x = e; x; x = x.cause) {
      const d = typeof x.data === 'string' ? x.data : typeof x.data?.data === 'string' ? x.data.data : null;
      if (d && d.length >= 10) { try { const r = decodeErrorResult({ abi: entryPoint06Abi, data: d }); return `${r.errorName}(${r.args.map(String).join(', ')})`; } catch { /* not an EntryPoint error */ } }
    }
    return String(e.shortMessage || e.message).split('\n')[0];
  };

  async function send([u, ep]) {
    if (String(ep).toLowerCase() !== entryPoint06Address.toLowerCase()) throw rpcError(-32602, `unsupported entry point ${ep}`);
    const op = toStruct(u);
    const hash = getUserOperationHash({ userOperation: op, entryPointAddress: entryPoint06Address, entryPointVersion: '0.6', chainId });
    const data = encodeFunctionData({ abi: entryPoint06Abi, functionName: 'handleOps', args: [[op], bundlerAccount] });
    try { await node('eth_call', [{ from: bundlerAccount, to: entryPoint06Address, data }, 'latest']); } catch (e) { throw rpcError(-32500, `user operation rejected in validation: ${failedOp(e)}`); }
    const txHash = await node('eth_sendTransaction', [{ from: bundlerAccount, to: entryPoint06Address, data, gas: toHex(8_000_000n) }]);
    ops.set(hash, { op: u, txHash });
    log(`bundler: user operation ${hash} -> handleOps ${txHash}`);
    return hash;
  }

  async function receipt([hash]) {
    const hit = ops.get(hash);
    if (!hit) return null;
    const r = await node('eth_getTransactionReceipt', [hit.txHash]);
    if (!r) return null;
    let ev = null, reason = '0x';
    for (const l of r.logs) {
      if (l.address.toLowerCase() !== entryPoint06Address.toLowerCase()) continue;
      try {
        const d = decodeEventLog({ abi: entryPoint06Abi, data: l.data, topics: l.topics });
        if (d.args.userOpHash !== hash) continue;
        if (d.eventName === 'UserOperationEvent') ev = d.args;
        if (d.eventName === 'UserOperationRevertReason') reason = d.args.revertReason;
      } catch { /* another EntryPoint event */ }
    }
    if (!ev) return null;
    return {
      userOpHash: hash, entryPoint: entryPoint06Address, sender: ev.sender, nonce: toHex(ev.nonce), paymaster: ev.paymaster,
      actualGasCost: toHex(ev.actualGasCost), actualGasUsed: toHex(ev.actualGasUsed), success: ev.success, reason,
      logs: r.logs, receipt: r,
    };
  }

  const handlers = {
    eth_chainId: async () => toHex(chainId),
    eth_supportedEntryPoints: async () => [entryPoint06Address],
    eth_estimateUserOperationGas: async () => ({ preVerificationGas: toHex(GAS.preVerificationGas), verificationGasLimit: toHex(GAS.verificationGasLimit), callGasLimit: toHex(GAS.callGasLimit) }),
    eth_sendUserOperation: send,
    eth_getUserOperationReceipt: receipt,
    eth_getUserOperationByHash: async ([hash]) => {
      const hit = ops.get(hash);
      if (!hit) return null;
      const r = await node('eth_getTransactionReceipt', [hit.txHash]);
      return { userOperation: hit.op, entryPoint: entryPoint06Address, transactionHash: hit.txHash, blockHash: r?.blockHash ?? null, blockNumber: r?.blockNumber ?? null };
    },
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400); return res.end(); }
      const one = async (m) => {
        try {
          const h = handlers[m.method];
          // anything else a bundler client asks (fees, code, nonces) is a node question: the fork answers it
          const result = h ? await h(m.params || []) : await node(m.method, m.params || []);
          return { jsonrpc: '2.0', id: m.id, result };
        } catch (e) {
          return { jsonrpc: '2.0', id: m.id, error: { code: e.rpcCode ?? -32603, message: String(e.shortMessage || e.message).split('\n')[0] } };
        }
      };
      const out = Array.isArray(msg) ? await Promise.all(msg.map(one)) : await one(msg);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, ops, close: () => new Promise((r) => server.close(r)) };
}

function rpcError(code, message) { return Object.assign(new Error(message), { rpcCode: code }); }
