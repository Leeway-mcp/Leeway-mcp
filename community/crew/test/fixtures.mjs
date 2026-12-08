// Offline fixtures for the Crew tests: a fake Robinhood Chain (JSON-RPC over a Transfer-log fixture, block times,
// eth_getCode and an ERC-1271 mock) and a fake Telegram Bot API.
import { decodeFunctionData } from 'viem';

export const TOKEN = '0x5be29ba60b02e87e50c50b7a75b28cba204ab986';
export const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const ZERO = '0x0000000000000000000000000000000000000000';
export const E18 = 10n ** 18n;
export const tok = (n) => BigInt(n) * E18;
const hex = (n) => '0x' + BigInt(n).toString(16);
const topic = (a) => '0x' + a.toLowerCase().slice(2).padStart(64, '0');
const ABI1271 = [{ type: 'function', name: 'isValidSignature', stateMutability: 'view', inputs: [{ name: 'hash', type: 'bytes32' }, { name: 'signature', type: 'bytes' }], outputs: [{ type: 'bytes4' }] }];

/**
 * Fake chain. Block n has timestamp t0 + (n - deployBlock) * blockSec. The test clock follows the head (nowMs()).
 * transfer() mines a new block with one Transfer log (or, with sameTx, adds a log to the last transaction).
 */
export function makeChain({ deployBlock = 100, head = 40_000, t0 = Math.floor(Date.parse('2027-01-10T00:00:00Z') / 1000), blockSec = 12 } = {}) {
  const c = { deployBlock, head, t0, blockSec, logs: [], code: new Map(), erc1271: new Map(), fail: false, failMethods: new Set(), lagSeconds: 0, calls: [], txn: 0 };
  c.timeOf = (n) => t0 + (n - deployBlock) * blockSec;
  c.nowMs = () => (c.timeOf(c.head) + 1 + c.lagSeconds) * 1000;
  c.advanceHours = (h) => { c.head += Math.round((h * 3600) / blockSec); };
  c.transfer = (from, to, tokens, { sameTx = false } = {}) => {
    if (!sameTx) { c.head++; c.txn++; }
    const inBlock = c.logs.filter((l) => Number(l.blockNumber) === c.head).length;
    c.logs.push({ address: TOKEN, blockNumber: hex(c.head), logIndex: hex(inBlock), transactionHash: '0x' + c.txn.toString(16).padStart(64, '0'), topics: [TRANSFER, topic(from), topic(to)], data: '0x' + (typeof tokens === 'bigint' ? tokens : tok(tokens)).toString(16).padStart(64, '0'), removed: false });
  };
  c.balanceAt = (a, block = c.head) => c.logs.filter((l) => Number(l.blockNumber) <= block).reduce((s, l) => s + (l.topics[2] === topic(a) ? BigInt(l.data) : 0n) - (l.topics[1] === topic(a) ? BigInt(l.data) : 0n), 0n);
  const rpcErr = (m) => Object.assign(new Error(m), { rpc: true });
  c.request = async ({ method, params = [] }) => {
    c.calls.push({ method, params });
    if (c.fail || c.failMethods.has(method)) throw new Error('fetch failed');
    if (method === 'eth_chainId') return '0x1237';
    if (method === 'eth_blockNumber') return hex(c.head);
    if (method === 'eth_getBlockByNumber') { const n = Number(BigInt(params[0])); return n <= c.head ? { number: params[0], timestamp: hex(c.timeOf(n)) } : null; }
    if (method === 'eth_getLogs') {
      const f = params[0]; const from = Number(BigInt(f.fromBlock)); const to = Number(BigInt(f.toBlock));
      // topics as a node reads them: null = any, a value = equal, a list = any of them
      const match = (want, have) => want === null || want === undefined || (Array.isArray(want) ? want.map((x) => x.toLowerCase()).includes(have) : want.toLowerCase() === have);
      return c.logs.filter((l) => { const b = Number(l.blockNumber); return b >= from && b <= to && l.address === f.address.toLowerCase() && (f.topics || []).every((t, i) => match(t, l.topics[i])); });
    }
    if (method === 'eth_getCode') return c.code.get(params[0].toLowerCase()) || '0x';
    if (method === 'eth_call') {
      const { to, data } = params[0]; const tag = params[1];
      if (to.toLowerCase() === TOKEN && data.startsWith('0x70a08231')) {
        const who = '0x' + data.slice(-40);
        const block = tag === 'latest' ? c.head : Number(BigInt(tag));
        return '0x' + c.balanceAt(who, block).toString(16).padStart(64, '0');
      }
      const mock = c.erc1271.get(to.toLowerCase());
      if (mock) {
        const { args } = decodeFunctionData({ abi: ABI1271, data });
        const r = mock(args[0], args[1]);
        if (r === 'revert') throw rpcErr('execution reverted');
        return r ? '0x1626ba7e' + '0'.repeat(56) : '0xffffffff' + '0'.repeat(56);
      }
      throw rpcErr('execution reverted');
    }
    throw rpcErr(`unsupported method ${method}`);
  };
  /** fetch() flavour of the same chain, for the signature verifier. */
  c.fetch = async (_url, init) => {
    const { id, method, params } = JSON.parse(init.body);
    try { const result = await c.request({ method, params }); return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result }) }; } catch (e) {
      if (e.rpc) return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, error: { code: 3, message: e.message } }) };
      return { ok: false, status: 503, json: async () => ({}) };
    }
  };
  return c;
}

