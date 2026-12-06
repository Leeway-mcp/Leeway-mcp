// Leeway adapters, Firewall (`leeway-mcp/adapters/firewall`): route a wallet's spends through the Leeway Firewall
// (`leeway-mcp proxy`, docs/FIREWALL.md), the JSON-RPC proxy that runs every send and signature through Leeway's
// policy, simulation, approvals and ledger. The proxy holds no key and only forwards or refuses; these helpers only
// point a wallet at it and read its answers. With no firewall reachable nothing is sent (fail closed).
//
//   firewallSend()       a guard action (./index.js createLeewayGuard) that sends a transaction through the firewall,
//                        so a framework binding can map a parked send to that framework's approval flow
//   firewallTransport()  a viem transport for an existing wallet (viem, Coinbase AgentKit's ViemWalletProvider):
//                        auth header, no automatic retries, and the parked signed bytes kept for the approved retry
//   firewallOutcome()    read a firewall answer out of a viem / ethers / AgentKit error
//   firewallHealth()     GET /health: refuse to start an agent when the firewall is not there
//   startFirewall()      run this package's own proxy as a child process (examples, tests, local setups)
import net from 'node:net';
import { spawn } from 'node:child_process';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { custom, parseEther, parseTransaction, recoverTransactionAddress, toHex, isAddress, getAddress } from 'viem';
import { SERVER_ENTRY, refused, UNKNOWN_STATES, unknownIdempotency } from './index.js';
import { isHexBytes, MAX_HEX_DATA } from '../hex.js';

export const FIREWALL_CODES = Object.freeze({ NEEDS_APPROVAL: -32040, BLOCKED: -32041, METHOD_REFUSED: -32042, UPSTREAM: -32050, UNAUTHORIZED: -32001 });
/** The port `leeway-mcp proxy` listens on by default. The adapters never fall back to it: the URL is always explicit. */
export const DEFAULT_FIREWALL_URL = 'http://127.0.0.1:8545';
/** Response header the Leeway Firewall sets on every answer (JSON-RPC and /health). */
export const FIREWALL_HEADER = 'x-leeway-firewall';

const STILL_PENDING = /\bapproval ([0-9A-Fa-f]{6}|[0-9A-Fa-f]{16}) (is pending|does not have its quorum)/;
const APPROVAL_IN_TEXT = /approval_id ([0-9A-F]{16}|[0-9A-F]{6})\b/;
const cut = (s, n = 400) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };
// `sent`: false when the request certainly never reached a server (nothing can have run), true when it may have
const fwError = (message, sent) => Object.assign(new Error(message), { leewayFirewall: true, sent });

/**
 * The firewall URL: `url`, else LEEWAY_FIREWALL_URL. There is no default: which server receives the agent's
 * transactions (and the proxy token) is a trust decision, so it is never guessed. Throws when neither is set.
 */
export function firewallUrl(url) {
  const u = url ?? process.env.LEEWAY_FIREWALL_URL;
  if (!u) throw fwError('no Leeway Firewall URL: pass `url` or set LEEWAY_FIREWALL_URL (nothing was sent)', false);
  return String(u);
}
const originOf = (url) => { const u = new URL(firewallUrl(url)); return `${u.protocol}//${u.host}`; };

// connection failures where the request never left this machine
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
const neverSent = (e) => NOT_SENT.has(e?.cause?.code) || NOT_SENT.has(e?.code);

// the /health identity check, once per firewall origin; again after a transport error
const verified = new Map();
/** Make sure `url` is a Leeway Firewall (GET /health: name and header) before anything, the token included, is sent to it. */
export function ensureFirewall(url, { timeoutMs = 5000 } = {}) {
  const key = originOf(url);
  let p = verified.get(key);
  if (!p) {
    p = firewallHealth(url, { timeoutMs });
    verified.set(key, p);
    p.catch(() => { if (verified.get(key) === p) verified.delete(key); });
  }
  return p;
}
/** Forget the identity check of a URL: the next request checks /health again. */
export function forgetFirewall(url) { try { verified.delete(originOf(url)); } catch { /* no URL */ } }

