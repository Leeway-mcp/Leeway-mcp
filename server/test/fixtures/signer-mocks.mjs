// Test fixtures for the pluggable signers (test/signers.js, test/signers-safe.js). Fully offline: local HTTP servers that
// stand in for the Privy API, the Turnkey API and the Safe Transaction Service and check every request's authentication
// and shape the way the providers document it (independently of Leeway's own code: their own canonical JSON, their own
// signature checks), plus an in-process chain (JSON-RPC, eth_simulateV1 through sim-v1.mjs) and price feed.
import http from 'node:http';
import crypto from 'node:crypto';
import { parseTransaction, hashTypedData, recoverTypedDataAddress, keccak256, decodeFunctionData, parseAbi, encodeAbiParameters, encodeErrorResult } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { simulateV1Answer, NATIVE } from './sim-v1.mjs';

export const lc = (s) => String(s ?? '').toLowerCase();
const word = (n) => '0x' + BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
const pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
export const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const ZERO = '0x0000000000000000000000000000000000000000';

/** RFC 8785 for the mocks (written separately from server/src/signers/common.js on purpose). */
export function jcs(v) {
  if (Array.isArray(v)) return '[' + v.map(jcs).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + jcs(v[k])).join(',') + '}';
  return JSON.stringify(v);
}

function serve(handler) {
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      try {
        const r = await handler(req, raw);
        res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json' });
        res.end(r.body === undefined ? '' : JSON.stringify(r.body));
      } catch (e) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: `mock error: ${e.message}` })); }
    });
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok({ srv, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((d) => { srv.closeAllConnections?.(); srv.close(d); }) })));
}

// typed data received as JSON: integers back to bigint (by declared type) so viem can sign / hash it
function typedFromJson(td) {
  const types = Object.fromEntries(Object.entries(td.types).filter(([k]) => k !== 'EIP712Domain'));
  const conv = (type, v) => {
    if (/^u?int\d*$/.test(type)) return BigInt(v);
    if (types[type]) return Object.fromEntries(types[type].map((f) => [f.name, conv(f.type, v[f.name])]));
    return v;
  };
  const domain = { ...td.domain, ...(td.domain.chainId != null && { chainId: Number(td.domain.chainId) }) };
  const primaryType = td.primary_type ?? td.primaryType;
  return { domain, types, primaryType, message: conv(primaryType, td.message) };
}

/**
 * Mock Privy API. Checks: Basic auth (app id : app secret), privy-app-id, JSON content type on POST, a fresh
 * privy-request-expiry, and the privy-authorization-signature (ECDSA P-256 / SHA-256 over the canonical JSON of
 * { version: 1, method, url, body, headers: privy-* headers }) against the authorization key's public key.
 * The wallet key is a real secp256k1 key held by the mock. mode: 'ok' | 'deny' (400 policy violation) | 'down' (503) |
 * 'tamper' (signs a transaction to another recipient) | 'echo' (an error that echoes the Authorization header).
 */
export async function privyMock({ appId = 'app-test-0001', appSecret = 'privy-app-secret-0123456789abcdef', walletId = 'wallet0test0001' } = {}) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const authKey = 'wallet-auth:' + privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const st = { mode: 'ok', requests: [], problems: [], sends: [] };
  const expectBasic = 'Basic ' + Buffer.from(`${appId}:${appSecret}`).toString('base64');
  const m = await serve(async (req, raw) => {
    const h = req.headers;
    const rec = { method: req.method, path: req.url, body: raw ? JSON.parse(raw) : null };
    st.requests.push(rec);
    const bad = (why) => { st.problems.push(why); return { status: 401, body: { error: why } }; };
    if (h.authorization !== expectBasic) return bad('basic auth');
    if (h['privy-app-id'] !== appId) return bad('privy-app-id');
    if (req.method === 'GET' && req.url === `/v1/wallets/${walletId}`) return { body: { id: walletId, address: wallet.address, chain_type: 'ethereum', policy_ids: [], owner_id: 'quorumtest0001' } };
    if (req.method !== 'POST' || req.url !== `/v1/wallets/${walletId}/rpc`) return { status: 404, body: { error: 'not found' } };
    if (!/application\/json/.test(h['content-type'] || '')) return bad('content-type');
    const exp = Number(h['privy-request-expiry']);
    if (!(exp > Date.now() && exp < Date.now() + 5 * 60_000)) return bad('privy-request-expiry');
    const privyHeaders = Object.fromEntries(['privy-app-id', 'privy-idempotency-key', 'privy-request-expiry'].filter((k) => h[k] != null).map((k) => [k, h[k]]));
    const payload = jcs({ version: 1, method: 'POST', url: `${m.url}${req.url}`, body: rec.body, headers: privyHeaders });
    const sig = String(h['privy-authorization-signature'] || '');
    if (!sig || !crypto.verify('sha256', Buffer.from(payload), publicKey, Buffer.from(sig, 'base64'))) return bad('authorization signature');
    rec.authorized = true;
    if (st.mode === 'deny') return { status: 400, body: { error: 'Policy violation: transaction denied by wallet policy', code: 'policy_violation' } };
    if (st.mode === 'down') return { status: 503, body: { error: 'service unavailable' } };
    if (st.mode === 'ratelimit') return { status: 429, body: { error: 'Too many requests', code: 'rate_limited' } }; // no Retry-After, as documented
    if (st.mode === 'echo') return { status: 400, body: { error: `bad request, you sent ${h.authorization}` } };
    const b = rec.body;
    if (b.method === 'eth_signTransaction') {
      const t = b.params?.transaction ?? {};
      const missing = ['to', 'data', 'value', 'chain_id', 'nonce', 'gas_limit', 'type'].filter((k) => t[k] == null);
      if (missing.length || t.chain_id !== 84532 || t.type !== 2 || t.max_fee_per_gas == null || t.max_priority_fee_per_gas == null) return { status: 400, body: { error: `invalid transaction: ${missing.join(',')}` } };
      const tx = { type: 'eip1559', chainId: Number(t.chain_id), nonce: Number(BigInt(t.nonce)), gas: BigInt(t.gas_limit), maxFeePerGas: BigInt(t.max_fee_per_gas), maxPriorityFeePerGas: BigInt(t.max_priority_fee_per_gas), to: st.mode === 'tamper' ? '0xbad0000000000000000000000000000000000bad' : t.to, value: BigInt(t.value), data: t.data };
      return { body: { method: 'eth_signTransaction', data: { signed_transaction: await wallet.signTransaction(tx), encoding: 'rlp' } } };
    }
    if (b.method === 'eth_sendTransaction') {
      const t = b.params?.transaction ?? {};
      if (b.caip2 !== 'eip155:84532' || b.chain_type !== 'ethereum' || !t.to || t.chain_id !== 84532) return { status: 400, body: { error: 'invalid eth_sendTransaction' } };
      st.sends.push(t);
      return { body: { method: 'eth_sendTransaction', data: { hash: keccak256(Buffer.from(JSON.stringify(t) + st.sends.length)), caip2: b.caip2, transaction_id: 'txid' + st.sends.length } } };
    }
    if (b.method === 'eth_signTypedData_v4') {
      const td = b.params?.typed_data;
      if (!td?.domain || !td?.types?.EIP712Domain || !td?.message || !td?.primary_type) return { status: 400, body: { error: 'invalid typed_data' } };
      return { body: { method: 'eth_signTypedData_v4', data: { signature: await wallet.signTypedData(typedFromJson(td)), encoding: 'hex' } } };
    }
    return { status: 400, body: { error: 'unknown method' } };
  });
  return Object.assign(m, { st, wallet, appId, appSecret, walletId, authKey,
    env: { LEEWAY_PRIVY_APP_ID: appId, LEEWAY_PRIVY_APP_SECRET: appSecret, LEEWAY_PRIVY_WALLET_ID: walletId, LEEWAY_PRIVY_AUTHORIZATION_KEY: authKey, LEEWAY_PRIVY_API_URL: m.url },
    rpcCalls: () => st.requests.filter((r) => r.method === 'POST').length });
}

