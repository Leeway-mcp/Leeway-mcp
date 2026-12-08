// Offline fakes for the Wallet Watch tests: an in-memory crew store (the M1 interface), a fake EVM JSON-RPC node with
// error injection (429, range and topic limits, "specify an address"), a fake Telegram API and log builders.
import { BALANCE_READER_PREFIX } from '../lib/watch/scan.mjs';
import { PERMIT2, TOPIC } from '../lib/watch/topics.mjs';

const lc = (s) => String(s ?? '').toLowerCase();
export const word = (v) => '0x' + BigInt(v).toString(16).padStart(64, '0');
export const addrTopic = (a) => '0x' + lc(a).replace(/^0x/, '').padStart(64, '0');
export const hex = (n) => '0x' + BigInt(n).toString(16);
let txSeq = 1;
export const txHash = (n = txSeq++) => '0x' + BigInt(n).toString(16).padStart(64, 'a');

/* ---------- store (community/crew/lib/store.mjs interface) ---------- */

export function createMemoryStore({ watches = [], chats = {} } = {}) {
  const alerts = new Map();
  return {
    watches, alerts, chats,
    async listActiveWatches(chainKey) { return watches.filter((w) => w.chain === chainKey && w.active !== false).map((w) => ({ ...w })); },
    async recordAlert(a) {
      const k = [a.watchId, a.kind, a.chain, a.txHash, a.logIndex].join('|');
      if (alerts.has(k)) return false;
      alerts.set(k, { ...a });
      return true;
    },
    async memberChat(memberId) { return chats[memberId] ?? null; },
  };
}

/* ---------- logs ---------- */

export function transferLog({ token, from, to, value = 0n, block, tx = txHash(), logIndex = 0 }) {
  return { address: lc(token), topics: [TOPIC.TRANSFER, addrTopic(from), addrTopic(to)], data: word(value), blockNumber: hex(block), transactionHash: tx, logIndex: hex(logIndex), removed: false };
}
export function nftTransferLog({ token, from, to, tokenId = 1n, block, tx = txHash(), logIndex = 0 }) {
  return { address: lc(token), topics: [TOPIC.TRANSFER, addrTopic(from), addrTopic(to), word(tokenId)], data: '0x', blockNumber: hex(block), transactionHash: tx, logIndex: hex(logIndex), removed: false };
}
export function approvalLog({ token, owner, spender, value, block, tx = txHash(), logIndex = 0 }) {
  return { address: lc(token), topics: [TOPIC.APPROVAL, addrTopic(owner), addrTopic(spender)], data: word(value), blockNumber: hex(block), transactionHash: tx, logIndex: hex(logIndex), removed: false };
}
export function approvalForAllLog({ token, owner, operator, approved = true, block, tx = txHash(), logIndex = 0 }) {
  return { address: lc(token), topics: [TOPIC.APPROVAL_FOR_ALL, addrTopic(owner), addrTopic(operator)], data: word(approved ? 1 : 0), blockNumber: hex(block), transactionHash: tx, logIndex: hex(logIndex), removed: false };
}
export function permit2Log({ kind = 'approval', owner, token, spender, amount, expiration = 1_900_000_000, nonce = 0, block, tx = txHash(), logIndex = 0, emitter = PERMIT2 }) {
  const t0 = kind === 'approval' ? TOPIC.PERMIT2_APPROVAL : TOPIC.PERMIT2_PERMIT;
  const data = '0x' + [amount, expiration, ...(kind === 'approval' ? [] : [nonce])].map((v) => word(v).slice(2)).join('');
  return { address: lc(emitter), topics: [t0, addrTopic(owner), addrTopic(token), addrTopic(spender)], data, blockNumber: hex(block), transactionHash: tx, logIndex: hex(logIndex), removed: false };
}

/* ---------- fake EVM node ---------- */

const abiString = (s) => {
  const b = Buffer.from(s, 'utf8');
  return '0x' + word(32).slice(2) + word(b.length).slice(2) + b.toString('hex').padEnd(Math.ceil(b.length / 32) * 64 || 64, '0');
};
const response = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[lc(k)] ?? null }, json: async () => body });