let rpcId = 1;
/**
 * One JSON-RPC request to the firewall, after its identity check. Returns the parsed response ({result} or {error}).
 * Throws when nothing usable answered; `error.sent` says whether the request may have reached the server. An answer
 * without the firewall's header is refused: it did not come from a Leeway Firewall.
 */
export async function firewallRpc(method, params, { url, token, approvalId, idempotencyKey, timeoutMs = 120_000 } = {}) {
  const target = firewallUrl(url);
  try { await ensureFirewall(target); } catch (e) { throw fwError(`${e.message} (nothing was sent)`, false); }
  // X-Leeway-Idempotency-Key: the firewall decides and forwards once per key (the same request again gets the recorded
  // answer; a parked one keeps its approval id), so a lost answer never costs a second spend
  const headers = { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...(approvalId && { 'x-leeway-approval': approvalId }), ...(idempotencyKey && { 'x-leeway-idempotency-key': idempotencyKey }) };
  let r, text;
  try {
    r = await fetch(target, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }), signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    text = await r.text();
  } catch (e) {
    forgetFirewall(target);
    const sent = !neverSent(e);
    throw fwError(`the Leeway Firewall did not answer (${cut(e?.cause?.code ?? e?.message ?? e, 120)})${sent ? '' : ': nothing was sent'}`, sent);
  }
  if (!r.headers.get(FIREWALL_HEADER)) { forgetFirewall(target); throw fwError(`${originOf(target)} is not a Leeway Firewall (no ${FIREWALL_HEADER} header on its answer)`, true); }
  let j;
  try { j = JSON.parse(text); } catch { throw fwError(`the firewall answered HTTP ${r.status} without JSON-RPC`, true); }
  if (!j || typeof j !== 'object' || (!('result' in j) && !('error' in j))) throw fwError(`the firewall answered HTTP ${r.status} without a JSON-RPC response`, true);
  return j;
}

/**
 * The firewall's answer as an outcome (see ./index.js): parked (-32040, or an approval id presented while the owner has
 * not decided), refused (-32041 / -32042 / -32001 / -32600 / -32602), failed (the upstream refused or did not answer
 * after Leeway let it through). Null for an object that is not a JSON-RPC error.
 */
export function rpcErrorOutcome(tool, err) {
  if (!err || typeof err !== 'object' || typeof err.code !== 'number') return null;
  const d = err.data && typeof err.data === 'object' ? err.data : {};
  const msg = String(err.message ?? '');
  // a -32040 is a park only with the firewall's own marker: an upstream error that merely reuses the code is not one
  if (err.code === FIREWALL_CODES.NEEDS_APPROVAL && d.leeway !== 'needs_approval') return { status: 'failed', tool, reason: `the upstream node answered: ${cut(msg)}`, data: { code: err.code } };
  if (err.code === FIREWALL_CODES.NEEDS_APPROVAL) {
    const id = String(d.approval_id ?? APPROVAL_IN_TEXT.exec(msg)?.[1] ?? '').toUpperCase();
    if (!/^[0-9A-F]{16}$|^[0-9A-F]{6}$/.test(id)) return refused(tool, `the firewall parked the request but gave no usable approval id: ${cut(msg)}`);
    return { status: 'parked', tool, approvalId: id, reason: String(d.reason ?? 'needs owner approval'), reasons: d.reasons ?? [], expiresAt: d.expires_at ?? null, next: d.next ?? null, data: { code: err.code, ...d } };
  }
  if (err.code === FIREWALL_CODES.BLOCKED) {
    const reason = String(d.reason ?? msg.replace(/^Leeway Firewall: refused \((.*)\)$/s, '$1'));
    // an idempotency refusal: the first request under the key may have been forwarded (never "nothing was sent")
    if (UNKNOWN_STATES.has(d.idempotency?.state)) return unknownIdempotency(tool, reason, { code: err.code, ...d });
    const m = STILL_PENDING.exec(reason);
    if (m) return { status: 'parked', tool, approvalId: m[1].toUpperCase(), reason: 'the owner has not approved yet', reasons: [], expiresAt: null, next: null, stillPending: true, data: { code: err.code, ...d } };
    return refused(tool, reason, { code: err.code, ...d });
  }
  // the firewall's own refusals (its message says so); the same codes from the upstream are the upstream's answer
  const own = /^Leeway Firewall\b/.test(msg) || d.leeway != null;
  if (err.code === FIREWALL_CODES.METHOD_REFUSED || (own && err.code !== FIREWALL_CODES.UPSTREAM)) return refused(tool, cut(msg), { code: err.code });
  // -32050 (the upstream did not answer: the transaction may be out) and every error the upstream itself returned
  // after Leeway let the request through (insufficient funds, nonce, an account the node does not hold)
  return { status: 'failed', tool, reason: `${err.code === FIREWALL_CODES.UPSTREAM ? '' : 'the upstream node refused it after Leeway let it through: '}${cut(msg)}`, data: { code: err.code, ...(err.data !== undefined && { data: err.data }) } };
}

