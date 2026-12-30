// `leeway-mcp signer-rpc` (1.14, docs/SIDECAR.md): the key holder behind Leeway Firewall. A JSON-RPC endpoint that holds
// the agent wallet key and signs, and is meant to be reached by one client only: the firewall (`leeway-mcp proxy`), as
// its upstream. The bot sends `eth_sendTransaction` to the firewall; the firewall simulates it, applies the limits, parks
// it for the owner or refuses it, and forwards only what passed to this endpoint, which fills nonce, gas and fees from the
// real RPC, signs with the key and broadcasts. The bot never holds the key, and in the sidecar compose recipe
// (deploy/sidecar) it cannot reach this endpoint either: it shares no network with it.
//
// What it does NOT do: any policy. It trusts every request that carries its token, so the token goes to the firewall
// only (in its LEEWAY_PROXY_UPSTREAM URL), and the network keeps everyone else away. It signs only for its own address,
// only on LEEWAY_SIGNER_RPC_CHAIN (the chain the upstream must serve, in LEEWAY_EXECUTION_CHAINS), and only a transaction
// that names that chain id (the firewall always sets it). Never a contract creation, an EIP-7702 delegation, a raw hash
// (`eth_sign`) or an EIP-5792 call batch (`wallet_sendCalls`); a JSON-RPC batch array of up to 50 requests is served one
// request at a time. `eth_signTransaction` hands back a signed transaction that stays valid after a stop, so it is refused
// unless LEEWAY_SIGNER_RPC_SIGN_TRANSACTION=on (sidecar review L1). Everything that is not a read it knows is refused.
//
// Settings (environment only, configfile.js ENV_ONLY): LEEWAY_SIGNER_RPC_UPSTREAM (the real RPC), LEEWAY_SIGNER_RPC_TOKEN
// (16+ characters, required), LEEWAY_SIGNER_RPC_CHAIN (required), LEEWAY_SIGNER_RPC_HOST (127.0.0.1; in the sidecar its
// static address on signer-net), LEEWAY_SIGNER_RPC_PORT (8546), LEEWAY_SIGNER_RPC_SIGN_TRANSACTION (off). The key is
// Leeway's agent key (LEEWAY_AGENT_KEY_FILE, `init-wallet`).
import http from 'node:http';
import crypto from 'node:crypto';
import { getAddress } from 'viem';
import { CHAINS } from './data.js';
import { parseRpcJson, txObject, CanonError, AmbiguousNumber } from './canonical.js';
import { READ_METHODS } from './firewall.js';
import { decodeAuthorizationPreimage } from './eip7702-core.js';

export const SIGNER_RPC_NAME = 'leeway-signer-rpc';
export const SIGNER_RPC_DEFAULT_PORT = 8546;
const lc = (s) => String(s ?? '').toLowerCase();
const isLoopback = (h) => { const x = lc(h).replace(/^\[|\]$/g, ''); return x === 'localhost' || x === '::1' || /^127(\.\d{1,3}){3}$/.test(x); };
const showUrl = (u) => { try { const x = new URL(u); return `${x.protocol}//${x.host}${x.pathname.length > 1 || x.search ? '/…' : ''}`; } catch { return '(invalid URL)'; } };
const sameToken = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
// reads the signer answers by asking the upstream: the firewall's own read list, without the account and node-key ones
const UPSTREAM_READS = new Set([...READ_METHODS].filter((m) => !['eth_accounts', 'eth_requestAccounts', 'eth_coinbase'].includes(m)));
const TX_FIELDS = ['from', 'to', 'value', 'data', 'input', 'gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas', 'nonce', 'chainId', 'type', 'accessList'];