/**
 * Mock Turnkey API. Checks the X-Stamp (base64url JSON { publicKey, scheme SIGNATURE_SCHEME_TK_API_P256, signature: hex DER
 * ECDSA P-256 / SHA-256 over the exact body }) against the API key, the activity type, organization id, timestamp and
 * parameters. mode: 'ok' | 'failed' (ACTIVITY_STATUS_FAILED) | 'consensus' (ACTIVITY_STATUS_CONSENSUS_NEEDED) |
 * 'tamper' (returns a transaction with a different nonce) | 'pending' (completes on the first get_activity poll).
 */
export async function turnkeyMock({ organizationId = '4a1f3c2e-0000-4000-8000-00000000abcd' } = {}) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const apiPrivateKey = ecdh.getPrivateKey('hex').padStart(64, '0'), apiPublicKey = ecdh.getPublicKey('hex', 'compressed');
  const pt = ecdh.getPublicKey(null, 'uncompressed');
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pt.subarray(1, 33).toString('base64url'), y: pt.subarray(33).toString('base64url') }, format: 'jwk' });
  const st = { mode: 'ok', requests: [], problems: [], activities: new Map() };
  const m = await serve(async (req, raw) => {
    const rec = { path: req.url, body: raw ? JSON.parse(raw) : null };
    st.requests.push(rec);
    const bad = (why) => { st.problems.push(why); return { status: 401, body: { message: why } }; };
    let stamp;
    try { stamp = JSON.parse(Buffer.from(String(req.headers['x-stamp'] || ''), 'base64url').toString('utf8')); } catch { return bad('stamp not base64url json'); }
    if (stamp.publicKey !== apiPublicKey || stamp.scheme !== 'SIGNATURE_SCHEME_TK_API_P256') return bad('stamp key / scheme');
    if (!crypto.verify('sha256', Buffer.from(raw), pub, Buffer.from(stamp.signature, 'hex'))) return bad('stamp signature');
    const b = rec.body;
    if (b.organizationId !== organizationId) return { status: 400, body: { message: 'organization' } };
    rec.authorized = true;
    if (req.url === '/public/v1/query/get_activity') {
      const a = st.activities.get(b.activityId);
      if (a?.status === 'ACTIVITY_STATUS_PENDING') a.status = 'ACTIVITY_STATUS_COMPLETED';
      return { body: { activity: a } };
    }
    // whoami (who-am-i reference): the stamped API user and its organization, no timestamp, no activity
    if (req.url === '/public/v1/query/whoami') return { body: { organizationId, organizationName: 'Leeway test org', userId: 'user-0000-leeway', username: 'leeway-agent' } };
    if (!/^\d{13}$/.test(String(b.timestampMs)) || Math.abs(Number(b.timestampMs) - Date.now()) > 60_000) return { status: 400, body: { message: 'timestampMs' } };
    const p = b.parameters ?? {};
    if (lc(p.signWith) !== lc(wallet.address)) return { status: 400, body: { message: 'signWith' } };
    // the gRPC-style error envelope of Turnkey's errors reference (code, message, details[].turnkeyErrorCode)
    if (st.mode === 'invalid') return { status: 400, body: { code: 3, message: 'Turnkey error 3: could not parse the unsigned transaction', details: [{ '@type': 'type.googleapis.com/errors.v1.TurnkeyErrorDetail', turnkeyErrorCode: 'REQUEST_INVALID' }] } };
    const id = 'act-' + (st.activities.size + 1);
    const STATUS = { failed: 'ACTIVITY_STATUS_FAILED', consensus: 'ACTIVITY_STATUS_CONSENSUS_NEEDED', authenticators: 'ACTIVITY_STATUS_AUTHENTICATORS_NEEDED', rejected: 'ACTIVITY_STATUS_REJECTED', pending: 'ACTIVITY_STATUS_PENDING' };
    const status = STATUS[st.mode] ?? 'ACTIVITY_STATUS_COMPLETED';
    let result = {};
    if (req.url === '/public/v1/submit/sign_transaction') {
      if (b.type !== 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' || p.type !== 'TRANSACTION_TYPE_ETHEREUM' || !/^[0-9a-f]+$/i.test(p.unsignedTransaction)) return { status: 400, body: { message: 'sign_transaction shape' } };
      const tx = parseTransaction('0x' + p.unsignedTransaction);
      if (st.mode === 'tamper') tx.nonce += 1;
      result = { signTransactionResult: { signedTransaction: (await wallet.signTransaction(tx)).slice(2) } };
    } else if (req.url === '/public/v1/submit/sign_raw_payload') {
      if (b.type !== 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' || p.encoding !== 'PAYLOAD_ENCODING_EIP712' || p.hashFunction !== 'HASH_FUNCTION_NO_OP') return { status: 400, body: { message: 'sign_raw_payload shape' } };
      const sig = await wallet.signTypedData(typedFromJson(JSON.parse(p.payload)));
      result = { signRawPayloadResult: { r: sig.slice(2, 66), s: sig.slice(66, 130), v: (parseInt(sig.slice(130, 132), 16) - 27).toString(16).padStart(2, '0') } };
    } else return { status: 404, body: { message: 'not found' } };
    // a PENDING activity keeps its result: the mock completes it on the first get_activity poll
    const done = status === 'ACTIVITY_STATUS_COMPLETED' || status === 'ACTIVITY_STATUS_PENDING';
    // mode 'nested': the result nested once more, as the reference's 200 example shows (activity.result.activity.result)
    const res = !done ? {} : st.mode === 'nested' ? { activity: { id, status, type: b.type, result } } : result;
    const a = { id, organizationId, status, type: b.type, result: res, ...(status === 'ACTIVITY_STATUS_FAILED' && { failure: { message: 'policy denied the activity' } }), ...(status === 'ACTIVITY_STATUS_REJECTED' && { failure: { message: 'rejected by an approver' } }) };
    st.activities.set(id, a);
    return { body: { activity: a } };
  });
  return Object.assign(m, { st, wallet, organizationId, apiPublicKey, apiPrivateKey,
    env: { LEEWAY_TURNKEY_ORGANIZATION_ID: organizationId, LEEWAY_TURNKEY_API_PUBLIC_KEY: apiPublicKey, LEEWAY_TURNKEY_API_PRIVATE_KEY: apiPrivateKey, LEEWAY_TURNKEY_SIGN_WITH: wallet.address, LEEWAY_TURNKEY_API_URL: m.url },
    submits: () => st.requests.filter((r) => r.path.startsWith('/public/v1/submit/')).length });
}

/**
 * Mock CDP Server Wallet v2 API (synthetic from CDP's documentation and OpenAPI spec read 2026-12-06, not a recording of
 * CDP). Base path /platform, as api.cdp.coinbase.com/platform. Checks, with code of its own (not Leeway's): the Bearer JWT
 * (EdDSA over the API key's Ed25519 public key; kid and sub = key id, iss "cdp", uris ["METHOD host/path"], nbf/exp
 * within 120 s), on POST the X-Wallet-Auth JWT (ES256 over the wallet secret's public key, the same uris, reqHash = hex
 * SHA-256 of the body's JSON with keys sorted recursively, iat within a minute, a jti) and X-Idempotency-Key (UUID v4).
 * The same idempotency key with the same body answers the first answer again (nothing signed or sent twice); with
 * another body 422 idempotency_error. The account key is a real secp256k1 key held by the mock. Error bodies are
 * { errorType, errorMessage, correlationId }. mode: 'ok' | 'deny' (403 policy_violation: the status of a policy rejection
 * is not documented) | 'ratelimit' (429 rate_limit_exceeded, no Retry-After) | 'down' (500 internal_server_error) |
 * 'eip7702' (sign/transaction answers a type-4 transaction with an authorization list). `onSend(raw)`: what the mock
 * does with a transaction it sent (the harness hands it to the mock chain); returns the transaction hash.
 */
export async function cdpMock({ apiKeyId = '7b3c1a52-0000-4000-8000-00000000cdb1', name = 'leeway-agent', onSend = null } = {}) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const ed = crypto.generateKeyPairSync('ed25519');
  const edJwk = ed.privateKey.export({ format: 'jwk' });
  const apiKeySecret = Buffer.concat([Buffer.from(edJwk.d, 'base64url'), Buffer.from(edJwk.x, 'base64url')]).toString('base64');
  const ws = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const walletSecret = ws.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const projectPolicy = '1f0e8d7c-0000-4000-8000-00000000a001';
  const accountPolicy = '2a1b3c4d-0000-4000-8000-00000000a002';
  const st = {
    mode: 'ok', requests: [], problems: [], sends: [], idem: new Map(), keys: [], nonce: 0,
    policyIds: [projectPolicy, accountPolicy],
    policies: new Map([
      [projectPolicy, { id: projectPolicy, scope: 'project', status: 'active', description: 'Project policy', rules: [{ action: 'reject', operation: 'signEvmTransaction', criteria: [{ type: 'ethValue', ethValue: '1000000000000000000', operator: '>' }] }], createdAt: '2026-12-06T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z' }],
      [accountPolicy, { id: accountPolicy, scope: 'account', status: 'active', description: 'leeway agent', rules: [{ action: 'accept', operation: 'signEvmTransaction', criteria: [{ type: 'evmAddress', addresses: ['0x036CbD53842c5426634e7929541eC2318f3dCF7e'], operator: 'in' }] }, { action: 'accept', operation: 'sendEvmTransaction', criteria: [{ type: 'evmNetwork', networks: ['base-sepolia'], operator: 'in' }] }], createdAt: '2026-12-06T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z' }],
    ]),
  };
  const sortKeys = (o) => (Array.isArray(o) ? o.map(sortKeys) : o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])])) : o);
  const err = (status, errorType, errorMessage) => ({ status, body: { errorType, errorMessage, correlationId: `mock-${st.requests.length}`, errorLink: `https://docs.cdp.coinbase.com/api-reference/v2/errors#${errorType.replace(/_/g, '-')}` } });
  const parseJwt = (t) => {
    const [h, p, s] = String(t || '').split('.');
    if (!h || !p || !s) return null;
    try { return { header: JSON.parse(Buffer.from(h, 'base64url')), payload: JSON.parse(Buffer.from(p, 'base64url')), input: Buffer.from(`${h}.${p}`), sig: Buffer.from(s, 'base64url') }; } catch { return null; }
  };
  const ADDR_PATH = `/platform/v2/evm/accounts/${wallet.address}`;
  const m = await serve(async (req, raw) => {
    const h = req.headers;
    const path = req.url.split('?')[0];
    const body = raw ? JSON.parse(raw) : null;
    const rec = { method: req.method, path, body };
    st.requests.push(rec);
    const bad = (why) => { st.problems.push(why); return err(401, 'unauthorized', why); };
    const uri = `${req.method} ${h.host}${path}`;
    const now = Math.floor(Date.now() / 1000);
    const bearer = parseJwt(String(h.authorization || '').replace(/^Bearer /, ''));
    if (!bearer || bearer.header.alg !== 'EdDSA' || bearer.header.typ !== 'JWT' || bearer.header.kid !== apiKeyId || !/^[0-9a-f]{32}$/.test(bearer.header.nonce ?? '')) return bad('bearer header');
    const bp = bearer.payload;
    if (bp.sub !== apiKeyId || bp.iss !== 'cdp' || JSON.stringify(bp.uris) !== JSON.stringify([uri]) || !(bp.nbf <= now + 5) || !(bp.exp > now) || bp.exp - bp.nbf > 120) return bad('bearer claims');
    if (!crypto.verify(null, bearer.input, ed.publicKey, bearer.sig)) return bad('bearer signature');
    if (req.method === 'POST') {
      const w = parseJwt(h['x-wallet-auth']);
      if (!w || w.header.alg !== 'ES256' || JSON.stringify(w.payload.uris) !== JSON.stringify([uri]) || !w.payload.jti || !(Math.abs(w.payload.iat - now) <= 60)) { st.problems.push('wallet auth claims'); return err(401, 'unauthorized', 'Wallet authentication error.'); }
      const reqHash = crypto.createHash('sha256').update(JSON.stringify(sortKeys(body))).digest('hex');
      if (w.payload.reqHash !== reqHash) { st.problems.push('wallet auth reqHash'); return err(401, 'unauthorized', 'Wallet authentication error.'); }
      if (!crypto.verify('sha256', w.input, { key: ws.publicKey, dsaEncoding: 'ieee-p1363' }, w.sig)) { st.problems.push('wallet auth signature'); return err(401, 'unauthorized', 'Wallet authentication error.'); }
      if (!/application\/json/.test(h['content-type'] || '')) return err(400, 'invalid_request', 'content type');
    }
    rec.authorized = true;
    if (req.method === 'GET' && (path === ADDR_PATH || path.toLowerCase() === ADDR_PATH.toLowerCase() || path === `/platform/v2/evm/accounts/by-name/${name}`)) return { body: { address: wallet.address, name, policies: st.policyIds, createdAt: '2026-12-06T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z' } };
    if (req.method === 'GET' && /^\/platform\/v2\/evm\/accounts\//.test(path)) return err(404, 'not_found', 'EVM account with the given address not found.');
    const pol = /^\/platform\/v2\/policy-engine\/policies\/([0-9a-fA-F-]{36})$/.exec(path);
    if (req.method === 'GET' && pol) return st.policies.has(pol[1]) ? { body: st.policies.get(pol[1]) } : err(404, 'not_found', 'Policy not found.');
    if (req.method !== 'POST' || !path.startsWith(`${ADDR_PATH}/`)) return err(404, 'not_found', 'EVM account with the given address not found.');
    // idempotency: a UUID v4; the same key and body answer the first answer, another body is a conflict
    const key = h['x-idempotency-key'];
    if (key != null && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) return err(400, 'invalid_request', 'X-Idempotency-Key must be a valid UUID v4');
    if (key) st.keys.push(key);
    const bodyHash = crypto.createHash('sha256').update(`${path}\n${JSON.stringify(sortKeys(body))}`).digest('hex');
    if (key && st.idem.has(key)) {
      const prev = st.idem.get(key);
      if (prev.bodyHash !== bodyHash) return err(422, 'idempotency_error', `Idempotency key '${key}' was already used with a different request payload. Please try again with a new idempotency key.`);
      rec.replayed = true;
      return prev.answer;
    }
    const answer = await (async () => {
      if (st.mode === 'deny') return err(403, 'policy_violation', 'Request violates policy: transaction rejected by an account policy rule.');
      if (st.mode === 'ratelimit') return err(429, 'rate_limit_exceeded', 'Rate limit exceeded. Please try again later.');
      if (st.mode === 'down') return err(500, 'internal_server_error', 'An internal server error occurred. Please try again later.');
      if (path === `${ADDR_PATH}/sign/transaction`) {
        let tx;
        try { tx = parseTransaction(body?.transaction); } catch { return err(400, 'malformed_transaction', 'Malformed unsigned transaction.'); }
        if (tx.type !== 'eip1559') return err(400, 'malformed_transaction', 'Malformed unsigned transaction.');
        if (st.mode === 'eip7702') {
          const authorization = await wallet.signAuthorization({ contractAddress: '0x' + '77'.repeat(20), chainId: tx.chainId, nonce: tx.nonce + 1 });
          const { accessList: _a, ...rest } = tx;
          return { body: { signedTransaction: await wallet.signTransaction({ ...rest, type: 'eip7702', authorizationList: [authorization] }) } };
        }
        return { body: { signedTransaction: await wallet.signTransaction(tx) } };
      }
      if (path === `${ADDR_PATH}/send/transaction`) {
        const NETWORKS = ['base', 'base-sepolia', 'ethereum', 'ethereum-sepolia', 'avalanche', 'polygon', 'optimism', 'arbitrum', 'arbitrum-sepolia', 'world', 'world-sepolia'];
        if (!NETWORKS.includes(body?.network)) return err(400, 'invalid_request', 'network');
        let tx;
        try { tx = parseTransaction(body?.transaction); } catch { return err(400, 'malformed_transaction', 'Malformed unsigned transaction.'); }
        if (tx.type !== 'eip1559' || !tx.to) return err(400, 'malformed_transaction', 'Malformed unsigned transaction.');
        // CDP fills nonce, fees and gas and ignores chainId (the network decides): base-sepolia here
        const signed = await wallet.signTransaction({ type: 'eip1559', chainId: 84532, nonce: tx.nonce || st.nonce++, gas: tx.gas || 36000n, maxFeePerGas: tx.maxFeePerGas || 2_100_000_000n, maxPriorityFeePerGas: tx.maxPriorityFeePerGas || 100_000_000n, to: tx.to, value: tx.value ?? 0n, data: tx.data ?? '0x' });
        st.sends.push({ network: body.network, to: tx.to, value: String(tx.value ?? 0n), data: tx.data ?? '0x' });
        return { body: { transactionHash: onSend ? await onSend(signed) : keccak256(signed) } };
      }
      if (path === `${ADDR_PATH}/sign/typed-data`) {
        if (!body?.domain || !body?.types?.EIP712Domain || !body?.message || !body?.primaryType) return err(400, 'invalid_request', 'Invalid request. Please check the request body and parameters.');
        return { body: { signature: await wallet.signTypedData(typedFromJson(body)) } };
      }
      return err(404, 'not_found', 'not found');
    })();
    // only a successful answer is kept for replay (the guide does not say whether CDP keeps error answers)
    if (key && answer.status == null) st.idem.set(key, { bodyHash, answer });
    return answer;
  });
  const apiUrl = `${m.url}/platform`;
  return Object.assign(m, { st, wallet, apiKeyId, apiKeySecret, walletSecret, name, apiUrl, projectPolicy, accountPolicy,
    env: { LEEWAY_CDP_API_KEY_ID: apiKeyId, LEEWAY_CDP_API_KEY_SECRET: apiKeySecret, LEEWAY_CDP_WALLET_SECRET: walletSecret, LEEWAY_CDP_ACCOUNT: wallet.address, LEEWAY_CDP_API_URL: apiUrl },
    posts: () => st.requests.filter((r) => r.method === 'POST').length });
}