/**
 * Read a Leeway Firewall answer out of an error thrown by viem, ethers or a wallet library, or out of an AgentKit
 * action's error text. Returns an outcome ({status: 'parked'|'refused'|'failed', approvalId?, reason}) or null when the
 * error did not come from the firewall.
 */
export function firewallOutcome(e, tool = 'wallet') {
  const seen = new Set();
  const stack = [e];
  while (stack.length) {
    const x = stack.pop();
    if (!x || typeof x !== 'object' || seen.has(x)) continue;
    seen.add(x);
    if (typeof x.code === 'number' && x.code <= -32000 && x.code >= -32099 && (x.code !== FIREWALL_CODES.NEEDS_APPROVAL || x.data || APPROVAL_IN_TEXT.test(String(x.message)))) {
      const o = rpcErrorOutcome(tool, x);
      if (o && (x.code === FIREWALL_CODES.NEEDS_APPROVAL || x.code === FIREWALL_CODES.BLOCKED || x.code === FIREWALL_CODES.METHOD_REFUSED)) return o;
    }
    for (const k of ['cause', 'error', 'info', 'data', 'details']) if (x[k] && typeof x[k] === 'object') stack.push(x[k]);
    if (x.info?.error) stack.push(x.info.error);
  }
  // text only (AgentKit actions return "Error ...: <message>"): the firewall's own wording
  const text = typeof e === 'string' ? e : String(e?.message ?? '');
  const park = /Leeway Firewall: needs owner approval \((.*?)\)\. approval_id ([0-9A-F]{16}|[0-9A-F]{6})/s.exec(text);
  if (park) return { status: 'parked', tool, approvalId: park[2], reason: park[1], reasons: [], expiresAt: null, next: null };
  const no = /Leeway Firewall: refused \((.*?)\)(?:$|\n|"|\.\s)/s.exec(text) ?? /Leeway Firewall: refused \((.*)\)/s.exec(text);
  if (no) return refused(tool, no[1]);
  // Leeway let it through and the upstream failed or did not answer (-32050): not a Leeway refusal
  const up = /Leeway Firewall: (the upstream[^\n]*)/.exec(text);
  if (up) return { status: 'failed', tool, reason: cut(up[1]) };
  const other = /Leeway Firewall: ([^\n]*)/.exec(text);
  if (other) return refused(tool, cut(other[1]));
  return null;
}

/** GET /health of the firewall. Throws when it is not a Leeway Firewall or does not answer: start nothing then. */
export async function firewallHealth(url, { timeoutMs = 3000 } = {}) {
  const u = new URL(firewallUrl(url));
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`the firewall URL must be http(s), not ${u.protocol}`);
  // a token in the path (http://host:port/<token>) is for JSON-RPC; /health takes no token
  const r = await fetch(`${u.protocol}//${u.host}/health`, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' }).catch((e) => { throw new Error(`no Leeway Firewall at ${u.protocol}//${u.host} (${e?.cause?.code ?? e?.message}): start it with \`npx leeway-mcp proxy --upstream <rpc-url>\``); });
  const j = await r.json().catch(() => null);
  if (j?.name !== 'leeway-firewall' || !r.headers.get(FIREWALL_HEADER)) throw new Error(`${u.protocol}//${u.host} is not a Leeway Firewall (GET /health answered HTTP ${r.status})`);
  if (!j.ok) throw new Error(`the Leeway Firewall at ${u.protocol}//${u.host} is not ready`);
  return j;
}

const decimal = /^\d+(\.\d+)?$/;
const hexData = (s) => isHexBytes(s, { max: MAX_HEX_DATA });

/**
 * A guard action: send a transaction through the Leeway Firewall.
 *
 * - With `account` (a viem local account): the transaction is prepared through the firewall (reads pass through),
 *   signed locally and sent as eth_sendRawTransaction. The signed bytes are kept with a parked call, because the
 *   owner's approval is bound to them: the approved retry sends exactly those bytes.
 * - With `from` only: eth_sendTransaction, for an upstream that holds the key (a node account or a wallet backend).
 *
 * Model input: { to, value (native units, e.g. "0.01"), data? }. The firewall decides everything else.
 */
export function firewallSend({ url, token = process.env.LEEWAY_PROXY_TOKEN, account = null, from = null, chainId = null, chain = null, name = 'wallet_send', description, timeoutMs = 300_000 } = {}) {
  if (!account && !from) throw new Error('firewallSend needs `account` (a viem local account) or `from` (an address the upstream signs for)');
  const sender = account ? account.address : getAddress(from);
  // with a local key the chain is the caller's decision, never the server's answer
  const expectedChain = chainId ?? chain?.id ?? null;
  const opts = { url, token, timeoutMs };
  return {
    signing: true,
    description: description ?? `Send a native-token transfer or contract call from the wallet ${sender}. Every send goes through the Leeway Firewall: it is simulated and checked against the owner's policy first; over the limits it is parked for the owner's approval or refused. Value in whole native units, e.g. "0.01".`,
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$', description: 'Recipient wallet or contract (0x address)' },
        value: { type: 'string', pattern: '^\\d+(\\.\\d+)?$', description: 'Native token amount in whole units, e.g. "0.01"' },
        data: { type: 'string', pattern: '^0x[0-9a-fA-F]*$', maxLength: MAX_HEX_DATA, description: 'Calldata, "0x" for a plain transfer' },
      },
      required: ['to', 'value'],
      additionalProperties: false,
    },
    // the guard asks again under a key only a firewall that keeps keys: from 1.0.1 on, GET /health says idempotency_keys
    async keepsKeys() { const h = await ensureFirewall(opts.url); return h?.idempotency_keys === true; },
    async run(args, { approvalId = null, memo = {}, idempotencyKey = null } = {}) {
      const to = String(args?.to ?? ''), value = String(args?.value ?? '0'), data = String(args?.data ?? '0x') || '0x';
      if (!isAddress(to, { strict: false })) return refused(name, `"to" is not an address: ${cut(to, 60)}`);
      if (!decimal.test(value)) return refused(name, `"value" must be a decimal amount: ${cut(value, 60)}`);
      if (!hexData(data)) return refused(name, '"data" must be 0x-prefixed hex');
      const wei = parseEther(value);
      if (account && !(Number.isSafeInteger(expectedChain) && expectedChain > 0)) return refused(name, 'firewallSend({ account }) needs `chainId` (or `chain`): the chain this key may sign for. Nothing was signed');
      let j;
      try {
        if (account) {
          // with a key and no signed bytes in memory (a restarted guard without a persistent store): ask the firewall
          // what it recorded under the key before signing anything. A record means the first bytes were decided on
          if (idempotencyKey && !memo.raw) {
            const known = await firewallRpc('leeway_idempotency', [idempotencyKey], opts);
            const rec = known?.result;
            if (rec && typeof rec === 'object') {
              if (rec.state === 'running' || rec.state === 'store_unreadable') return unknownIdempotency(name, `the firewall's record of this call is ${rec.state}`, { idempotency: { state: rec.state === 'running' ? 'in_flight' : rec.state } });
              if (rec.error) return unknownIdempotency(name, rec.error, { idempotency: { state: 'in_flight' } });
              if (rec.outcome?.error) {
                const o = rpcErrorOutcome(name, rec.outcome.error) ?? refused(name, 'unreadable recorded firewall error');
                // a parked record: the approved retry needs the signed bytes, which only the guard's store holds
                if (o.status === 'parked' && approvalId) return { status: 'failed', tool: name, unknown: true, reason: `the owner approved ${approvalId}, but the signed bytes of that transaction are not in this process (the firewall recorded the call under its idempotency key). Keep the guard store across restarts (fileStore) to resume raw sends; the parked request expires unused otherwise`, data: rec };
                return o;
              }
              if (typeof rec.outcome?.result === 'string') return { status: 'done', tool: name, data: { status: 'sent', tx_hash: rec.outcome.result, from: sender, to, value, ...(approvalId && { approved_by: approvalId }), via: 'leeway-firewall', idempotency: { state: 'replayed' } } };
              return unknownIdempotency(name, 'the firewall holds a record of this call the adapter cannot read', { idempotency: { state: 'in_flight' } });
            }
          }
          // the approved retry sends the bytes the owner approved; a first send prepares and signs a new transaction
          if (!approvalId || !memo.raw) {
            try { memo.raw = await signThroughFirewall(account, { to: getAddress(to.toLowerCase()), value: wei, data, chainId: expectedChain }, opts); } catch (e) { return refused(name, `${cut(e?.message ?? e, 300)}. Nothing was signed or sent`); }
          }
          j = await firewallRpc('eth_sendRawTransaction', [memo.raw], { ...opts, approvalId, idempotencyKey });
        } else {
          const tx = { from: sender.toLowerCase(), to: to.toLowerCase(), value: toHex(wei), ...(data !== '0x' && { data: data.toLowerCase() }) };
          j = await firewallRpc('eth_sendTransaction', [tx], { ...opts, approvalId, idempotencyKey });
        }
      } catch (e) {
        if (e?.sent === false) return { ...refused(name, `${cut(e?.message ?? e, 300)}`), unreachable: true };
        // the request may have reached the firewall and been forwarded: never "nothing was sent"
        return { status: 'failed', tool: name, unknown: true, reason: `outcome unknown: ${cut(e?.message ?? e, 200)}. The transaction may have been sent; check list_approvals, spending_report or the explorer before retrying${idempotencyKey ? '. The request carried an idempotency key: a Leeway Firewall from 1.0.1 on forwards it once, and the same tool call asked again gets the firewall\'s recorded answer' : ''}`, data: { from: sender, to, value } };
      }
      if ('error' in j) return rpcErrorOutcome(name, j.error) ?? refused(name, 'unreadable firewall error');
      if (typeof j.result !== 'string') return { status: 'failed', tool: name, reason: 'the upstream answered without a transaction hash', data: j.result };
      return { status: 'done', tool: name, data: { status: 'sent', tx_hash: j.result, from: sender, to, value, ...(approvalId && { approved_by: approvalId }), via: 'leeway-firewall' } };
    },
  };
}

