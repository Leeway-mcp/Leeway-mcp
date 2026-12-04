// Leeway Firewall: a local JSON-RPC proxy that puts Leeway's policy engine in front of ANY wallet or agent framework
// (viem / ethers agents, Coinbase AgentKit, MetaMask custom networks, server wallets with an RPC endpoint ...).
//
//   leeway-mcp proxy --upstream <rpc-url> [--port 8545] [--chain base] [--host 127.0.0.1]
//
// Point the client's RPC URL at the proxy. Reads pass through to the upstream unchanged. Everything that moves value
// or signs is intercepted and runs the same gate as send_transaction (execute.js guardCalls / gate): simulation on
// live state, strict contract calls, limits, velocity, authority rules, reputation, owner approval, the ledger.
//   eth_sendTransaction / eth_signTransaction   the upstream (a node or wallet backend) holds the key
//   eth_sendRawTransaction(_Sync)                decoded with viem, sender recovered; forwarded byte for byte or refused
//   wallet_sendCalls (EIP-5792)                  every call decoded, the batch simulated in order as one
//   eth_signTypedData(_v3/_v4)                   Permit / Permit2 / Seaport / EIP-3009 decoded; allowances need a human
//   personal_sign                                needs a human (LEEWAY_PROXY_PERSONAL_SIGN=refuse: refused)
//   eth_sign                                     always refused (a raw hash can be a transaction)
// An allowed request is forwarded and recorded in the hash-chained ledger. A request that needs a human is parked:
// JSON-RPC error -32040 with data { approval_id, reason, ... }; after the owner approves, the client sends the same
// request again (unchanged, or with the header X-Leeway-Approval: <id>, or "leeway": {"approval_id": "<id>"} as a
// member of the request object; the member is stripped before forwarding). A refusal is -32041; a method the
// firewall does not let through is -32042. Unknown methods are refused, never passed through.
//
// The proxy never holds a key and never re-signs anything: it can only forward or refuse. It protects only the
// traffic that goes through it (docs/FIREWALL.md).
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import os from 'node:os';
import crypto from 'node:crypto';
import { parseTransaction, recoverTransactionAddress, keccak256, isAddress, getAddress } from 'viem';
import { CHAINS } from './data.js';
import { TOKENS } from './onchain.js';
import { configErrors } from './config.js';

const lc = (s) => String(s ?? '').toLowerCase();
const HEX = /^0x([0-9a-fA-F]{2})*$/;
export const PROXY_CODES = { NEEDS_APPROVAL: -32040, BLOCKED: -32041, METHOD_REFUSED: -32042, UPSTREAM: -32050, UNAUTHORIZED: -32001 };
const MODES = ['refuse', 'approve']; // strictest first
const MAX_BODY = 1024 * 1024, MAX_BATCH = 100, MAX_CALLS = 32;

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
const big = (v) => { try { return v == null || v === '' ? null : BigInt(typeof v === 'number' ? Math.trunc(v) : v); } catch { return null; } };
const addrOf = (v) => (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) ? lc(v) : null);

/**
 * What a typed-data signature would authorise. `kind`: permit2 | permit | order | transfer | other.
 * grants: [{ standard, token, spender, amount (bigint|null), transfer? }] (an amount that cannot be read is null: a grant).
 * transfer: EIP-3009 { token, to, value } (atomic units). chainMismatch: the domain names another chain.
 */
