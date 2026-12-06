// TEST-ONLY. A minimal local JSON-RPC chain for the MPP end-to-end run (test/mpp-e2e/run.mjs). It is not an EVM: it
// holds one contract, Circle's FiatToken USDC at its pinned Base Sepolia address, and implements what an EIP-3009
// settlement touches with the semantics of FiatTokenV2_2 (the deployed contract):
//
//   name() "USDC", symbol(), version() "2", decimals() 6, DOMAIN_SEPARATOR(), balanceOf(), authorizationState()
//   transferWithAuthorization(from, to, value, validAfter, validBefore, nonce, v, r, s), as eth_call (static: every
//   check, no state change) and as a signed transaction (eth_sendRawTransaction from any sender who pays "gas"):
//     block.timestamp > validAfter            "FiatTokenV2: authorization is not yet valid"
//     block.timestamp < validBefore           "FiatTokenV2: authorization is expired"
//     nonce unused for `from`                 "FiatTokenV2: authorization is used or canceled"
//     EIP-712 signature recovers to `from`    "FiatTokenV2: invalid signature" (domain: name, version, chainId, contract)
//     balance >= value, to != 0               "ERC20: transfer amount exceeds balance" / "ERC20: transfer to the zero address"
//   then marks the nonce used, moves the balance and emits AuthorizationUsed and Transfer in the receipt.
//
// Test control (never part of any real node): stub_mint(address, amount), stub_state(). Every request is logged in
// `calls`, so a test can prove what was (and was not) sent. Nothing here talks to any network.
import http from 'node:http';
import {
  decodeFunctionData, encodeFunctionResult, encodeAbiParameters, parseTransaction, recoverTransactionAddress, recoverTypedDataAddress,
  keccak256, toHex, getAddress, stringToBytes, serializeSignature, isAddressEqual,
} from 'viem';

export const USDC_ABI = [
  { type: 'function', name: 'name', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'version', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'DOMAIN_SEPARATOR', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes32' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'account', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'authorizationState', stateMutability: 'view', inputs: [{ name: 'authorizer', type: 'address' }, { name: 'nonce', type: 'bytes32' }], outputs: [{ type: 'bool' }] },
  {
    type: 'function', name: 'transferWithAuthorization', stateMutability: 'nonpayable',
    inputs: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }, { name: 'v', type: 'uint8' }, { name: 'r', type: 'bytes32' }, { name: 's', type: 'bytes32' }],
    outputs: [],
  },
];
const TOPIC = {
  TRANSFER: keccak256(stringToBytes('Transfer(address,address,uint256)')),
  AUTH_USED: keccak256(stringToBytes('AuthorizationUsed(address,bytes32)')),
};
const TYPES = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] };
const ZERO = '0x0000000000000000000000000000000000000000';
const lc = (s) => String(s).toLowerCase();
const word = (a) => `0x${lc(a).replace(/^0x/, '').padStart(64, '0')}`;

class Revert extends Error {}

/**
 * Starts the chain on 127.0.0.1 (a free port). `token`: { address, name, version, decimals }. Returns
 * { url, chainId, calls, state, close() }.
 */