// prepare (nonce, gas, fees, chain id: reads that pass through the firewall) and sign locally; the key never leaves `account`
// The chain id comes from the caller and must match both the firewall's /health and eth_chainId; nonce, gas and fees
// from the server are checked for sanity before anything is signed.
async function signThroughFirewall(account, { to, value, data, chainId: expected }, opts) {
  const read = async (method, params) => {
    const j = await firewallRpc(method, params, opts);
    if ('error' in j) throw new Error(`${method}: ${j.error?.message ?? 'error'}`);
    return j.result;
  };
  const health = await ensureFirewall(opts.url);
  const from = account.address;
  const [chainHex, nonceHex, block, tip] = await Promise.all([read('eth_chainId', []), read('eth_getTransactionCount', [from, 'pending']), read('eth_getBlockByNumber', ['latest', false]), read('eth_maxPriorityFeePerGas', []).catch(() => '0x3b9aca00')]);
  const gasHex = await read('eth_estimateGas', [{ from, to, value: toHex(value), ...(data !== '0x' && { data }) }]);
  const big = (v, what) => { try { return BigInt(v); } catch { throw new Error(`the firewall gave an unreadable ${what}`); } };
  const chainId = big(chainHex, 'chain id');
  if (chainId !== BigInt(expected)) throw new Error(`the firewall serves chain ${chainId}, not the expected chain ${expected}`);
  if (health?.chain_id != null && BigInt(health.chain_id) !== chainId) throw new Error(`the firewall's /health says chain ${health.chain_id} but eth_chainId says ${chainId}`);
  const nonce = big(nonceHex, 'nonce'), gas = big(gasHex, 'gas estimate'), base = big(block?.baseFeePerGas ?? '0x0', 'base fee'), maxPriorityFeePerGas = big(tip, 'priority fee');
  const GWEI = 10n ** 9n;
  if (nonce < 0n || nonce > 2n ** 32n || gas < 21000n || gas > 30_000_000n || base > 10_000n * GWEI || maxPriorityFeePerGas > 1_000n * GWEI) throw new Error('the firewall gave inconsistent values (nonce, gas or fees out of range)');
  return account.signTransaction({ type: 'eip1559', chainId: Number(chainId), nonce: Number(nonce), gas: (gas * 12n) / 10n, maxFeePerGas: base * 2n + maxPriorityFeePerGas, maxPriorityFeePerGas, to, value, data });
}