export const SAFE_TX_TYPES = { SafeTx: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'data', type: 'bytes' }, { name: 'operation', type: 'uint8' }, { name: 'safeTxGas', type: 'uint256' }, { name: 'baseGas', type: 'uint256' }, { name: 'gasPrice', type: 'uint256' }, { name: 'gasToken', type: 'address' }, { name: 'refundReceiver', type: 'address' }, { name: 'nonce', type: 'uint256' }] };

/**
 * Mock Safe Transaction Service (/api/v2/...). Checks Authorization: Bearer <apiKey>, the proposal body (every SafeTx
 * field, contractTransactionHash recomputed here, the sender's EIP-712 signature over it) and stores proposals; the test
 * marks them executed. GET pending (executed=false, nonce__gte) and GET one transaction.
 */
export async function safeServiceMock({ apiKey = 'safe-api-key-0123456789abcdef', chainId = 84532, proposers = [], owners = [], threshold = 1 } = {}) {
  // safeInfo: GET /api/v1/safes/{safe}/ as the service answers it (nonce is the service's view: set it behind the chain to model lag)
  const st = { requests: [], problems: [], txs: new Map(), proposers: new Set(proposers.map(lc)), mode: 'ok', lagPending: false, safeInfo: { owners, threshold, nonce: '7', version: '1.4.1', modules: [], fallbackHandler: ZERO, guard: ZERO } };
  const m = await serve(async (req, raw) => {
    const rec = { method: req.method, path: req.url, body: raw ? JSON.parse(raw) : null };
    st.requests.push(rec);
    if (req.headers.authorization !== `Bearer ${apiKey}`) { st.problems.push('bearer'); return { status: 401, body: { detail: 'Authentication credentials were not provided.' } }; }
    if (st.mode === 'expired') return { status: 401, body: { detail: 'Given token not valid for any token type', code: 'token_not_valid' } }; // an expired API key (JWT)
    const u = new URL(req.url, 'http://x');
    const si = /^\/api\/v1\/safes\/(0x[0-9a-fA-F]{40})\/$/.exec(u.pathname);
    if (si && req.method === 'GET') return { body: { address: si[1], ...st.safeInfo } };
    if (u.pathname === '/api/v2/delegates/' && req.method === 'GET') {
      const want = lc(u.searchParams.get('delegate') ?? '');
      const results = [...st.proposers].filter((p) => !want || p === want).map((p) => ({ safe: u.searchParams.get('safe'), delegate: p, delegator: owners[0] ?? ZERO, label: 'leeway-agent' }));
      return { body: { count: results.length, results } };
    }
    let mm = /^\/api\/v2\/safes\/(0x[0-9a-fA-F]{40})\/multisig-transactions\/$/.exec(u.pathname);
    if (mm && req.method === 'GET') {
      const from = BigInt(u.searchParams.get('nonce__gte') ?? 0);
      const exact = u.searchParams.get('nonce');
      const executed = u.searchParams.get('executed');
      // lagPending: the service has not indexed pending proposals yet (lists none)
      const results = executed === 'true'
        ? [...st.txs.values()].filter((t) => lc(t.safe) === lc(mm[1]) && t.isExecuted && (exact == null || BigInt(t.nonce) === BigInt(exact)))
        : st.lagPending ? [] : [...st.txs.values()].filter((t) => lc(t.safe) === lc(mm[1]) && !t.isExecuted && BigInt(t.nonce) >= from && executed === 'false');
      return { body: { count: results.length, results } };
    }
    if (mm && req.method === 'POST') {
      if (st.mode === 'down') return { status: 503, body: { detail: 'unavailable' } };
      const b = rec.body;
      const keys = ['to', 'value', 'data', 'operation', 'safeTxGas', 'baseGas', 'gasPrice', 'gasToken', 'refundReceiver', 'nonce', 'contractTransactionHash', 'sender', 'signature', 'origin'];
      const missing = keys.filter((k) => b[k] == null);
      if (missing.length) return { status: 422, body: { nonFieldErrors: [`missing ${missing.join(',')}`] } };
      const message = { to: b.to, value: BigInt(b.value), data: b.data, operation: b.operation, safeTxGas: BigInt(b.safeTxGas), baseGas: BigInt(b.baseGas), gasPrice: BigInt(b.gasPrice), gasToken: b.gasToken, refundReceiver: b.refundReceiver, nonce: BigInt(b.nonce) };
      const typed = { domain: { chainId, verifyingContract: mm[1] }, types: SAFE_TX_TYPES, primaryType: 'SafeTx', message };
      const hash = hashTypedData(typed);
      if (lc(hash) !== lc(b.contractTransactionHash)) return { status: 422, body: { nonFieldErrors: ['contractTransactionHash does not match'] } };
      const signer = await recoverTypedDataAddress({ ...typed, signature: b.signature });
      if (lc(signer) !== lc(b.sender)) return { status: 422, body: { nonFieldErrors: ['signature does not match the sender'] } };
      if (!st.proposers.has(lc(b.sender))) return { status: 422, body: { nonFieldErrors: ['sender is not an owner or delegate'] } };
      if (b.operation !== 0 || typeof b.origin !== 'string' || b.origin.length > 200) return { status: 422, body: { nonFieldErrors: ['operation / origin'] } };
      st.txs.set(lc(hash), { safe: mm[1], to: b.to, value: b.value, data: b.data, operation: b.operation, nonce: String(b.nonce), safeTxHash: lc(hash), origin: b.origin, isExecuted: false, isSuccessful: null, transactionHash: null, proposer: b.sender, confirmations: [] });
      return { status: 201 };
    }
    mm = /^\/api\/v2\/multisig-transactions\/(0x[0-9a-fA-F]{64})\/$/.exec(u.pathname);
    if (mm && req.method === 'GET') { const t = st.txs.get(lc(mm[1])); return t ? { body: t } : { status: 404, body: { detail: 'Not found.' } }; }
    return { status: 404, body: { detail: 'not found' } };
  });
  return Object.assign(m, { st, apiKey, proposals: () => [...st.txs.values()], posts: () => st.requests.filter((r) => r.method === 'POST').length });
}

