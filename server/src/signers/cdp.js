// Coinbase Developer Platform (CDP) Server Wallet v2 EVM account as the signer (LEEWAY_SIGNER=cdp, preview). REST, per
// CDP's OpenAPI spec (coinbase/cdp-sdk openapi.yaml, info.version 2.0.0) and its API reference pages on
// docs.cdp.coinbase.com, read 2026-12-06 (docs/design/signers-e2e.md, section 1.4). Nothing live was called.
//   GET  {api}/v2/evm/accounts/{address}              the account: address (checksummed), name, policies (the project-
//   GET  {api}/v2/evm/accounts/by-name/{name}         level and the account-level policy ids), createdAt, updatedAt
//   POST {api}/v2/evm/accounts/{address}/sign/transaction   { transaction: 0x RLP of an EIP-1559 transaction } ->
//                                                           { signedTransaction } (CDP does not validate the transaction)
//   POST {api}/v2/evm/accounts/{address}/send/transaction   { network, transaction } -> { transactionHash }; CDP fills
//        nonce, fees and gas when they are absent and ignores the transaction's chainId (`network` decides)
//   POST {api}/v2/evm/accounts/{address}/sign/typed-data    EIP712Message { domain, types, primaryType, message } -> { signature }
//   GET  {api}/v2/policy-engine/policies/{policyId}         a policy: scope (project | account), status (active | paused), rules
//   Authorization: Bearer <JWT signed with the API key secret>, every request (docs: api-reference/v2/authentication;
//        claims as @coinbase/cdp-sdk 1.64.0 auth/utils/jwt.js builds them: header { alg: EdDSA | ES256, kid, typ, nonce },
//        payload { sub: key id, iss: "cdp", uris: ["METHOD host/path"], iat, nbf, exp = +120 s })
//   X-Wallet-Auth: <JWT signed with the wallet secret>, on the three POSTs (ES256; { uris, reqHash, iat, nbf, jti };
//        reqHash = hex SHA-256 of the JSON body with its keys sorted recursively; valid 1 minute)
//   X-Idempotency-Key: a UUID v4 (the idempotency guide: "Any other format will be rejected"; keys live 24 hours; the
//        same key and body return the first answer, another body is 422 idempotency_error, a concurrent one 409
//        already_exists). Under a Leeway idempotency key it is derived from that key (the same call under the same key
//        always sends the same CDP key, a different call or key never does); without one, a fresh UUID per request.
// Errors are { errorType, errorMessage, correlationId?, errorLink? }. Rate limits: 429 rate_limit_exceeded, no
// Retry-After documented (500 requests per 10 s per project and operation for EVM signing, rate-limits page).
//
// Default (LEEWAY_CDP_BROADCAST=leeway): CDP signs (sign/transaction), Leeway checks the signed transaction field by field
// and its signer, then broadcasts it. LEEWAY_CDP_BROADCAST=cdp: send/transaction, CDP fills nonce and gas and broadcasts,
// and Leeway cannot compare the signed bytes (documented, as LEEWAY_PRIVY_BROADCAST=privy). CDP policies (the project
// policy and the account policy) are evaluated by CDP on every signing request.
//
// Unclear in the documentation read on 2026-12-06 (marked here, in SIGNERS.md and the design notes; the owner's live run
// settles them):
//   - the HTTP status of a policy rejection: `policy_violation` is in the ErrorType enum ("The rejected request is
//     final") but no endpoint lists the status; Leeway treats errorType policy_violation as a refusal
//     whatever the status, except a 5xx on send/transaction, which stays an unknown outcome (red team AC-C2)
//   - 429 is documented on the errors and rate-limits pages, not on the endpoints' own response lists
//   - the bearer JWT claims: the manual samples on the authentication page use `uri` (a string) and `aud: ["cdp_service"]`,
//     the SDK sends `uris` (an array) and no `aud`; Leeway follows the SDK, which the API serves today
//   - whether a 5xx from sign/transaction can leave a signature behind: CDP does not broadcast on that endpoint and returns
//     the signature only in the answer, so Leeway treats it as not sent (it broadcasts itself), as for Privy
//   - EIP-7702: CDP has a separate delegation endpoint (/v2/evm/accounts/{address}/eip7702/delegation) and the sign and
//     send endpoints say "must be an EIP-1559 dynamic fee transaction"; Leeway never calls the delegation endpoint and
//     refuses a signed transaction carrying an authorization list (common.js verifySignedTransaction)
import crypto from 'node:crypto';
import { getAddress, getTypesForEIP712Domain, serializeTransaction } from 'viem';
import { CHAINS } from '../data.js';
import { execution } from '../wallet.js';
import { idempotencyContext } from '../idempotency-context.js';
import { cdpApiKeyObject, cdpWalletKeyObject, cdpNetwork, CDP_NETWORKS } from './config.js';
import { registerSecret, providerRequest, signerError, canonicalize, prepareTransaction, serializeUnsigned, verifySignedTransaction, verifyTypedSignature, broadcast, receiptOf, sendSequentially, typedDataJson } from './common.js';

