// Leeway Firewall: a local JSON-RPC proxy that puts Leeway's policy engine in front of ANY wallet or agent framework
// (viem / ethers agents, Coinbase AgentKit, MetaMask custom networks, server wallets with an RPC endpoint ...).
//
//   leeway-mcp proxy --upstream <rpc-url> [--port 8545] [--chain base] [--host 127.0.0.1]
//
// Point the client's RPC URL at the proxy. Reads pass through to the upstream. Everything that moves value
// or signs is intercepted and runs the same gate as send_transaction (execute.js guardCalls / gate): simulation on
// live state, strict contract calls, limits, velocity, authority rules, reputation, owner approval, the ledger.
//   eth_sendTransaction / eth_signTransaction   the upstream (a node or wallet backend) holds the key
//   eth_sendRawTransaction(_Sync)                decoded with viem, sender recovered; forwarded byte for byte or refused
//   wallet_sendCalls (EIP-5792)                  every call decoded, the batch simulated in order as one and forwarded
//                                                with atomicRequired: true; capabilities (paymasterService, ...) refused
//   EIP-7702 delegations                         refused, delegate named: a type 0x4 / authorizationList transaction,
//                                                a signed type-4 transaction, a personal_sign of the authorization
//                                                pre-image 0x05 || rlp([chainId, address, nonce])
//   eth_signTypedData(_v3/_v4)                   Permit / Permit2 / Seaport / EIP-3009 decoded; allowances need a human
//   personal_sign                                needs a human (LEEWAY_PROXY_PERSONAL_SIGN=refuse: refused)
//   eth_sign                                     always refused (a raw hash can be a transaction or a 7702 delegation)
// An allowed request is forwarded and recorded in the hash-chained ledger. A request that needs a human is parked:
// JSON-RPC error -32040 with data { approval_id, reason, ... }; after the owner approves, the client sends the same
// request again (unchanged, or with the header X-Leeway-Approval: <id>, or "leeway": {"approval_id": "<id>"} as a
// member of the request object; the member is stripped before forwarding). A refusal is -32041; a method the
// firewall does not let through is -32042. Unknown methods are refused, never passed through.
//
// The proxy never holds a key and never re-signs anything: it can only forward or refuse. It never forwards the
// client's JSON: the body is parsed strictly (duplicate keys refused at any depth, case-insensitively, as an upstream
// written in Go would match them), and what goes upstream is a freshly built {jsonrpc, id, method, params} whose params
// are rebuilt from the fields the firewall validated (canonical.js). It protects only the traffic that goes through it
// (docs/FIREWALL.md).
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import os from 'node:os';
import crypto from 'node:crypto';
import { parseTransaction, recoverTransactionAddress, keccak256, isAddress, getAddress } from 'viem';
import { CHAINS } from './data.js';
import { TOKENS } from './onchain.js';
import { neverAPayee, anyCallSpender, anyCallGrant, anyCallGrantReason, anyCallTypedParty, anyCallTypedReason, X402_UPTO_PROXY } from './payees.js';
import { GATEWAY_WALLETS } from './circle.js';
import { configErrors, numEnv } from './config.js';
import { screenCallsDetail, screenPayloadDetail } from './sanctions.js';
import { isHexBytes } from './hex.js';
import { recoverAuthorizationAddress } from 'viem/utils';
import { CanonError, parseRpcJson, isPlainObject, strictAddress, txObject, quantity, canonicalTypedData, canonicalTypedDataV1, delegationRefusal } from './canonical.js';
import { decodeAuthorizationPreimage, delegationFacts, delegateOf } from './eip7702-core.js';

const lc = (s) => String(s ?? '').toLowerCase();
export const PROXY_CODES = { NEEDS_APPROVAL: -32040, BLOCKED: -32041, METHOD_REFUSED: -32042, UPSTREAM: -32050, UNAUTHORIZED: -32001 };
const MODES = ['refuse', 'approve']; // strictest first
const MAX_BODY = 1024 * 1024, MAX_BATCH = 100, MAX_CALLS = 32;

// EIP-3009 transfer authorizations (TransferWithAuthorization / ReceiveWithAuthorization): how long one may stay valid
// (validBefore, from now) and still be signed without a human. A signed authorization is a bearer instrument: it is
// counted against today's limits when it is signed, but whoever holds it can submit it until validBefore, after a later
// tightening or a stop. Longer windows, a validAfter in the future and an unreadable validBefore need a human. Invalid:
// a configuration error (the proxy refuses to start), read as 0 (every authorization needs a human)
export const AUTH_MAX_SECONDS = numEnv('LEEWAY_PROXY_AUTH_MAX_SECONDS', 3600, { min: 1, max: 30 * 86400, failClosed: 0 });
const AUTH_CLOCK_SKEW_S = 300n; // a validAfter up to this far ahead of our clock is the client's clock, not a post-dated authorization

// signature modes: an invalid value stops the server like every other setting (fail closed)
for (const k of ['LEEWAY_PROXY_PERSONAL_SIGN', 'LEEWAY_PROXY_TYPED_DATA']) {
  const v = lc(process.env[k]).trim();
  if (v && !MODES.includes(v)) configErrors.push(`${k}="${process.env[k]}" is invalid: expected approve or refuse`);
}

/** True for localhost, 127.0.0.0/8 and ::1 (with or without brackets, and as an IPv4-mapped address). */
export const isLoopbackHost = (h) => {
  const x = lc(h).replace(/^\[|\]$/g, '').replace(/^::ffff:/, '');
  return x === 'localhost' || x === '::1' || /^127(\.\d{1,3}){3}$/.test(x);
};
/** An upstream URL as it may be shown: scheme and host only (API keys live in the userinfo, path and query). */
export const showUrl = (u) => { try { const x = u instanceof URL ? u : new URL(u); return `${x.protocol}//${x.host}${x.pathname.length > 1 || x.search ? '/…' : ''}`; } catch { return '(invalid URL)'; } };

/**
 * Proxy settings from the environment (LEEWAY_PROXY_*) and CLI flags (which win). Never throws: problems are in
 * `errors` (the proxy refuses to start with any) and `warnings`. Tokens are kept, never printed.
 */
export function proxySettings(env = process.env, cli = {}) {
  const errors = [], warnings = [];
  const pick = (k, c) => (c != null && String(c).trim() !== '' ? String(c).trim() : String(env[k] ?? '').trim());
  const upstreamRaw = pick('LEEWAY_PROXY_UPSTREAM', cli.upstream);
  let upstream = null;
  if (!upstreamRaw) errors.push('no upstream: pass --upstream <rpc-url> or set LEEWAY_PROXY_UPSTREAM');
  else {
    try {
      const u = new URL(upstreamRaw);
      if (!['http:', 'https:'].includes(u.protocol)) errors.push(`the upstream must be an http(s) URL, not ${u.protocol}`);
      else upstream = u;
    } catch { errors.push('the upstream is not a valid URL'); }
  }
  if (upstream?.protocol === 'http:' && !isLoopbackHost(upstream.hostname)) warnings.push(`upstream ${showUrl(upstream)} is plain http on a remote host: requests (and any API key in the URL) travel in clear`);
  const host = pick('LEEWAY_PROXY_HOST', cli.host) || '127.0.0.1';
  const portRaw = pick('LEEWAY_PROXY_PORT', cli.port) || '8545';
  const port = /^\d{1,5}$/.test(portRaw) && Number(portRaw) >= 1 && Number(portRaw) <= 65535 ? Number(portRaw) : null;
  if (port == null) errors.push(`port "${portRaw}" is not a TCP port (1-65535)`);
  const chainRaw = lc(pick('LEEWAY_PROXY_CHAIN', cli.chain));
  const chain = chainRaw || null;
  if (chain && !Object.hasOwn(CHAINS, chain)) errors.push(`unknown chain "${chainRaw}": use one of ${Object.keys(CHAINS).join(', ')}`);

  // tokens: a shared one and named per-client ones ("trader=<token>,research=<token>")
  const tokens = [];
  if (String(env.LEEWAY_PROXY_TOKEN ?? '') !== '') tokens.push({ name: 'default', token: String(env.LEEWAY_PROXY_TOKEN) });
  String(env.LEEWAY_PROXY_CLIENT_TOKENS ?? '').split(',').map((s) => s.trim()).filter(Boolean).forEach((part, i) => {
    const at = part.indexOf('='), name = at > 0 ? part.slice(0, at).trim() : '', token = at > 0 ? part.slice(at + 1).trim() : '';
    // never echo the entry: it holds a token
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(name) || !token) { errors.push(`LEEWAY_PROXY_CLIENT_TOKENS entry #${i + 1} is not name=token (name: letters, digits, . _ -, at most 32)`); return; }
    tokens.push({ name, token });
  });
  for (const t of tokens) if (t.token.length < 16) errors.push(`${t.name === 'default' ? 'LEEWAY_PROXY_TOKEN' : `the client token "${t.name}"`} is shorter than 16 characters: use a long random token (openssl rand -hex 24)`);
  const names = tokens.map((t) => t.name);
  if (new Set(names).size !== names.length) errors.push('two proxy tokens share a client name: names must be unique (and "default" is LEEWAY_PROXY_TOKEN)');
  if (new Set(tokens.map((t) => t.token)).size !== tokens.length) errors.push('two proxy clients share a token: give each client its own');
  for (const k of ['LEEWAY_ADMIN_TOKEN', 'LEEWAY_HTTP_TOKEN']) if (env[k] && tokens.some((t) => t.token === env[k])) errors.push(`a proxy token equals ${k}: use a different token${k === 'LEEWAY_ADMIN_TOKEN' ? ', or a proxy client would hold the owner token' : ''}`);
  const multiAgent = (String(env.LEEWAY_AGENTS ?? '').trim() !== '' || String(env.LEEWAY_AGENTS_FILE ?? '').trim() !== '');
  if (multiAgent && tokens.length) errors.push('multi-agent mode (LEEWAY_AGENTS / LEEWAY_AGENTS_FILE): each firewall client authenticates with its own agent token; unset LEEWAY_PROXY_TOKEN and LEEWAY_PROXY_CLIENT_TOKENS');
  if (!isLoopbackHost(host) && !tokens.length && !multiAgent) errors.push(`refusing a non-loopback bind (${host}) without a token: set LEEWAY_PROXY_TOKEN or LEEWAY_PROXY_CLIENT_TOKENS (16+ characters each), and put TLS in front`);

  const origins = String(env.LEEWAY_PROXY_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const o of origins) if (!/^[a-z][a-z0-9+.-]*:\/\/[^\s/?#]+$/i.test(o)) errors.push(`LEEWAY_PROXY_ALLOWED_ORIGINS entry "${o}" is not an origin (scheme://host[:port])`);
  const mode = (k) => { const v = lc(env[k]).trim(); return MODES.includes(v) ? v : v ? 'refuse' : 'approve'; }; // invalid: strictest (and a config error)
  return { upstream, upstreamRaw, host, port, chain, tokens, origins, multiAgent, personalSign: mode('LEEWAY_PROXY_PERSONAL_SIGN'), typedData: mode('LEEWAY_PROXY_TYPED_DATA'), errors, warnings };
}

/* ---------------- HTTP client (node:http, independent of globalThis.fetch) ---------------- */
function request(url, { method = 'POST', body = '', headers = {}, timeoutMs = 30000, maxBytes = 16 * 1024 * 1024 } = {}) {
  const u = url instanceof URL ? url : new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: `${u.pathname}${u.search}`, method,
      auth: u.username ? `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}` : undefined,
      headers: { accept: 'application/json', ...(method === 'POST' && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }), ...headers },
    }, (res) => {
      const chunks = [];
      let n = 0;
      res.on('data', (c) => { n += c.length; if (n > maxBytes) req.destroy(new Error('response too large')); else chunks.push(c); });
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json; try { json = JSON.parse(text); } catch { json = undefined; } resolve({ status: res.statusCode, json }); });
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer within ${timeoutMs / 1000}s`)));
    req.on('error', reject);
    req.end(method === 'POST' ? body : undefined);
  });
}

/** GET /health of a proxy on host:port (doctor). The proxy's answer, { other: true } if something else answered, or null. */
export async function probeProxy(host, port, timeoutMs = 1500) {
  const h = ['0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host;
  try {
    const r = await request(`http://${h.includes(':') && !h.startsWith('[') ? `[${h}]` : h}:${port}/health`, { method: 'GET', timeoutMs, maxBytes: 64 * 1024 });
    return r.json?.name === 'leeway-firewall' ? r.json : { other: true, status: r.status };
  } catch { return null; }
}

