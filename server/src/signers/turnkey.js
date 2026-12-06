// Turnkey wallet account as the signer (LEEWAY_SIGNER=turnkey). REST, per Turnkey's API reference (read 2026-12-04,
// re-checked 2026-12-06, docs/design/signers-e2e.md):
//   POST {api}/public/v1/submit/sign_transaction   type ACTIVITY_TYPE_SIGN_TRANSACTION_V2, parameters { signWith,
//        unsignedTransaction (hex, no 0x), type: TRANSACTION_TYPE_ETHEREUM } -> activity.result.signTransactionResult
//   POST {api}/public/v1/submit/sign_raw_payload   type ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2, parameters { signWith, payload,
//        encoding: PAYLOAD_ENCODING_EIP712, hashFunction: HASH_FUNCTION_NO_OP } -> activity.result.signRawPayloadResult {r,s,v}
//        (the payload is the serialized typed data, as @turnkey/viem sends it, so Turnkey policies can read eth.eip_712.*)
//   POST {api}/public/v1/query/get_activity        { organizationId, activityId }: polled while an activity is pending
//   POST {api}/public/v1/query/whoami              { organizationId } -> { organizationId, organizationName, userId,
//        username }: the stamp and the organization checked without signing anything (doctor)
//   X-Stamp: base64url(JSON { publicKey, scheme: SIGNATURE_SCHEME_TK_API_P256, signature }), signature = hex DER ECDSA
//        P-256 / SHA-256 over the exact request body (@turnkey/api-key-stamper).
// Activity statuses (get_activity reference): CREATED and PENDING are waited for; COMPLETED carries the result; FAILED and
// REJECTED signed nothing; CONSENSUS_NEEDED and AUTHENTICATORS_NEEDED wait for a human in Turnkey (the signature may
// exist there later). The reference example nests the result once more (activity.result.activity.result.…): both
// shapes are read. Turnkey signs, Leeway checks the signed transaction field by field and its signer, then broadcasts
// it. Turnkey policies (eth.tx.*, eth.eip_712.*, consensus) are evaluated by Turnkey on every activity.
import { serializeTypedData, getTypesForEIP712Domain } from 'viem';
import { turnkeyKeyObject } from './config.js';
import crypto from 'node:crypto';
import { registerSecret, providerRequest, signerError, prepareTransaction, serializeUnsigned, verifySignedTransaction, verifyTypedSignature, broadcast, receiptOf, sendSequentially } from './common.js';

export const TURNKEY_STAMP_SCHEME = 'SIGNATURE_SCHEME_TK_API_P256';
const DONE = 'ACTIVITY_STATUS_COMPLETED';
const WAITING = new Set(['ACTIVITY_STATUS_CREATED', 'ACTIVITY_STATUS_PENDING']);
/** Statuses where a human in Turnkey decides later: the signature may come to exist there without Leeway. */
const HUMAN = new Set(['ACTIVITY_STATUS_CONSENSUS_NEEDED', 'ACTIVITY_STATUS_AUTHENTICATORS_NEEDED']);
/** An activity's result, whichever of the two documented nestings the answer uses. */
const resultOf = (a) => (a?.result?.signTransactionResult || a?.result?.signRawPayloadResult ? a.result : a?.result?.activity?.result ?? a?.activity?.result ?? a?.result ?? {});

/** The X-Stamp header value for `body` (exported for the tests' mock to verify against). */
export function turnkeyStamp(keyObject, publicKey, body) {
  const signature = crypto.sign('sha256', Buffer.from(body), keyObject).toString('hex'); // DER for EC keys
  return Buffer.from(JSON.stringify({ publicKey, scheme: TURNKEY_STAMP_SCHEME, signature })).toString('base64url');
}