export function fakeChain({ head = 1000 } = {}) {
  const c = {
    head, logs: [], balances: new Map(), codes: new Map(), tokens: new Map(), txFrom: new Map(), allowances: new Map(), // `${token}:${owner}:${spender}` -> bigint
    counts: {}, http: 0, getLogsFilters: [],
    requireAddress: false, maxTopics: Infinity, maxRange: Infinity, refuseBalanceReader: false, down: false,
    rateLimit: null, // { method, times, retryAfter }
  };
  const bump = (m) => { c.counts[m] = (c.counts[m] || 0) + 1; };
  const matchTopic = (want, have) => want === null || want === undefined || (Array.isArray(want) ? want.map(lc).includes(lc(have)) : lc(want) === lc(have));

  function handle(req) {
    const { method, params = [] } = req;
    bump(method);
    const ok = (result) => ({ jsonrpc: '2.0', id: req.id, result });
    const err = (code, message) => ({ jsonrpc: '2.0', id: req.id, error: { code, message } });
    switch (method) {
      case 'eth_blockNumber': return ok(hex(c.head));
      case 'eth_getLogs': {
        const f = params[0];
        c.getLogsFilters.push(f);
        if (c.requireAddress && !f.address) return err(-32701, 'Please specify an address in your request or, to remove restrictions, order a dedicated full node here: https://example.invalid/base');
        if ((f.topics || []).some((t) => Array.isArray(t) && t.length > c.maxTopics)) return err(-32602, 'invalid argument 0: exceed max topics');
        const from = Number(BigInt(f.fromBlock)), to = Number(BigInt(f.toBlock));
        if (to - from + 1 > c.maxRange) return err(-32602, `query spans ${to - from + 1} blocks (${from} to ${to}), but only ${c.maxRange} are allowed for this request; narrow the block range, or add an address`);
        const addrs = f.address ? (Array.isArray(f.address) ? f.address : [f.address]).map(lc) : null;
        return ok(c.logs.filter((l) => {
          const b = Number(BigInt(l.blockNumber));
          if (b < from || b > to) return false;
          if (addrs && !addrs.includes(lc(l.address))) return false;
          return (f.topics || []).every((t, i) => matchTopic(t, l.topics[i]) && (t === null || t === undefined || l.topics[i] !== undefined));
        }));
      }
      case 'eth_call': {
        const [call] = params;
        if (!call.to) {
          if (c.refuseBalanceReader) return err(-32000, 'contract creation not allowed in eth_call');
          const data = lc(call.data);
          if (!data.startsWith(BALANCE_READER_PREFIX)) return err(-32000, 'unexpected init code');
          const words = data.slice(BALANCE_READER_PREFIX.length).match(/.{64}/g) || [];
          return ok('0x' + words.map((w) => word(c.balances.get('0x' + w.slice(24)) ?? 0n).slice(2)).join(''));
        }
        const sel = lc(call.data).slice(0, 10);
        if (sel === '0xdd62ed3e') { // allowance(owner, spender)
          const d = lc(call.data); const owner = '0x' + d.slice(34, 74); const spender = '0x' + d.slice(98, 138);
          return ok(word(c.allowances.get(`${lc(call.to)}:${owner}:${spender}`) ?? 0n));
        }
        const t = c.tokens.get(lc(call.to));
        if (!t) return err(3, 'execution reverted');
        if (sel === '0x95d89b41') return ok(abiString(t.symbol));
        if (sel === '0x313ce567') return t.decimals === undefined ? err(3, 'execution reverted') : ok(word(t.decimals));
        if (sel === '0x18160ddd') return ok(word(t.totalSupply ?? 0n));
        return err(3, 'execution reverted');
      }
      case 'eth_getBalance': return ok(hex(c.balances.get(lc(params[0])) ?? 0n));
      case 'eth_getCode': {
        const k = c.codes.get(lc(params[0]));
        const b = params[1] === 'latest' ? c.head : Number(BigInt(params[1]));
        if (!k) return ok('0x');
        if (k.prunedBelow !== undefined && b < k.prunedBelow) return err(-32000, 'missing trie node');
        return ok(b >= (k.createdAt ?? 0) ? k.code : '0x');
      }
      case 'eth_getTransactionByHash': {
        const from = c.txFrom.get(lc(params[0]));
        return ok(from ? { hash: params[0], from } : null);
      }
      default: return err(-32601, `method ${method} not supported by the fake`);
    }
  }

  c.fetch = async (url, init) => {
    c.http++;
    if (c.down) throw new TypeError('fetch failed');
    const body = JSON.parse(init.body);
    const first = Array.isArray(body) ? body[0]?.method : body.method;
    if (c.rateLimit && c.rateLimit.times > 0 && (!c.rateLimit.method || c.rateLimit.method === first)) {
      c.rateLimit.times--;
      c.counts.rateLimited = (c.counts.rateLimited || 0) + 1;
      return response(429, { jsonrpc: '2.0', id: 1, error: { code: 429, message: 'Too Many Requests' } }, { 'retry-after': String(c.rateLimit.retryAfter ?? 2) });
    }
    return response(200, Array.isArray(body) ? body.map(handle) : handle(body));
  };
  return c;
}

/* ---------- fake Telegram ---------- */

export function fakeTelegram() {
  const t = { sent: [], urls: [], fail: [] }; // fail: queue of { status, body } answers for the next sendMessage calls
  t.fetch = async (url, init) => {
    t.urls.push(url);
    const body = JSON.parse(init.body);
    const f = t.fail.shift();
    if (f === 'network') throw new TypeError('fetch failed');
    if (f) return response(f.status, f.body);
    t.sent.push(body);
    return response(200, { ok: true, result: { message_id: t.sent.length } });
  };
  t.to = (chatId) => t.sent.filter((m) => String(m.chat_id) === String(chatId));
  return t;
}
