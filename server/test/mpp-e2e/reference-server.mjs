// TEST-ONLY reference MPP merchant for the end-to-end run (test/mpp-e2e/run.mjs). NOT a production server and not
// `mppx`: a small, deliberately strict implementation of the parts of the drafts a `charge` with an EIP-3009
// authorization touches, written from the spec text and sharing NO code with Leeway's src/mpp.js (its own JCS, its own
// HMAC binding, its own nonce derivations, its own signature check), so that a credential Leeway builds is checked by
// something Leeway did not write.
//
// Spec sources (tempoxyz/mpp-specs, main at commit 981eec3c16 of 2026-12-04, re-read 2026-12-06):
//   specs/core/draft-httpauth-payment-01.md        402 + WWW-Authenticate: Payment (id, realm, method, intent, request,
//                                                  expires, description, opaque, header); HMAC-SHA256 id binding
//                                                  (realm|method|intent|request|expires|digest|[header]|opaque);
//                                                  credential in Authorization (or the field `header` selects); unknown
//                                                  or used id -> 402 invalid-challenge, expired -> 402 payment-expired,
//                                                  malformed -> 402 malformed-credential, failed proof -> 402
//                                                  verification-failed (problem types under https://paymentauth.org/problems/);
//                                                  402 carries Cache-Control: no-store; a 2xx with Payment-Receipt carries
//                                                  Cache-Control: private; receipts never on errors
//   specs/intents/draft-payment-intent-charge-00.md  verify id outstanding, not expired, proof, amount, recipient; a
//                                                  credential is single use; no partial access on failure
//   specs/methods/usdc/draft-usdc-charge-00.md     methodDetails { type: "evm", evm: { chainId, decimals: 6,
//                                                  credentialTypes } }; nonce = keccak256(JCS({ id, method, realm, intent,
//                                                  requestHash })); verify to == recipient (byte equality), value ==
//                                                  amount, nonce, signature against the token's actual EIP-712 domain;
//                                                  the server submits and pays gas; receipt { method: "usdc", type: "evm",
//                                                  challengeId, reference: tx hash, status, timestamp, network: CAIP-2,
//                                                  externalId? }; replay key (chainId, contract, from, nonce)
//   specs/methods/evm/draft-evm-charge-00.md       flat methodDetails { chainId, credentialTypes, decimals? }; verify
//                                                  signature, to, value, nonce, validBefore not passed, balance;
//                                                  simulate with eth_call, then transferWithAuthorization(v, r, s); check
//                                                  the receipt and the Transfer log; receipt { method: "evm", challengeId,
//                                                  reference, status, timestamp, chainId, externalId? }
//   evm nonce: the draft text says keccak256(abi.encodePacked(id, realm)); the reference SDK mppx (0.22.7,
//   src/evm/Types.ts challengeHash, commit b224b234eb of 2026-10-02) computes keccak256(utf8(JSON.stringify([id,
//   realm]))) and rejects anything else. This server follows mppx (what a live merchant runs); docs/MPP.md records the
//   disagreement.
//
// Routes (GET; every amount in USDC base units, 6 decimals):
//   /paid/usdc?amount=N[&exp=S|none]     usdc method charge; exp = seconds until expires (default 120; negative =
//                                        already expired; none = no expires param)
//   /paid/evm?amount=N[&exp=S]           evm method charge (credentialTypes ["authorization"])
//   /fixed                               a non-conforming merchant that re-issues ONE fixed challenge forever (to show
//                                        the client refusing a challenge it already paid)
//   /malformed/dup                       a challenge with a duplicate auth-param (malformed)
//   /malformed/noncanonical              a challenge whose request is not JCS-canonical
//   /tempo, /stripe                      spec-shaped challenges for methods Leeway does not pay
import http from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createPublicClient, createWalletClient, http as viemHttp, encodeFunctionData, decodeEventLog, keccak256, stringToBytes, verifyTypedData, parseSignature, getAddress, isAddress, isAddressEqual } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { USDC_ABI } from './local-chain.mjs';