/* ---------------- typed data ---------------- */
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const SEAPORT = new Set(['0x00000000000000adc04c56bf30ac9d3c0aaf14dc', '0x0000000000000068f116a894984e2db1123eb395', '0x00000000006c3852cbef3e08e8df289169ede581']); // 1.5, 1.6, 1.1
const ORDER_APPS = /^(seaport|blur exchange|looksrareprotocol|looksrare|x2y2|rarible|0x protocol|zeroex)$/i;
// stablecoins valued at $1 (EIP-3009 TransferWithAuthorization): curated tokens plus the x402 testnet USDCs
const STABLES = (() => {
  const m = new Map([['base-sepolia:0x036cbd53842c5426634e7929541ec2318f3dcf7e', 6], ['sepolia:0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', 6]]);
  for (const [chain, list] of Object.entries(TOKENS)) for (const [sym, [addr, dec]] of Object.entries(list)) if (['USDC', 'USDT', 'DAI'].includes(sym)) m.set(`${chain}:${lc(addr)}`, dec);
  return m;
})();
// token symbols for the policy-file action context (asset conditions name symbols or addresses)
const SYMBOLS = (() => {
  const m = new Map([['base-sepolia:0x036cbd53842c5426634e7929541ec2318f3dcf7e', 'usdc'], ['sepolia:0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', 'usdc']]);
  for (const [chain, list] of Object.entries(TOKENS)) for (const [sym, [addr]] of Object.entries(list)) m.set(`${chain}:${lc(addr)}`, lc(sym));
  return m;
})();
const big = (v) => { try { return v == null || v === '' ? null : BigInt(typeof v === 'number' ? Math.trunc(v) : v); } catch { return null; } };
const addrOf = (v) => (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) ? lc(v) : null);
const UPTO_PROXY_LC = X402_UPTO_PROXY.toLowerCase();
// Circle's GatewayWallet submits its own receiveWithAuthorization deposits: a ReceiveWithAuthorization to it is not refused
const GATEWAY_WALLETS_LC = new Set(Object.values(GATEWAY_WALLETS).map((a) => a.toLowerCase()));
const utcOf = (t) => new Date(Number(t) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const spanOf = (s) => { const n = Number(s); return n >= 86400 * 2 ? `${Math.floor(n / 86400)} days` : n >= 7200 ? `${Math.floor(n / 3600)} hours` : n >= 120 ? `${Math.floor(n / 60)} min` : `${n} s`; };
/**
 * An EIP-3009 authorization's validity window against `now` (unix seconds, bigint): `forced` reasons (a human decides)
 * when it lasts longer than AUTH_MAX_SECONDS from now, when validBefore cannot be read, or when validAfter lies in the
 * future (a post-dated authorization is spent on a day its limits never saw); `text` and `short` say the window.
 */
export function authWindow({ validAfter: va, validBefore: vb }, now, maxSeconds = AUTH_MAX_SECONDS) {
  const forced = [];
  const far = (t) => t >= 10n ** 11n; // after the year 5138: no expiry in practice
  const until = vb == null ? 'no readable expiry (validBefore)' : far(vb) ? `no expiry in practice (validBefore ${String(vb).slice(0, 24)}${String(vb).length > 24 ? '…' : ''})` : `valid until ${utcOf(vb)}${vb > now ? ` (${spanOf(vb - now)} from now)` : ' (already expired)'}`;
  const from = va != null && va > now ? (far(va) ? `from validAfter ${String(va).slice(0, 24)}${String(va).length > 24 ? '…' : ''}` : `from ${utcOf(va)}`) : null;
  if (va != null && va > now + AUTH_CLOCK_SKEW_S) forced.push(`the transfer authorization only becomes valid ${from} (validAfter in the future): it would be spent on a later day than the limits it is counted against today; a human decides`);
  if (vb == null) forced.push('the transfer authorization has no readable expiry (validBefore): whoever holds it could use it at any time; a human decides');
  else if (vb > now && vb - now > BigInt(Math.max(0, Math.floor(maxSeconds)))) forced.push(`the transfer authorization stays valid ${far(vb) ? 'with no expiry in practice' : `until ${utcOf(vb)}, ${spanOf(vb - now)} from now`}, longer than LEEWAY_PROXY_AUTH_MAX_SECONDS (${maxSeconds} s): whoever holds it can use it until then, even after the limits are lowered or the agent is stopped; a human decides`);
  return { forced, text: `${from ? `${from}, ` : ''}${until}`, short: `${from ? `${from}, ` : ''}${vb == null ? 'no readable expiry' : far(vb) ? 'no expiry' : `valid until ${utcOf(vb)}`}` };
}

/**
 * What a typed-data signature would authorise. `kind`: permit2 | permit | order | transfer | other.
 * grants: [{ standard, token, spender, amount (bigint|null), transfer? }] (an amount that cannot be read is null: a grant).
 * transfer: EIP-3009 { token, to, from, value (atomic units), validAfter, validBefore (unix seconds) }. chainMismatch: the domain
 * names another chain. witnessTo (1.12): a Permit2 witness transfer's witness.to (the x402 upto proxy pays it).
 */
export function classifyTypedData(typed, chainId) {
  const t = typed && typeof typed === 'object' && !Array.isArray(typed) ? typed : {};
  const domain = t.domain && typeof t.domain === 'object' ? t.domain : {};
  const m = t.message && typeof t.message === 'object' ? t.message : {};
  const pt = String(t.primaryType ?? '');
  const vc = addrOf(domain.verifyingContract);
  const dcid = big(domain.chainId);
  // primaryType and the app name are user strings: shortened for summaries, the ledger and Telegram
  const out = { kind: 'other', primaryType: pt ? pt.slice(0, 64) : null, app: domain.name != null ? String(domain.name).slice(0, 64) : null, verifyingContract: vc, chainId: dcid, chainMismatch: dcid != null && dcid !== BigInt(chainId), grants: [], transfer: null, order: null };
  if (Array.isArray(typed)) return { ...out, primaryType: 'legacy eth_signTypedData (v1)' };
  if (vc === PERMIT2 || domain.name === 'Permit2') {
    out.kind = 'permit2';
    // until: the allowance's own expiry (Permit2 details.expiration), else the signature deadline (sigDeadline / deadline)
    const g = (d, extra = {}) => out.grants.push({ standard: `Permit2 ${pt}`, token: addrOf(d?.token), spender: addrOf(m.spender), amount: big(d?.amount), ...extra });
    if (pt === 'PermitSingle') g(m.details, { until: big(m.details?.expiration), sigDeadline: big(m.sigDeadline) });
    else if (pt === 'PermitBatch' && Array.isArray(m.details)) m.details.forEach((d) => g(d, { until: big(d?.expiration), sigDeadline: big(m.sigDeadline) }));
    else if (/^Permit(Batch)?(Witness)?TransferFrom$/.test(pt)) (Array.isArray(m.permitted) ? m.permitted : [m.permitted]).forEach((d) => g(d, { transfer: true, sigDeadline: big(m.deadline) }));
    // (1.12) a witness transfer's witness.to (the x402 upto proxy pays it: the payee of an x402 upto payment)
    if (/Witness/.test(pt) && m.witness && typeof m.witness === 'object' && addrOf(m.witness.to)) out.witnessTo = addrOf(m.witness.to);
    if (!out.grants.length) out.grants.push({ standard: `Permit2 ${pt || '(no primaryType)'}`, token: null, spender: addrOf(m.spender), amount: null, malformed: true });
    return out;
  }
  if (pt === 'Permit' && ('spender' in m)) {
    out.kind = 'permit';
    // EIP-2612 (value) or DAI-style (allowed: true = unlimited). "allowed" must be a JSON boolean: a string or a number
    // is read differently by different signers ("false" is truthy to some), so it is refused (`invalid`)
    if ('allowed' in m && typeof m.allowed !== 'boolean') out.invalid = 'DAI-style permit: "allowed" must be a JSON boolean (true or false)';
    const amount = 'value' in m ? big(m.value) : 'allowed' in m ? (m.allowed === true ? 2n ** 256n - 1n : m.allowed === false ? 0n : null) : null;
    // DAI: expiry 0 never expires; EIP-2612: the signature deadline
    // (1.13) the label from the fields the message declares: value (EIP-2612), allowed (DAI-style), or a tokenId with
    // neither (an ERC-721 permit: ERC-4494, the Uniswap position managers): that one approves one token id, not an amount
    const nft = !('value' in m) && !('allowed' in m) && ('tokenId' in m);
    const standard = 'value' in m ? 'EIP-2612 Permit' : 'allowed' in m ? 'DAI Permit' : nft ? 'ERC-721 Permit' : 'Permit (no value or allowed field)';
    out.grants.push({ standard, token: vc, spender: addrOf(m.spender), amount, ...(nft && { tokenId: big(m.tokenId) }), ...('value' in m || nft ? { sigDeadline: big(m.deadline) } : { until: big(m.expiry) }) });
    return out;
  }
  if ((ORDER_APPS.test(String(domain.name ?? '')) || SEAPORT.has(vc)) && /order/i.test(pt)) {
    out.kind = 'order';
    const offer = Array.isArray(m.offer) ? m.offer : [];
    out.order = { app: out.app, offer: offer.slice(0, 20).map((o) => ({ token: addrOf(o?.token), amount: String(o?.startAmount ?? o?.amount ?? '?'), id: o?.identifierOrCriteria != null ? String(o.identifierOrCriteria) : undefined })), offerer: addrOf(m.offerer), items: offer.length || null };
    return out;
  }
  // ERC-7710 delegation (MetaMask Delegation Framework and others): lets `delegate` act as `delegator` within the caveats
  if (pt === 'Delegation' && ('delegate' in m) && ('delegator' in m)) {
    out.kind = 'delegation';
    out.delegation = { delegate: addrOf(m.delegate), delegator: addrOf(m.delegator), authority: typeof m.authority === 'string' ? m.authority.slice(0, 66) : null, caveats: Array.isArray(m.caveats) ? m.caveats.length : null };
    return out;
  }
  // shaped like an EIP-7702 authorization tuple ({ chainId, address | contractAddress, nonce }): an EIP-712 signature is
  // not a 7702 authorization by itself (its digest starts 0x1901), but a delegate contract may honour it
  const keys = Object.keys(m);
  if (keys.length <= 4 && ('chainId' in m) && ('nonce' in m) && (addrOf(m.address) || addrOf(m.contractAddress))) {
    out.kind = 'authorization';
    // the delegate as viem signs it (contractAddress ?? address); both present and different: unreadable, refused
    const d = delegateOf(m);
    out.authorization = { address: d.address, chainId: big(m.chainId), nonce: big(m.nonce), ...(d.conflict && { conflict: true }) };
    return out;
  }
  if (/^(Transfer|Receive)WithAuthorization$/.test(pt)) {
    out.kind = 'transfer';
    // validAfter / validBefore: the window in which the authorization can be submitted (null when missing or unreadable)
    out.transfer = { token: vc, to: addrOf(m.to), from: addrOf(m.from), value: big(m.value), validAfter: big(m.validAfter), validBefore: big(m.validBefore) };
    return out;
  }
  return out;
}

/* ---------------- method routing ---------------- */
const WALLET_READS = new Set(['wallet_getCallsStatus', 'wallet_getCapabilities', 'wallet_showCallsStatus', 'wallet_getPermissions']);
// The eth_* / net_* / web3_* methods passed through: an explicit list of reads (the Ethereum execution JSON-RPC API's
// read methods, filters and subscriptions, and the common node extensions for proofs, receipts and simulation). Anything
// else under those prefixes is refused, never forwarded: a prefix pattern let eth_decrypt, eth_getEncryptionPublicKey
// (they use the node's key), eth_cancelPrivateTransaction (private-transaction methods) and eth_submitWork through
export const READ_METHODS = new Set([
  'eth_accounts', 'eth_blobBaseFee', 'eth_blockNumber', 'eth_call', 'eth_callMany', 'eth_chainId', 'eth_coinbase', 'eth_createAccessList',
  'eth_estimateGas', 'eth_feeHistory', 'eth_gasPrice', 'eth_getAccount', 'eth_getBalance', 'eth_getBlockByHash', 'eth_getBlockByNumber',
  'eth_getBlockReceipts', 'eth_getBlockTransactionCountByHash', 'eth_getBlockTransactionCountByNumber', 'eth_getCode',
  'eth_getFilterChanges', 'eth_getFilterLogs', 'eth_getHeaderByHash', 'eth_getHeaderByNumber', 'eth_getLogs', 'eth_getProof',
  'eth_getRawTransactionByHash', 'eth_getStorageAt', 'eth_getTransactionByBlockHashAndIndex', 'eth_getTransactionByBlockNumberAndIndex',
  'eth_getTransactionByHash', 'eth_getTransactionBySenderAndNonce', 'eth_getTransactionCount', 'eth_getTransactionReceipt',
  'eth_getUncleByBlockHashAndIndex', 'eth_getUncleByBlockNumberAndIndex', 'eth_getUncleCountByBlockHash', 'eth_getUncleCountByBlockNumber',
  'eth_hashrate', 'eth_maxPriorityFeePerGas', 'eth_mining', 'eth_newBlockFilter', 'eth_newFilter', 'eth_newPendingTransactionFilter',
  'eth_protocolVersion', 'eth_requestAccounts', 'eth_simulateV1', 'eth_subscribe', 'eth_syncing', 'eth_uninstallFilter', 'eth_unsubscribe',
  'net_listening', 'net_peerCount', 'net_version', 'web3_clientVersion', 'web3_sha3',
]);
/** Whether a method not intercepted by the firewall is passed through (reads), or why it is refused. */
export function passThrough(method) {
  // signing an EIP-7702 authorization (non-standard eth_signAuthorization / wallet_signAuthorization and similar names)
  if (/^(eth|wallet)_\w*authori[sz]ation/i.test(method)) return { ok: false, why: 'it would sign an EIP-7702 authorization, which lets a delegate run code as the account (a sponsor can submit it in any transaction); the firewall never forwards a delegation' };
  // ERC-7715 permission grants: a standing right for another key to spend from the account
  if (/^wallet_(grantPermissions|requestExecutionPermissions)$/.test(method)) return { ok: false, why: 'it grants another key a standing permission over the account (ERC-7715 / wallet permissions), which the firewall cannot bound per request' };
  if (/^eth_(send|sign)/i.test(method)) return { ok: false, why: 'it sends or signs, and the firewall cannot evaluate it' };
  if (method === 'eth_sendUserOperation') return { ok: false, why: 'user operations are not evaluated by the firewall' };
  if (READ_METHODS.has(method) || /^(debug_trace|trace_|txpool_|ots_|erigon_)[A-Za-z0-9_]*$/.test(method) || WALLET_READS.has(method)) return { ok: true };
  if (/^(eth|net|web3)_/.test(method)) return { ok: false, why: 'it is not on the firewall\'s list of read methods (eth_decrypt and eth_getEncryptionPublicKey use the node\'s key; private-transaction, mining and other methods that are not reads are refused)' };
  if (/^personal_/.test(method)) return { ok: false, why: 'personal_* methods unlock, import or use node-held keys' };
  if (/^(anvil|hardhat|evm|ganache|tenderly)_/.test(method)) return { ok: false, why: 'development-node methods can impersonate accounts or rewrite state' };
  // viem (a JSON-RPC account) sends eth_sendTransaction and, when that fails with invalid input, invalid params, method
  // not found or not supported, tries wallet_sendTransaction and reports THAT answer. A -32042 here hid the real reason
  // (the firewall's own invalid-params refusal, the upstream's "unknown account"). Method not found makes viem report the
  // eth_sendTransaction error and stop trying the wallet namespace. Never forwarded either way
  if (method === 'wallet_sendTransaction') return { ok: false, code: -32601, why: 'the firewall evaluates sends as eth_sendTransaction; send the transaction with eth_sendTransaction' };
  if (/^wallet_/.test(method)) return { ok: false, why: 'wallet methods that change chains, permissions or accounts are not passed through' };
  return { ok: false, why: 'it is not on the pass-through list (the eth_*, net_* and web3_* read methods, debug_trace*, trace_*, txpool_*)' };
}

/**
 * The tokens a client presents (1.14: also HTTP Basic): `header`, from the Authorization header, and `path`, from the
 * URL path. `Authorization: Bearer <token>`; `Authorization: Basic base64(<user>:<token>)` with the user name ignored
 * (`agent` by convention), which is what an HTTP client sends for a URL with credentials, http://agent:<token>@host:port,
 * so a setting that takes only a URL can carry the token outside the path (viem 2.57 strips URL credentials from its
 * error text; a path is printed whole); any other value is the token itself, as before. A Basic value that is not strict
 * base64 of "<user>:<token>" presents '' (authenticates nothing). `header` is null when no Authorization header is sent.
 */
export function presentedTokens(authorization, pathname) {
  let path = '';
  try { path = decodeURIComponent(String(pathname ?? '').replace(/^\/+/, '').replace(/\/+$/, '')); } catch { /* not a token */ }
  const h = String(authorization ?? '').trim();
  if (!h) return { header: null, path };
  const basic = /^Basic\s+(.*)$/i.exec(h);
  if (!basic) return { header: h.replace(/^Bearer\s+/i, ''), path };
  const b64 = basic[1].trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0 || b64.length > 1024) return { header: '', path };
  const text = Buffer.from(b64, 'base64').toString('utf8');
  const i = text.indexOf(':');
  return { header: i < 0 ? '' : text.slice(i + 1), path };
}
const rpcErr = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined && { data }) } });
class Refusal extends Error { constructor(code, message, data) { super(message); this.code = code; this.data = data; } }
const bad = (msg) => new Refusal(-32602, `Leeway Firewall: invalid params: ${msg}`);
const refuse = (msg) => new Refusal(PROXY_CODES.BLOCKED, `Leeway Firewall: refused: ${msg}`, { leeway: 'blocked', reason: msg });
// a recipient-screening refusal (sanctions.js): the structured hits ride on the error for the ledger entry, not the client
const refuseListed = (det) => Object.assign(refuse(det.reason), { sanctioned: det.sanctioned });
const isAddr = strictAddress;
// a CanonError from canonical.js as the firewall's JSON-RPC error: malformed (-32602) or refused (-32041)
const asRefusal = (e) => (e instanceof CanonError ? (e.kind === 'refused' ? refuse(e.message) : bad(e.message)) : e);

