// Circle developer-controlled wallet as the signer (LEEWAY_SIGNER=circle, preview behind LEEWAY_CIRCLE=preview).
// Leeway decides, Circle signs: every Leeway check (policy, budgets, sessions, grants, approvals, the reservation and the
// ledger) has passed before a request reaches this module. REST, per Circle's developer-controlled wallets API, read
// 2026-12-13 (https://developers.circle.com/openapi/developer-controlled-wallets.yaml and
// https://developers.circle.com/wallets/dev-controlled/entity-secret-management.md). Nothing live was called.
//   GET  {api}/v1/w3s/wallets/{id}                     WalletResponse { data: { wallet: { id, address, blockchain,
//                                                      state LIVE | FROZEN, custodyType, accountType EOA | SCA, ... } } }
//   GET  {api}/v1/w3s/config/entity/publicKey          { data: { publicKey } } (the entity RSA public key, PEM)
//   POST {api}/v1/w3s/developer/sign/typedData         { walletId, data: <EIP-712 typed data as a JSON string>,
//                                                      entitySecretCiphertext, memo? } -> SignatureResponse
//                                                      { data: { signature } }
//   Authorization: Bearer <API key, "PREFIX:ID:SECRET">  (components.securitySchemes.BearerAuth)
//   entitySecretCiphertext: the 32 raw bytes of the hex entity secret, RSA-OAEP with SHA-256 for both the OAEP hash and
//   MGF1, base64; single use ("Re-encrypt the secret for each request; do not reuse a ciphertext"), so every signing
//   request carries a fresh one.
//
// Failing closed: every local check (wallet type and state, the pinned address, the chain the wallet serves, the domain's
// chainId, the entity key) runs before the signing request, and a failure there signs nothing ('not_sent'). After the
// request was sent, only Circle's explicit refusal (HTTP 4xx) means nothing was signed; a timeout, a reset connection or a
// 5xx is 'maybe', so the executor records the payment against the limits. A success answer without a usable signature
// (none, not hex, or one that does not recover to the wallet) is 'maybe' too, and that signature is never used.
//
// What this signer does: typed data only (x402 exact / upto, Circle Gateway batched x402, MPP charge). Transactions are
// refused locally ('not_sent'): Circle's sign/transaction for EVM needs `EVM` / `EVM-TESTNET` wallets and its own
// transaction JSON; that path is not part of the preview. Every signature is checked to recover to the wallet address
// before it leaves this module (common.js verifyTypedSignature), so an SCA wallet (ERC-1271, which Circle Gateway does
// not accept) or a wrong wallet signs nothing that Leeway uses.
//
// Which chains a wallet signs for: a wallet created on one blockchain (BASE-SEPOLIA, ARC-TESTNET, ...) is used for that
// chain only, a wallet on the multi-chain EVM / EVM-TESTNET blockchains for every mainnet / testnet Leeway chain with
// a Circle blockchain. Whether Circle refuses typed data whose domain chainId differs from a single-chain wallet's
// blockchain is not documented (docs/integrations/CIRCLE.md, open questions): Leeway refuses that case locally instead.
import crypto from 'node:crypto';
import { getAddress, getTypesForEIP712Domain } from 'viem';
import { CHAINS } from '../data.js';
import { registerSecret, providerRequest, signerError, verifyTypedSignature, typedDataJson } from './common.js';

export const CIRCLE_API = 'https://api.circle.com';
// Leeway chain -> Circle `Blockchain` enum value (developer-controlled-wallets.yaml, components.schemas.Blockchain)
export const CIRCLE_BLOCKCHAINS = Object.freeze({
  ethereum: 'ETH', sepolia: 'ETH-SEPOLIA', avalanche: 'AVAX', polygon: 'MATIC', 'polygon-amoy': 'MATIC-AMOY', arbitrum: 'ARB',
  optimism: 'OP', base: 'BASE', 'base-sepolia': 'BASE-SEPOLIA', arc: 'ARC', 'arc-testnet': 'ARC-TESTNET',
});
export const circleBlockchain = (chain) => (typeof chain === 'string' && Object.hasOwn(CIRCLE_BLOCKCHAINS, chain) ? CIRCLE_BLOCKCHAINS[chain] : null);