/** Settings from the environment and CLI flags (which win). Never throws: problems are in `errors`. */
export function signerRpcSettings(env = process.env, cli = {}) {
  const errors = [];
  const pick = (k, c) => (c != null && String(c).trim() !== '' ? String(c).trim() : String(env[k] ?? '').trim());
  const upstreamRaw = pick('LEEWAY_SIGNER_RPC_UPSTREAM', cli.upstream);
  let upstream = null;
  if (!upstreamRaw) errors.push('no upstream: set LEEWAY_SIGNER_RPC_UPSTREAM (or --upstream) to the real RPC of the chain');
  else {
    try { const u = new URL(upstreamRaw); if (!['http:', 'https:'].includes(u.protocol)) errors.push(`the upstream must be an http(s) URL, not ${u.protocol}`); else upstream = u; } catch { errors.push('the upstream is not a valid URL'); }
  }
  const token = String(env.LEEWAY_SIGNER_RPC_TOKEN ?? '');
  if (!token) errors.push('no token: set LEEWAY_SIGNER_RPC_TOKEN (16+ characters, openssl rand -hex 24) and give it to the firewall only, in its upstream URL (http://signer:8546/<token>)');
  else if (token.length < 16) errors.push('LEEWAY_SIGNER_RPC_TOKEN is shorter than 16 characters: use a long random token (openssl rand -hex 24)');
  else if (!/^[A-Za-z0-9._~-]+$/.test(token)) errors.push('LEEWAY_SIGNER_RPC_TOKEN may hold only letters, digits and . _ ~ - (it travels in a URL path)');
  for (const k of ['LEEWAY_ADMIN_TOKEN', 'LEEWAY_HTTP_TOKEN', 'LEEWAY_PROXY_TOKEN']) if (token && env[k] && env[k] === token) errors.push(`LEEWAY_SIGNER_RPC_TOKEN equals ${k}: use a token of its own`);
  if (token && String(env.LEEWAY_PROXY_CLIENT_TOKENS ?? '').split(',').some((p) => p.slice(p.indexOf('=') + 1).trim() === token)) errors.push('LEEWAY_SIGNER_RPC_TOKEN equals a firewall client token: a bot holding it could reach the signer directly');
  const host = pick('LEEWAY_SIGNER_RPC_HOST', cli.host) || '127.0.0.1';
  const portRaw = pick('LEEWAY_SIGNER_RPC_PORT', cli.port) || String(SIGNER_RPC_DEFAULT_PORT);
  const port = /^\d{1,5}$/.test(portRaw) && Number(portRaw) >= 1 && Number(portRaw) <= 65535 ? Number(portRaw) : null;
  if (port == null) errors.push(`port "${portRaw.slice(0, 20)}" is not a TCP port (1-65535)`);
  // required (sidecar review M1): the chain is the owner's decision, never whatever the upstream happens to serve
  const chain = lc(pick('LEEWAY_SIGNER_RPC_CHAIN', cli.chain)) || null;
  if (!chain) errors.push('no chain: set LEEWAY_SIGNER_RPC_CHAIN (or --chain) to the chain this key signs on, e.g. base-sepolia');
  else if (!Object.hasOwn(CHAINS, chain)) errors.push(`unknown chain "${chain.slice(0, 40)}": use one of ${Object.keys(CHAINS).join(', ')}`);
  const stRaw = lc(env.LEEWAY_SIGNER_RPC_SIGN_TRANSACTION).trim();
  if (stRaw && !['on', 'off'].includes(stRaw)) errors.push('LEEWAY_SIGNER_RPC_SIGN_TRANSACTION must be on or off');
  const signTransaction = stRaw === 'on';
  return { upstream, upstreamRaw, token, host, port, chain, signTransaction, errors };
}

const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
class SignerRefusal extends Error { constructor(code, message) { super(message); this.code = code; } }
const refuse = (m) => new SignerRefusal(-32041, `Leeway signer: refused: ${m}`);
const invalid = (m) => new SignerRefusal(-32602, `Leeway signer: invalid params: ${m}`);

/**
 * Starts the signer. `account` is a viem local account (wallet.js loadAccount()); `execution` the chains it may sign
 * on ({ enabled, chains }). `fetchImpl` reaches the upstream (tests pass their own). Resolves once it listens and the
 * upstream served an allowed chain; rejects otherwise.
 */