export async function startLocalChain({ chainId = 84532, token, log = () => {} }) {
  const usdc = lc(token.address);
  const domain = { name: token.name, version: token.version, chainId, verifyingContract: getAddress(usdc) };
  const balances = new Map(); // address -> bigint
  const used = new Set(); // `${from}:${nonce}`
  const txs = new Map(); // hash -> { receipt, tx }
  const nonces = new Map(); // sender -> tx count
  const calls = []; // every JSON-RPC request: { method, to?, fn? }
  let block = 1_000n;
  const now = () => BigInt(Math.floor(Date.now() / 1000));
  const bal = (a) => balances.get(lc(a)) ?? 0n;

  async function checkAuthorization(args) {
    const [from, to, value, validAfter, validBefore, nonce, v, r, s] = args;
    const t = now();
    if (!(t > validAfter)) throw new Revert('FiatTokenV2: authorization is not yet valid');
    if (!(t < validBefore)) throw new Revert('FiatTokenV2: authorization is expired');
    if (used.has(`${lc(from)}:${lc(nonce)}`)) throw new Revert('FiatTokenV2: authorization is used or canceled');
    let signer;
    try {
      signer = await recoverTypedDataAddress({ domain, types: TYPES, primaryType: 'TransferWithAuthorization', message: { from, to, value, validAfter, validBefore, nonce }, signature: serializeSignature({ r, s, v: BigInt(v) }) });
    } catch { throw new Revert('FiatTokenV2: invalid signature'); }
    if (!isAddressEqual(signer, from)) throw new Revert('FiatTokenV2: invalid signature');
    if (lc(to) === ZERO) throw new Revert('ERC20: transfer to the zero address');
    if (bal(from) < value) throw new Revert('ERC20: transfer amount exceeds balance');
  }

  async function ethCall({ to, data }) {
    if (!to || lc(to) !== usdc) return '0x'; // no code anywhere else
    let d;
    try { d = decodeFunctionData({ abi: USDC_ABI, data }); } catch { throw new Revert(''); }
    const out = (v) => encodeFunctionResult({ abi: USDC_ABI, functionName: d.functionName, result: v });
    switch (d.functionName) {
      case 'name': return out(token.name);
      case 'symbol': return out('USDC');
      case 'version': return out(token.version);
      case 'decimals': return out(token.decimals);
      case 'DOMAIN_SEPARATOR': return out(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }], [keccak256(stringToBytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')), keccak256(stringToBytes(token.name)), keccak256(stringToBytes(token.version)), BigInt(chainId), domain.verifyingContract])));
      case 'balanceOf': return out(bal(d.args[0]));
      case 'authorizationState': return out(used.has(`${lc(d.args[0])}:${lc(d.args[1])}`));
      case 'transferWithAuthorization': await checkAuthorization(d.args); return '0x';
      default: throw new Revert('');
    }
  }

  async function sendRaw(raw) {
    const tx = parseTransaction(raw);
    const from = lc(await recoverTransactionAddress({ serializedTransaction: raw }));
    if (tx.chainId != null && Number(tx.chainId) !== chainId) throw Object.assign(new Error('invalid chain id'), { code: -32000 });
    const expected = nonces.get(from) ?? 0;
    if (Number(tx.nonce ?? 0) !== expected) throw Object.assign(new Error(`nonce too ${Number(tx.nonce) < expected ? 'low' : 'high'}`), { code: -32000 });
    nonces.set(from, expected + 1);
    const hash = keccak256(raw);
    block += 1n;
    let status = '0x1', logs = [];
    try {
      if (!tx.to || lc(tx.to) !== usdc) throw new Revert('no code at target');
      const d = decodeFunctionData({ abi: USDC_ABI, data: tx.data });
      if (d.functionName !== 'transferWithAuthorization') throw new Revert('only transferWithAuthorization is executed by this stub');
      await checkAuthorization(d.args);
      const [a, b, value, , , nonce] = d.args;
      used.add(`${lc(a)}:${lc(nonce)}`);
      balances.set(lc(a), bal(a) - value);
      balances.set(lc(b), bal(b) + value);
      const base = { address: usdc, blockNumber: toHex(block), transactionHash: hash, transactionIndex: '0x0', blockHash: word(toHex(block)), removed: false };
      logs = [
        { ...base, logIndex: '0x0', topics: [TOPIC.AUTH_USED, word(a), lc(nonce)], data: '0x' },
        { ...base, logIndex: '0x1', topics: [TOPIC.TRANSFER, word(a), word(b)], data: encodeAbiParameters([{ type: 'uint256' }], [value]) },
      ];
    } catch (e) {
      if (!(e instanceof Revert)) throw e;
      status = '0x0';
      log(`chain: tx ${hash} reverted: ${e.message}`);
    }
    const receipt = {
      transactionHash: hash, transactionIndex: '0x0', blockHash: word(toHex(block)), blockNumber: toHex(block), from, to: tx.to ? lc(tx.to) : null,
      cumulativeGasUsed: '0x186a0', gasUsed: '0x186a0', effectiveGasPrice: '0x3b9aca00', contractAddress: null, logs, logsBloom: `0x${'0'.repeat(512)}`, status, type: '0x0',
    };
    txs.set(hash, { receipt, tx: { hash, from, to: receipt.to, input: tx.data, nonce: toHex(tx.nonce ?? 0), blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, transactionIndex: '0x0', value: '0x0', gas: toHex(tx.gas ?? 0n), gasPrice: '0x3b9aca00', chainId: toHex(chainId), type: '0x0', v: '0x0', r: '0x0', s: '0x0' } });
    return hash;
  }

  const blockObj = (n = block) => ({ number: toHex(n), hash: word(toHex(n)), parentHash: word(toHex(n - 1n)), timestamp: toHex(now()), baseFeePerGas: '0x3b9aca00', gasLimit: '0x1c9c380', gasUsed: '0x0', miner: ZERO, transactions: [], difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', logsBloom: `0x${'0'.repeat(512)}`, nonce: '0x0000000000000000', sha3Uncles: word('0x0'), size: '0x0', stateRoot: word('0x0'), transactionsRoot: word('0x0'), receiptsRoot: word('0x0'), uncles: [], mixHash: word('0x0') });

  async function handle({ method, params = [] }) {
    switch (method) {
      case 'eth_chainId': return toHex(chainId);
      case 'net_version': return String(chainId);
      case 'eth_blockNumber': return toHex(block);
      case 'eth_getBlockByNumber': return blockObj();
      case 'eth_gasPrice': return '0x3b9aca00';
      case 'eth_maxPriorityFeePerGas': return '0x0';
      case 'eth_getBalance': return '0xde0b6b3a7640000'; // every account has 1 ETH: no gas accounting here
      case 'eth_getCode': return lc(params[0]) === usdc ? '0x6080' : '0x';
      case 'eth_getTransactionCount': return toHex(nonces.get(lc(params[0])) ?? 0);
      case 'eth_estimateGas': return '0x30d40';
      case 'eth_call': return ethCall(params[0]);
      case 'eth_sendRawTransaction': return sendRaw(params[0]);
      case 'eth_getTransactionReceipt': return txs.get(lc(params[0]))?.receipt ?? null;
      case 'eth_getTransactionByHash': return txs.get(lc(params[0]))?.tx ?? null;
      case 'stub_mint': { const [a, amt] = params; balances.set(lc(a), bal(a) + BigInt(amt)); return true; }
      case 'stub_state': return { balances: Object.fromEntries([...balances].map(([k, v]) => [k, v.toString()])), used: [...used], txs: txs.size };
      default: throw Object.assign(new Error(`method ${method} is not supported by the local chain stub`), { code: -32601 });
    }
  }

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      let msg;
      try { msg = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      const one = async (m) => {
        const to = m.method === 'eth_call' ? m.params?.[0]?.to : undefined;
        let fn;
        if (m.method === 'eth_call' && to && lc(to) === usdc) { try { fn = decodeFunctionData({ abi: USDC_ABI, data: m.params[0].data ?? m.params[0].input }).functionName; } catch { fn = '?'; } }
        calls.push({ method: m.method, ...(fn && { fn }) });
        try {
          if (m.method === 'eth_call') m.params[0] = { ...m.params[0], data: m.params[0].data ?? m.params[0].input };
          return { jsonrpc: '2.0', id: m.id, result: await handle(m) };
        } catch (e) {
          if (e instanceof Revert) return { jsonrpc: '2.0', id: m.id, error: { code: 3, message: `execution reverted${e.message ? `: ${e.message}` : ''}`, data: '0x' } };
          return { jsonrpc: '2.0', id: m.id, error: { code: e.code ?? -32603, message: String(e.message ?? e) } };
        }
      };
      const out = Array.isArray(msg) ? await Promise.all(msg.map(one)) : await one(msg);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  log(`chain: local stub on ${url} (chain ${chainId}, USDC ${usdc})`);
  return {
    url, chainId, calls, kind: 'stub',
    mint: async (a, amt) => handle({ method: 'stub_mint', params: [a, amt] }),
    close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}