/** The entitySecretCiphertext for one request (exported for the tests' mock to decrypt). */
export function circleEntitySecretCiphertext(entitySecretHex, publicKeyPem) {
  const secret = Buffer.from(entitySecretHex, 'hex');
  if (secret.length !== 32) throw signerError('LEEWAY_CIRCLE_ENTITY_SECRET must be 32 bytes (64 hex characters)', 'not_sent');
  return crypto.publicEncrypt({ key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, secret).toString('base64');
}

/** An RSA public key in PEM, or null. */
export function circleEntityPublicKey(pem) {
  try {
    const k = crypto.createPublicKey({ key: String(pem ?? '').replace(/\\n/g, '\n'), format: 'pem' });
    return k.asymmetricKeyType === 'rsa' ? k.export({ type: 'spki', format: 'pem' }) : null;
  } catch { return null; }
}

/** Whether a wallet on Circle blockchain `bc` may sign for the Leeway chain `chain` (see the header). */
export function circleWalletServes(bc, chain) {
  const want = circleBlockchain(chain);
  if (!want || !CHAINS[chain]) return false;
  if (bc === 'EVM') return !CHAINS[chain].testnet;
  if (bc === 'EVM-TESTNET') return Boolean(CHAINS[chain].testnet);
  return bc === want;
}

export function circleSigner(cfg, d) {
  registerSecret(cfg.apiKey); registerSecret(cfg.apiKey.split(':').pop()); registerSecret(cfg.entitySecret);
  const auth = { Authorization: `Bearer ${cfg.apiKey}` };
  let wallet = null, publicKey = cfg.entityPublicKey ?? null;

  /** GET the wallet once; 'not_sent' on any failure or on a wallet Leeway cannot use. */
  async function readWallet() {
    if (wallet) return wallet;
    const r = await providerRequest(d.fetch, `${cfg.apiUrl}/v1/w3s/wallets/${encodeURIComponent(cfg.walletId)}`, { headers: auth, label: 'Circle', timeoutMs: d.providerTimeoutMs })
      .catch((e) => { throw signerError(`could not read the Circle wallet: ${e.message}`, 'not_sent', { status: e.status }); });
    const w = r.json?.data?.wallet;
    if (!w || !/^0x[0-9a-fA-F]{40}$/.test(String(w.address))) throw signerError(`Circle wallet ${cfg.walletId} has no EVM address`, 'not_sent');
    if (w.accountType !== 'EOA') throw signerError(`Circle wallet ${cfg.walletId} is ${w.accountType ?? 'of an unknown account type'}: the circle signer takes EOA wallets only (Circle Gateway accepts EOA signatures only, and Leeway checks every signature by recovery)`, 'not_sent');
    if (w.state !== 'LIVE') throw signerError(`Circle wallet ${cfg.walletId} is ${w.state ?? 'not live'}: Circle signs with LIVE wallets only`, 'not_sent');
    if (cfg.walletAddress && getAddress(w.address) !== getAddress(cfg.walletAddress)) throw signerError(`Circle wallet ${cfg.walletId} is ${getAddress(w.address)}, not LEEWAY_CIRCLE_WALLET_ADDRESS ${getAddress(cfg.walletAddress)}: refused`, 'not_sent');
    wallet = { ...w, address: getAddress(w.address) };
    return wallet;
  }

  /** The entity public key: the pinned one, else read once from Circle. */
  async function entityKey() {
    if (publicKey) return publicKey;
    const r = await providerRequest(d.fetch, `${cfg.apiUrl}/v1/w3s/config/entity/publicKey`, { headers: auth, label: 'Circle', timeoutMs: d.providerTimeoutMs })
      .catch((e) => { throw signerError(`could not read the Circle entity public key: ${e.message}`, 'not_sent', { status: e.status }); });
    const pem = circleEntityPublicKey(r.json?.data?.publicKey);
    if (!pem) throw signerError('Circle returned no RSA entity public key', 'not_sent');
    publicKey = pem;
    return pem;
  }

  const refuseTx = async () => { throw signerError('the circle signer (preview) signs typed data only (x402, Circle Gateway, MPP): transactions are not part of the preview. Nothing was sent', 'not_sent'); };

  const signer = {
    name: 'circle',
    preview: true,
    capabilities: { sendTransaction: false, signTransaction: false, signTypedData: true, batch: 'none', swaps: false, x402: true, mpp: true, transfersOnly: false, proposes: false },
    describe: () => ({ signer: 'circle', preview: true, wallet_id: cfg.walletId, ...(cfg.walletAddress && { wallet_address: getAddress(cfg.walletAddress) }), entity_public_key: cfg.entityPublicKey ? 'pinned' : 'read from Circle', signs: 'typed data only (x402, Circle Gateway, MPP)', api: new URL(cfg.apiUrl).host }),
    async getAddress() { return (await readWallet()).address; },
    /** doctor: credentials, wallet type and state, from GETs only. Signs nothing. */
    async probe(chain) {
      let w;
      try { w = await readWallet(); } catch (e) {
        const authFail = e?.status === 401 || e?.status === 403;
        return [{ status: 'bad', text: `circle: ${e.message}`, fix: authFail ? 'LEEWAY_CIRCLE_API_KEY was refused: copy the API key (PREFIX:ID:SECRET) again from the Circle developer console' : e?.status === 404 ? 'LEEWAY_CIRCLE_WALLET_ID is not a wallet of this entity' : 'check the wallet (EOA, LIVE), LEEWAY_CIRCLE_API_URL and that api.circle.com is reachable' }];
      }
      const out = [{ status: 'ok', text: `circle: wallet ${cfg.walletId} is ${w.address} (${w.blockchain}, EOA, LIVE), API key accepted, nothing signed` }];
      if (chain && !circleWalletServes(w.blockchain, chain)) out.push({ status: 'warn', text: `circle: the wallet is on ${w.blockchain}, so Leeway does not sign for ${chain} with it`, fix: `use a wallet on ${circleBlockchain(chain) ?? 'a Circle blockchain'} or on ${CHAINS[chain]?.testnet ? 'EVM-TESTNET' : 'EVM'}` });
      try { await entityKey(); out.push({ status: 'ok', text: `circle: entity public key ${cfg.entityPublicKey ? 'pinned (LEEWAY_CIRCLE_ENTITY_PUBLIC_KEY)' : 'read from Circle'}` }); } catch (e) { out.push({ status: 'bad', text: `circle: ${e.message}`, fix: 'check the API key, or pin LEEWAY_CIRCLE_ENTITY_PUBLIC_KEY' }); }
      out.push({ status: 'warn', text: 'circle: provider-side limits for developer-controlled wallets are not read by Leeway; Leeway enforces its own limits before every request', fix: 'keep the wallet funded with what the agent may spend, nothing more' });
      return out;
    },
    signTransaction: refuseTx,
    sendTransaction: refuseTx,
    sendCalls: refuseTx,
    async signTypedData(chain, typed) {
      const w = await readWallet();
      if (!circleWalletServes(w.blockchain, chain)) throw signerError(`the Circle wallet is on ${w.blockchain}: Leeway does not sign for ${chain} with it (open question: Circle does not document cross-chain typed data for single-chain wallets). Nothing was signed`, 'not_sent');
      const domainChain = typed?.domain?.chainId == null ? null : Number(typed.domain.chainId);
      if (domainChain != null && domainChain !== CHAINS[chain].id) throw signerError(`the typed data names chain ${domainChain}, not ${chain} (${CHAINS[chain].id}): refused`, 'not_sent');
      const pem = await entityKey();
      const types = { EIP712Domain: getTypesForEIP712Domain({ domain: typed.domain }), ...typed.types };
      const body = {
        walletId: cfg.walletId,
        data: JSON.stringify(typedDataJson({ types, domain: typed.domain, primaryType: typed.primaryType, message: typed.message })),
        entitySecretCiphertext: circleEntitySecretCiphertext(cfg.entitySecret, pem),
        memo: 'leeway',
      };
      // Circle never broadcasts on sign/typedData, but once the request has been sent, Circle may have signed even when no
      // answer comes back. What Leeway signs here can be long-lived (a Circle Gateway authorization stays valid at least 3
      // days), so the 1.6.0 rule applies: an error after the request was sent is "outcome unknown" ('maybe', the payment
      // is recorded against the limits), never "nothing happened". Only an answer that says Circle refused the request
      // (HTTP 4xx, including 429) means nothing was signed ('not_sent'): no answer at all (timeout, reset connection), any
      // other status, and a success answer without a usable signature (none, not hex, or one that does not recover to the
      // wallet) stay 'maybe': after a 2xx Circle most likely signed, and the signature Leeway did not get is never used.
      const unknown = (msg) => signerError(`${msg} (outcome unknown: Circle may have signed)`, 'maybe');
      const r = await providerRequest(d.fetch, `${cfg.apiUrl}/v1/w3s/developer/sign/typedData`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', 'X-Request-Id': crypto.randomUUID() }, body: JSON.stringify(body), label: 'Circle', timeoutMs: d.providerTimeoutMs })
        .catch((e) => {
          e.broadcast = e.kind !== 'no_answer' && e.status >= 400 && e.status < 500 ? 'not_sent' : 'maybe';
          if (e.broadcast === 'maybe') e.message = e.status >= 300 && e.status < 400 ? `${e.message}; outcome unknown: Circle may have signed` : `${e.message} (outcome unknown: Circle may have signed)`;
          throw e;
        });
      const sig = String(r.json?.data?.signature ?? '');
      if (!/^0x[0-9a-fA-F]+$/.test(sig)) throw unknown(`Circle answered sign/typedData (HTTP ${r.status}) without a usable signature`);
      try { return await verifyTypedSignature(typed, sig, w.address); } catch (e) { throw unknown(String(e?.message ?? e)); }
    },
  };
  return signer;
}