/**
 * Fake Telegram Bot API: records sendMessage bodies; getMe answers @LeewayProBot. Documents: put text in
 * tg.files (file_id -> content) and getFile plus the file download answer for it. tg.fail: 'network' (throws),
 * 'blocked' (403 on sendMessage), 'down' (502 on sendMessage); tg.blockedChats: chats that answer 403.
 */
export function makeTelegramFake() {
  const tg = { sent: [], urls: [], updates: [], fail: null, files: new Map(), blockedChats: new Set(), downloads: 0 };
  tg.fetch = async (url, init = {}) => {
    tg.urls.push(url);
    const file = /\/file\/bot[^/]+\/documents\/([^/?#]+)$/.exec(url);
    if (file) {
      tg.downloads++;
      const c = tg.files.get(file[1]);
      if (c == null) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      const b = Buffer.from(c);
      return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) };
    }
    const method = url.split('/').pop(); const body = JSON.parse(init.body);
    if (tg.fail === 'network') throw new TypeError('fetch failed');
    if (method === 'sendMessage' && (tg.fail === 'blocked' || tg.blockedChats.has(String(body.chat_id)))) return { status: 403, json: async () => ({ ok: false, description: 'Forbidden: bot was blocked by the user' }) };
    if (method === 'sendMessage' && tg.fail === 'down') return { status: 502, json: async () => ({ ok: false, description: 'Bad Gateway' }) };
    if (method === 'getFile') {
      const c = tg.files.get(body.file_id);
      return { status: 200, json: async () => (c == null ? { ok: false, description: 'Bad Request: invalid file_id' } : { ok: true, result: { file_id: body.file_id, file_path: `documents/${body.file_id}`, file_size: Buffer.byteLength(c) } }) };
    }
    if (method === 'sendMessage') tg.sent.push(body);
    const result = method === 'getMe' ? { id: 1, is_bot: true, username: 'LeewayProBot' } : method === 'getUpdates' ? tg.updates.splice(0) : { message_id: tg.sent.length };
    return { status: 200, json: async () => ({ ok: true, result }) };
  };
  tg.to = (chatId) => tg.sent.filter((m) => String(m.chat_id) === String(chatId));
  tg.last = (chatId) => tg.to(chatId).at(-1)?.text || '';
  return tg;
}