/**
 * A viem transport to the Leeway Firewall, for a wallet you already have:
 *
 *   createWalletClient({ account, chain: baseSepolia, transport: firewallTransport({ url }) })
 *   new ViemWalletProvider(walletClient)        // Coinbase AgentKit
 *
 * - checks once (and after a transport error) that `url` is a Leeway Firewall (GET /health) before sending anything,
 *   and refuses every answer without the firewall's header;
 * - sends `Authorization: Bearer <token>` when a token is set (LEEWAY_PROXY_TOKEN by default);
 * - never retries a request by itself (a retried send would park twice);
 * - keeps the signed bytes of a parked eth_sendRawTransaction. Wallets re-sign a retried send (new fees), which the
 *   owner's approval does not cover, so when the same transfer (chain, sender, recipient, value, calldata) is sent again
 *   while it is parked, the kept bytes are sent instead, with their approval id: the firewall forwards them if the
 *   owner approved, and answers "still pending" otherwise (no new request). Denied, expired or stale bytes are dropped
 *   and the new transaction goes through the firewall as a new request.
 */
export function firewallTransport({ url, token = process.env.LEEWAY_PROXY_TOKEN, timeoutMs = 120_000, keepParked = true, store = new Map() } = {}) {
  // parked signed bytes, by intent (chain, sender, recipient, value, calldata): in `store` (Map-compatible; pass
  // fileStore() from leeway-mcp/adapters to keep them across a restart), under keys that cannot meet a guard's
  const PARKED = 'fw-parked\n';
  const parked = { get: (i) => store.get(PARKED + i), set: (i, v) => store.set(PARKED + i, v), delete: (i) => store.delete(PARKED + i) };
  const opts = { url: firewallUrl(url), token, timeoutMs }; // no URL: throws here, before any wallet is built
  const fail = (err) => Object.assign(new Error(String(err?.message ?? 'Leeway Firewall error')), { code: err?.code, data: err?.data });
  const intentOf = async (raw) => {
    const tx = parseTransaction(raw);
    const from = await recoverTransactionAddress({ serializedTransaction: raw });
    return [tx.chainId ?? '', from, tx.to ?? '', String(tx.value ?? 0n), tx.data ?? '0x'].join('|').toLowerCase();
  };
  const send = async (method, params, approvalId) => {
    const j = await firewallRpc(method, params, { ...opts, approvalId });
    return j;
  };
  return custom({
    async request({ method, params }) {
      if (method === 'eth_sendRawTransaction' && keepParked && typeof params?.[0] === 'string') {
        const raw = params[0];
        let intent = null;
        try { intent = await intentOf(raw); } catch { intent = null; }
        const kept = intent && parked.get(intent);
        if (kept && Date.now() - kept.at < 70 * 60_000 && kept.raw !== raw) {
          const j = await send(method, [kept.raw], kept.approvalId);
          if (!('error' in j)) { parked.delete(intent); return j.result; }
          const o = rpcErrorOutcome('wallet', j.error);
          if (o?.status === 'parked') throw fail({ code: FIREWALL_CODES.NEEDS_APPROVAL, message: `Leeway Firewall: needs owner approval (still waiting for the owner). approval_id ${kept.approvalId}`, data: { leeway: 'needs_approval', approval_id: kept.approvalId, reason: 'still waiting for the owner', still_pending: true } });
          parked.delete(intent); // denied, expired, used or stale (nonce): the new bytes go as a new request
        }
        const j = await send(method, [raw]);
        if ('error' in j) {
          if (intent && j.error?.code === FIREWALL_CODES.NEEDS_APPROVAL && j.error?.data?.leeway === 'needs_approval' && j.error?.data?.approval_id) parked.set(intent, { raw, approvalId: String(j.error.data.approval_id), at: Date.now() });
          throw fail(j.error);
        }
        if (intent) parked.delete(intent);
        return j.result;
      }
      const j = await send(method, params ?? []);
      if ('error' in j) throw fail(j.error);
      return j.result;
    },
  }, { key: 'leeway-firewall', name: 'Leeway Firewall', retryCount: 0 });
}

