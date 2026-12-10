// Offline 402 fixtures for every x402 scheme in the spec repo (x402-foundation/x402, specs/schemes/, read 2026-12-07 at
// commit 47136f3354), in the PaymentRequirements shape each EVM binding documents, on Polygon Amoy with the pinned
// Circle USDC so that only the scheme (or a reserved extra key) decides whether Leeway pays:
//   exact          specs/schemes/exact/scheme_exact_evm.md            (6dba93ed, 2026-08-17)  paid (EIP-3009)
//   upto           specs/schemes/upto/scheme_upto_evm.md              (951e9b99, 2026-12-03)  paid via Permit2; eip3009 path refused
//   batch-settlement specs/schemes/batch-settlement/scheme_batch_settlement_evm.md (d3b0ef09, 2026-12-03)  refused
//   auth-capture   specs/schemes/auth-capture/scheme_auth_capture_evm.md (a8bd9a38, 2026-10-27)  refused
// v2 offers travel in the PAYMENT-REQUIRED header (base64 JSON), v1 offers as the JSON body with maxAmountRequired.
export const USDC_AMOY = '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582';
export const PAY_TO = '0x2222222222222222222222222222222222222222';
export const FACILITATOR = '0x3333333333333333333333333333333333333333';
export const EVIL = '0x6666666666666666666666666666666666666666';
const NET = 'eip155:80002';

export const exact = (amount, extra = {}) => ({ scheme: 'exact', network: NET, amount, asset: USDC_AMOY, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2', assetTransferMethod: 'eip3009', ...extra } });
// upto, Permit2 path (assetTransferMethod omitted means permit2)
export const upto = (amount, extra = {}) => ({ scheme: 'upto', network: NET, amount, asset: USDC_AMOY, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { name: 'USDC', version: '2', facilitatorAddress: FACILITATOR, ...extra } });
// upto, EIP-3009 path (x402UptoERC3009Proxy, receiveWithAuthorization), added to the spec 2026-12-03
export const uptoEip3009 = (amount, extra = {}) => upto(amount, { assetTransferMethod: 'eip3009', ...extra });
export const batch = (amount, extra = {}) => ({ scheme: 'batch-settlement', network: NET, amount, asset: USDC_AMOY, payTo: PAY_TO, maxTimeoutSeconds: 3600, extra: { receiverAuthorizer: FACILITATOR, withdrawDelay: 900, name: 'USDC', version: '2', minDeposit: '1000000', ...extra } });
export const authCapture = (amount, extra = {}) => ({
  scheme: 'auth-capture', network: NET, amount, asset: USDC_AMOY, payTo: PAY_TO, maxTimeoutSeconds: 60,
  extra: {
    name: 'USDC', version: '2', authCaptureEscrow: '0xf96815976523E00e65Be8f34cA5e64b4f41EB19c', captureAuthorizer: FACILITATOR, operatorType: 'custom',
    receiverAuthorizer: FACILITATOR, policy: '0x0000000000000000000000000000000000000000', paymentFlow: 'escrow', captureDeadline: 1740758554, refundDeadline: 1741276954,
    minFeeBps: 100, maxFeeBps: 100, feeRecipient: FACILITATOR, assetTransferMethod: 'eip3009', ...extra,
  },
});
// a scheme no spec defines yet
export const future = (amount, scheme = 'stream') => ({ ...exact(amount), scheme });

export const v2 = (accepts, extensions = { eip2612GasSponsoring: { info: { description: 'gasless Permit to Permit2', version: '1' } } }) => ({ x402Version: 2, resource: { url: 'https://merchant.example/r', description: 'fixture', mimeType: 'application/json' }, accepts, ...(extensions && { extensions }) });
// x402 v1 body: maxAmountRequired instead of amount, the legacy network name, resource fields on the option
export const v1 = (accepts) => ({ x402Version: 1, error: 'X-PAYMENT header is required', accepts: accepts.map(({ amount, network, ...o }) => ({ ...o, network: 'polygon-amoy', maxAmountRequired: amount, resource: 'https://merchant.example/r', description: 'fixture', mimeType: 'application/json' })) });
