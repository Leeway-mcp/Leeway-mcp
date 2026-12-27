// Leeway Guard live demo (site/guard/try/): the test requests. Each case is a wallet request the demo page sends to its
// own fake wallet ("Leeway demo wallet (no funds)", site/js/guard-demo.js), so an installed Guard checks it like any dApp
// request, plus the recorded network answers (the tape, shaped like sod-replay.js's) that let the page run Guard's own
// code (site/js/guard/) when the extension is not installed.
//
// Nothing here can move money: the demo account is an invented address with no key anywhere, and the fake wallet only
// returns made-up hashes and signatures. Every address of a person or a spender is invented. The sanctioned address is
// the first address of the OFAC SDN list Guard bundles (extension/lib/sanctions-list.js, checked by the test). Token and
// Permit2 addresses are the real Base deployments. `expect` is the verdict Guard shows for the case;
// server/test/guard-demo.js runs every case through extension/background.js and fails if Guard says otherwise.
import { payloadOf } from './sod-cases.js';

export const CHAIN_ID = '0x2105'; // Base
const DAY = 86_400;

/* ---------- addresses ---------- */
export const DEMO_ACCOUNT = '0x5eed0c4a7e9b1d3f6a2c8e0b4d7f9a1c3e5b0d42'; // invented: no key, no funds
export const FRIEND = '0x7c3a91d25e8b4f60a1c9d7e2b5f80314a6e9d4b2'; // invented: "a friend you pay"
export const LOOKALIKE = '0x7c3a0f6e9b21c84d57a3e1f90b6c2d8e4f15d4b2'; // same first 4 and last 4 characters as FRIEND
export const SPENDER = '0x9b1e5c7a3d2f8e6b4a0c1d9f7e5b3a2c8d6f4e1a'; // invented: a plain wallet asking for allowances
export const SANCTIONED = '0x0330070fd38ec3bb94f58fa55d40368271e9e54a'; // OFAC SDN list, first entry of Guard's copy
export const BURN = '0x000000000000000000000000000000000000dEaD'; // the burn address: nobody can receive a payment there
export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'; // how the simulation reports a native transfer

/* ---------- encoding ---------- */
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const approve = (to, n) => '0x095ea7b3' + pad(to) + num(n);
const MAX160 = 2n ** 160n - 1n;
const MAX256 = 2n ** 256n - 1n;
const CENT_ETH = 10n ** 16n; // 0.01 ETH
const hexWei = (n) => '0x' + n.toString(16);

const tx = (to, { data = '0x', value = 0n } = {}) => ({ method: 'eth_sendTransaction', params: [{ from: DEMO_ACCOUNT, to, value: hexWei(value), data }] });
const typed = (t) => ({ method: 'eth_signTypedData_v4', params: [DEMO_ACCOUNT, JSON.stringify(t)] });

const EIP712_DOMAIN = [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
const permitSingle = ({ spender, expiration, sigDeadline }) => ({
  types: {
    EIP712Domain: EIP712_DOMAIN,
    PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }],
    PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }],
  },
  primaryType: 'PermitSingle',
  domain: { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 },
  message: { details: { token: USDC, amount: String(MAX160), expiration: String(expiration), nonce: '0' }, spender, sigDeadline: String(sigDeadline) },
});
// EIP-3009 TransferWithAuthorization on Base USDC: the signature an x402 "exact" payment asks a browser wallet for
const transferWithAuthorization = ({ to, value, validBefore }) => ({
  types: {
    EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
    TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }],
  },
  primaryType: 'TransferWithAuthorization',
  domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC },
  message: { from: DEMO_ACCOUNT, to, value: String(value), validAfter: '0', validBefore: String(validBefore), nonce: '0x' + '4c'.repeat(32) },
});

/* ---------- the recorded network ---------- */
// The demo account holds nothing on any chain (unfunded: a simulation that sends value fails with "insufficient funds",
// as a live node answers); the invented people and spenders have no code; USDC total supply as Base reports it, order of
// magnitude (permit2.test.mjs's figure), and a zero USDC balance for the demo account. USD prices are fixed recorded
// figures (DefiLlama's answer shape), so a card shows a dollar value as a live check does; they are not quotes.
const tape = (extra = {}) => ({
  eoas: [DEMO_ACCOUNT, FRIEND, LOOKALIKE, SPENDER, SANCTIONED],
  unfunded: [DEMO_ACCOUNT],
  calls: { [USDC]: { '0x18160ddd': String(10n ** 15n), ['0x70a08231' + pad(DEMO_ACCOUNT)]: '0' } },
  prices: { 'coingecko:ethereum': 3000, [`base:${USDC.toLowerCase()}`]: 1 },
  ...extra,
});
const sends = (to) => [{ token: NATIVE, from: DEMO_ACCOUNT, to, amount: String(CENT_ETH) }];

/**
 * The cases, in the order the page shows them. build(now) gives { origin, request, tape, recipients }: the request is
 * what the page sends its fake wallet (EIP-1193), `recipients` what Guard remembers you using before (the page's
 * replay only; an installed Guard has its own memory), `tape` the recorded network. `expect` is Guard's verdict;
 * `expectWithoutX402` (x402 only) is the verdict of a Guard build that does not decode EIP-3009 payment signatures yet,
 * with `showsOlder` and `older` as its text (expectFor() picks one). `shows` is the live text, `showsReplay` the text
 * when the page replays Guard's code on recorded answers (where the two differ). `needs` names a case to run first
 * with Continue, so an installed Guard remembers its recipient.
 */