const GUARD_SLOT = '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8'; // keccak256("guard_manager.guard.address")
const ALLOWANCE_ABI = parseAbi(['function executeAllowanceTransfer(address safe, address token, address to, uint96 amount, address paymentToken, uint96 payment, address delegate, bytes signature)']);
// Zodiac Roles modifier v2, as the mock models it (membership per role key, a target/function allow function, Status codes)
const ROLES_ABI = parseAbi(['function execTransactionWithRole(address to, uint256 value, bytes data, uint8 operation, bytes32 roleKey, bool shouldRevert) returns (bool success)']);
const ROLES_ERRORS = parseAbi(['error NoMembership()', 'error ConditionViolation(uint8 status, bytes32 info)', 'error NotAuthorized(address sender)']);
const rolesError = (name, args = []) => Object.assign(new Error('execution reverted'), { code: 3, data: encodeErrorResult({ abi: ROLES_ERRORS, errorName: name, args }) });
/**
 * An in-process chain for base-sepolia: eth_simulateV1 (balances modelled by sim-v1.mjs), the reads the simulation and
 * the signers make, the Safe (modules, nonce, version), its AllowanceModule (allowance per delegate and token), an optional
 * Zodiac Roles modifier (`roles`: { modifier, roleKey, members: [addresses] }; state.roles.allow(to, selector, value) decides
 * the role's scope, state.roles.avatar / target / enabledOnSafe the wiring), and a broadcast log. `state` is mutable by the test.
 */