const PROBLEM = (code) => `https://paymentauth.org/problems/${code}`;
const TYPES = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] };
const TRANSFER_EVENT = [{ type: 'event', name: 'Transfer', inputs: [{ indexed: true, name: 'from', type: 'address' }, { indexed: true, name: 'to', type: 'address' }, { indexed: false, name: 'value', type: 'uint256' }] }];

/* ---------------- encodings, written for this server (not imported from Leeway) ---------------- */
/** RFC 8785 for the JSON this server writes: strings, safe integers, booleans, null, arrays, objects (keys by UTF-16 code units). */
export function canon(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') { if (!Number.isSafeInteger(v)) throw new Error('canon: only safe integers'); return String(v); }
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
}
const b64u = (s) => Buffer.from(s, 'utf8').toString('base64url');
const unb64u = (s) => Buffer.from(String(s), 'base64url').toString('utf8');
const quote = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const lc = (s) => String(s).toLowerCase();

/** usdc draft: keccak256(utf8(JCS({ id, method: "usdc", realm, intent: "charge", requestHash }))), requestHash = keccak256(utf8(JCS(request))). */
export const usdcNonceRef = (id, realm, request) => keccak256(stringToBytes(canon({ id, intent: 'charge', method: 'usdc', realm, requestHash: keccak256(stringToBytes(canon(request))) })));
/** evm method as mppx implements it: keccak256(utf8(JSON.stringify([id, realm]))). */
export const evmNonceRef = (id, realm) => keccak256(stringToBytes(JSON.stringify([id, realm])));

/**
 * Starts the reference merchant on 127.0.0.1. `rpcUrl`: the chain (local stub or anvil); `merchantKey`: the key that
 * submits the authorization and pays gas; `recipient`: where the USDC goes. Returns { url, received, settled, close }.
 */