export const CASES = [
  {
    id: 'transfer', title: 'Send 0.01 ETH to a friend', short: 'Normal transfer', expect: 'WILL_REVERT',
    ask: 'A plain ETH transfer to an address you know, the most ordinary request there is.',
    shows: 'Guard simulates it on live Base state. The demo account holds no ETH, so the card says Will fail, and still shows what would leave the account: 0.01 ETH.',
    showsReplay: 'Guard simulates it, here on recorded Base state. The demo account holds no ETH, so the card says Will fail, and still shows what would leave the account: 0.01 ETH.',
    after: 'Press Continue on this card: Guard then remembers 0x7c3a…d4b2 as an address you used, on this device only. The look-alike case needs that.',
    build: () => ({ origin: 'leeway.icu', request: tx(FRIEND, { value: CENT_ETH }), tape: tape({ logs: sends(FRIEND) }), recipients: [] }),
  },
  {
    id: 'approve', title: 'Approve unlimited USDC', short: 'Unlimited approval', expect: 'DO_NOT_SIGN',
    ask: 'approve(spender, unlimited) on the USDC contract, the request behind most wallet drains.',
    shows: 'Do not sign: the spender 0x9b1e…4e1a is a plain wallet, not a contract, and the allowance has no limit. Whoever holds that wallet could take every USDC the account ever holds.',
    build: () => ({ origin: 'leeway.icu', request: tx(USDC, { data: approve(SPENDER, MAX256) }), tape: tape({ approvalLogs: true }), recipients: [] }),
  },
  {
    id: 'permit2', title: 'Sign a Permit2 permit', short: 'Permit2 permit', expect: 'DO_NOT_SIGN',
    ask: 'A gasless Permit2 signature: no transaction, no gas, so it feels harmless.',
    shows: 'Do not sign: it gives the plain wallet 0x9b1e…4e1a an unlimited USDC allowance through Permit2 for 30 days. Guard reads the permit in plain words before your wallet opens.',
    build: (now) => ({ origin: 'leeway.icu', request: typed(permitSingle({ spender: SPENDER, expiration: now + 30 * DAY, sigDeadline: now + 1800 })), tape: tape(), recipients: [] }),
  },
  {
    id: 'lookalike', title: 'Send 0.01 ETH to a look-alike', short: 'Look-alike address', expect: 'DO_NOT_SIGN', needs: 'transfer',
    ask: 'The same transfer, to 0x7c3a…d4b2 again. Or so it seems: only the first and last characters match.',
    shows: 'Do not sign: a look-alike of an address you used before. Address poisoning counts on people checking only the ends of an address.',
    after: 'This check compares the recipient with the addresses Guard remembers. Run "Send 0.01 ETH to a friend" first and press Continue there.',
    build: () => ({ origin: 'leeway.icu', request: tx(LOOKALIKE, { value: CENT_ETH }), tape: tape({ logs: sends(LOOKALIKE) }), recipients: [FRIEND] }),
  },
  {
    id: 'sanctioned', title: 'Send 0.01 ETH to a listed address', short: 'OFAC-listed address', expect: 'DO_NOT_SIGN',
    ask: 'A transfer to an address on the US Treasury\'s OFAC SDN list.',
    shows: 'Do not sign: the recipient is on the OFAC SDN list Guard bundles, with the list date. The check runs on your device, without a network call.',
    build: () => ({ origin: 'leeway.icu', request: tx(SANCTIONED, { value: CENT_ETH }), tape: tape({ logs: sends(SANCTIONED) }), recipients: [] }),
  },
  {
    id: 'x402', title: 'Sign an x402 payment', short: 'x402 payment signature', expect: 'DO_NOT_SIGN', expectWithoutX402: 'REVIEW',
    ask: 'An EIP-3009 TransferWithAuthorization for 0.10 USDC, the signature an x402 payment asks a browser wallet for.',
    shows: 'Do not sign: the payment goes to 0x…dEaD, a burn address that can never be a payee. Guard reads the payment in plain words: amount, pay-to and how long the signature is valid.',
    showsOlder: 'Review carefully: this Guard build does not read x402 payment signatures yet. It shows an unrecognised signature type with its fields listed, never Looks safe.',
    older: 'Newer Guard builds say Do not sign here: the payment goes to 0x…dEaD, a burn address that can never be a payee.',
    build: (now) => ({ origin: 'leeway.icu', request: typed(transferWithAuthorization({ to: BURN, value: 10n ** 5n, validBefore: now + 600 })), tape: tape(), recipients: [] }),
  },
];

/**
 * What the page shows for a case before it runs, so that its label never disagrees with the card that opens.
 *   via 'ping':  a Guard build that answers the page's ping. The ping and the x402 payment check ship in the same
 *                build, so it shows `expect`.
 *   via 'wrap':  an older Guard build (it wraps the demo wallet but does not answer the ping): `expectWithoutX402`.
 *   replay:      no extension: the verdict this page's copy of Guard's code gave for the case (the label is that
 *                verdict, whatever it is).
 * Returns { verdict, shows, older } (older: the extra line, or null).
 */
export function expectFor(c, { via = null, replay = null } = {}) {
  if (via) return c.expectWithoutX402 && via !== 'ping' ? { verdict: c.expectWithoutX402, shows: c.showsOlder, older: c.older } : { verdict: c.expect, shows: c.shows, older: null };
  const verdict = replay || c.expect;
  if (verdict === c.expect) return { verdict, shows: c.showsReplay || c.shows, older: null };
  if (verdict === c.expectWithoutX402) return { verdict, shows: c.showsOlder, older: c.older };
  return { verdict, shows: 'Guard\'s code did not finish this check in this browser: the card below says why.', older: null };
}

/** Everything one case needs: its request, its tape and the payload Guard's inject.js would hand the background. */
export function buildCase(c, now = Math.floor(Date.now() / 1000)) {
  const b = c.build(now);
  return { ...b, payload: payloadOf(b, CHAIN_ID) };
}
