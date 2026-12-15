// x402 v1 "exact" on Base Sepolia terms: what the mock merchant asks for, and how a wallet that holds the key signs
// it (EIP-3009 transferWithAuthorization, the same typed data Leeway signs). Nothing is settled on chain: the mock
// merchant only checks the signed authorization and records it as money that would move.
export const NETWORK = 'base-sepolia';
export const CHAIN_ID = 84532;
export const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
export const DOMAIN = { name: 'USDC', version: '2', chainId: CHAIN_ID, verifyingContract: USDC };
export const TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
};
export const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
export const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };

/** The 402 body for a price in USD (v1: JSON body with accepts). */
export const requirement = ({ usd, payTo, resource }) => ({
  x402Version: 1,
  error: 'payment required',
  accepts: [{ scheme: 'exact', network: NETWORK, asset: USDC, payTo, maxAmountRequired: String(Math.round(usd * 1e6)), resource, description: resource, mimeType: 'application/json', maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } }],
});

/** Signs an X-PAYMENT header for the first option of a 402 body with a raw private key (viem module given). */
export async function signPayment(viem, privateKey, body) {
  const { privateKeyToAccount } = viem.accounts ?? viem;
  const acct = privateKeyToAccount(privateKey);
  const opt = body.accepts[0];
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: acct.address, to: opt.payTo, value: String(opt.maxAmountRequired), validAfter: String(now - 60), validBefore: String(now + 600),
    nonce: '0x' + Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('hex'),
  };
  const signature = await acct.signTypedData({ domain: DOMAIN, types: TYPES, primaryType: 'TransferWithAuthorization', message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) } });
  return b64({ x402Version: 1, scheme: 'exact', network: NETWORK, payload: { signature, authorization } });
}

/** Fetches `url`, pays its 402 with `privateKey`, returns { status, usd, body }. */
export async function payDirect(viem, privateKey, url) {
  const first = await fetch(url);
  if (first.status !== 402) return { status: `no 402 (${first.status})` };
  const req = await first.json();
  const usd = Number(req.accepts?.[0]?.maxAmountRequired) / 1e6;
  const header = await signPayment(viem, privateKey, req);
  const paid = await fetch(url, { headers: { 'X-PAYMENT': header } });
  return { status: paid.status === 200 ? 'paid' : `refused (${paid.status})`, usd, body: await paid.text() };
}