/**
 * A transaction object (eth_sendTransaction, wallet_sendCalls call) as the gate needs it, and the canonical object that
 * is forwarded instead of the client's (canonical.js txObject: known fields only, exact keys, canonical quantities).
 * Throws a Refusal.
 */
function readTx(raw, chainId, what = 'transaction', allowed) {
  let t;
  try { t = txObject(raw, what, allowed ? { allowed } : {}); } catch (e) { throw asRefusal(e); }
  if (!t.from) throw bad(`"from" must be a valid address: the firewall evaluates the sending account (set the account on the client)`);
  if (!t.to) throw refuse('contract creation (no "to") is not supported through the firewall');
  if (t.chainId != null && t.chainId !== BigInt(chainId)) throw refuse(`the ${what} names chain id ${t.chainId}, but this proxy guards chain id ${chainId}`);
  return { from: getAddress(t.from), to: getAddress(t.to), data: t.data, valueWei: t.valueWei, tx: t.tx };
}

/**
 * Starts the proxy. Resolves once it listens and the upstream answered eth_chainId with the expected chain;
 * rejects (and closes) when the upstream points back at the proxy, serves another chain, or does not answer.
 * @returns {Promise<{server: http.Server, port: number, chain: string, chainId: number, close: () => Promise<void>}>}
 */