const freePort = () => new Promise((ok, no) => { const s = net.createServer(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

/**
 * Run this package's Leeway Firewall as a child process and wait until it listens. For examples, tests and local
 * setups; in production run `leeway-mcp proxy` as its own service (docs/ISOLATION.md).
 * The child gets the platform's default environment, every LEEWAY_* variable of this process and `env`.
 */
export async function startFirewall({ upstream = process.env.LEEWAY_PROXY_UPSTREAM, port, chain, env = {}, nodeArgs = [], timeoutMs = 60_000 } = {}) {
  if (!upstream) throw new Error('startFirewall needs `upstream` (the real RPC URL) or LEEWAY_PROXY_UPSTREAM');
  const p = port ?? await freePort();
  const childEnv = { ...getDefaultEnvironment() };
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('LEEWAY_') && v !== undefined) childEnv[k] = v;
  for (const [k, v] of Object.entries(env)) if (v === undefined || v === null) delete childEnv[k]; else childEnv[k] = String(v);
  const child = spawn(process.execPath, [...nodeArgs, SERVER_ENTRY, 'proxy', '--upstream', upstream, '--port', String(p), ...(chain ? ['--chain', chain] : [])], { env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  await new Promise((ok, no) => {
    const t = setTimeout(() => { child.kill(); no(new Error(`the firewall did not start in ${timeoutMs} ms: ${cut(log, 800)}`)); }, timeoutMs);
    child.stderr.on('data', (d) => { log += d; if (/listening on/.test(log)) { clearTimeout(t); ok(); } });
    child.on('exit', (code) => { clearTimeout(t); no(new Error(`the firewall exited (${code}): ${cut(log, 800)}`)); });
  });
  child.stderr.on('data', (d) => { log = (log + d).slice(-20_000); });
  return {
    url: `http://127.0.0.1:${p}`, port: p, child,
    log: () => log,
    close: () => new Promise((ok) => { if (child.exitCode !== null) return ok(); child.once('exit', () => ok()); child.kill(); }),
  };
}