export async function startSignerRpc(s, { account, execution, version = '', fetchImpl = (...a) => globalThis.fetch(...a), log = (...a) => console.error('[leeway-signer]', ...a) } = {}) {
  if (s.errors?.length) throw new Error(s.errors.join('; '));
  if (!account?.address || typeof account.signTransaction !== 'function') throw new Error('no agent key: create one in this container with `init-wallet` (docs/SIDECAR.md, step 1), or set LEEWAY_AGENT_KEY_FILE');
  if (!execution?.enabled) throw new Error('execution is off (LEEWAY_EXECUTION=off): this signer would sign nothing');
  const address = getAddress(account.address);
  let seq = 0;
  async function up(method, params = []) {
    let r;
    try {
      r = await fetchImpl(s.upstream, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }), signal: AbortSignal.timeout(30_000), redirect: 'error' });
    } catch (e) { throw new SignerRefusal(-32050, `Leeway signer: the upstream did not answer (${e?.name === 'TimeoutError' ? 'timeout' : 'connection failed'})`); }
    let j = null;
    try { j = await r.json(); } catch { /* below */ }
    if (!j || typeof j !== 'object' || (!('result' in j) && !j.error)) throw new SignerRefusal(-32050, `Leeway signer: the upstream answered HTTP ${r.status} without a JSON-RPC response`);
    if (j.error) { const e = new SignerRefusal(Number.isInteger(j.error.code) ? j.error.code : -32000, String(j.error.message ?? 'upstream error').slice(0, 500)); e.upstream = true; throw e; }
    return j.result;
  }
  // the chain the upstream serves decides what this signer signs for: Leeway must know it, it must be the configured one,
  // and execution must be on for it (LEEWAY_EXECUTION_CHAINS: Base Sepolia only by default; a mainnet needs the owner's list)
  let chainIdHex;
  try { chainIdHex = await up('eth_chainId'); } catch (e) { throw new Error(`the upstream ${showUrl(s.upstream)} did not answer eth_chainId: ${e.message}`); }
  const chainId = Number(BigInt(chainIdHex));
  const chain = Object.keys(CHAINS).find((k) => CHAINS[k].id === chainId) ?? null;
  if (!chain) throw new Error(`the upstream serves chain id ${chainId}, which Leeway does not know`);
  if (!s.chain) throw new Error('no chain: set LEEWAY_SIGNER_RPC_CHAIN');
  if (s.chain !== chain) throw new Error(`the upstream serves ${chain} (${chainId}), not ${s.chain} (LEEWAY_SIGNER_RPC_CHAIN)`);
  if (!execution.chains.includes(chain)) throw new Error(`execution is not on for ${chain}: add it to LEEWAY_EXECUTION_CHAINS (now: ${execution.chains.join(', ') || 'none'})${CHAINS[chain].testnet ? '' : '. It is not a testnet: real funds'}`);

  // one signature at a time: two sends must not read the same pending nonce
  let queue = Promise.resolve();
  const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

  async function prepare(raw) {
    let t;
    try { t = txObject(raw, 'transaction', { allowed: TX_FIELDS }); } catch (e) { throw e instanceof CanonError ? (e.kind === 'refused' ? refuse(e.message) : invalid(e.message)) : e; }
    if (!t.from) throw invalid('"from" is required: the agent wallet address (eth_accounts)');
    if (getAddress(t.from) !== address) throw refuse(`this signer holds the key of ${address} only, not ${getAddress(t.from)}`);
    if (!t.to) throw refuse('contract creation (no "to") is not signed here');
    // the chain id is required (sidecar review M1): the firewall sets the one it checked the request against, so a
    // transaction checked for one chain is never signed for another
    if (t.chainId == null) throw refuse(`the transaction names no chain id: this signer signs only a transaction for ${chain} (chain id ${chainId}) that says so`);
    if (t.chainId !== BigInt(chainId)) throw refuse(`the transaction names chain id ${t.chainId}, but this signer signs for ${chain} (${chainId})`);
    const x = t.tx;
    const call = { from: address, to: getAddress(t.to), value: x.value ?? '0x0', data: t.data };
    const nonce = x.nonce != null ? Number(BigInt(x.nonce)) : Number(BigInt(await up('eth_getTransactionCount', [address, 'pending'])));
    const gas = x.gas != null ? BigInt(x.gas) : (BigInt(await up('eth_estimateGas', [call])) * 12n) / 10n;
    const base = { chainId, nonce, gas, to: call.to, value: BigInt(call.value), data: t.data, ...(x.accessList && { accessList: x.accessList }) };
    // fee fields the client set are the ones the firewall valued: used as they are. Otherwise the node's, bounded the way
    // the firewall values a request without them (twice the current gas price at most)
    if (x.gasPrice != null) return { ...base, type: x.accessList ? 'eip2930' : 'legacy', gasPrice: BigInt(x.gasPrice) };
    if (x.maxFeePerGas != null || x.maxPriorityFeePerGas != null || x.type === '0x2') {
      const block = x.maxFeePerGas == null ? await up('eth_getBlockByNumber', ['latest', false]) : null;
      const tip = x.maxPriorityFeePerGas != null ? BigInt(x.maxPriorityFeePerGas) : BigInt(await up('eth_maxPriorityFeePerGas').catch(() => '0x5f5e100'));
      const maxFee = x.maxFeePerGas != null ? BigInt(x.maxFeePerGas) : BigInt(block?.baseFeePerGas ?? 0) * 2n + tip;
      return { ...base, type: 'eip1559', maxFeePerGas: maxFee, maxPriorityFeePerGas: tip > maxFee ? maxFee : tip };
    }
    const block = await up('eth_getBlockByNumber', ['latest', false]);
    if (block?.baseFeePerGas != null && x.type !== '0x0' && x.type !== '0x1') {
      const tip = BigInt(await up('eth_maxPriorityFeePerGas').catch(() => '0x5f5e100'));
      return { ...base, type: 'eip1559', maxPriorityFeePerGas: tip, maxFeePerGas: BigInt(block.baseFeePerGas) * 2n + tip };
    }
    return { ...base, type: x.accessList || x.type === '0x1' ? 'eip2930' : 'legacy', gasPrice: BigInt(await up('eth_gasPrice')) };
  }

  async function handle(j) {
    if (!j || typeof j !== 'object' || Array.isArray(j) || j.jsonrpc !== '2.0' || typeof j.method !== 'string') return rpcErr(j?.id, -32600, 'invalid request');
    const { id, method } = j;
    const params = j.params ?? [];
    if (!Array.isArray(params)) return rpcErr(id, -32602, 'params must be an array');
    try {
      switch (method) {
        case 'eth_accounts': case 'eth_requestAccounts': return { jsonrpc: '2.0', id, result: [address] };
        case 'eth_chainId': return { jsonrpc: '2.0', id, result: `0x${chainId.toString(16)}` };
        case 'eth_sendTransaction': case 'eth_signTransaction': {
          // a signed transaction handed back can be kept and broadcast later, after a stop, with any future nonce: off
          // unless the owner turns it on (sidecar review L1)
          if (method === 'eth_signTransaction' && !s.signTransaction) throw refuse('eth_signTransaction is off: a signed transaction handed back stays valid after a stop. Send it with eth_sendTransaction, or set LEEWAY_SIGNER_RPC_SIGN_TRANSACTION=on');
          return await serial(async () => {
            const tx = await prepare(params[0]);
            const signed = await account.signTransaction(tx);
            if (method === 'eth_signTransaction') { log(`signed (not sent) nonce ${tx.nonce} to ${tx.to} value ${tx.value} wei on ${chain}`); return { jsonrpc: '2.0', id, result: signed }; }
            const hash = await up('eth_sendRawTransaction', [signed]);
            log(`sent ${hash} nonce ${tx.nonce} to ${tx.to} value ${tx.value} wei on ${chain}`);
            return { jsonrpc: '2.0', id, result: hash };
          });
        }
        case 'personal_sign': {
          const [msg, who] = params;
          if (typeof msg !== 'string' || typeof who !== 'string') throw invalid('personal_sign takes [message, address]');
          if (lc(who) !== lc(address)) throw refuse(`this signer holds the key of ${address} only`);
          if (decodeAuthorizationPreimage(msg)) throw refuse('the message is an EIP-7702 authorization pre-image: never signed');
          const message = /^0x([0-9a-fA-F]{2})*$/.test(msg) ? { raw: msg } : msg;
          return { jsonrpc: '2.0', id, result: await account.signMessage({ message }) };
        }
        case 'eth_signTypedData_v4': {
          const [who, data] = params;
          if (typeof who !== 'string' || lc(who) !== lc(address)) throw refuse(`this signer holds the key of ${address} only`);
          // strict JSON for the inner string too (sidecar review L4): duplicate keys, also up to case, are refused, and a
          // number that is not an exact safe integer is refused rather than rounded
          let typed;
          if (typeof data === 'string') { const p = parseRpcJson(data); if (p.error || p.value === undefined) throw invalid('the typed data is not strict JSON (duplicate keys are refused)'); typed = p.value; } else typed = data;
          const ambiguous = (v, d = 0) => d < 64 && (v instanceof AmbiguousNumber || (v && typeof v === 'object' && Object.values(v).some((x) => ambiguous(x, d + 1))));
          if (ambiguous(typed)) throw invalid('the typed data holds a number that is not an exact safe integer: send large integers as strings');
          if (!typed || typeof typed !== 'object' || Array.isArray(typed) || !typed.types || !typed.primaryType || !typed.domain) throw invalid('the typed data needs types, primaryType, domain and message');
          if (typed.domain.chainId != null && Number(typed.domain.chainId) !== chainId) throw refuse(`the typed data is for chain id ${typed.domain.chainId}, not ${chainId}`);
          // EIP712Domain is passed as given (sidecar review L4): the domain hash is the one the firewall decided on, not one
          // re-derived from the domain's fields
          return { jsonrpc: '2.0', id, result: await account.signTypedData({ domain: typed.domain, types: typed.types, primaryType: typed.primaryType, message: typed.message ?? {} }) };
        }
        default:
          if (UPSTREAM_READS.has(method)) {
            try { return { jsonrpc: '2.0', id, result: await up(method, params) }; } catch (e) { return rpcErr(id, e.code ?? -32050, e.message); }
          }
          return rpcErr(id, -32042, `Leeway signer: ${String(method).slice(0, 64)} is not served here (it signs eth_sendTransaction, eth_signTransaction, personal_sign and eth_signTypedData_v4 for ${address}, and passes reads)`);
      }
    } catch (e) {
      if (e instanceof SignerRefusal) return rpcErr(id, e.code, e.message);
      return rpcErr(id, -32603, `Leeway signer: ${String(e?.shortMessage ?? e?.message ?? e).split('\n')[0].slice(0, 300)}`);
    }
  }

  const authorized = (req) => {
    const path = String(req.url ?? '/').split('?')[0];
    const bearer = /^Bearer (.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1]?.trim();
    let inPath = null;
    try { inPath = path.length > 1 ? decodeURIComponent(path.slice(1).replace(/\/+$/, '')) : null; } catch { /* a malformed escape is no token */ }
    return [bearer, inPath].some((t) => t && sameToken(t, s.token));
  };
  const send = (res, status, body, headers = {}) => { const b = JSON.stringify(body); res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-leeway-signer': version || '1', ...headers }); res.end(b); };
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && String(req.url).split('?')[0] === '/health') return send(res, 200, { ok: true, name: SIGNER_RPC_NAME, version, chain, chain_id: chainId, address });
    if (req.method !== 'POST') return send(res, 405, rpcErr(null, -32600, 'POST only'));
    if (!authorized(req)) { req.resume(); return send(res, 401, rpcErr(null, -32001, 'Leeway signer: unauthorized (the token goes to the firewall only)')); }
    if (req.headers.origin) { req.resume(); return send(res, 403, rpcErr(null, -32600, 'Leeway signer: browser requests are refused')); }
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > 1024 * 1024) req.destroy(); else chunks.push(c); });
    req.on('end', async () => {
      // strict JSON (canonical.js): duplicate keys, also up to case, are refused as a whole
      const parsed = parseRpcJson(Buffer.concat(chunks).toString('utf8'));
      if (parsed.error || parsed.value === undefined) return send(res, 400, rpcErr(null, -32700, 'Leeway signer: parse error'));
      const j = parsed.value;
      if (Array.isArray(j)) {
        if (!j.length || j.length > 50) return send(res, 400, rpcErr(null, -32600, 'a batch holds 1 to 50 requests'));
        const out = [];
        for (const x of j) out.push(await handle(x));
        return send(res, 200, out);
      }
      return send(res, 200, await handle(j));
    });
  });
  await new Promise((ok, no) => { server.once('error', no); server.listen(s.port, s.host, ok); });
  const port = server.address().port;
  log(`listening on http://${s.host}:${port} · key of ${address} · ${chain} (${chainId}) via ${showUrl(s.upstream)} · token required${isLoopback(s.host) ? '' : ' (non-loopback bind: keep this port on a network only the firewall shares)'}`);
  return { server, port, address, chain, chainId, close: () => new Promise((ok) => server.close(() => ok())) };
}

/** `signer-rpc --health`: this container's own signer answers /health (the compose healthcheck). Resolves to an exit code. */
export async function signerRpcHealth(s, { fetchImpl = (...a) => globalThis.fetch(...a), out = console.log } = {}) {
  const host = ['0.0.0.0', '::', '[::]', ''].includes(s.host) ? '127.0.0.1' : s.host;
  try {
    const r = await fetchImpl(`http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${s.port}/health`, { signal: AbortSignal.timeout(4000) });
    const j = await r.json();
    if (r.status === 200 && j?.name === SIGNER_RPC_NAME && j.ok) { out(`ok: ${SIGNER_RPC_NAME} ${j.address} on ${j.chain}`); return 0; }
    out(`not healthy: HTTP ${r.status}`); return 1;
  } catch (e) { out(`not healthy: ${e?.message ?? e}`); return 1; }
}