export function classifyTypedData(typed, chainId) {
  const t = typed && typeof typed === 'object' && !Array.isArray(typed) ? typed : {};
  const domain = t.domain && typeof t.domain === 'object' ? t.domain : {};
  const m = t.message && typeof t.message === 'object' ? t.message : {};
  const pt = String(t.primaryType ?? '');
  const vc = addrOf(domain.verifyingContract);
  const dcid = big(domain.chainId);
  const out = { kind: 'other', primaryType: pt || null, app: domain.name != null ? String(domain.name).slice(0, 64) : null, verifyingContract: vc, chainMismatch: dcid != null && dcid !== BigInt(chainId), grants: [], transfer: null, order: null };
  if (Array.isArray(typed)) return { ...out, primaryType: 'legacy eth_signTypedData (v1)' };
  if (vc === PERMIT2 || domain.name === 'Permit2') {
    out.kind = 'permit2';
    const g = (d, extra = {}) => out.grants.push({ standard: `Permit2 ${pt}`, token: addrOf(d?.token), spender: addrOf(m.spender), amount: big(d?.amount), ...extra });
    if (pt === 'PermitSingle') g(m.details);
    else if (pt === 'PermitBatch' && Array.isArray(m.details)) m.details.forEach((d) => g(d));
    else if (/^Permit(Batch)?(Witness)?TransferFrom$/.test(pt)) (Array.isArray(m.permitted) ? m.permitted : [m.permitted]).forEach((d) => g(d, { transfer: true }));
    if (!out.grants.length) out.grants.push({ standard: `Permit2 ${pt || '(no primaryType)'}`, token: null, spender: addrOf(m.spender), amount: null, malformed: true });
    return out;
  }
  if (pt === 'Permit' && ('spender' in m)) {
    out.kind = 'permit';
    // EIP-2612 (value) or DAI-style (allowed: true = unlimited)
    const amount = 'value' in m ? big(m.value) : 'allowed' in m ? (m.allowed === true || m.allowed === 'true' ? 2n ** 256n - 1n : 0n) : null;
    out.grants.push({ standard: 'value' in m ? 'EIP-2612 Permit' : 'DAI Permit', token: vc, spender: addrOf(m.spender), amount });
    return out;
  }
  if ((ORDER_APPS.test(String(domain.name ?? '')) || SEAPORT.has(vc)) && /order/i.test(pt)) {
    out.kind = 'order';
    const offer = Array.isArray(m.offer) ? m.offer : [];
    out.order = { app: out.app, offer: offer.slice(0, 20).map((o) => ({ token: addrOf(o?.token), amount: String(o?.startAmount ?? o?.amount ?? '?'), id: o?.identifierOrCriteria != null ? String(o.identifierOrCriteria) : undefined })), offerer: addrOf(m.offerer), items: offer.length || null };
    return out;
  }
  if (/^(Transfer|Receive)WithAuthorization$/.test(pt)) {
    out.kind = 'transfer';
    out.transfer = { token: vc, to: addrOf(m.to), from: addrOf(m.from), value: big(m.value) };
    return out;
  }
  return out;
}

/* ---------------- method routing ---------------- */
const WALLET_READS = new Set(['wallet_getCallsStatus', 'wallet_getCapabilities', 'wallet_showCallsStatus', 'wallet_getPermissions']);
/** Whether a method not intercepted by the firewall is passed through (reads), or why it is refused. */
export function passThrough(method) {
  if (/^eth_(send|sign)/i.test(method)) return { ok: false, why: 'it sends or signs, and the firewall cannot evaluate it' };
  if (method === 'eth_sendUserOperation') return { ok: false, why: 'user operations are not evaluated by the firewall' };
  if (/^(eth|net|web3)_[A-Za-z0-9]+$/.test(method) || /^(debug_trace|trace_|txpool_|ots_|erigon_)[A-Za-z0-9_]*$/.test(method) || WALLET_READS.has(method)) return { ok: true };
  if (/^personal_/.test(method)) return { ok: false, why: 'personal_* methods unlock, import or use node-held keys' };
  if (/^(anvil|hardhat|evm|ganache|tenderly)_/.test(method)) return { ok: false, why: 'development-node methods can impersonate accounts or rewrite state' };
  if (/^wallet_/.test(method)) return { ok: false, why: 'wallet methods that change chains, permissions or accounts are not passed through' };
  return { ok: false, why: 'it is not on the pass-through list (reads: eth_*, net_*, web3_*, debug_trace*, trace_*, txpool_*)' };
}

const rpcErr = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined && { data }) } });
class Refusal extends Error { constructor(code, message, data) { super(message); this.code = code; this.data = data; } }
const bad = (msg) => new Refusal(-32602, `Leeway Firewall: invalid params: ${msg}`);
const refuse = (msg) => new Refusal(PROXY_CODES.BLOCKED, `Leeway Firewall: refused: ${msg}`, { leeway: 'blocked', reason: msg });
const qty = (v, what) => {
  if (typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v)) return BigInt(v);
  throw bad(`"${what}" must be a hex quantity (0x…)`);
};
const isAddr = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) && isAddress(v, { strict: !/^0x([0-9a-f]{40}|[0-9A-F]{40})$/.test(v) });