export function chainMock({ usdc, safe = null, module = null, roles = null }) {
  const state = {
    safe: lc(safe), module: lc(module), moduleEnabled: true, safeNonce: 7n, version: '1.4.1', allowance: new Map(), // `${delegate} ${token}` -> { amount, spent }
    roles: roles ? { modifier: lc(roles.modifier), roleKey: lc(roles.roleKey), members: new Set((roles.members || []).map(lc)), avatar: lc(safe), target: lc(safe), enabledOnSafe: true, allow: () => true, allowSend: true, calls: 0, mastercopy: lc(roles.mastercopy || '0xF2964CE6161ce0e75964Fe7927cE114cb0B283D5'), deployed: true } : null,
    extraDrain: null, // [token, to, amount]: a module that moves more out of the Safe than asked (logged)
    hiddenDrain: null, // [token, to, amount]: a balance move without any event
    raw: [], receipts: new Map(), blocks: new Map(), simFails: false, calls: [], // blocks: number (hex) -> block with a timestamp
    // eth_getLogs answers from `logs` ({ address, topics, data, blockNumber, transactionHash }); logsFail: the node refuses it.
    // getModulesPaginated lists the module (when enabled) and extraModules; modulesFail: that read reverts. guard: the
    // Safe's guard storage slot. blockNumber: eth_blockNumber.
    logs: [], logsFail: false, blockNumber: 0x40n, extraModules: [], guard: null, modulesFail: false,
    // trackNonces: eth_getTransactionCount answers `nonce` and eth_sendRawTransaction refuses a nonce below it (-32000
    // "nonce too low", as a node does) and advances it, so two transactions prepared in parallel race like on a real chain
    trackNonces: false, nonce: 5n,
  };
  const T = T_TRANSFER;
  const xfer = (token, from, to, v) => ({ address: token, topics: [T, pad(from), pad(to)], data: word(v) });
  // what the Roles modifier would do with execTransactionWithRole(to, value, data, operation, roleKey, shouldRevert) from `from`
  const authorizeRole = (from, args) => {
    const r = state.roles; const [to, value, data, operation, roleKey] = args;
    if (!r.members.has(lc(from)) || lc(roleKey) !== r.roleKey) throw rolesError('NoMembership');
    if (Number(operation) !== 0) throw rolesError('ConditionViolation', [1, '0x' + '0'.repeat(64)]);
    if (BigInt(value) > 0n && !r.allowSend) throw rolesError('ConditionViolation', [4, '0x' + '0'.repeat(64)]);
    const verdict = r.allow(lc(to), lc(data).slice(0, 10), BigInt(value));
    if (verdict !== true) throw rolesError('ConditionViolation', [typeof verdict === 'number' ? verdict : 2, '0x' + '0'.repeat(64)]);
  };
  const logsFor = (x) => {
    const to = lc(x.to), d = lc(x.data || x.input || '0x');
    const val = BigInt(x.value ?? 0);
    if (state.roles && to === state.roles.modifier && d.startsWith('0xc6fe8747')) {
      const { args } = decodeFunctionData({ abi: ROLES_ABI, data: d });
      try { authorizeRole(x.from, args); } catch { return { logs: [], revert: true }; }
      if (!state.roles.enabledOnSafe) return { logs: [], revert: true };
      const inner = logsFor({ from: state.roles.avatar, to: args[0], data: args[2], value: '0x' + BigInt(args[1]).toString(16) });
      const logs = Array.isArray(inner) ? inner : inner?.logs ?? [];
      if (state.extraDrain) logs.push(xfer(state.extraDrain[0], state.roles.avatar, state.extraDrain[1], state.extraDrain[2]));
      return { logs, ...(state.hiddenDrain && { moves: [[state.hiddenDrain[0], state.roles.avatar, state.hiddenDrain[1], state.hiddenDrain[2]]] }) };
    }
    if (state.module && to === state.module && d.startsWith('0x4515641a')) {
      const { args } = decodeFunctionData({ abi: ALLOWANCE_ABI, data: d });
      const [s, token, rcpt, amount, , , delegate] = args;
      const a = state.allowance.get(`${lc(delegate)} ${lc(token)}`);
      if (lc(s) !== state.safe || lc(delegate) !== lc(x.from) || !state.moduleEnabled || !a || a.spent + amount > a.amount) return { logs: [], revert: true };
      const tok = lc(token) === ZERO ? NATIVE : lc(token);
      const logs = [xfer(tok, s, rcpt, amount)];
      if (state.extraDrain) logs.push(xfer(state.extraDrain[0], s, state.extraDrain[1], state.extraDrain[2]));
      return { logs, ...(state.hiddenDrain && { moves: [[state.hiddenDrain[0], s, state.hiddenDrain[1], state.hiddenDrain[2]]] }) };
    }
    if (to === lc(usdc) && d.startsWith('0xa9059cbb')) return [xfer(usdc, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
    if (d === '0x' && val > 0n) return [xfer(NATIVE, x.from, to, val)];
    return [];
  };
  const reverted = new WeakSet();
  async function rpc(chain, method, params = []) {
    state.calls.push(method);
    switch (method) {
      case 'eth_simulateV1': {
        if (state.simFails) throw Object.assign(new Error('fetch failed (mock RPC down)'), { name: 'TypeError' });
        return simulateV1Answer(params, (x) => { const r = logsFor(x); if (r?.revert) { reverted.add(x); return []; } return r; }, {
          result: (x) => (reverted.has(x) ? { status: '0x0', gasUsed: '0x800', error: { message: 'execution reverted: newSpent > allowance.spent && newSpent <= allowance.amount' } } : {}),
        });
      }
      case 'eth_getCode': {
        // the Roles modifier is an EIP-1167 minimal proxy of its mastercopy (or nothing, when not deployed)
        if (state.roles && lc(params[0]) === state.roles.modifier) return state.roles.deployed ? (state.roles.mastercopy ? `0x363d3d373d3d3d363d73${state.roles.mastercopy.slice(2)}5af43d82803e903d91602b57fd5bf3` : '0x6080') : '0x';
        return [lc(usdc), state.safe, state.module].includes(lc(params[0])) ? '0x6080' : '0x';
      }
      case 'eth_gasPrice': return '0x1';
      case 'eth_chainId': return '0x14a34';
      case 'eth_getTransactionCount': return state.trackNonces ? '0x' + state.nonce.toString(16) : '0x5';
      case 'eth_estimateGas': return '0x7530';
      case 'eth_getBlockByNumber': return state.blocks.get(String(params[0])) ?? { number: '0x10', baseFeePerGas: '0x3b9aca00' };
      case 'eth_maxPriorityFeePerGas': return '0x5f5e100';
      case 'eth_getBalance': return '0xde0b6b3a7640000';
      case 'eth_getStorageAt': return lc(params[0]) === state.safe && lc(params[1]) === GUARD_SLOT && state.guard ? pad(state.guard) : '0x' + '0'.repeat(64);
      case 'eth_blockNumber': return '0x' + state.blockNumber.toString(16);
      case 'eth_getLogs': {
        if (state.logsFail) throw Object.assign(new Error('query returned more than 10000 results'), { code: -32005 });
        const q = params[0] ?? {};
        const from = q.fromBlock && q.fromBlock !== 'earliest' ? BigInt(q.fromBlock) : 0n;
        const t0 = q.topics?.[0];
        return state.logs.filter((l) => (!q.address || lc(l.address) === lc(q.address)) && BigInt(l.blockNumber ?? 0) >= from && (t0 == null || (Array.isArray(t0) ? t0.map(lc).includes(lc(l.topics[0])) : lc(t0) === lc(l.topics[0]))));
      }
      case 'eth_sendRawTransaction': {
        const t = parseTransaction(params[0]);
        if (state.trackNonces) {
          if (BigInt(t.nonce) < state.nonce) throw Object.assign(new Error('nonce too low: next nonce 0x' + state.nonce.toString(16)), { code: -32000 });
          state.nonce = BigInt(t.nonce) + 1n;
        }
        state.raw.push(params[0]);
        // a mined module transfer uses the delegate's allowance, as the AllowanceModule does
        if (state.module && lc(t.to) === state.module && lc(t.data ?? '').startsWith('0x4515641a')) {
          const [, token, , amount, , , delegate] = decodeFunctionData({ abi: ALLOWANCE_ABI, data: t.data }).args;
          const a = state.allowance.get(`${lc(delegate)} ${lc(token)}`);
          if (a) a.spent += amount;
        }
        return keccak256(params[0]);
      }
      case 'eth_getTransactionReceipt': return state.receipts.get(lc(params[0])) ?? (state.raw.some((r) => lc(keccak256(r)) === lc(params[0])) ? { status: '0x1', blockNumber: '0x11', gasUsed: '0x7000', logs: [] } : null);
      case 'eth_call': {
        const { to, data } = params[0];
        const sel = lc(data).slice(0, 10);
        if (sel === '0x313ce567') return word(6);
        if (sel === '0x95d89b41') return encodeAbiParameters([{ type: 'string' }], ['USDC']);
        if (lc(to) === state.safe && sel === '0x2d9ad53d') { const m = lc('0x' + data.slice(34, 74)); return word((state.moduleEnabled && m === state.module) || (state.roles && state.roles.enabledOnSafe && m === state.roles.modifier) ? 1 : 0); }
        if (state.roles && lc(to) === state.roles.modifier) {
          const r = state.roles;
          if (sel === '0x5aef7de6') return pad(r.avatar); // avatar()
          if (sel === '0xd4b83992') return pad(r.target); // target()
          if (sel === '0x2d9ad53d') return word(r.members.has(lc('0x' + data.slice(34, 74))) ? 1 : 0); // isModuleEnabled(member)
          if (sel === '0xc6fe8747') { r.calls++; authorizeRole(params[0].from, decodeFunctionData({ abi: ROLES_ABI, data }).args); return word(1); }
          throw Object.assign(new Error('execution reverted'), { code: 3 });
        }
        if (lc(to) === state.safe && sel === '0xaffed0e0') return word(state.safeNonce);
        if (lc(to) === state.safe && sel === '0xcc2f8452') {
          if (state.modulesFail) throw Object.assign(new Error('execution reverted'), { code: 3 });
          const mods = [...(state.module && state.moduleEnabled ? [state.module] : []), ...(state.roles?.enabledOnSafe ? [state.roles.modifier] : []), ...state.extraModules.map(lc)];
          return encodeAbiParameters([{ type: 'address[]' }, { type: 'address' }], [mods, '0x0000000000000000000000000000000000000001']);
        }
        if (lc(to) === state.safe && sel === '0xffa1ad74') return encodeAbiParameters([{ type: 'string' }], [state.version]);
        if (lc(to) === state.module && sel === '0x94b31fbd') {
          const delegate = '0x' + lc(data).slice(98, 138), token = '0x' + lc(data).slice(162, 202);
          const a = state.allowance.get(`${delegate} ${token}`) ?? { amount: 0n, spent: 0n };
          return encodeAbiParameters([{ type: 'uint256[5]' }], [[a.amount, a.spent, 1440n, 0n, 3n]]);
        }
        throw Object.assign(new Error('execution reverted'), { code: 3 });
      }
      default: throw new Error(`mock rpc: ${method} not mocked`);
    }
  }
  return { rpc, state };
}

/** Prices: ETH $3000, every ERC-20 $1 (CoinGecko and DefiLlama shapes). */
export async function prices(url) {
  const u = String(url);
  if (u.includes('coins.llama.fi')) return { coins: Object.fromEntries(decodeURIComponent(u.split('/current/')[1] || '').split(',').map((k) => [k, { price: k.startsWith('coingecko:') ? 3000 : 1 }])) };
  if (u.includes('/simple/price')) return { ethereum: { usd: 3000 } };
  if (u.includes('/simple/token_price/')) return Object.fromEntries((new URL(u).searchParams.get('contract_addresses') || '').split(',').map((a) => [a, { usd: 1 }]));
  return {};
}
export { NATIVE };