const b64url = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const hex16 = () => crypto.randomBytes(16).toString('hex');

/** A compact JWS: EdDSA (Ed25519) or ES256 (P-256, the raw r||s signature JWS requires). */
function jws(alg, key, header, payload) {
  const input = `${b64url({ alg, ...header })}.${b64url(payload)}`;
  const sig = alg === 'EdDSA' ? crypto.sign(null, Buffer.from(input), key) : crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

/** The `uris` entry of both tokens: "METHOD host/path", no scheme (exported for the tests' mock). */
export const cdpUri = (method, url) => { const u = new URL(url); return `${method.toUpperCase()} ${u.host}${u.pathname}`; };

/** The Bearer token for one request (CDP SDK 1.64.0 generateJwt). */
export function cdpBearerJwt({ alg, key }, keyId, method, url, nowSec) {
  return jws(alg, key, { kid: keyId, typ: 'JWT', nonce: hex16() }, { sub: keyId, iss: 'cdp', uris: [cdpUri(method, url)], iat: nowSec, nbf: nowSec, exp: nowSec + 120 });
}

/** reqHash of a request body: hex SHA-256 of its JSON with keys sorted recursively (CDP SDK sortKeys + authHash). */
export const cdpReqHash = (body) => crypto.createHash('sha256').update(canonicalize(body)).digest('hex');

/** The X-Wallet-Auth token for one request (CDP SDK 1.64.0 generateWalletJwt). */
export function cdpWalletJwt(walletKey, method, url, body, nowSec) {
  const hasBody = body && typeof body === 'object' && Object.values(body).some((v) => v !== undefined);
  return jws('ES256', walletKey, { typ: 'JWT' }, { uris: [cdpUri(method, url)], ...(hasBody && { reqHash: cdpReqHash(body) }), iat: nowSec, nbf: nowSec, jti: hex16() });
}

/** A UUID v4 from 16 bytes of `digest` (version and variant bits set as RFC 9562 requires). */
const uuidFrom = (digest) => {
  const b = Buffer.from(digest.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const seq = new WeakMap(); // idempotency context -> provider requests made under it so far
/**
 * X-Idempotency-Key for one CDP request. Under a Leeway idempotency key (idempotency-context.js): a UUID v4 derived from
 * the key, its scope and tool, the request's position in the call (an ERC-20 swap signs an approve, then the swap) and
 * the request line, so the same call under the same key sends the same CDP keys. Without one, a fresh random UUID.
 * Exported for the tests.
 */
export function cdpIdempotencyKey(method, path) {
  const c = idempotencyContext();
  if (!c) return crypto.randomUUID();
  const n = (seq.get(c) ?? 0) + 1;
  seq.set(c, n);
  return uuidFrom(crypto.createHash('sha256').update(`leeway-cdp-idempotency/v1\n${c.scope}\n${c.tool}\n${c.key}\n${n}\n${method} ${path}`).digest());
}

const isPolicyViolation = (e) => e?.providerCode === 'policy_violation';
// the per-request JWTs are bearer credentials for two minutes: an error that echoes one back never carries it further
const JWT_RE = /eyJ[\w-]{6,}(?:\.[\w-]*){0,2}/g; // whole or cut short by the error's length limit
const scrubTokens = (e) => { if (e && typeof e.message === 'string') e.message = e.message.replace(JWT_RE, '[redacted]'); return e; };

export function cdpSigner(cfg, d) {
  registerSecret(cfg.apiKeySecret); registerSecret(cfg.walletSecret);
  for (const line of String(cfg.apiKeySecret).split('\n')) if (!/-----/.test(line)) registerSecret(line.trim());
  const apiKey = cdpApiKeyObject(cfg.apiKeySecret);
  const walletKey = cdpWalletKeyObject(cfg.walletSecret);
  const host = new URL(cfg.apiUrl).host;
  const nowSec = () => Math.floor(d.now() / 1000);
  let account = null;

  const get = (path) => {
    const url = `${cfg.apiUrl}${path}`;
    return providerRequest(d.fetch, url, { headers: { Accept: 'application/json', Authorization: `Bearer ${cdpBearerJwt(apiKey, cfg.apiKeyId, 'GET', url, nowSec())}` }, label: 'CDP', timeoutMs: d.providerTimeoutMs })
      .catch((e) => { throw scrubTokens(e); });
  };
  /** One signing POST, with both tokens and the idempotency key; throws the providerRequest error unchanged. */
  const post = (path, body) => {
    const url = `${cfg.apiUrl}${path}`;
    const t = nowSec();
    const headers = {
      'Content-Type': 'application/json', Accept: 'application/json',
      Authorization: `Bearer ${cdpBearerJwt(apiKey, cfg.apiKeyId, 'POST', url, t)}`,
      'X-Wallet-Auth': cdpWalletJwt(walletKey, 'POST', url, body, t),
      'X-Idempotency-Key': cdpIdempotencyKey('POST', new URL(url).pathname),
    };
    return providerRequest(d.fetch, url, { method: 'POST', headers, body: canonicalize(body), label: 'CDP', timeoutMs: d.providerTimeoutMs })
      .catch((e) => { throw scrubTokens(e); });
  };

  /** GET the account once (by address or by name); 'not_sent' on any failure. */
  async function readAccount() {
    if (account) return account;
    const path = cfg.accountIsAddress ? `/v2/evm/accounts/${cfg.account}` : `/v2/evm/accounts/by-name/${encodeURIComponent(cfg.account)}`;
    const r = await get(path).catch((e) => { throw signerError(`could not read the CDP account: ${e.message}`, 'not_sent', { status: e.status }); });
    const a = r.json;
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(a?.address))) throw signerError(`CDP answered without an EVM account address for ${cfg.account}`, 'not_sent');
    if (cfg.accountIsAddress && a.address.toLowerCase() !== cfg.account.toLowerCase()) throw signerError(`CDP returned account ${a.address} for ${cfg.account}: refused`, 'not_sent');
    account = { ...a, address: getAddress(a.address) };
    return account;
  }

  /** The CDP network of a Leeway chain, or a local refusal before any request (nothing signed, reservation released). */
  function networkOf(chain) {
    const n = cdpNetwork(chain);
    if (!n) throw signerError(`the cdp signer does not sign on ${chain}: CDP's v2 EVM networks are ${Object.values(CDP_NETWORKS).join(', ')} (refused locally, nothing was sent to CDP)`, 'not_sent', { kind: 'unsupported_network' });
    return n;
  }

  /** A signing request whose failure leaves nothing on the network (Leeway broadcasts itself, or nothing broadcasts). */
  const signRequest = (path, body) => post(path, body).catch((e) => {
    e.broadcast = 'not_sent';
    if (isPolicyViolation(e)) e.message = `${e.message} (a CDP policy refused it: nothing was signed)`;
    throw e;
  });

  const signer = {
    name: 'cdp',
    preview: true,
    capabilities: { sendTransaction: true, signTransaction: true, signTypedData: true, batch: 'sequential', swaps: true, x402: true, mpp: true, transfersOnly: false, proposes: false },
    describe: () => ({ signer: 'cdp', preview: true, account: cfg.account, api_key_id: `${cfg.apiKeyId.slice(0, 8)}…`, broadcast: cfg.broadcast === 'cdp' ? 'cdp (send/transaction)' : 'leeway (sign/transaction, checked, then broadcast)', api: host }),
    async getAddress() { return (await readAccount()).address; },
    /**
     * doctor: the API key, the account and the CDP policies that apply to it, from GET requests only. Signs nothing
     * (the wallet secret is only checked by CDP on a signing request, so it is not tested here). Returns
     * [{status: 'ok'|'warn'|'bad', text, fix?}].
     */
    async probe(chain) {
      let a;
      try { a = await readAccount(); } catch (e) {
        const auth = e?.status === 401 || e?.status === 403;
        return [{ status: 'bad', text: `cdp: ${e.message}`, fix: auth ? 'LEEWAY_CDP_API_KEY_ID / LEEWAY_CDP_API_KEY_SECRET were refused: create a Secret API key in the CDP portal (Ed25519) and copy both again' : e?.status === 404 ? 'LEEWAY_CDP_ACCOUNT is not an EVM account of this CDP project (an address or an account name)' : 'check LEEWAY_CDP_API_URL and that api.cdp.coinbase.com is reachable' }];
      }
      const out = [{ status: 'ok', text: `cdp: account ${a.name ? `${a.name} ` : ''}is ${a.address}, API key accepted, nothing signed` }];
      if (cfg.accountIsAddress) out.push({ status: 'ok', text: 'cdp: the address CDP returned matches LEEWAY_CDP_ACCOUNT' });
      const chains = [...new Set([...(execution.chains?.length ? execution.chains : []), ...(chain ? [chain] : [])])];
      const off = chains.filter((c) => !cdpNetwork(c));
      const on = chains.filter((c) => cdpNetwork(c));
      if (on.length) out.push({ status: 'ok', text: `cdp: signs on ${on.map((c) => `${c} (CDP network ${cdpNetwork(c)})`).join(', ')}` });
      if (off.length) out.push({ status: on.length ? 'warn' : 'bad', text: `cdp: ${off.join(', ')} ${off.length === 1 ? 'is' : 'are'} not a CDP v2 EVM network: every request there is refused locally`, fix: `CDP networks Leeway maps: ${Object.keys(CDP_NETWORKS).join(', ')}` });
      const ids = Array.isArray(a.policies) ? a.policies.filter((p) => typeof p === 'string') : [];
      if (!ids.length) { out.push({ status: 'warn', text: 'cdp: no CDP policy applies to the account: CDP enforces nothing provider-side if the credentials leak', fix: 'create an account policy that mirrors the limits (network, recipients, value per transaction) and attach it: docs/SIGNERS.md' }); return out; }
      const op = cfg.broadcast === 'cdp' ? 'sendEvmTransaction' : 'signEvmTransaction';
      let covered = false;
      for (const id of ids.slice(0, 5)) {
        let p;
        try { p = (await get(`/v2/policy-engine/policies/${encodeURIComponent(id)}`)).json; } catch (e) { out.push({ status: 'warn', text: `cdp: policy ${id.slice(0, 8)}… could not be read (${e.message.slice(0, 120)})`, fix: 'the API key needs read access to the Policy Engine to show the policy here; CDP still evaluates it' }); continue; }
        const rules = Array.isArray(p?.rules) ? p.rules : [];
        const ops = [...new Set(rules.map((r) => r?.operation).filter(Boolean))];
        if (ops.includes(op)) covered = p?.status !== 'paused' || covered;
        if (p?.status === 'paused') out.push({ status: 'warn', text: `cdp: ${p.scope ?? '?'} policy ${id.slice(0, 8)}… is paused: CDP skips it as if it were not attached`, fix: 'resume the policy in the CDP portal' });
        else out.push({ status: 'ok', text: `cdp: ${p?.scope ?? '?'} policy ${id.slice(0, 8)}…${p?.description ? ` (${String(p.description).slice(0, 50)})` : ''}: ${rules.length} rule(s)${ops.length ? ` for ${ops.join(', ')}` : ''} (evaluated by CDP on every request)` });
      }
      // CDP: with no rule for an operation in either policy, the operation is accepted (policies overview, read 2026-12-06)
      if (!covered) out.push({ status: 'warn', text: `cdp: no active CDP policy has a rule for ${op} (the operation Leeway uses with LEEWAY_CDP_BROADCAST=${cfg.broadcast}): CDP accepts it unrestricted`, fix: `add ${op} rules to the account policy: docs/SIGNERS.md` });
      return out;
    },
    async signTransaction(chain, call) {
      networkOf(chain);
      const from = await signer.getAddress(chain);
      const tx = await prepareTransaction(d.rpc, chain, { from, ...call });
      if (tx.type !== 'eip1559') throw signerError(`CDP signs EIP-1559 transactions only, and ${chain} has no base fee: refused locally, nothing was sent to CDP`, 'not_sent');
      const r = await signRequest(`/v2/evm/accounts/${from}/sign/transaction`, { transaction: serializeUnsigned(tx) });
      const signed = String(r.json?.signedTransaction ?? '');
      if (!/^0x[0-9a-fA-F]+$/.test(signed)) throw signerError('CDP returned no signed transaction', 'not_sent');
      // the bytes CDP signed must be the transaction Leeway prepared: same type (no EIP-7702 authorization list, no
      // access list, no blob field), chain, nonce, recipient, value, calldata, gas and fees, and signed by the account
      await verifySignedTransaction(signed, tx, from);
      return signed;
    },
    async sendTransaction(chain, call) {
      if (cfg.broadcast === 'cdp') {
        const network = networkOf(chain);
        const from = await signer.getAddress(chain);
        // the minimal EIP-1559 transaction CDP's send endpoint documents (nonce, fees and gas left to CDP), serialized as
        // the CDP SDK does; chainId is ignored by CDP (`network` decides) and set to the chain's id for readability
        const transaction = serializeTransaction({ type: 'eip1559', chainId: CHAINS[chain].id, to: getAddress(call.to), value: BigInt(call.valueWei ?? 0n), data: call.data || '0x' });
        let r;
        try { r = await post(`/v2/evm/accounts/${from}/send/transaction`, { network, transaction }); } catch (e) {
          // CDP may have sent it: no answer and any 5xx are unknown outcomes whatever the errorType says (a 5xx body is
          // not a reliable verdict; CDP's errors guide: "treat the operation's status as unknown"), counted
          if (e.kind === 'no_answer' || e.status >= 500) { e.broadcast = 'maybe'; e.message = `${e.message} (outcome unknown: CDP may have sent it)`; }
          else if (isPolicyViolation(e)) { e.broadcast = 'not_sent'; e.message = `${e.message} (a CDP policy refused it: nothing was signed or sent)`; }
          // 422 transaction_simulation_failed: "the pre-broadcast simulation ... predicted a revert. No transaction was
          // submitted and no gas was spent" (ErrorType in CDP's OpenAPI spec, github.com/coinbase/cdp-sdk openapi.yaml,
          // and https://docs.cdp.coinbase.com/api-reference/v2/errors, read 2026-12-06): nothing sent
          else if (e.status === 422 && e.providerCode === 'transaction_simulation_failed') { e.broadcast = 'not_sent'; e.message = `${e.message} (CDP's pre-broadcast simulation predicted a revert: nothing was submitted)`; }
          // 408 timed_out and an idempotency conflict (409: the same key is still processing; 422 idempotency_error: the
          // key was used for another body) may hide a transaction sent under this key: unknown outcomes, counted
          else if ([408, 409, 422].includes(e.status)) { e.broadcast = 'maybe'; e.message = `${e.message} (outcome unknown: CDP may have sent a transaction under this idempotency key)`; }
          throw e;
        }
        const hash = String(r.json?.transactionHash ?? '');
        if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw signerError('CDP accepted send/transaction but returned no transaction hash', 'maybe');
        return receiptOf(d.rpc, chain, hash, { account: 'cdp', ...d.receipt });
      }
      const signed = await signer.signTransaction(chain, call);
      const hash = await broadcast(d.rpc, chain, signed);
      return receiptOf(d.rpc, chain, hash, { account: 'cdp', ...d.receipt });
    },
    sendCalls: (chain, calls) => sendSequentially(signer, chain, calls),
    async signTypedData(chain, typed) {
      networkOf(chain);
      const from = await signer.getAddress(chain);
      const types = { EIP712Domain: getTypesForEIP712Domain({ domain: typed.domain }), ...typed.types };
      const r = await signRequest(`/v2/evm/accounts/${from}/sign/typed-data`, typedDataJson({ domain: typed.domain, types, primaryType: typed.primaryType, message: typed.message }));
      return verifyTypedSignature(typed, String(r.json?.signature ?? ''), from);
    },
  };
  return signer;
}