/** A transaction object (eth_sendTransaction, wallet_sendCalls call) as the gate needs it; throws a Refusal. */
function readTx(tx, chainId, what = 'transaction') {
  if (!tx || typeof tx !== 'object' || Array.isArray(tx)) throw bad(`the ${what} must be an object`);
  if (!isAddr(tx.from)) throw bad(`"from" must be a valid address: the firewall evaluates the sending account (set the account on the client)`);
  if (tx.to == null || tx.to === '') throw refuse('contract creation (no "to") is not supported through the firewall');
  if (!isAddr(tx.to)) throw bad(`"to" is not a valid address (all lower case, or a correct EIP-55 checksum)`);
  if (tx.data != null && tx.input != null && lc(tx.data) !== lc(tx.input)) throw refuse('"data" and "input" differ: a node could run the one the firewall did not check');
  const data = tx.input ?? tx.data ?? '0x';
  if (typeof data !== 'string' || !HEX.test(data)) throw bad('"data" must be 0x-prefixed hex');
  const valueWei = tx.value == null ? 0n : qty(tx.value, 'value');
  if (tx.chainId != null && qty(tx.chainId, 'chainId') !== BigInt(chainId)) throw refuse(`the ${what} names chain id ${BigInt(tx.chainId)}, but this proxy guards chain id ${chainId}`);
  if (tx.authorizationList != null || lc(tx.type) === '0x4') throw refuse('EIP-7702 authorizations (delegating the account\'s code) hand the account to the delegate: never forwarded');
  return { from: getAddress(tx.from), to: getAddress(tx.to), data: lc(data), valueWei };
}

/**
 * Starts the proxy. Resolves once it listens and the upstream answered eth_chainId with the expected chain;
 * rejects (and closes) when the upstream points back at the proxy, serves another chain, or does not answer.
 * @returns {Promise<{server: http.Server, port: number, chain: string, chainId: number, close: () => Promise<void>}>}
 */