export function turnkeySigner(cfg, d) {
  registerSecret(cfg.apiPrivateKey);
  const key = turnkeyKeyObject(cfg.apiPublicKey, cfg.apiPrivateKey);
  const post = async (path, obj) => {
    const body = JSON.stringify(obj);
    return providerRequest(d.fetch, `${cfg.apiUrl}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Stamp': turnkeyStamp(key, cfg.apiPublicKey, body) }, body, label: 'Turnkey', timeoutMs: d.providerTimeoutMs });
  };
  /**
   * Runs one activity and returns its result. Nothing Turnkey does broadcasts (Leeway broadcasts), so a refusal or a
   * failure is 'not_sent'; an activity still waiting for consensus is 'maybe': once approved in Turnkey, the signed
   * transaction exists there, and anyone with API access to the organization could read and broadcast it. A submit that
   * got no answer, or a 5xx, is 'maybe' as well: Turnkey may have created and completed the activity.
   */
  async function activity(path, type, parameters) {
    let a;
    try { a = (await post(`/public/v1/submit/${path}`, { type, timestampMs: String(d.now()), organizationId: cfg.organizationId, parameters })).json?.activity; }
    catch (e) { if (e.broadcast !== 'maybe') e.broadcast = 'not_sent'; throw e; }
    for (let i = 0; a && WAITING.has(a.status) && i < (d.turnkeyPolls ?? 10); i++) {
      await new Promise((ok) => setTimeout(ok, d.turnkeyPollMs ?? 1000));
      a = (await post('/public/v1/query/get_activity', { organizationId: cfg.organizationId, activityId: a.id }).catch(() => ({ json: { activity: a } }))).json?.activity ?? a;
    }
    if (a?.status === DONE) return resultOf(a);
    if (HUMAN.has(a?.status) || WAITING.has(a?.status)) throw signerError(`Turnkey activity ${a.id} needs a human in Turnkey (${a.status}): a Turnkey policy requires consensus or another authenticator. Nothing was broadcast by Leeway, but if it is approved in Turnkey the signature will exist there`, 'maybe');
    if (a?.status === 'ACTIVITY_STATUS_REJECTED') throw signerError(`Turnkey did not sign: an approver rejected the activity${a?.failure?.message ? ` (${a.failure.message})` : ''}`, 'not_sent');
    throw signerError(`Turnkey did not sign (${a?.status ?? 'no activity in the answer'}${a?.failure?.message ? `: ${a.failure.message}` : ''})`, 'not_sent');
  }

  const signer = {
    name: 'turnkey',
    capabilities: { sendTransaction: true, signTransaction: true, signTypedData: true, batch: 'sequential', swaps: true, x402: true, mpp: true, transfersOnly: false, proposes: false },
    describe: () => ({ signer: 'turnkey', organization_id: cfg.organizationId, sign_with: cfg.signWith, api_public_key: `${cfg.apiPublicKey.slice(0, 10)}…`, api: new URL(cfg.apiUrl).host }),
    getAddress: async () => cfg.signWith,
    /**
     * doctor: the API key stamp and the organization, checked with the read-only `whoami` query. Signs nothing, creates
     * no activity. Returns [{status: 'ok'|'warn'|'bad', text, fix?}].
     */
    async probe() {
      let r;
      try { r = (await post('/public/v1/query/whoami', { organizationId: cfg.organizationId })).json; }
      catch (e) {
        const auth = e?.status === 401 || e?.status === 403;
        return [{ status: 'bad', text: `turnkey: whoami refused (${e.message})`, fix: auth ? 'the API key pair is not a user of this organization, or it expired: create an API-only user with a P-256 key in the Turnkey dashboard and set LEEWAY_TURNKEY_API_PUBLIC_KEY / LEEWAY_TURNKEY_API_PRIVATE_KEY' : 'check LEEWAY_TURNKEY_API_URL and that api.turnkey.com is reachable' }];
      }
      const out = [];
      if (String(r?.organizationId ?? '').toLowerCase() !== cfg.organizationId.toLowerCase()) out.push({ status: 'bad', text: `turnkey: whoami answered for organization ${String(r?.organizationId ?? '?').slice(0, 12)}…, not LEEWAY_TURNKEY_ORGANIZATION_ID`, fix: 'use the sub-organization id the wallet lives in' });
      else out.push({ status: 'ok', text: `turnkey: API user ${r.username ?? r.userId ?? '?'} of ${r.organizationName ?? cfg.organizationId} (stamp accepted, nothing signed)` });
      out.push({ status: 'ok', text: `turnkey: signs with ${cfg.signWith}; policies, consensus and the account itself are checked by Turnkey on the first signing activity (docs/SIGNERS.md)` });
      return out;
    },
    async signTransaction(chain, call) {
      const from = cfg.signWith;
      const tx = await prepareTransaction(d.rpc, chain, { from, ...call });
      const r = await activity('sign_transaction', 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2', { signWith: from, unsignedTransaction: serializeUnsigned(tx).slice(2), type: 'TRANSACTION_TYPE_ETHEREUM' });
      // the reference does not say whether the hex carries 0x: both are read, as @turnkey/viem does
      const raw = String(r.signTransactionResult?.signedTransaction ?? '');
      if (!/^(0x)?[0-9a-fA-F]+$/.test(raw)) throw signerError('Turnkey returned no signed transaction', 'not_sent');
      const signed = raw.startsWith('0x') ? raw : `0x${raw}`;
      await verifySignedTransaction(signed, tx, from);
      return signed;
    },
    async sendTransaction(chain, call) {
      const signed = await signer.signTransaction(chain, call);
      const hash = await broadcast(d.rpc, chain, signed);
      return receiptOf(d.rpc, chain, hash, { account: 'turnkey', ...d.receipt });
    },
    sendCalls: (chain, calls) => sendSequentially(signer, chain, calls),
    async signTypedData(chain, typed) {
      // the domain types must be part of the payload (serializeTypedData drops a domain without them), as viem's
      // signTypedData action adds them before @turnkey/viem serializes
      const full = { ...typed, types: { EIP712Domain: getTypesForEIP712Domain({ domain: typed.domain }), ...typed.types } };
      const r = await activity('sign_raw_payload', 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2', { signWith: cfg.signWith, payload: serializeTypedData(full), encoding: 'PAYLOAD_ENCODING_EIP712', hashFunction: 'HASH_FUNCTION_NO_OP' });
      const s = r.signRawPayloadResult ?? {};
      const hex = (x) => String(x ?? '').replace(/^0x/, '').padStart(64, '0');
      if (!/^[0-9a-fA-F]{1,64}$/.test(String(s.r ?? '').replace(/^0x/, '')) || !/^[0-9a-fA-F]{1,64}$/.test(String(s.s ?? '').replace(/^0x/, ''))) throw signerError('Turnkey returned no signature', 'not_sent');
      const v = Number.parseInt(String(s.v ?? '0'), 16);
      const sig = `0x${hex(s.r)}${hex(s.s)}${(v < 27 ? v + 27 : v).toString(16).padStart(2, '0')}`;
      return verifyTypedSignature(typed, sig, cfg.signWith);
    },
  };
  return signer;
}