export async function startProxy(s, { version = '', log = (...a) => console.error('[leeway-firewall]', ...a), ctx: ctxOverride } = {}) {
  if (s.errors?.length) throw new Error(s.errors.join('; '));
  const [{ ctx: toolsCtx }, X, P, A, { telegramEnabled }, AG, I] = await Promise.all([import('./tools.js'), import('./execute.js'), import('./policy.js'), import('./approvals.js'), import('./telegram.js'), import('./agents.js'), import('./idempotency.js')]);
  const ctx = ctxOverride ?? toolsCtx;
  // The agent a request runs as: in multi-agent mode the agent its token authenticates (its limits, grants and sessions;
  // approvals bound to it), otherwise LEEWAY_AGENT_ID as a ledger label (agents.js singleAgent).
  const ctxFor = (agent) => {
    if (!agent || (!agent.bindId && !agent.id)) return ctx;
    const bind = agent.bindId ?? null;
    return { ...ctx, agent, ...(bind && { evaluate: (args) => ctx.evaluate({ ...args, agent: bind }) }) };
  };
  const bound = (params, agent) => (agent?.bindId ? { ...params, agent: agent.bindId } : params);
  const hop = crypto.randomBytes(16).toString('hex');
  let ready = false, loop = false, chain = s.chain, chainId = s.chain ? CHAINS[s.chain].id : null;
  await assertNotSelf(s);

  const upstream = async (obj) => {
    const r = await request(s.upstream, { body: JSON.stringify(obj), headers: { 'x-leeway-firewall-hop': hop } });
    const j = r.json;
    if (j && typeof j === 'object' && !Array.isArray(j) && ('result' in j || 'error' in j)) return { answered: true, ok: !('error' in j), resp: { jsonrpc: '2.0', id: obj.id ?? null, ...('error' in j ? { error: j.error } : { result: j.result }) } };
    return { answered: false, ok: false, resp: rpcErr(obj.id, PROXY_CODES.UPSTREAM, `Leeway Firewall: the upstream answered HTTP ${r.status} without a JSON-RPC response`) };
  };
  const forward = (obj) => upstream(obj).catch((e) => ({ answered: false, ok: false, resp: rpcErr(obj.id, PROXY_CODES.UPSTREAM, `Leeway Firewall: the upstream did not answer (${String(e?.message ?? e).split('\n')[0]})`) }));

  const next = (id) => `Ask ${X.approverWord()} to approve (${X.howToApprove(id)}). Then send the same request again: unchanged (an approved request is matched on its exact parameters), with the HTTP header "X-Leeway-Approval: ${id}", or with "leeway": {"approval_id": "${id}"} in the JSON-RPC request object. Nothing was forwarded.`;
  // a gate outcome that is not "go" as a JSON-RPC error
  const toError = (id, out) => {
    const simInfo = out.simulation ? { simulation: { verdict: out.simulation.verdict, value_out_usd: out.simulation.value_out_usd, warnings: (out.simulation.warnings || []).map((w) => w.message) } } : {};
    if (out.status === 'pending_approval') {
      const reason = out.reasons.join('; ');
      return rpcErr(id, PROXY_CODES.NEEDS_APPROVAL, `Leeway Firewall: needs owner approval (${reason}). approval_id ${out.approval_id}`, { leeway: 'needs_approval', approval_id: out.approval_id, reason, reasons: out.reasons, expires_at: out.expires_at, notified_via: out.notified_via, next: out.next, ...simInfo });
    }
    // the reason as the gate gave it (send_transaction's reason names the verdict and why), plus any policy reason it
    // lacks. A refusal by the simulation's verdict (WILL_REVERT, DO_NOT_SIGN other than a policy denial) quotes the
    // simulation's reasons instead: the policy's own reasons there may be the ones that would have allowed it
    const verdictRefusal = /^(WILL_REVERT|DO_NOT_SIGN)\b/.test(String(out.reason ?? '')) && !/^DO_NOT_SIGN: policy denied/.test(String(out.reason));
    const why = verdictRefusal ? (out.simulation?.warnings || []).filter((w) => w.severity === 'high').map((w) => w.message) : (out.policy?.reasons ?? out.simulation?.policy?.reasons ?? []);
    const extra = why.filter((r) => !String(out.reason ?? '').includes(r));
    const reason = [out.reason, ...extra].filter(Boolean).join(': ');
    return rpcErr(id, PROXY_CODES.BLOCKED, `Leeway Firewall: refused (${reason})`, { leeway: 'blocked', reason, ...(out.next && { next: out.next }), ...simInfo });
  };
  // after a forward: record what may have been spent, give back the reservation of what was not
  const settle = (f, g, entry, { sends }) => {
    if (f.ok || (!f.answered && sends)) P.record({ ...entry, ...(!f.ok && { memo: `${entry.memo}: upstream did not answer, outcome unknown` }), grant: g.grant, claim: g.claim, agent: g.agent ?? null, approvedBy: g.approvedBy ?? null, approval: g.approval, sim: g.sim });
    else P.releaseClaim(g.claim);
  };
  const tag = (f) => (typeof f.resp?.result === 'string' ? f.resp.result.slice(0, 66) : typeof f.resp?.result?.id === 'string' ? f.resp.result.id.slice(0, 80) : '');
  const who = (client) => (client ? ` (client ${client})` : '');

  // transactions and batches: guardCalls (simulate, strict contract calls, policy, approval), then forward `fwd` (the
  // rebuilt request, never the client's). In token mode the client's name is part of the approved parameters, so an
  // approval is only matched or usable for the client that asked.
  async function guardTx({ req, fwd, method, from, calls, params, keyParams = params, approvalId, idempotencyKey = null, client, agent = null, fee = null }) {
    const cx = ctxFor(agent);
    // recipient screening (sanctions.js) before anything else: a listed target, or a listed address anywhere in the
    // calldata of any call (a plain revoke excepted), is refused outright (-32041); the simulation screens recipients too.
    // A revoke-shaped call to a listed spender on an unknown contract is left to guardCalls: the simulated logs decide
    const listed = screenCallsDetail(calls);
    if (listed && !listed.deferrable) throw refuseListed(listed);
    if (client) params = { ...params, client };
    for (const c of calls) { const why = await X.foreignAccountRefusal(cx, chain, from, c.to, c.data); if (why) throw refuse(why.replace(/^refused: /, '')); }
    // (1.13) an allowance or operator right to a public executor that calls any contract for any caller (payees.js
    // anyCallGrant: approve, increaseAllowance, Permit2 approve, setApprovalForAll(…, true) and the other allowance setters,
    // in any call of the batch and inside an account's execute / Safe multiSend) is refused outright, as a permit to one is:
    // anyone could use it. A revocation (approve(spender, 0), setApprovalForAll(…, false)) passes; a router is judged as before
    const anyGrant = anyCallGrant(chain, calls);
    if (anyGrant) throw refuse(anyCallGrantReason(anyGrant));
    // idempotency key (X-Leeway-Idempotency-Key, or leeway.idempotency_key): the decision and the forward run once per
    // key, scoped to the agent and the client; the same request again gets the recorded answer (parked: the same
    // approval id), other parameters under the key are refused (idempotency.js). The outcome is committed the moment
    // the upstream answered, before the ledger write (a ledger failure then flags the record, never releases the key);
    // an exception before the forward sent nothing and releases the key. `keyParams`: what the key binds to (for a raw
    // transaction the canonical unsigned fields, so a deterministic re-sign of the same transaction is the same call).
    return I.withIdempotency({
      key: idempotencyKey, scope: I.firewallScope(agent?.bindId ?? null, client), tool: method, params: { ...keyParams, client: client ?? undefined }, approvalId, agentId: agent?.id ?? null,
      // only the firewall's own refusals (nothing forwarded) release the key; any other error is recorded and replayed
      // as "outcome unknown" (-32050), because the request may have been forwarded before it was thrown
      releaseOn: (e) => asRefusal(e) instanceof Refusal,
      onError: (message, idem) => { log(`${client ?? 'local'} ${method} ${from}: replayed a recorded error (idempotency key), nothing forwarded`); return Object.defineProperty(rpcErr(req.id, PROXY_CODES.UPSTREAM, `Leeway Firewall: the first request under this idempotency key failed after it may have been forwarded (${message.slice(0, 300)}): outcome unknown, nothing was forwarded again; check the ledger or the chain, then use a new key`, { leeway: 'idempotency', idempotency: idem }), 'leewayReplayed', { value: idem, enumerable: false }); },
      outcomeOf: rpcOutcome,
      refuse: (why, idem) => { const reason = String(why).replace(/nothing was run( again)?/g, 'nothing was forwarded$1'); log(`${client ?? 'local'} ${method} ${from}: idempotency refused (${idem.state})`); return rpcErr(req.id, PROXY_CODES.BLOCKED, `Leeway Firewall: refused (${reason})`, { leeway: 'blocked', reason, idempotency: idem }); },
      replay: (outcome, idem) => {
        log(`${client ?? 'local'} ${method} ${from}: replayed the recorded answer (idempotency key), nothing forwarded`);
        // the compact record as a JSON-RPC answer with this request's id; marked for the X-Leeway-Idempotency header.
        // The result comes back exactly as the first answer had it (a hash, a signed transaction, a bundle id); a result
        // too large to keep, or a record without one, is answered -32050, never a success with other data (red team T N3)
        const kept = outcome && typeof outcome === 'object' && Object.hasOwn(outcome, 'result') && !outcome.result_omitted;
        const resp = outcome?.error ? rpcErr(req.id, outcome.error.code, outcome.error.message, { ...(outcome.error.data ?? {}), idempotency: idem })
          : kept ? { jsonrpc: '2.0', id: req.id, result: outcome.result }
            : rpcErr(req.id, PROXY_CODES.UPSTREAM, `Leeway Firewall: the first request under this idempotency key was forwarded and answered, but its result was too large to keep: outcome retained only as a hash (result_sha256 ${String(outcome?.result_sha256 ?? '').slice(0, 64)}); nothing was forwarded again. Check the chain or the ledger, then use a new key`, { leeway: 'idempotency', reason: 'outcome retained only as a hash', ...(outcome?.result_sha256 && { result_sha256: outcome.result_sha256 }), idempotency: idem });
        return Object.defineProperty(resp, 'leewayReplayed', { value: idem, enumerable: false });
      },
    }, (idem) => guardTxOnce({ req, fwd, method, from, calls, params, approvalId, client, agent, fee, cx, idem }));
  }
  // how a firewall answer reads for the idempotency store: parked (-32040 with the firewall marker), still pending (an
  // id presented before the owner decided: the parked request stays resumable), or final
  const rpcOutcome = (resp) => {
    const e = resp?.error;
    if (e?.code === PROXY_CODES.NEEDS_APPROVAL && e.data?.leeway === 'needs_approval' && A.APPROVAL_ID_RE.test(String(e.data.approval_id ?? ''))) return { parked: true, resumable: false, approvalId: String(e.data.approval_id).toUpperCase() };
    // a -32041 forwarded nothing (the owner has not decided, other bytes than approved, a refusal on the retry): an
    // approved retry that was refused leaves the key the parked request it was
    return { parked: false, resumable: e?.code === PROXY_CODES.BLOCKED, approvalId: null };
  };
  async function guardTxOnce({ req, fwd, method, from, calls, params, approvalId, client, agent, fee, cx, idem = null }) {
    const main = calls[calls.length - 1];
    const r = await X.guardCalls(cx, {
      chain, from, calls, approvalId: approvalId ?? A.approvedFor(bound(params, agent)), kind: 'proxy_tx', params, next, agent, fee, client,
      grantable: calls.length === 1 && main.data === '0x', // only a plain transfer names the real recipient
      summaryOf: (sim) => `Firewall${who(client)}: ${calls.length > 1 ? `batch of ${calls.length} calls (last: ${sim.method} → ${main.to})` : `${sim.method} → ${main.to}`} from ${from} on ${chain}${sim.value_out_usd ? `, sends $${sim.value_out_usd}` : ''}`,
    });
    if (!r.ok) { log(`${client ?? 'local'} ${method} ${from} → ${main.to}: ${r.out.status === 'pending_approval' ? `parked ${r.out.approval_id}` : `refused (${r.out.reason})`}`); return toError(req.id, r.out); }
    const { sim, policy, g } = r;
    const f = await forward(fwd);
    // the upstream answered: the outcome is recorded under the key now, before the ledger write (red team T #2). A
    // commit that fails (the store locked or unwritable) leaves the key running, so it is refused and never forwarded
    // again (idempotency_commit_failed in the ledger); the ledger entry is written all the same (red team T N5)
    try {
      idem?.commit(f.resp);
    } catch (e) {
      log(`${client ?? 'local'} ${method} ${from} → ${main.to}: forwarded, but the idempotency record could not be completed (${String(e?.message ?? e).split('\n')[0].slice(0, 200)}); the key stays refused (outcome unknown)`);
    } finally {
      try {
        settle(f, g, { valueUsd: (sim.value_out_usd_exact ?? sim.value_out_usd) || 0, counterparty: policy?.counterparty || lc(main.to), memo: `firewall ${method} ${tag(f)} on ${chain} from ${lc(from)}${who(client)}`, policy }, { sends: method !== 'eth_signTransaction' });
      } catch (e) {
        // the transaction is out and the ledger could not be written: the key keeps the answer (flagged), the client gets
        // the hash, doctor shows the gap. Never thrown: a thrown error here would read as "nothing was forwarded"
        const detail = String(e?.message ?? e).split('\n')[0].slice(0, 200);
        idem?.flag('ledger_write_failed', detail);
        log(`${client ?? 'local'} ${method} ${from} → ${main.to}: FORWARDED BUT NOT RECORDED in the ledger (${detail}); fix the ledger (leeway-mcp doctor) and reconcile ${tag(f) || 'the transaction'}`);
      }
    }
    log(`${client ?? 'local'} ${method} ${from} → ${main.to} $${sim.value_out_usd || 0}: ${f.ok ? `forwarded (${g.approvedBy ?? 'policy'})` : f.answered ? 'forwarded, the upstream refused it' : 'forwarded, no answer'}`);
    return f.resp;
  }

  // signatures: decoded, evaluated (deny lists, budgets, the policy file with the signature's action context), parked
  // unless they grant nothing, then `fwd` (rebuilt) is forwarded
  // `signChain`: the chain the typed-data domain names (a Leeway chain name, or eip155-<id>), shown on the approval; null
  // when the signature names none (personal_sign, a domain without chainId): then no chain is shown, never the proxied one
  // `pricedTransfer`: an EIP-3009 transfer authorization of a priced stablecoin, the one signature whose value is what it
  // moves. Every other signature (a permit, an order, a delegation, typed data that cannot be decoded, personal_sign) hands
  // over what its $0 does not bound: unpriced while approvals are bounded by probation (execute.js gate, `unbounded`)
  async function guardSignature({ req, fwd, method, from, payload, decoded, valueUsd = 0, unpriced = false, pricedTransfer = false, counterparty = '', parties = [], forced = [], action, summary, details, approvalId, client, agent = null, signChain = null, memoNote = '' }) {
    const cx = ctxFor(agent);
    // `unpriced`: a transfer authorization of a token without a price moves value all the same (allowlist: refused, not parked)
    let policy = cx.evaluate({ valueUsd, ...(unpriced && { unpriced: true }), recipient: counterparty, parties, grants: !forced.length, action, recipients: [] });
    if (forced.length && policy.decision !== 'deny') {
      const { grant, coveredReasons, ...rest } = policy;
      policy = { ...rest, decision: 'needs_approval', reasons: [...(policy.decision === 'allow' ? [] : coveredReasons ?? policy.reasons), ...forced].filter((r, i, a) => a.indexOf(r) === i) };
    }
    const params = { kind: 'proxy_sign', chain, method, from: lc(from), payload, ...(client && { client }) };
    const g = await X.gate({ kind: 'proxy_sign', params, summary: `Firewall${who(client)}: ${summary} from ${from} on ${chain}`, valueUsd, policy, verdict: 'OK', approvalId: approvalId ?? A.approvedFor(bound(params, agent)), details: { out: [], in: [], approvals: [], warnings: [], risk: null, ...details }, grantable: false, next, agent, meta: { chain }, displayChain: signChain, unbounded: pricedTransfer ? null : [String(decoded).split(':')[0] || 'signature'] });
    if (!g.ok) { log(`${client ?? 'local'} ${method} ${from} (${decoded}): ${g.out.status === 'pending_approval' ? `parked ${g.out.approval_id}` : 'refused'}`); return toError(req.id, g.out); }
    const f = await forward(fwd);
    settle(f, g, { valueUsd, counterparty: counterparty || decoded, memo: `firewall ${method} ${decoded} on ${chain} from ${lc(from)}${who(client)}${memoNote ? ` · ${memoNote}` : ''}`, policy }, { sends: false });
    log(`${client ?? 'local'} ${method} ${from} (${decoded}): ${f.ok ? `forwarded (${g.approvedBy ?? 'policy'})` : 'forwarded, the upstream refused it or did not answer'}`);
    return f.resp;
  }

  const sha = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
  const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canon).join(',')}]` : JSON.stringify(v));
  const short = (a) => `${String(a).slice(0, 6)}…${String(a).slice(-4)}`;
  const chainById = (id) => (id == null ? chain : Object.entries(CHAINS).find(([, c]) => BigInt(c.id) === BigInt(id))?.[0]); // unknown id: undefined (rules fail closed)
  const BATCH_KEYS = ['version', 'id', 'chainId', 'from', 'calls', 'atomicRequired', 'capabilities'];
  const noCapabilities = (v, what) => {
    if (v == null) return;
    if (!isPlainObject(v)) throw bad(`${what} must be an object`);
    const k = Object.keys(v);
    // paymasterService (ERC-7677): the app names the gas sponsor and the wallet calls the app's URL; auxiliaryFunds: funds
    // beyond the visible balance. Neither is trusted for pricing or forwarded: what the batch costs and who pays is what
    // the firewall simulated, nothing an app-supplied service says
    const why = k.includes('paymasterService') ? ' (paymasterService lets the app choose the gas sponsor through its own URL; the firewall does not trust it for pricing or forward it)' : k.includes('auxiliaryFunds') ? ' (auxiliaryFunds lets the wallet use funds the firewall cannot see)' : '';
    if (k.length) throw refuse(`${what} ${k.slice(0, 5).map((x) => `"${x.slice(0, 40)}"`).join(', ')} not supported${why}: the firewall forwards only what it evaluated, and a capability can change how the batch runs`);
  };

  // Each handler validates `req.params`, decides, and forwards req.build(<params rebuilt from validated fields>).
  const INTERCEPT = {
    async eth_sendTransaction(req, x) {
      if (!Array.isArray(req.params) || req.params.length !== 1) throw bad('params must be [transaction]');
      const tx = readTx(req.params[0], chainId);
      const params = { kind: 'proxy_tx', chain, method: req.method, from: lc(tx.from), to: lc(tx.to), data: tx.data, value: tx.valueWei.toString(), tx: tx.tx };
      // the upstream signs whatever fee fields it is given: the ones the client set are valued as native outflow
      // (gas limit x fee cap), so a fee cannot move more than the limits allow (docs/FIREWALL.md, threat model L18)
      const fee = ['gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas'].some((k) => tx.tx[k] != null) ? { gas: tx.tx.gas ?? null, gasPrice: tx.tx.gasPrice ?? null, maxFeePerGas: tx.tx.maxFeePerGas ?? null, maxPriorityFeePerGas: tx.tx.maxPriorityFeePerGas ?? null } : null;
      // the chain id is always forwarded (1.14, sidecar review M1): the upstream signs for the chain this firewall checked
      // the request against, or refuses; an upstream that moved to another chain since the start (a signer restarted on a
      // mainnet RPC) can never sign there what was checked here
      const fwdTx = tx.tx.chainId != null ? tx.tx : { ...tx.tx, chainId: `0x${chainId.toString(16)}` };
      return guardTx({ req, fwd: req.build([fwdTx]), method: req.method, from: tx.from, calls: [tx], params, fee, ...x });
    },
    async eth_sendRawTransaction(req, x) {
      const raw = Array.isArray(req.params) && req.params.length === 1 ? req.params[0] : null;
      if (!isHexBytes(raw, { min: 1 })) throw bad('params must be [signed transaction as 0x hex]');
      let tx;
      // an envelope of type 0x04 (EIP-7702) is refused even when it does not decode (an empty or malformed authorization list)
      try { tx = parseTransaction(raw); } catch (e) { if (/^0x04/i.test(raw)) throw refuse(delegationRefusal(null, {})); throw bad(`the signed transaction could not be decoded (${String(e?.shortMessage ?? e?.message).split('\n')[0]})`); }
      if (tx.type === 'eip7702' || tx.authorizationList) {
        // the accounts the tuples delegate (recovered from their own signatures): a sponsor's transaction can carry
        // another account's signed authorization, so the account handed over is not always the sender
        const auths = Array.isArray(tx.authorizationList) ? tx.authorizationList.slice(0, 4) : [];
        const owners = (await Promise.all(auths.map((a) => recoverAuthorizationAddress({ authorization: a }).catch(() => null)))).filter(Boolean);
        const signer = await recoverTransactionAddress({ serializedTransaction: raw }).catch(() => null);
        const account = owners.length === 1 ? owners[0] : owners.length ? null : signer;
        const others = owners.filter((o) => !signer || lc(o) !== lc(signer));
        throw refuse(`${delegationRefusal(tx.authorizationList, { chainId: tx.chainId, account })}${owners.length > 1 ? ` (authorizations signed by ${[...new Set(owners.map(lc))].join(', ')})` : ''}${others.length ? `; the transaction is sent by ${signer ?? 'an unknown sender'}, so it carries another account's signed delegation` : ''}`);
      }
      if (tx.type === 'eip4844') throw refuse('blob transactions are not supported through the firewall');
      if (tx.chainId == null) throw refuse('a transaction without a chain id (pre-EIP-155) can be replayed on any chain');
      if (Number(tx.chainId) !== chainId) throw refuse(`the transaction is signed for chain id ${tx.chainId}, but this proxy guards chain id ${chainId}`);
      if (!tx.to) throw refuse('contract creation (no "to") is not supported through the firewall');
      let from;
      try { from = await recoverTransactionAddress({ serializedTransaction: raw }); } catch { throw bad('the sender could not be recovered from the signature'); }
      const call = { to: getAddress(tx.to), data: lc(tx.data ?? '0x'), valueWei: tx.value ?? 0n };
      // bound to the exact signed bytes: the approved transaction is the one forwarded, unchanged. An idempotency key
      // binds to the canonical unsigned transaction instead, so a deterministic re-sign of the same transaction (same
      // nonce, gas and fees: viem signatures are deterministic) is the same call; other fees are another call
      const str = (v) => (v == null ? null : String(v));
      const keyParams = { kind: 'proxy_raw', chain, from: lc(from), to: lc(tx.to), value: str(tx.value ?? 0n), data: lc(tx.data ?? '0x'), nonce: str(tx.nonce), gas: str(tx.gas), gasPrice: str(tx.gasPrice), maxFeePerGas: str(tx.maxFeePerGas), maxPriorityFeePerGas: str(tx.maxPriorityFeePerGas), type: str(tx.type) };
      return guardTx({ req, fwd: req.build([raw]), method: req.method, from: getAddress(from), calls: [call], params: { kind: 'proxy_raw', chain, hash: keccak256(raw) }, keyParams, ...x });
    },
    async wallet_sendCalls(req, x) {
      const p = Array.isArray(req.params) && req.params.length === 1 ? req.params[0] : null;
      if (!isPlainObject(p) || !Array.isArray(p.calls) || !p.calls.length) throw bad('params must be [{ version, chainId, from, calls: [...] }]');
      for (const k of Object.keys(p)) if (!BATCH_KEYS.includes(k)) throw bad(`unknown wallet_sendCalls field "${k.slice(0, 64)}" (the firewall forwards only ${BATCH_KEYS.join(', ')})`);
      if (p.calls.length > MAX_CALLS) throw refuse(`a batch of ${p.calls.length} calls is above the firewall's limit of ${MAX_CALLS}`);
      if (p.version != null && (typeof p.version !== 'string' || !/^[0-9][0-9A-Za-z.+-]{0,31}$/.test(p.version))) throw bad('"version" must be a version string such as "2.0.0"');
      // EIP-5792 before 2.0.0 has no atomicRequired (a 1.x wallet ignores it and may run the calls one by one): only a
      // 2.x batch is forwarded; a batch without a version is forwarded as "2.0.0"
      if (p.version != null && !/^2(\.|$)/.test(p.version)) throw refuse(`wallet_sendCalls version "${p.version.slice(0, 32)}" is refused: the firewall forwards EIP-5792 2.x batches only (a wallet on an earlier version ignores atomicRequired and may run the calls one by one)`);
      if (p.chainId == null) throw bad('"chainId" is required: the firewall forwards a batch only for the chain it simulated');
      if (p.id != null && (typeof p.id !== 'string' || p.id.length > 4096)) throw bad('"id" must be a string of at most 4096 characters');
      if (p.atomicRequired != null && typeof p.atomicRequired !== 'boolean') throw bad('"atomicRequired" must be a boolean');
      if (p.atomicRequired === false) throw refuse('atomicRequired:false lets the wallet run the calls one by one (and stop half way), but the firewall simulates and decides the batch as one: send it with atomicRequired:true');
      // atomicRequired is required by EIP-5792 2.0.0; a batch without it is forwarded with atomicRequired: true, so the
      // wallet runs it as the one bundle the firewall simulated or refuses it (5760), never call by call
      noCapabilities(p.capabilities, 'wallet_sendCalls capabilities');
      let batchChain = null;
      if (p.chainId != null) {
        try { batchChain = quantity(p.chainId, 'chainId'); } catch (e) { throw asRefusal(e); }
        if (batchChain !== BigInt(chainId)) throw refuse(`the batch names chain id ${batchChain}, but this proxy guards chain id ${chainId}`);
      }
      if (!isAddr(p.from)) throw bad('"from" must be a valid address: the firewall evaluates the sending account (set the account on the client)');
      const calls = p.calls.map((c, i) => {
        if (!isPlainObject(c)) throw bad(`call #${i + 1} must be an object`);
        if (Object.hasOwn(c, 'capabilities')) noCapabilities(c.capabilities, `call #${i + 1} capabilities`);
        const { capabilities, ...rest } = c;
        if (Object.hasOwn(rest, 'from')) throw bad(`call #${i + 1}: "from" belongs to the batch, not to a call`);
        return readTx({ ...rest, from: p.from }, chainId, `call #${i + 1}`, ['from', 'to', 'value', 'data']);
      });
      const from = calls[0].from;
      const batch = {
        version: p.version ?? '2.0.0', ...(p.id != null && { id: p.id }), chainId: '0x' + batchChain.toString(16),
        from: lc(from), atomicRequired: true,
        calls: calls.map(({ tx: { from: _f, ...c } }) => c), ...(p.capabilities != null && { capabilities: {} }),
      };
      const params = { kind: 'proxy_calls', chain, from: lc(from), calls: calls.map((c) => ({ to: lc(c.to), data: c.data, value: c.valueWei.toString() })), batch };
      return guardTx({ req, fwd: req.build([batch]), method: req.method, from, calls, params, ...x });
    },
    async eth_signTypedData_v4(req, x) {
      const ps = Array.isArray(req.params) && req.params.length === 2 ? req.params : null;
      if (!ps) throw bad('params must be [address, typedData]');
      const at = isAddr(ps[0]) ? 0 : isAddr(ps[1]) ? 1 : -1;
      if (at < 0) throw bad('params must be [address, typedData]');
      const from = ps[at], raw = ps[1 - at], asText = typeof raw === 'string';
      let typed = raw;
      if (asText) { const j = parseRpcJson(raw); if (j.error) throw bad(`the typed data is not valid, unambiguous JSON (${j.error})`); typed = j.value; }
      let canonTyped, c;
      try {
        canonTyped = Array.isArray(typed) ? canonicalTypedDataV1(typed) : canonicalTypedData(typed).typed;
        c = classifyTypedData(canonTyped, chainId);
      } catch (e) { throw asRefusal(e); }
      if (c.invalid) throw bad(c.invalid);
      // recipient screening: a typed-data signature that names a listed address anywhere (an address field, a string,
      // the low 160 bits of a uint) is refused outright
      const listed = screenPayloadDetail(canonTyped);
      if (listed) throw refuseListed(listed);
      const forced = [], parties = [];
      let valueUsd = 0, unpriced = false, pricedTransfer = false, counterparty = '', details = {}, summary, action, memoNote = '';
      const label = `${c.primaryType ?? 'typed data'}${c.app ? ` · ${c.app}` : ''}`;
      const actChain = chainById(c.chainId); // the chain the signature names (the proxied one when the domain names none)
      // what the approval shows as the chain: only what the domain names (never the proxied chain in its place)
      const signChain = c.chainId == null ? null : Object.entries(CHAINS).find(([, x]) => BigInt(x.id) === c.chainId)?.[0] ?? `eip155-${c.chainId}`;
      if (c.chainMismatch) forced.push(`the signature names chain id ${c.chainId}, not the proxied chain (${chainId})`);
      // (1.12) a permit whose spender calls any contract for any caller (payees.js anyCallSpender: the multicalls, Safe's
      // MultiSendCallOnly, the forwarder) is refused outright, whatever the amount: anyone can make that spender use the
      // allowance or the signed transfer. A router or a position manager as the spender is held for a human as before
      if (c.kind === 'permit' || c.kind === 'permit2') {
        for (const g of c.grants) {
          const any = g.spender ? anyCallSpender(actChain, g.spender) : null;
          if (any) throw refuse(`${g.standard} with the spender ${any.what}: ${any.hint}`);
        }
      }
      // (1.13) any other typed data that names such an executor in a party field (spender, operator, or a delegation field:
      // manager, authorized, delegatee, delegate, masterContract, relayer) of a struct that grants (a permit the classifier
      // does not decode, such as PermitForAll(owner, operator, …), or a nested struct) is refused the same way, rather than
      // held as "cannot decode"; a struct whose approved / isAllowed / isAuthorized flags are false is a revocation
      const anyParty = anyCallTypedParty(actChain, canonTyped);
      if (anyParty) throw refuse(anyCallTypedReason(anyParty, `typed-data signature ${label}`));
      if (c.kind === 'permit' || c.kind === 'permit2') {
        for (const g of c.grants) if (g.spender) parties.push(g.spender);
        counterparty = c.grants.find((g) => g.spender)?.spender ?? '';
        // (1.12) an x402 upto payment: a Permit2 witness transfer to the x402 upto proxy, which pays witness.to. A witness.to
        // that is never a payee (payees.js neverAPayee) is refused outright, as for a TransferWithAuthorization `to` and as
        // x402_pay refuses it; any other is a party (deny lists and rules apply) and the owner sees it named as the recipient
        const payee = c.witnessTo && c.grants.some((g) => g.spender === UPTO_PROXY_LC) ? c.witnessTo : null;
        if (payee) {
          const never = neverAPayee(actChain, payee);
          if (never) throw refuse(`x402 upto payment (Permit2 witness transfer through the x402 upto proxy) to ${never.what}: never a payee (${never.hint})`);
          parties.push(payee);
        }
        // every permit needs a human, whatever its amount (0 too: what a signed permit is later used for is not judged here)
        forced.push(`signature grants a token allowance (${[...new Set(c.grants.map((g) => g.standard))].join(', ')}): the spender could move funds later; a human decides`);
        // the approval message shows the amount ("unlimited" for a maximal one) and how long the right or the signature lasts
        const when = (t) => (t == null ? null : t === 0n ? 'no expiry' : t < 10n ** 11n ? new Date(Number(t) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : null);
        const lasts = (g) => { const u = when(g.until), d = when(g.sigDeadline); return u ? ` (allowance until ${u})` : d ? ` (signature valid until ${d})` : ''; };
        details = { approvals: c.grants.map((g) => `${g.tokenId != null ? `token id ${g.tokenId.toString().slice(0, 80)} of` : g.amount == null ? 'unknown amount of' : g.amount >= 2n ** 159n ? 'unlimited' : g.amount.toString()} ${g.token ?? '?'} → ${g.spender ?? '?'}${g.transfer ? ` (one transfer${payee && g.spender === UPTO_PROXY_LC ? ` to ${payee}` : ''})` : ''}${lasts(g)}`), ...(payee && { risk: `x402 upto payment: the x402 upto proxy pays the recipient ${payee} (witness.to)` }) };
        summary = `sign ${label}: allowance to ${counterparty ? short(counterparty) : 'an unknown spender'}${payee ? `, paying ${short(payee)} (x402 upto recipient)` : ''}`;
        const tokens = c.grants.map((g) => g.token).filter(Boolean);
        action = { type: 'permit', chain: actChain, assets: [...tokens, ...tokens.map((t) => SYMBOLS.get(`${actChain}:${t}`)).filter(Boolean)], ...(c.verifyingContract && { contract: c.verifyingContract }) };
      } else if (c.kind === 'order') {
        forced.push(`signature creates a marketplace order (${c.app ?? 'unknown app'}${c.order.items ? `, ${c.order.items} offered item(s)` : ''}): whoever fills it takes the offered assets; a human decides`);
        counterparty = c.verifyingContract ?? '';
        details = { out: c.order.offer.map((o) => ({ amount: o.amount, symbol: o.token ?? '?', value_usd: null })) };
        summary = `sign ${label}: marketplace order`;
        action = { type: 'signature', chain: actChain, ...(c.verifyingContract && { contract: c.verifyingContract }) };
      } else if (c.kind === 'transfer') {
        const t = c.transfer, dec = t.token && actChain ? STABLES.get(`${actChain}:${t.token}`) : undefined;
        // (1.12) a TransferWithAuthorization (how an x402 client pays through the proxy) to an address that is never a
        // payee (payees.js neverAPayee: a burn, zero or low address 0x0 to 0xffff, Permit2, the x402 upto proxy,
        // Circle's GatewayWallet, a pinned stablecoin contract, a public executor contract) is refused outright, as
        // x402_pay refuses it. A ReceiveWithAuthorization can only be submitted by its `to`: one to such an address is
        // refused too, except to Circle's GatewayWallet, which submits its own deposits
        const receive = c.primaryType === 'ReceiveWithAuthorization';
        const never = t.to && !(receive && GATEWAY_WALLETS_LC.has(t.to)) ? neverAPayee(actChain, t.to) : null;
        if (never) throw refuse(`EIP-3009 ${receive ? 'receive' : 'transfer'} authorization to ${never.what}: never a payee (${never.hint})`);
        if (t.to) { counterparty = t.to; parties.push(t.to); }
        if (t.from && t.from !== lc(from)) forced.push('the authorization moves funds of another account than the signer');
        if (dec != null && t.value != null) { valueUsd = Number(t.value) / 10 ** dec; pricedTransfer = true; }
        else { unpriced = t.value == null || t.value !== 0n; forced.push('outgoing value could not be priced: a human decides (the micro-allowance and grants do not apply to unpriced value)'); }
        // the validity window: read, capped (LEEWAY_PROXY_AUTH_MAX_SECONDS) and shown in the summary, the details and the memo
        const w = authWindow(t, BigInt(Math.floor(Date.now() / 1000)));
        forced.push(...w.forced);
        details = { out: [{ amount: t.value != null && dec != null ? String(valueUsd) : String(t.value ?? '?'), symbol: dec != null ? 'USD stablecoin' : t.token ?? '?', value_usd: dec != null ? valueUsd : null }], risk: `EIP-3009 transfer authorization: ${w.text}` };
        summary = `sign ${label}: transfer authorization to ${t.to ? short(t.to) : '?'}${dec != null ? ` for $${valueUsd}` : ''}, ${w.short}`;
        memoNote = w.short;
        // EIP-3009 moves the token like a transfer: rules on transfers, the chain and the asset apply
        action = { type: 'transfer', chain: actChain, assets: t.token ? [t.token, SYMBOLS.get(`${actChain}:${t.token}`)].filter(Boolean) : [] };
      } else if (c.kind === 'delegation' || c.kind === 'authorization') {
        if (s.typedData === 'refuse') throw refuse(`typed-data ${c.kind === 'delegation' ? 'delegation (ERC-7710)' : 'authorization shaped like EIP-7702'} (${label}); LEEWAY_PROXY_TYPED_DATA=refuse`);
        const d = c.delegation, a = c.authorization;
        if (a?.conflict) throw refuse(`typed-data authorization shaped like EIP-7702 (${label}) names two different delegates (address and contractAddress): which one a contract would accept cannot be told`);
        counterparty = (d ? d.delegate : a.address) ?? '';
        if (counterparty) parties.push(counterparty);
        forced.push(d
          ? `signature creates an ERC-7710 delegation: it lets ${d.delegate ?? 'an unreadable delegate'} act as ${d.delegator ?? 'an unreadable account'}${d.caveats === 0 ? ' with no caveats (no limit at all)' : d.caveats != null ? ` within ${d.caveats} caveat(s) the firewall does not evaluate` : ''}; a human decides`
          : `signature is shaped like an EIP-7702 authorization for ${a.address} (chain id ${a.chainId ?? '?'}): an EIP-712 signature is not a delegation by itself, but a delegate contract may accept it as one; a human decides`);
        summary = `sign ${label}: ${d ? `delegation to ${d.delegate ? short(d.delegate) : '?'}` : `authorization for ${short(a.address)}`}`;
        action = { type: 'signature', chain: actChain, ...(c.verifyingContract && { contract: c.verifyingContract }) };
      } else {
        if (s.typedData === 'refuse') throw refuse(`typed-data signature the firewall cannot decode (${label}); LEEWAY_PROXY_TYPED_DATA=refuse`);
        forced.push(`typed-data signature the firewall cannot decode (${label}): it may authorise anything the app accepts; a human decides`);
        summary = `sign ${label}`;
        action = { type: 'signature', chain: actChain };
      }
      const out = asText ? JSON.stringify(canonTyped) : canonTyped;
      return guardSignature({ req, fwd: req.build(at === 0 ? [from, out] : [out, from]), method: req.method, from: getAddress(from), payload: sha(canon(canonTyped)), decoded: `${c.kind}:${c.primaryType ?? '?'}`, valueUsd, unpriced, pricedTransfer, counterparty, parties, forced, action, summary, details, signChain, memoNote, ...x });
    },
    async personal_sign(req, x) {
      const ps = Array.isArray(req.params) && req.params.length === 2 ? req.params : [];
      const [a, b] = ps;
      // MetaMask order is [message, address]; a few clients send [address, message]
      const [msg, from] = isAddr(b) ? [a, b] : isAddr(a) ? [b, a] : [null, null];
      if (!from || typeof msg !== 'string') throw bad('params must be [message, address]');
      // the EIP-7702 authorization pre-image as a message: personal_sign adds its prefix, so the signature is not a
      // delegation by itself, but no legitimate app asks for these bytes; whoever does is after a delegation
      const preimage = isHexBytes(msg) ? decodeAuthorizationPreimage(msg) : null;
      if (preimage) throw refuse(`the message is an EIP-7702 authorization pre-image (0x05 || rlp([chainId, address, nonce])) for chain id ${preimage.chainId}: ${delegationFacts([preimage], { chainId, account: from }).sentence}. A delegation is never signed through the firewall`);
      if (s.personalSign === 'refuse') throw refuse('personal_sign is refused by this proxy (LEEWAY_PROXY_PERSONAL_SIGN=refuse)');
      const text = isHexBytes(msg) ? Buffer.from(msg.slice(2), 'hex').toString('utf8') : msg;
      // recipient screening: the message as text and, for a hex message, its raw bytes (a binary or ABI-encoded message)
      const listed = screenPayloadDetail(text) ?? (isHexBytes(msg) ? screenPayloadDetail(msg) : null);
      if (listed) throw refuseListed(listed);
      // what the owner sees: the whole message when it fits, else its start and its end (two messages that share a long
      // prefix read differently), with its length and sha256 in the details, and the end of a long one there too
      const flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
      const long = flat.length > 160;
      const shown = long ? `${flat.slice(0, 100)}…${flat.slice(-50)}` : flat;
      const digest = sha(text);
      const details = { risk: `personal_sign message: ${text.length} characters, sha256 ${digest}`, ...(long && { warnings: [`the summary shows the first 100 and the last 50 of ${flat.length} characters (${flat.length - 150} hidden in between); compare the sha256 with the message the app shows, or deny`, `the message ends: …${flat.slice(-130)}`] }) };
      const siwe = /wants you to sign in with your Ethereum account/.test(text);
      return guardSignature({ req, fwd: req.build(isAddr(b) ? [msg, from] : [from, msg]), method: req.method, from: getAddress(from), payload: sha(lc(from) + '\n' + msg), decoded: siwe ? 'sign-in' : 'message', forced: [`personal_sign${siwe ? ' (Sign-In with Ethereum)' : ''}: a signed message can be a login, an off-chain order or a permission; a human decides`], action: { type: 'signature', chain }, summary: `personal_sign "${shown}"${long ? ` (${flat.length} characters)` : ''}`, details, ...x });
    },
    async eth_sign() { throw refuse('eth_sign signs a raw 32-byte hash, which can be a transaction, a permit or an EIP-7702 delegation (the authorization digest keccak256(0x05 || rlp([chainId, address, nonce])) is such a hash, and a signed one lets the delegate run code as the account): never forwarded'); },
  };
  INTERCEPT.eth_signTransaction = INTERCEPT.eth_sendTransaction;
  INTERCEPT.eth_sendRawTransactionSync = INTERCEPT.eth_sendRawTransaction;
  INTERCEPT.eth_signTypedData = INTERCEPT.eth_signTypedData_v4;
  INTERCEPT.eth_signTypedData_v3 = INTERCEPT.eth_signTypedData_v4;
  INTERCEPT.eth_signTypedData_v1 = INTERCEPT.eth_signTypedData_v4;

  // One JSON-RPC request object. Only jsonrpc, id, method, params and the "leeway" approval extension are accepted (the
  // body parser already refused keys that collide up to case), and what is forwarded is built here:
  // { jsonrpc: "2.0", id, method, params } with the handler's rebuilt params, or, for a read, the parsed params.
  const MEMBERS = ['jsonrpc', 'id', 'method', 'params', 'leeway'];
  async function one(el, rq) {
    if (!isPlainObject(el) || typeof el.method !== 'string') return rpcErr(isPlainObject(el) && (typeof el.id === 'string' || Number.isSafeInteger(el.id)) ? el.id : null, -32600, 'Invalid Request');
    const notification = !Object.hasOwn(el, 'id');
    const id = notification ? undefined : el.id;
    if (!notification && !(id === null || (typeof id === 'string' && id.length <= 256) || Number.isSafeInteger(id))) return rpcErr(null, -32600, 'Leeway Firewall: invalid request: "id" must be a string (at most 256 characters), a whole number or null');
    const rid = id ?? null;
    const fail = (msg) => (notification ? null : rpcErr(rid, -32600, `Leeway Firewall: ${msg}; nothing was forwarded`));
    const unknown = Object.keys(el).filter((k) => !MEMBERS.includes(k));
    if (unknown.length) return fail(`refused: unknown request member "${unknown[0].slice(0, 64)}" (only jsonrpc, id, method, params and leeway are accepted)`);
    if (Object.hasOwn(el, 'jsonrpc') && el.jsonrpc !== '2.0') return fail('invalid request: "jsonrpc" must be "2.0"');
    if (el.params !== undefined && !Array.isArray(el.params) && !isPlainObject(el.params)) return fail('invalid request: "params" must be a list or an object');
    if (el.method.length > 128) return fail('invalid request: method name too long');
    const leeway = el.leeway;
    if (leeway !== undefined && (!isPlainObject(leeway) || Object.keys(leeway).some((k) => k !== 'approval_id' && k !== 'idempotency_key'))) return fail('invalid request: "leeway" must be { "approval_id": "<id>", "idempotency_key": "<key>" } (both optional)');
    const method = el.method;
    const build = (params) => ({ jsonrpc: '2.0', ...(!notification && { id: rid }), method, ...(params !== undefined && { params }) });
    const req = { id: rid, method, params: el.params, build };
    const approvalId = leeway?.approval_id ?? rq.headerApproval ?? null;
    const idempotencyKey = leeway?.idempotency_key ?? rq.headerIdempotency ?? null;
    let r;
    try {
      if (approvalId != null && !A.APPROVAL_ID_RE.test(String(approvalId))) throw bad('the approval id must be 16 hex characters');
      if (idempotencyKey != null && (typeof idempotencyKey !== 'string' || !I.KEY_RE.test(idempotencyKey))) throw bad(I.KEY_RULE);
      // leeway_idempotency [key]: what the caller's own scope recorded under a key (state, approval id, compact outcome),
      // or null. Read-only, never forwarded: a client that lost an answer asks here before it signs or sends again
      if (method === 'leeway_idempotency') {
        const k = Array.isArray(el.params) && el.params.length === 1 ? el.params[0] : null;
        if (typeof k !== 'string' || !I.KEY_RE.test(k)) throw bad(`params must be [idempotency key]; ${I.KEY_RULE}`);
        r = { jsonrpc: '2.0', id: rid, result: I.idempotencyLookup(I.firewallScope(rq.agent?.bindId ?? null, rq.client), k) };
      } else if (Object.hasOwn(INTERCEPT, method)) r = await INTERCEPT[method](req, { approvalId: approvalId == null ? null : String(approvalId).toUpperCase(), idempotencyKey, client: rq.client, agent: rq.agent ?? null });
      // eth_chainId is the chain this firewall guards and checks requests against (1.14, sidecar review M1), answered here:
      // a client never learns another chain from an upstream that moved since the start
      else if (method === 'eth_chainId') r = { jsonrpc: '2.0', id: rid, result: `0x${chainId.toString(16)}` };
      // net_version too (sidecar round-2 note): the decimal chain id, never another chain's from a moved upstream
      else if (method === 'net_version') r = { jsonrpc: '2.0', id: rid, result: String(chainId) };
      else {
        const p = passThrough(method);
        r = p.ok ? (await forward(build(el.params))).resp : rpcErr(rid, p.code ?? PROXY_CODES.METHOD_REFUSED, `Leeway Firewall: ${method} is not allowed through the firewall: ${p.why}`, { leeway: 'method_refused', reason: p.why });
      }
    } catch (e0) {
      const e = asRefusal(e0);
      if (e instanceof Refusal) {
        log(`${rq.client ?? 'local'} ${method}: ${e.message}`);
        r = rpcErr(rid, e.code, e.message, e.data);
        // a refusal is a denial spend radar sees (denial_burst), with the client and agent that sent it
        if (e.code === PROXY_CODES.BLOCKED) P.recordEvent('policy_denied', { chain, reasons: [`firewall ${method}: ${e.data?.reason ?? e.message}`], ...(Array.isArray(e.sanctioned) && { sanctioned: e.sanctioned }), ...(rq.client && { by: `firewall client ${rq.client}` }), ...(rq.agent?.id && { agentId: rq.agent.id }) });
      }
      // an error after the request may have been forwarded (its idempotency record could not be written): outcome
      // unknown (-32050), never "nothing was forwarded"
      else if (e0?.outcomeUnknown) { log(`${rq.client ?? 'local'} ${method}: outcome unknown ${String(e0.message).split('\n')[0]}`); r = rpcErr(rid, PROXY_CODES.UPSTREAM, `Leeway Firewall: outcome unknown, the request may have been forwarded (${String(e0.message).split('\n')[0].slice(0, 400)}); check the ledger or the chain before sending it again`, { leeway: 'idempotency', reason: 'outcome unknown' }); }
      else { log(`${rq.client ?? 'local'} ${method}: error ${String(e?.message ?? e).split('\n')[0]}`); r = rpcErr(rid, -32603, `Leeway Firewall: internal error, nothing was forwarded (${String(e?.message ?? e).split('\n')[0]})`); }
    }
    return notification ? null : r;
  }

  // failed token attempts, per address (a wrong token is throttled; the right one never is)
  const fails = new Map();
  const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
  const hostOnly = (h) => { const v = String(h ?? ''); const m = /^\[([^\]]+)\](:\d+)?$/.exec(v) ?? /^([^:]+)(:\d+)?$/.exec(v); return m ? m[1] : null; };

  const fwTag = String(version || 'unknown');
  async function handle(req, res) {
    // x-leeway-firewall on every answer: clients (leeway-mcp/adapters/firewall) refuse a responder without it
    const send = (code, obj, extra = {}) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-leeway-firewall': fwTag, ...extra }); res.end(obj === undefined ? undefined : JSON.stringify(obj)); };
    if (req.headers['x-leeway-firewall-hop'] === hop) { loop = true; return send(508, rpcErr(null, PROXY_CODES.METHOD_REFUSED, 'Leeway Firewall: request loop: the upstream points back at this proxy')); }
    // DNS rebinding: on a loopback bind the Host header must name a loopback host
    if (isLoopbackHost(s.host) && !isLoopbackHost(hostOnly(req.headers.host))) return send(403, rpcErr(null, -32600, 'Leeway Firewall: the Host header must name a loopback address'));
    // a web page may not drive the proxy (a text/plain POST needs no CORS preflight): Origin only when allowed
    if (req.headers.origin != null && !s.origins.includes(String(req.headers.origin))) return send(403, rpcErr(null, -32600, 'Leeway Firewall: requests from a browser origin are refused (LEEWAY_PROXY_ALLOWED_ORIGINS)'));
    const url = new URL(req.url, 'http://proxy');
    if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: ready, name: 'leeway-firewall', version, chain, chain_id: chainId, auth: s.multiAgent ? 'agent-token' : s.tokens.length ? 'token' : 'loopback', idempotency_keys: true });
    let client = null, agent = s.multiAgent ? null : AG.singleAgent();
    if (s.multiAgent) {
      // every request is one registered agent (constant-time compare against every token hash, agents.js)
      const ip = String(req.socket?.remoteAddress ?? '?'), now = Date.now();
      const f = (fails.get(ip) ?? []).filter((t) => now - t < 60_000);
      const t = presentedTokens(req.headers.authorization, url.pathname);
      const r = AG.authenticate(t.header ?? t.path);
      if (!r.ok) {
        if (f.length >= 20) { fails.set(ip, f); return send(429, rpcErr(null, PROXY_CODES.UNAUTHORIZED, 'Leeway Firewall: too many failed token attempts, retry in a minute'), { 'retry-after': '60' }); }
        if (fails.size > 10_000) fails.clear();
        f.push(now); fails.set(ip, f);
        return send(401, rpcErr(null, PROXY_CODES.UNAUTHORIZED, 'Leeway Firewall: unauthorized: multi-agent mode, send "Authorization: Bearer <agent token>", or use http://agent:<agent token>@host:port (or http://host:port/<agent token>)'));
      }
      agent = r.agent; client = r.agent.id;
    } else if (s.tokens.length) {
      const ip = String(req.socket?.remoteAddress ?? '?'), now = Date.now();
      const f = (fails.get(ip) ?? []).filter((t) => now - t < 60_000);
      const { header, path } = presentedTokens(req.headers.authorization, url.pathname);
      const hit = s.tokens.find((t) => (header && same(header, t.token)) || (path && same(path, t.token)));
      if (!hit) {
        if (f.length >= 20) { fails.set(ip, f); return send(429, rpcErr(null, PROXY_CODES.UNAUTHORIZED, 'Leeway Firewall: too many failed token attempts, retry in a minute'), { 'retry-after': '60' }); }
        if (fails.size > 10_000) fails.clear(); // bounded memory on a public bind
        f.push(now); fails.set(ip, f);
        return send(401, rpcErr(null, PROXY_CODES.UNAUTHORIZED, 'Leeway Firewall: unauthorized: send "Authorization: Bearer <token>", or use http://agent:<token>@host:port (or http://host:port/<token>)'));
      }
      client = hit.name === 'default' ? null : hit.name;
    }
    if (req.method !== 'POST') return send(405, rpcErr(null, -32600, 'Leeway Firewall: use POST'));
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return send(415, rpcErr(null, -32600, 'Leeway Firewall: Content-Type must be application/json'));
    if (!ready) return send(503, rpcErr(null, PROXY_CODES.UPSTREAM, 'Leeway Firewall: starting'));
    let text = '';
    try {
      text = await new Promise((ok, no) => {
        const chunks = []; let n = 0;
        req.on('data', (c) => { n += c.length; if (n > MAX_BODY) { no(new Error('too large')); req.destroy(); } else chunks.push(c); });
        req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
        req.on('error', no);
      });
    } catch { return send(413, rpcErr(null, -32600, 'Leeway Firewall: request body above 1 MB')); }
    // strict parse: a body that different JSON readers would read differently (duplicate keys at any depth, keys that
    // differ only in case, "__proto__") is refused as a whole, never forwarded
    const parsed = parseRpcJson(text);
    if (parsed.error) return send(200, /duplicate key|differ only in case|__proto__|nesting/.test(parsed.error) ? rpcErr(null, -32600, `Leeway Firewall: refused: ambiguous JSON (${parsed.error}); nothing was forwarded`, { leeway: 'blocked', reason: parsed.error }) : rpcErr(null, -32700, 'Parse error'));
    const body = parsed.value;
    const batch = Array.isArray(body);
    if (batch && (!body.length || body.length > MAX_BATCH)) return send(200, rpcErr(null, -32600, `Leeway Firewall: a batch must hold 1 to ${MAX_BATCH} requests`));
    // the header carries one approval: single requests only (in a batch, use the "leeway" member per request)
    const headerApproval = req.headers['x-leeway-approval'] ?? null;
    const headerIdempotency = req.headers['x-leeway-idempotency-key'] ?? null;
    // the headers carry one approval / one key: single requests only. On a batch they are refused, never dropped
    if (batch && (headerApproval != null || headerIdempotency != null)) return send(200, rpcErr(null, -32600, `Leeway Firewall: ${headerIdempotency != null ? 'X-Leeway-Idempotency-Key' : 'X-Leeway-Approval'} is for single requests; in a batch put "leeway": {"approval_id": "...", "idempotency_key": "..."} in each request. Nothing was forwarded`));
    const out = [];
    // sequential: requests in one batch are decided in order, so a batch cannot race itself
    for (const el of batch ? body : [body]) { const r = await one(el, { client, agent, headerApproval, headerIdempotency }); if (r) out.push(r); }
    if (!out.length) return send(204);
    // a replayed answer (idempotency key): the client can tell it from a fresh one, success or error
    const replayed = out.filter((r) => r?.leewayReplayed).length;
    return send(200, batch ? out : out[0], replayed ? { 'x-leeway-idempotency': `replayed${batch ? ` ${replayed}/${out.length}` : ''}` } : {});
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => { try { if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json', 'x-leeway-firewall': fwTag }); res.end(JSON.stringify(rpcErr(null, -32603, 'Leeway Firewall: internal error'))); } } catch { /* closed */ } log(`internal error: ${String(e?.message ?? e).split('\n')[0]}`); });
  });
  server.requestTimeout = 120_000;
  await new Promise((ok, no) => { server.once('error', no); server.listen(s.port, s.host, () => { server.off('error', no); ok(); }); });
  const close = () => new Promise((ok) => server.close(() => ok()));
  const port = server.address().port;
  // the upstream's chain (and a second loop guard: a request carrying our hop marker that comes back to us)
  let id;
  try {
    const r = await upstream({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
    if (loop) throw new Error('the upstream points back at this proxy (request loop)');
    if (!r.ok || typeof r.resp.result !== 'string') throw new Error(`eth_chainId failed: ${r.resp.error?.message ?? 'no result'}`);
    id = Number(BigInt(r.resp.result));
  } catch (e) {
    await close();
    throw new Error(loop ? 'the upstream points back at this proxy (request loop)' : `the upstream ${showUrl(s.upstream)} did not answer eth_chainId (${String(e?.message ?? e).split('\n')[0]})`);
  }
  const named = Object.entries(CHAINS).find(([, c]) => c.id === id)?.[0];
  if (s.chain && CHAINS[s.chain].id !== id) { await close(); throw new Error(`the upstream serves chain id ${id}, but --chain ${s.chain} is chain id ${CHAINS[s.chain].id}`); }
  if (!named) { await close(); throw new Error(`the upstream serves chain id ${id}, which Leeway does not support (it cannot simulate or price it): ${Object.keys(CHAINS).join(', ')}`); }
  chain = s.chain || named; chainId = id;
  ready = true;
  // the channels parked requests really go to (notify.js), and how clients authenticate (multi-agent mode: agent tokens)
  const channels = await import('./notify.js').then((m) => m.enabledChannels(), () => (telegramEnabled ? ['telegram'] : []));
  log(`listening on http://${s.host.includes(':') ? `[${s.host}]` : s.host}:${port} · upstream ${showUrl(s.upstream)} · chain ${chain} (${chainId}) · auth ${s.multiAgent ? 'agent tokens required (multi-agent mode: each client sends its own agent token)' : s.tokens.length ? `${s.tokens.length} token(s): ${s.tokens.map((t) => t.name).join(', ')}` : 'none (loopback only)'} · personal_sign ${s.personalSign} · typed data ${s.typedData} · approvals ${[...channels, 'cli'].join(' + ')}`);
  for (const w of s.warnings) log(`warning: ${w}`);
  if (!CHAINS[chain].testnet) log(`warning: ${chain} is a mainnet: real funds move through this proxy`);
  if (!CHAINS[chain].testnet) {
    const o = await import('./owner.js').catch(() => null);
    if (o?.unkeyedOptOutSet() && !o.ownerKeyConfigured()) log(`WARNING: ${o.UNKEYED_ENV}=${o.UNKEYED_VALUE} without an owner key on a mainnet: anything running as this OS user, including the agent, can approve the requests this proxy parks. Run \`leeway-mcp owner-key init\` in your own terminal and remove ${o.UNKEYED_ENV}`);
  }
  return { server, port, chain, chainId, close };
}

// The upstream must not be this proxy: same port and a host that resolves to a loopback or local interface address.
async function assertNotSelf(s) {
  const u = s.upstream;
  const upPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if (upPort !== s.port) return;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const local = new Set(['0.0.0.0', '::', lc(s.host).replace(/^\[|\]$/g, ''), ...Object.values(os.networkInterfaces()).flat().filter(Boolean).map((i) => lc(i.address))]);
  const addrs = await dns.lookup(host, { all: true }).catch(() => []);
  if (isLoopbackHost(host) || local.has(lc(host)) || addrs.some((a) => isLoopbackHost(a.address) || local.has(lc(a.address)))) {
    throw new Error(`the upstream ${showUrl(u)} points back at this proxy (port ${s.port} on this machine): give the real RPC URL`);
  }
}