export async function startProxy(s, { version = '', log = (...a) => console.error('[leeway-firewall]', ...a), ctx: ctxOverride } = {}) {
  if (s.errors?.length) throw new Error(s.errors.join('; '));
  const [{ ctx: toolsCtx }, X, P, A, { telegramEnabled }, AG] = await Promise.all([import('./tools.js'), import('./execute.js'), import('./policy.js'), import('./approvals.js'), import('./telegram.js'), import('./agents.js')]);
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

  const next = (id) => `Ask the owner to approve (${X.howToApprove(id)}). Then send the same request again: unchanged (an approved request is matched on its exact parameters), with the HTTP header "X-Leeway-Approval: ${id}", or with "leeway": {"approval_id": "${id}"} in the JSON-RPC request object. Nothing was forwarded.`;
  // a gate outcome that is not "go" as a JSON-RPC error
  const toError = (id, out) => {
    const simInfo = out.simulation ? { simulation: { verdict: out.simulation.verdict, value_out_usd: out.simulation.value_out_usd, warnings: (out.simulation.warnings || []).map((w) => w.message) } } : {};
    if (out.status === 'pending_approval') {
      const reason = out.reasons.join('; ');
      return rpcErr(id, PROXY_CODES.NEEDS_APPROVAL, `Leeway Firewall: needs owner approval (${reason}). approval_id ${out.approval_id}`, { leeway: 'needs_approval', approval_id: out.approval_id, reason, reasons: out.reasons, expires_at: out.expires_at, notified_via: out.notified_via, next: out.next, ...simInfo });
    }
    const reason = [out.reason, ...(out.policy?.reasons ?? [])].filter(Boolean).join(': ');
    return rpcErr(id, PROXY_CODES.BLOCKED, `Leeway Firewall: refused (${reason})`, { leeway: 'blocked', reason, ...(out.next && { next: out.next }), ...simInfo });
  };
  // after a forward: record what may have been spent, give back the reservation of what was not
  const settle = (f, g, entry, { sends }) => {
    if (f.ok || (!f.answered && sends)) P.record({ ...entry, ...(!f.ok && { memo: `${entry.memo}: upstream did not answer, outcome unknown` }), grant: g.grant, claim: g.claim, agent: g.agent ?? null });
    else P.releaseClaim(g.claim);
  };
  const tag = (f) => (typeof f.resp?.result === 'string' ? f.resp.result.slice(0, 66) : typeof f.resp?.result?.id === 'string' ? f.resp.result.id.slice(0, 80) : '');
  const who = (client) => (client ? ` (client ${client})` : '');

  // transactions and batches: guardCalls (simulate, strict contract calls, policy, approval), then forward
  async function guardTx({ el, method, from, calls, params, approvalId, client, agent = null }) {
    const cx = ctxFor(agent);
    for (const c of calls) { const why = await X.foreignAccountRefusal(cx, chain, from, c.to, c.data); if (why) throw refuse(why.replace(/^refused: /, '')); }
    const main = calls[calls.length - 1];
    const r = await X.guardCalls(cx, {
      chain, from, calls, approvalId: approvalId ?? A.approvedFor(bound(params, agent)), kind: 'proxy_tx', params, next, agent,
      grantable: calls.length === 1 && main.data === '0x', // only a plain transfer names the real recipient
      summaryOf: (sim) => `Firewall${who(client)}: ${calls.length > 1 ? `batch of ${calls.length} calls (last: ${sim.method} → ${main.to})` : `${sim.method} → ${main.to}`} from ${from} on ${chain}${sim.value_out_usd ? `, sends $${sim.value_out_usd}` : ''}`,
    });
    if (!r.ok) { log(`${client ?? 'local'} ${method} ${from} → ${main.to}: ${r.out.status === 'pending_approval' ? `parked ${r.out.approval_id}` : `refused (${r.out.reason})`}`); return toError(el.id, r.out); }
    const { sim, policy, g } = r;
    const f = await forward(el);
    settle(f, g, { valueUsd: sim.value_out_usd || 0, counterparty: policy?.counterparty || lc(main.to), memo: `firewall ${method} ${tag(f)} on ${chain} from ${lc(from)}${who(client)}` }, { sends: method !== 'eth_signTransaction' });
    log(`${client ?? 'local'} ${method} ${from} → ${main.to} $${sim.value_out_usd || 0}: ${f.ok ? `forwarded (${g.approvedBy ?? 'policy'})` : f.answered ? 'forwarded, the upstream refused it' : 'forwarded, no answer'}`);
    return f.resp;
  }

  // signatures: decoded, evaluated (deny lists, budgets), parked unless they grant nothing, then forwarded
  async function guardSignature({ el, method, from, payload, decoded, valueUsd = 0, counterparty = '', parties = [], forced = [], summary, details, approvalId, client, agent = null }) {
    const cx = ctxFor(agent);
    let policy = cx.evaluate({ valueUsd, recipient: counterparty, parties, grants: !forced.length });
    if (forced.length && policy.decision !== 'deny') {
      const { grant, coveredReasons, ...rest } = policy;
      policy = { ...rest, decision: 'needs_approval', reasons: [...(policy.decision === 'allow' ? [] : coveredReasons ?? policy.reasons), ...forced] };
    }
    const params = { kind: 'proxy_sign', chain, method, from: lc(from), payload };
    const g = await X.gate({ kind: 'proxy_sign', params, summary: `Firewall${who(client)}: ${summary} from ${from} on ${chain}`, valueUsd, policy, verdict: 'OK', approvalId: approvalId ?? A.approvedFor(bound(params, agent)), details: { out: [], in: [], approvals: [], warnings: [], risk: null, ...details }, grantable: false, next, agent, meta: { chain } });
    if (!g.ok) { log(`${client ?? 'local'} ${method} ${from} (${decoded}): ${g.out.status === 'pending_approval' ? `parked ${g.out.approval_id}` : 'refused'}`); return toError(el.id, g.out); }
    const f = await forward(el);
    settle(f, g, { valueUsd, counterparty: counterparty || decoded, memo: `firewall ${method} ${decoded} on ${chain} from ${lc(from)}${who(client)}` }, { sends: false });
    log(`${client ?? 'local'} ${method} ${from} (${decoded}): ${f.ok ? `forwarded (${g.approvedBy ?? 'policy'})` : 'forwarded, the upstream refused it or did not answer'}`);
    return f.resp;
  }

  const sha = (v) => crypto.createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
  const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : Array.isArray(v) ? `[${v.map(canon).join(',')}]` : JSON.stringify(v));
  const short = (a) => `${String(a).slice(0, 6)}…${String(a).slice(-4)}`;

  const INTERCEPT = {
    async eth_sendTransaction(el, x) {
      const tx = readTx(el.params?.[0], chainId);
      const params = { kind: 'proxy_tx', chain, method: el.method, from: lc(tx.from), to: lc(tx.to), data: tx.data, value: tx.valueWei.toString() };
      return guardTx({ el, method: el.method, from: tx.from, calls: [tx], params, ...x });
    },
    async eth_sendRawTransaction(el, x) {
      const raw = el.params?.[0];
      if (typeof raw !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(raw)) throw bad('params[0] must be the signed transaction as 0x hex');
      let tx;
      try { tx = parseTransaction(raw); } catch (e) { throw bad(`the signed transaction could not be decoded (${String(e?.shortMessage ?? e?.message).split('\n')[0]})`); }
      if (tx.type === 'eip7702' || tx.authorizationList) throw refuse('EIP-7702 authorizations (delegating the account\'s code) hand the account to the delegate: never forwarded');
      if (tx.chainId == null) throw refuse('a transaction without a chain id (pre-EIP-155) can be replayed on any chain');
      if (Number(tx.chainId) !== chainId) throw refuse(`the transaction is signed for chain id ${tx.chainId}, but this proxy guards chain id ${chainId}`);
      if (!tx.to) throw refuse('contract creation (no "to") is not supported through the firewall');
      let from;
      try { from = await recoverTransactionAddress({ serializedTransaction: raw }); } catch { throw bad('the sender could not be recovered from the signature'); }
      const call = { to: getAddress(tx.to), data: lc(tx.data ?? '0x'), valueWei: tx.value ?? 0n };
      // bound to the exact signed bytes: the approved transaction is the one forwarded, unchanged
      return guardTx({ el, method: el.method, from: getAddress(from), calls: [call], params: { kind: 'proxy_raw', chain, hash: keccak256(raw) }, ...x });
    },
    async wallet_sendCalls(el, x) {
      const p = el.params?.[0];
      if (!p || typeof p !== 'object' || !Array.isArray(p.calls) || !p.calls.length) throw bad('params[0] must be { from, chainId, calls: [...] }');
      if (p.calls.length > MAX_CALLS) throw refuse(`a batch of ${p.calls.length} calls is above the firewall's limit of ${MAX_CALLS}`);
      if (p.chainId != null && qty(p.chainId, 'chainId') !== BigInt(chainId)) throw refuse(`the batch names chain id ${BigInt(p.chainId)}, but this proxy guards chain id ${chainId}`);
      const calls = p.calls.map((c, i) => readTx({ ...c, from: p.from }, chainId, `call #${i + 1}`));
      const from = calls[0].from;
      const params = { kind: 'proxy_calls', chain, from: lc(from), calls: calls.map((c) => ({ to: lc(c.to), data: c.data, value: c.valueWei.toString() })) };
      return guardTx({ el, method: el.method, from, calls, params, ...x });
    },
    async eth_signTypedData_v4(el, x) {
      const [a, b] = Array.isArray(el.params) ? el.params : [];
      const [from, raw] = isAddr(a) ? [a, b] : isAddr(b) ? [b, a] : [null, null];
      if (!from) throw bad('params must be [address, typedData]');
      let typed = raw;
      if (typeof typed === 'string') { try { typed = JSON.parse(typed); } catch { throw bad('the typed data is not valid JSON'); } }
      if (!typed || typeof typed !== 'object') throw bad('the typed data must be an object');
      const c = classifyTypedData(typed, chainId);
      const forced = [], parties = [];
      let valueUsd = 0, counterparty = '', details = {}, summary;
      const label = `${c.primaryType ?? 'typed data'}${c.app ? ` · ${c.app}` : ''}`;
      if (c.chainMismatch) forced.push(`the signature names chain id ${BigInt(typed.domain.chainId)}, not the proxied chain (${chainId})`);
      if (c.kind === 'permit' || c.kind === 'permit2') {
        const granting = c.grants.filter((g) => g.malformed || g.amount == null || g.amount > 0n);
        for (const g of c.grants) if (g.spender) parties.push(g.spender);
        counterparty = c.grants.find((g) => g.spender)?.spender ?? '';
        if (granting.length) forced.push(`signature grants a token allowance (${[...new Set(granting.map((g) => g.standard))].join(', ')}): the spender could move funds later; a human decides`);
        details = { approvals: c.grants.map((g) => `${g.amount == null ? 'unknown amount of' : g.amount >= 2n ** 159n ? 'unlimited' : g.amount.toString()} ${g.token ?? '?'} → ${g.spender ?? '?'}${g.transfer ? ' (one transfer)' : ''}`) };
        summary = `sign ${label}: allowance to ${counterparty ? short(counterparty) : 'an unknown spender'}`;
      } else if (c.kind === 'order') {
        forced.push(`signature creates a marketplace order (${c.app ?? 'unknown app'}${c.order.items ? `, ${c.order.items} offered item(s)` : ''}): whoever fills it takes the offered assets; a human decides`);
        counterparty = c.verifyingContract ?? '';
        details = { out: c.order.offer.map((o) => ({ amount: o.amount, symbol: o.token ?? '?', value_usd: null })) };
        summary = `sign ${label}: marketplace order`;
      } else if (c.kind === 'transfer') {
        const t = c.transfer, dec = t.token ? STABLES.get(`${chain}:${t.token}`) : undefined;
        if (t.to) { counterparty = t.to; parties.push(t.to); }
        if (t.from && t.from !== lc(from)) forced.push('the authorization moves funds of another account than the signer');
        if (dec != null && t.value != null) valueUsd = Number(t.value) / 10 ** dec;
        else forced.push('outgoing value could not be priced: a human decides (the micro-allowance and grants do not apply to unpriced value)');
        details = { out: [{ amount: t.value != null && dec != null ? String(valueUsd) : String(t.value ?? '?'), symbol: dec != null ? 'USD stablecoin' : t.token ?? '?', value_usd: dec != null ? valueUsd : null }] };
        summary = `sign ${label}: transfer authorization to ${t.to ? short(t.to) : '?'}${dec != null ? ` for $${valueUsd}` : ''}`;
      } else {
        if (s.typedData === 'refuse') throw refuse(`typed-data signature the firewall cannot decode (${label}); LEEWAY_PROXY_TYPED_DATA=refuse`);
        forced.push(`typed-data signature the firewall cannot decode (${label}): it may authorise anything the app accepts; a human decides`);
        summary = `sign ${label}`;
      }
      return guardSignature({ el, method: el.method, from: getAddress(from), payload: sha(canon(typed)), decoded: `${c.kind}:${c.primaryType ?? '?'}`, valueUsd, counterparty, parties, forced, summary, details, ...x });
    },
    async personal_sign(el, x) {
      const [a, b] = Array.isArray(el.params) ? el.params : [];
      // MetaMask order is [message, address]; a few clients send [address, message]
      const [msg, from] = isAddr(b) ? [a, b] : isAddr(a) ? [b, a] : [null, null];
      if (!from || typeof msg !== 'string') throw bad('params must be [message, address]');
      if (s.personalSign === 'refuse') throw refuse('personal_sign is refused by this proxy (LEEWAY_PROXY_PERSONAL_SIGN=refuse)');
      const text = HEX.test(msg) ? Buffer.from(msg.slice(2), 'hex').toString('utf8') : msg;
      const shown = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160);
      const siwe = /wants you to sign in with your Ethereum account/.test(text);
      return guardSignature({ el, method: el.method, from: getAddress(from), payload: sha(lc(from) + '\n' + msg), decoded: siwe ? 'sign-in' : 'message', forced: [`personal_sign${siwe ? ' (Sign-In with Ethereum)' : ''}: a signed message can be a login, an off-chain order or a permission; a human decides`], summary: `personal_sign "${shown}${text.length > 160 ? '…' : ''}"`, ...x });
    },
    async eth_sign() { throw refuse('eth_sign signs a raw 32-byte hash, which can be a transaction or a permit: never forwarded'); },
  };
  INTERCEPT.eth_signTransaction = INTERCEPT.eth_sendTransaction;
  INTERCEPT.eth_sendRawTransactionSync = INTERCEPT.eth_sendRawTransaction;
  INTERCEPT.eth_signTypedData = INTERCEPT.eth_signTypedData_v4;
  INTERCEPT.eth_signTypedData_v3 = INTERCEPT.eth_signTypedData_v4;
  INTERCEPT.eth_signTypedData_v1 = INTERCEPT.eth_signTypedData_v4;

  async function one(el, rq) {
    if (!el || typeof el !== 'object' || Array.isArray(el) || typeof el.method !== 'string') return rpcErr(el?.id, -32600, 'Invalid Request');
    const notification = !Object.hasOwn(el, 'id');
    const { leeway, ...clean } = el; // the approval extension never reaches the upstream
    if (!notification && clean.id === undefined) clean.id = null;
    const approvalId = leeway?.approval_id ?? rq.headerApproval ?? null;
    let r;
    try {
      if (approvalId != null && !A.APPROVAL_ID_RE.test(String(approvalId))) throw bad('the approval id must be 16 hex characters');
      if (Object.hasOwn(INTERCEPT, el.method)) r = await INTERCEPT[el.method](clean, { approvalId: approvalId == null ? null : String(approvalId).toUpperCase(), client: rq.client, agent: rq.agent ?? null });
      else {
        const p = passThrough(el.method);
        r = p.ok ? (await forward(clean)).resp : rpcErr(el.id, PROXY_CODES.METHOD_REFUSED, `Leeway Firewall: ${el.method} is not allowed through the firewall: ${p.why}`, { leeway: 'method_refused', reason: p.why });
      }
    } catch (e) {
      if (e instanceof Refusal) { log(`${rq.client ?? 'local'} ${el.method}: ${e.message}`); r = rpcErr(el.id, e.code, e.message, e.data); }
      else { log(`${rq.client ?? 'local'} ${el.method}: error ${String(e?.message ?? e).split('\n')[0]}`); r = rpcErr(el.id, -32603, `Leeway Firewall: internal error, nothing was forwarded (${String(e?.message ?? e).split('\n')[0]})`); }
    }
    return notification ? null : r;
  }

  // failed token attempts, per address (a wrong token is throttled; the right one never is)
  const fails = new Map();
  const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
  const hostOnly = (h) => { const v = String(h ?? ''); const m = /^\[([^\]]+)\](:\d+)?$/.exec(v) ?? /^([^:]+)(:\d+)?$/.exec(v); return m ? m[1] : null; };

  async function handle(req, res) {
    const send = (code, obj, extra = {}) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra }); res.end(obj === undefined ? undefined : JSON.stringify(obj)); };
    if (req.headers['x-leeway-firewall-hop'] === hop) { loop = true; return send(508, rpcErr(null, PROXY_CODES.METHOD_REFUSED, 'Leeway Firewall: request loop: the upstream points back at this proxy')); }
    // DNS rebinding: on a loopback bind the Host header must name a loopback host
    if (isLoopbackHost(s.host) && !isLoopbackHost(hostOnly(req.headers.host))) return send(403, rpcErr(null, -32600, 'Leeway Firewall: the Host header must name a loopback address'));
    // a web page may not drive the proxy (a text/plain POST needs no CORS preflight): Origin only when allowed
    if (req.headers.origin != null && !s.origins.includes(String(req.headers.origin))) return send(403, rpcErr(null, -32600, 'Leeway Firewall: requests from a browser origin are refused (LEEWAY_PROXY_ALLOWED_ORIGINS)'));
    const url = new URL(req.url, 'http://proxy');
    if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: ready, name: 'leeway-firewall', version, chain, chain_id: chainId, auth: s.multiAgent ? 'agent-token' : s.tokens.length ? 'token' : 'loopback' });
    let client = null, agent = s.multiAgent ? null : AG.singleAgent();
    if (s.multiAgent) {
      // every request is one registered agent (constant-time compare against every token hash, agents.js)
      const ip = String(req.socket?.remoteAddress ?? '?'), now = Date.now();
      const f = (fails.get(ip) ?? []).filter((t) => now - t < 60_000);
      const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      let path = '';
      try { path = decodeURIComponent(url.pathname.replace(/^\/+/, '').replace(/\/+$/, '')); } catch { /* not a token */ }
      const r = AG.authenticate(bearer || path);
      if (!r.ok) {
        if (f.length >= 20) { fails.set(ip, f); return send(429, rpcErr(null, PROXY_CODES.UNAUTHORIZED, 'Leeway Firewall: too many failed token attempts, retry in a minute'), { 'retry-after': '60' }); }
        if (fails.size > 10_000) fails.clear();
        f.push(now); fails.set(ip, f);
        return send(401, rpcErr(null, PROXY_CODES.UNAUTHORIZED, 'Leeway Firewall: unauthorized: multi-agent mode, send "Authorization: Bearer <agent token>" or use http://host:port/<agent token>'));
      }
      agent = r.agent; client = r.agent.id;
    } else if (s.tokens.length) {
      const ip = String(req.socket?.remoteAddress ?? '?'), now = Date.now();
      const f = (fails.get(ip) ?? []).filter((t) => now - t < 60_000);
      const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      let path = '';
      try { path = decodeURIComponent(url.pathname.replace(/^\/+/, '').replace(/\/+$/, '')); } catch { /* not a token */ }
      const hit = s.tokens.find((t) => (bearer && same(bearer, t.token)) || (path && same(path, t.token)));
      if (!hit) {
        if (f.length >= 20) { fails.set(ip, f); return send(429, rpcErr(null, PROXY_CODES.UNAUTHORIZED, 'Leeway Firewall: too many failed token attempts, retry in a minute'), { 'retry-after': '60' }); }
        if (fails.size > 10_000) fails.clear(); // bounded memory on a public bind
        f.push(now); fails.set(ip, f);
        return send(401, rpcErr(null, PROXY_CODES.UNAUTHORIZED, 'Leeway Firewall: unauthorized: send "Authorization: Bearer <token>" or use http://host:port/<token>'));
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
    let body;
    try { body = JSON.parse(text); } catch { return send(200, rpcErr(null, -32700, 'Parse error')); }
    const batch = Array.isArray(body);
    if (batch && (!body.length || body.length > MAX_BATCH)) return send(200, rpcErr(null, -32600, `Leeway Firewall: a batch must hold 1 to ${MAX_BATCH} requests`));
    // the header carries one approval: single requests only (in a batch, use the "leeway" member per request)
    const headerApproval = batch ? null : req.headers['x-leeway-approval'] ?? null;
    const out = [];
    // sequential: requests in one batch are decided in order, so a batch cannot race itself
    for (const el of batch ? body : [body]) { const r = await one(el, { client, agent, headerApproval }); if (r) out.push(r); }
    if (!out.length) return send(204);
    return send(200, batch ? out : out[0]);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => { try { if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify(rpcErr(null, -32603, 'Leeway Firewall: internal error'))); } } catch { /* closed */ } log(`internal error: ${String(e?.message ?? e).split('\n')[0]}`); });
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
  log(`listening on http://${s.host.includes(':') ? `[${s.host}]` : s.host}:${port} · upstream ${showUrl(s.upstream)} · chain ${chain} (${chainId}) · auth ${s.tokens.length ? `${s.tokens.length} token(s): ${s.tokens.map((t) => t.name).join(', ')}` : 'none (loopback only)'} · personal_sign ${s.personalSign} · typed data ${s.typedData} · approvals ${telegramEnabled ? 'telegram + cli' : 'cli'}`);
  for (const w of s.warnings) log(`warning: ${w}`);
  if (!CHAINS[chain].testnet) log(`warning: ${chain} is a mainnet: real funds move through this proxy`);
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