export async function startReferenceServer({ rpcUrl, chainId, usdc, merchantKey, recipient, realm = 'localhost', confirmations = 1, log = () => {} }) {
  const secret = randomBytes(32);
  const merchant = privateKeyToAccount(merchantKey);
  const pub = createPublicClient({ transport: viemHttp(rpcUrl, { timeout: 30_000 }) });
  const wallet = createWalletClient({ account: merchant, transport: viemHttp(rpcUrl, { timeout: 30_000 }) });
  const issued = new Map(); // id -> { params, request, route, state: 'open' | 'settling' | 'used' }
  const replayKeys = new Set(); // `${chainId}:${contract}:${from}:${nonce}`
  const received = []; // every credential presented: { at, route, id, outcome, problem?, txHash? }
  const settled = []; // { id, txHash, from, to, value }
  const rawCreds = []; // the credential headers as presented (test evidence: a replay check sends one again)
  let orders = 0;
  let fixed = null; // the /fixed route's one challenge

  const bind = (p) => {
    const slots = [p.realm, p.method, p.intent, p.request, p.expires ?? '', p.digest ?? ''];
    if (p.header != null) slots.push(p.header);
    slots.push(p.opaque ?? '');
    return createHmac('sha256', secret).update(slots.join('|')).digest('base64url');
  };
  const isoIn = (sec) => new Date(Date.now() + sec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

  /** Issues one challenge: { header (WWW-Authenticate value), params, request }. */
  function issue(route, { method = 'usdc', amount = '10000', exp = 120, requestOverride = null, rawRequestText = null, register = true }) {
    const externalId = `order-${++orders}`;
    const methodDetails = method === 'usdc' ? { type: 'evm', evm: { chainId, credentialTypes: ['authorization'], decimals: 6 } } : { chainId, credentialTypes: ['authorization'], decimals: 6 };
    const request = requestOverride ?? { amount: String(amount), currency: lc(usdc), externalId, methodDetails, recipient: getAddress(recipient) };
    const params = { realm, method, intent: 'charge', request: rawRequestText != null ? b64u(rawRequestText) : b64u(canon(request)), ...(exp !== 'none' && { expires: isoIn(Number(exp)) }), description: `Reference resource ${route}` };
    params.id = bind(params);
    if (register) issued.set(params.id, { params, request, route, state: 'open' });
    const order = ['id', 'realm', 'method', 'intent', 'request', 'expires', 'description'];
    return { header: `Payment ${order.filter((k) => params[k] != null).map((k) => `${k}=${quote(params[k])}`).join(', ')}`, params, request };
  }

  const challengeFor = (route, q) => {
    switch (route) {
      case '/paid/usdc': return issue(route, { method: 'usdc', amount: q.get('amount') ?? '10000', exp: q.get('exp') ?? 120 });
      case '/paid/evm': return issue(route, { method: 'evm', amount: q.get('amount') ?? '10000', exp: q.get('exp') ?? 120 });
      case '/fixed': fixed ??= issue(route, { method: 'usdc', amount: '20000', exp: 240 }); return fixed;
      case '/malformed/dup': { const c = issue(route, { amount: '10000' }); return { ...c, header: `${c.header}, realm=${quote('other.example')}` }; }
      case '/malformed/noncanonical': {
        const r = { recipient: getAddress(recipient), amount: '10000', currency: lc(usdc), methodDetails: { type: 'evm', evm: { chainId, decimals: 6, credentialTypes: ['authorization'] } } };
        return issue(route, { amount: '10000', requestOverride: r, rawRequestText: JSON.stringify(r) }); // keys not sorted: not JCS
      }
      // spec-shaped challenges for methods Leeway does not pay (tempo charge: a TIP-20 token on Tempo; stripe charge:
      // a fiat amount and a Stripe network id). This server would answer method-unsupported to any credential for them.
      case '/tempo': return issue(route, { method: 'tempo', requestOverride: { amount: '10000', currency: '0x20c0000000000000000000000000000000000001', methodDetails: { chainId: 4217 }, recipient: getAddress(recipient) } });
      case '/stripe': return issue(route, { method: 'stripe', requestOverride: { amount: '100', currency: 'usd', methodDetails: { networkId: 'profile_test_reference', paymentMethodTypes: ['card'] } } });
      default: return null;
    }
  };

  const send402 = (res, route, q, code, detail, challengeId) => {
    const c = challengeFor(route, q);
    const body = code ? { type: PROBLEM(code), title: code.replace(/-/g, ' '), status: 402, detail, ...(challengeId && { challengeId }) } : { type: PROBLEM('payment-required'), title: 'payment required', status: 402, detail: 'Payment is required for this resource.' };
    res.writeHead(402, { 'content-type': 'application/problem+json', 'cache-control': 'no-store', ...(c && { 'www-authenticate': c.header }) }).end(JSON.stringify(body));
  };

  /** Verifies a credential against its challenge, then settles; returns { ok, code?, detail?, receipt? }. */
  async function verifyAndSettle(route, cred, field) {
    // envelope
    if (!cred || typeof cred !== 'object' || !cred.challenge || typeof cred.challenge !== 'object' || !cred.payload || typeof cred.payload !== 'object') return { code: 'malformed-credential', detail: 'the credential must carry challenge and payload' };
    const ch = cred.challenge;
    const entry = typeof ch.id === 'string' ? issued.get(ch.id) : null;
    if (!entry) return { code: 'invalid-challenge', detail: 'unknown challenge id' };
    if (entry.state !== 'open') return { code: 'invalid-challenge', detail: 'challenge already used' };
    // echo binding: every echoed parameter must equal the issued one, and the HMAC must recompute
    const p = entry.params;
    for (const k of ['realm', 'method', 'intent', 'request', 'expires', 'digest', 'opaque', 'header']) if ((ch[k] ?? null) !== (p[k] ?? null)) return { code: 'invalid-challenge', detail: `echoed ${k} does not match the challenge` };
    const recomputed = bind(ch);
    if (recomputed.length !== ch.id.length || !timingSafeEqual(Buffer.from(recomputed), Buffer.from(ch.id))) return { code: 'invalid-challenge', detail: 'challenge binding does not verify' };
    if ((p.header === 'Payment-Authorization' ? 'payment-authorization' : 'authorization') !== field) return { code: 'malformed-credential', detail: 'credential presented in the wrong header field' };
    if (p.expires != null && Date.parse(p.expires) <= Date.now()) return { code: 'payment-expired', detail: `the challenge expired at ${p.expires}` };
    if (!['usdc', 'evm'].includes(p.method) || p.intent !== 'charge') return { code: 'method-unsupported', detail: `method ${p.method} is not accepted here`, status: 400 };
    // method: EIP-3009 authorization
    const req = entry.request;
    const a = cred.payload;
    if (a.type !== 'authorization') return { code: 'invalid-payload', detail: 'payload.type must be "authorization"' };
    for (const k of ['from', 'to']) if (typeof a[k] !== 'string' || !isAddress(a[k], { strict: false })) return { code: 'invalid-payload', detail: `payload.${k} is not an address` };
    for (const k of ['value', 'validAfter', 'validBefore']) if (typeof a[k] !== 'string' || !/^(0|[1-9]\d*)$/.test(a[k])) return { code: 'invalid-payload', detail: `payload.${k} is not a decimal string` };
    if (typeof a.nonce !== 'string' || !/^0x[0-9a-f]{64}$/.test(a.nonce)) return { code: 'invalid-payload', detail: 'payload.nonce is not a 0x-prefixed lowercase 32-byte hex string' };
    if (!isAddressEqual(a.to, req.recipient)) return { code: 'verification-failed', detail: 'payload.to is not the request recipient' };
    if (a.value !== req.amount) return { code: 'verification-failed', detail: 'payload.value is not the request amount' };
    const expectedNonce = p.method === 'usdc' ? usdcNonceRef(ch.id, p.realm, req) : evmNonceRef(ch.id, p.realm);
    if (a.nonce !== expectedNonce) return { code: 'verification-failed', detail: 'payload.nonce is not the challenge-bound nonce' };
    const nowSec = Math.floor(Date.now() / 1000);
    if (!(Number(a.validBefore) > nowSec)) return { code: 'verification-failed', detail: 'the authorization validBefore has passed' };
    if (!(Number(a.validAfter) < nowSec)) return { code: 'verification-failed', detail: 'the authorization is not valid yet' };
    if (cred.source != null && lc(cred.source) !== lc(`did:pkh:eip155:${chainId}:${a.from}`)) return { code: 'verification-failed', detail: 'source is not the payer did:pkh' };
    // the token's ACTUAL EIP-712 domain, read from the chain
    const [name, version] = await Promise.all(['name', 'version'].map((fn) => pub.readContract({ address: usdc, abi: USDC_ABI, functionName: fn })));
    const domain = { name, version, chainId, verifyingContract: getAddress(usdc) };
    const message = { from: getAddress(a.from), to: getAddress(a.to), value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce };
    let sigOk = false;
    try { sigOk = await verifyTypedData({ address: message.from, domain, types: TYPES, primaryType: 'TransferWithAuthorization', message, signature: a.signature }); } catch { sigOk = false; }
    if (!sigOk) return { code: 'verification-failed', detail: 'the EIP-3009 signature does not verify against the token domain' };
    const replayKey = `${chainId}:${lc(usdc)}:${lc(a.from)}:${a.nonce}`;
    if (replayKeys.has(replayKey)) return { code: 'invalid-challenge', detail: 'this authorization was already consumed' };
    const balance = await pub.readContract({ address: usdc, abi: USDC_ABI, functionName: 'balanceOf', args: [message.from] });
    if (balance < message.value) return { code: 'payment-insufficient', detail: 'the payer balance is below the amount' };
    // consume atomically BEFORE any await that settles: a concurrent request with the same credential sees "used"
    entry.state = 'settling';
    replayKeys.add(replayKey);
    const { v, r, s, yParity } = parseSignature(a.signature);
    const args = [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, Number(v ?? BigInt(27 + Number(yParity))), r, s];
    const data = encodeFunctionData({ abi: USDC_ABI, functionName: 'transferWithAuthorization', args });
    try {
      await pub.call({ account: merchant.address, to: usdc, data }); // simulate first (evm draft: SHOULD)
    } catch (e) {
      entry.state = 'used';
      return { code: 'verification-failed', detail: `the authorization would revert: ${String(e.shortMessage ?? e.message).split('\n')[0].slice(0, 160)}` };
    }
    const nonce = await pub.getTransactionCount({ address: merchant.address, blockTag: 'pending' });
    const gasPrice = await pub.getGasPrice();
    const hash = await wallet.sendTransaction({ chain: null, to: usdc, data, nonce, gas: 200_000n, gasPrice, type: 'legacy' });
    const rc = await pub.waitForTransactionReceipt({ hash, confirmations, pollingInterval: 50, timeout: 30_000 });
    entry.state = 'used';
    if (rc.status !== 'success') return { code: 'verification-failed', detail: `settlement transaction ${hash} reverted` };
    const transfer = rc.logs.filter((l) => lc(l.address) === lc(usdc)).map((l) => { try { return decodeEventLog({ abi: TRANSFER_EVENT, data: l.data, topics: l.topics }); } catch { return null; } }).find(Boolean);
    if (!transfer || !isAddressEqual(transfer.args.from, message.from) || !isAddressEqual(transfer.args.to, message.to) || transfer.args.value !== message.value) return { code: 'verification-failed', detail: 'settlement did not emit the expected Transfer' };
    settled.push({ id: ch.id, route, txHash: hash, from: lc(a.from), to: lc(a.to), value: a.value, block: Number(rc.blockNumber) });
    const receipt = p.method === 'usdc'
      ? { challengeId: ch.id, ...(req.externalId && { externalId: req.externalId }), method: 'usdc', network: `eip155:${chainId}`, reference: hash, status: 'success', timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'), type: 'evm' }
      : { chainId, challengeId: ch.id, ...(req.externalId && { externalId: req.externalId }), method: 'evm', reference: hash, status: 'success', timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') };
    return { ok: true, receipt, txHash: hash };
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const route = u.pathname;
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    const known = ['/paid/usdc', '/paid/evm', '/fixed', '/malformed/dup', '/malformed/noncanonical', '/tempo', '/stripe'];
    if (!known.includes(route)) { res.writeHead(404, { 'content-type': 'text/plain' }).end('not found'); return; }
    // the credential field: Payment-Authorization when present (a challenge may select it), else Authorization
    const field = req.headers['payment-authorization'] ? 'payment-authorization' : req.headers.authorization ? 'authorization' : null;
    const raw = field ? String(req.headers[field]) : null;
    if (!raw || !/^Payment\s+/i.test(raw)) { send402(res, route, u.searchParams, null); return; }
    let cred = null;
    try { const t = raw.replace(/^Payment\s+/i, '').trim(); if (/^[A-Za-z0-9_-]+$/.test(t)) cred = JSON.parse(unb64u(t)); } catch { cred = null; }
    const rec = { at: new Date().toISOString(), route, id: cred?.challenge?.id ?? null, field };
    received.push(rec);
    rawCreds.push({ field, value: raw });
    let out;
    try { out = cred ? await verifyAndSettle(route, cred, field) : { code: 'malformed-credential', detail: 'the credential is not base64url JSON' }; } catch (e) { out = { code: 'internal-payment-error', detail: String(e.shortMessage ?? e.message).split('\n')[0].slice(0, 200), status: 500 }; }
    rec.outcome = out.ok ? 'served' : out.code;
    if (out.txHash) rec.txHash = out.txHash;
    log(`merchant: ${route} credential ${rec.id ? rec.id.slice(0, 12) : '?'}… -> ${rec.outcome}${out.detail ? ` (${out.detail})` : ''}`);
    if (!out.ok) {
      if (out.status && out.status !== 402) { res.writeHead(out.status, { 'content-type': 'application/problem+json', 'cache-control': 'no-store' }).end(JSON.stringify({ type: PROBLEM(out.code), title: out.code, status: out.status, detail: out.detail })); return; }
      send402(res, route, u.searchParams, out.code, out.detail, rec.id);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'private', 'payment-receipt': b64u(canon(out.receipt)) })
      .end(JSON.stringify({ resource: route, data: 'reference content: served only after the payment settled', challengeId: rec.id }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  log(`merchant: reference MPP server on http://localhost:${port} (test-only)`);
  return {
    url: `http://localhost:${port}`, received, settled, raw: rawCreds, issued, merchant: merchant.address,
    close: () => new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); }),
  };
}
