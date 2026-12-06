// Privy server wallet as the signer (LEEWAY_SIGNER=privy). REST, per Privy's API reference (read 2026-12-04):
//   GET  {api}/v1/wallets/{wallet_id}                          the wallet (address, chain_type)
//   POST {api}/v1/wallets/{wallet_id}/rpc                      eth_signTransaction | eth_sendTransaction | eth_signTypedData_v4
//   Authorization: Basic base64(app_id:app_secret), privy-app-id: <app id>
//   privy-authorization-signature (when the wallet has an owner / key quorum): base64 DER ECDSA P-256 / SHA-256 over the
//   RFC 8785 canonical JSON of { version: 1, method, url, body, headers: { privy-app-id, privy-idempotency-key?,
//   privy-request-expiry? } }, signed with the authorization key ("wallet-auth:" + base64 PKCS#8).
// Default (LEEWAY_PRIVY_BROADCAST=leeway): Privy signs with eth_signTransaction, Leeway checks the signed transaction
// field by field and its signer, then broadcasts it. LEEWAY_PRIVY_BROADCAST=privy: eth_sendTransaction, Privy fills
// nonce and gas and broadcasts. Privy policies attached to the wallet are evaluated by Privy on every request.
import crypto from 'node:crypto';
import { getAddress, getTypesForEIP712Domain } from 'viem';
import { CHAINS } from '../data.js';
import { privyAuthKeyObject } from './config.js';
import { registerSecret, providerRequest, signerError, canonicalize, prepareTransaction, verifySignedTransaction, verifyTypedSignature, broadcast, receiptOf, sendSequentially, typedDataJson, toHex } from './common.js';

/** The privy-authorization-signature value for one request (exported for the tests' mock to verify against). */
export function privyAuthorizationSignature(keyObject, { method, url, body, headers }) {
  const payload = { version: 1, method, url, body, headers };
  return crypto.sign('sha256', Buffer.from(canonicalize(payload)), keyObject).toString('base64');
}

export function privySigner(cfg, d) {
  const basic = Buffer.from(`${cfg.appId}:${cfg.appSecret}`).toString('base64');
  registerSecret(basic); registerSecret(cfg.appSecret); if (cfg.authorizationKey) registerSecret(cfg.authorizationKey.replace(/^wallet-auth:/, ''));
  const authKey = cfg.authorizationKey ? privyAuthKeyObject(cfg.authorizationKey) : null;
  let address = null;

  async function rpcCall(body) {
    const url = `${cfg.apiUrl}/v1/wallets/${encodeURIComponent(cfg.walletId)}/rpc`;
    // signed requests expire after a minute, and the idempotency key makes a retried request run once
    const privyHeaders = { 'privy-app-id': cfg.appId, 'privy-idempotency-key': crypto.randomUUID(), 'privy-request-expiry': String(d.now() + 60_000) };
    const headers = { ...privyHeaders, Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' };
    if (authKey) headers['privy-authorization-signature'] = privyAuthorizationSignature(authKey, { method: 'POST', url, body, headers: privyHeaders });
    // only eth_sendTransaction broadcasts: any other failure leaves nothing on the network (Leeway broadcasts itself)
    const r = await providerRequest(d.fetch, url, { method: 'POST', headers, body: JSON.stringify(body), label: 'Privy' })
      .catch((e) => { if (body.method !== 'eth_sendTransaction') e.broadcast = 'not_sent'; throw e; });
    if (r.json?.method !== body.method || !r.json?.data) throw signerError(`Privy answered ${body.method} without data`, body.method === 'eth_sendTransaction' ? 'maybe' : 'not_sent');
    return r.json.data;
  }

  const signer = {
    name: 'privy',
    capabilities: { sendTransaction: true, signTransaction: true, signTypedData: true, batch: 'sequential', swaps: true, x402: true, mpp: true, transfersOnly: false, proposes: false },
    describe: () => ({ signer: 'privy', wallet_id: cfg.walletId, app_id: cfg.appId, authorization_key: Boolean(authKey), broadcast: cfg.broadcast === 'privy' ? 'privy (eth_sendTransaction)' : 'leeway (eth_signTransaction, checked, then broadcast)', api: new URL(cfg.apiUrl).host }),
    async getAddress() {
      if (address) return address;
      const r = await providerRequest(d.fetch, `${cfg.apiUrl}/v1/wallets/${encodeURIComponent(cfg.walletId)}`, { headers: { 'privy-app-id': cfg.appId, Authorization: `Basic ${basic}` }, label: 'Privy' })
        .catch((e) => { throw signerError(`could not read the Privy wallet: ${e.message}`, 'not_sent'); });
      const w = r.json;
      if (w?.chain_type !== 'ethereum' || !/^0x[0-9a-fA-F]{40}$/.test(String(w?.address))) throw signerError(`Privy wallet ${cfg.walletId} is not an Ethereum wallet`, 'not_sent');
      address = getAddress(w.address);
      return address;
    },
    async signTransaction(chain, call) {
      const from = await signer.getAddress(chain);
      const tx = await prepareTransaction(d.rpc, chain, { from, ...call });
      const t = {
        from, to: tx.to, data: tx.data, value: toHex(tx.value), chain_id: tx.chainId, nonce: toHex(tx.nonce), gas_limit: toHex(tx.gas),
        ...(tx.type === 'eip1559' ? { type: 2, max_fee_per_gas: toHex(tx.maxFeePerGas), max_priority_fee_per_gas: toHex(tx.maxPriorityFeePerGas) } : { type: 0, gas_price: toHex(tx.gasPrice) }),
      };
      const data = await rpcCall({ method: 'eth_signTransaction', params: { transaction: t } });
      const signed = String(data.signed_transaction ?? '');
      if (!/^0x[0-9a-fA-F]+$/.test(signed)) throw signerError('Privy returned no signed transaction', 'not_sent');
      await verifySignedTransaction(signed, tx, from);
      return signed;
    },
    async sendTransaction(chain, call) {
      if (cfg.broadcast === 'privy') {
        const data = await rpcCall({ method: 'eth_sendTransaction', caip2: `eip155:${CHAINS[chain].id}`, chain_type: 'ethereum', params: { transaction: { to: getAddress(call.to), data: call.data || '0x', value: toHex(call.valueWei ?? 0n), chain_id: CHAINS[chain].id } } });
        if (!/^0x[0-9a-fA-F]{64}$/.test(String(data.hash ?? ''))) throw signerError('Privy accepted eth_sendTransaction but returned no transaction hash', 'maybe');
        return receiptOf(d.rpc, chain, data.hash, { account: 'privy', ...d.receipt });
      }
      const signed = await signer.signTransaction(chain, call);
      const hash = await broadcast(d.rpc, chain, signed);
      return receiptOf(d.rpc, chain, hash, { account: 'privy', ...d.receipt });
    },
    sendCalls: (chain, calls) => sendSequentially(signer, chain, calls),
    async signTypedData(chain, typed) {
      const from = await signer.getAddress(chain);
      const types = { EIP712Domain: getTypesForEIP712Domain({ domain: typed.domain }), ...typed.types };
      const data = await rpcCall({ method: 'eth_signTypedData_v4', params: { typed_data: typedDataJson({ domain: typed.domain, types, message: typed.message, primary_type: typed.primaryType }) } });
      return verifyTypedSignature(typed, String(data.signature ?? ''), from);
    },
  };
  return signer;
}
