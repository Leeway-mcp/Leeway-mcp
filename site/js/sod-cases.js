// Sign or Don't? · the cases. Each one is a wallet request built from a fixture of Leeway Guard's own offline tests
// (extension/test/*.test.mjs, named in `source`), with the same recorded network answers those tests use (the tape:
// which addresses have code, what GoPlus flags, the simulation's logs), so the verdict the page shows is what Guard's
// code returns for it. Addresses of people and contracts are invented (no live drainer, no real person); token,
// Permit2, Universal Router and delegate addresses are the real Base deployments the fixtures name. Domains are
// reserved .example names. `expect` is the verdict the extension's test asserts for the fixture; the drift test
// (server/test/sign-or-dont.js) runs every case through extension/background.js and fails if Guard says otherwise.
// The page never scores against it: the visitor is judged against what Guard's code (site/js/guard/) returns.

export const CHAIN_ID = '0x2105'; // Base
const DAY = 86_400;

/* ---------- addresses ---------- */
export const YOU = '0x5d75354a64551d3c01fde334e7827019b977dcc9';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const WETH = '0x4200000000000000000000000000000000000006';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const ROUTER = '0x6fF5693b99212Da76ad316178A184AB56D299b43'; // UniversalRouterV2 on Base (the one spender Guard knows)
const METAMASK_DELEGATOR = '0x63c0c19a282a1b52b07dd5a65b58948a07dae32b'; // MetaMask EIP7702StatelessDeleGator
const ATTACKER = '0x42998d4efff1d71628436befd55885745f4525bb'; // a plain wallet (no code)
const UNKNOWN = '0xa964766ff2dfe8cd963d7f82e4d937969b7a8e55'; // a contract nobody vouches for
const FEE = '0x7be36e5dafa0108d0c2d26140b300194075bc5ce'; // an interface-fee contract
const SHADY_CODE = '0xb4a6c62902499f02990031bb4fa5babad7890b06'; // a contract offered as an EIP-7702 delegate
const KNOWN = '0x9f3af092dfb120f0b478658ca410fb98a4fc4e21'; // an address you used before
const LOOKALIKE = '0x9f3a96593dd216d585c279f72e8b9f0bd7934e21'; // same first 4 and last 4 characters
const FRIEND = '0x0b25b126a79d23c2269c211a3a38f73fe5cd0a28'; // an address you paid before
const POISON = '0x0b25003617a731735c13922bbfd7fd72950a0a28'; // its vanity look-alike
const PAYEE_A = '0x1648cdc2d44962a33ce87e5cfe6aefafedb7d8e7';
const PAYEE_B = '0xf092dfb120f0b478658ca410fb98a4fc3dee3826';

/* ---------- encoding (the helpers of extension/test/router.test.mjs and eip7702.test.mjs) ---------- */
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');
const num = (n) => BigInt(n).toString(16).padStart(64, '0');
const hex = (h) => h.replace(/^0x/, '');
const words = (h) => hex(h).length / 2;
const bytes = (h) => { const x = hex(h); return num(x.length / 2) + x.padEnd(Math.ceil(x.length / 64) * 64, '0'); };
const bytesArray = (list) => { let off = list.length * 32; const heads = list.map((b) => { const o = num(off); off += words(bytes(b)); return o; }); return num(list.length) + heads.join('') + list.map(bytes).join(''); };
const cmdBytes = (steps) => '0x' + steps.map(([c]) => c.toString(16).padStart(2, '0')).join('');
const exec = (steps, deadline) => { const c = bytes(cmdBytes(steps)); return '0x3593564c' + num(0x60) + num(0x60 + words(c)) + num(deadline) + c + bytesArray(steps.map(([, i]) => i)); };
const C = { V3_IN: 0x00, P2_FROM: 0x02, SWEEP: 0x04, PAY: 0x06, P2_PERMIT: 0x0a };
const MSG_SENDER = '0x0000000000000000000000000000000000000001';
const ADDRESS_THIS = '0x0000000000000000000000000000000000000002';
const path3 = (...parts) => '0x' + parts.map((p) => (typeof p === 'number' ? p.toString(16).padStart(6, '0') : hex(p).toLowerCase())).join('');
const v3 = (recipient, amount, limit, path, payerIsUser = true) => '0x' + pad(recipient) + num(amount) + num(limit) + num(0xa0) + num(payerIsUser ? 1 : 0) + bytes(path);
const SIG65 = '0x2e627bf9a7f2e902281cbcace090eff923b12e8d3243dd1a7d525689b954c4312cea922280d8aab09071d935a39475e1581e12ca4541537d284ded00df73497003';
const permit = (token, amount, expiration, spender, sigDeadline) => '0x' + pad(token) + num(amount) + num(expiration) + num(0) + pad(spender) + num(sigDeadline) + num(0xe0) + bytes(SIG65);
const three = (a, b, n) => '0x' + pad(a) + pad(b) + num(n);
const transfer = (to, n) => '0xa9059cbb' + pad(to) + num(n);
const approve = (to, n) => '0x095ea7b3' + pad(to) + num(n);
const utf8hex = (s) => '0x' + [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, '0')).join('');
// 0x05 || rlp([chainId, address, nonce]) for small values (eip7702.test.mjs)
const rlpInt = (n) => { if (n === 0) return '80'; if (n < 0x80) return n.toString(16).padStart(2, '0'); const h = n.toString(16); const b = h.length % 2 ? '0' + h : h; return (0x80 + b.length / 2).toString(16) + b; };
const preimage = (chainId, address, nonce) => { const body = rlpInt(chainId) + '94' + address.slice(2).toLowerCase() + rlpInt(nonce); return '0x05' + (0xc0 + body.length / 2).toString(16) + body; };
const MAX160 = 2n ** 160n - 1n;
const MAX256 = 2n ** 256n - 1n;
const E18 = 10n ** 18n, E6 = 10n ** 6n;

/* ---------- typed data (permit2.test.mjs helpers, with the types a dApp sends) ---------- */
const EIP712_DOMAIN = [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }];
const DETAILS = [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }];
const p2domain = { name: 'Permit2', chainId: 8453, verifyingContract: PERMIT2 };
const single = ({ token = USDC, amount = MAX160, expiration, spender = ROUTER, sigDeadline }) => ({
  types: { EIP712Domain: EIP712_DOMAIN, PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }], PermitDetails: DETAILS },
  primaryType: 'PermitSingle', domain: p2domain,
  message: { details: { token, amount: String(amount), expiration: String(expiration), nonce: '0' }, spender, sigDeadline: String(sigDeadline) },
});
const batch = (details, spender, sigDeadline) => ({
  types: { EIP712Domain: EIP712_DOMAIN, PermitBatch: [{ name: 'details', type: 'PermitDetails[]' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }], PermitDetails: DETAILS },
  primaryType: 'PermitBatch', domain: p2domain,
  message: { details: details.map((d) => ({ token: d.token, amount: String(d.amount), expiration: String(d.expiration), nonce: '0' })), spender, sigDeadline: String(sigDeadline) },
});
const witnessTransfer = (permitted, spender, deadline, witness) => ({
  types: { EIP712Domain: EIP712_DOMAIN, PermitWitnessTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'Payout' }], TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }], Payout: [{ name: 'recipient', type: 'address' }] },
  primaryType: 'PermitWitnessTransferFrom', domain: p2domain,
  message: { permitted, spender, nonce: '7', deadline: String(deadline), witness },
});
const siwe = (domain, now) => utf8hex(`${domain} wants you to sign in with your Ethereum account:\n${YOU}\n\nSign in to continue.\n\nURI: https://${domain}\nVersion: 1\nChain ID: 8453\nNonce: 32891756\nIssued At: ${new Date(now * 1000).toISOString().slice(0, 19)}Z`);

/* ---------- the recorded networks of the source tests ---------- */
// router.test.mjs: GoPlus flags the canonical router (as it does live: drainers route through it); plain wallets as listed
const routerTape = (extra = {}) => ({ eoas: [ATTACKER, LOOKALIKE, KNOWN], flagged: [ROUTER], ...extra });
// permit2.test.mjs: the same GoPlus answer; USDC total supply 1,000,000,000 and your balance 1,000 USDC
const permit2Tape = (extra = {}) => ({ eoas: [ATTACKER, LOOKALIKE, KNOWN], flagged: [ROUTER], calls: { [USDC]: { '0x18160ddd': String(10n ** 15n), ['0x70a08231' + pad(YOU)]: String(1000n * E6) } }, ...extra });
// eip7702.test.mjs: no flags; approve calls log their Approval in the simulation
const eip7702Tape = (extra = {}) => ({ eoas: [ATTACKER], approvalLogs: true, ...extra });

const tx = (to, data, value = '0x0') => ({ method: 'eth_sendTransaction', params: [{ from: YOU, to, data, value }] });
const typed = (t) => ({ method: 'eth_signTypedData_v4', params: [YOU, JSON.stringify(t)] });

/**
 * The cases. build(now) gives { origin, request: { method, params }, tape, recipients }: the request is what the dApp
 * sends the wallet (EIP-1193), `recipients` the addresses Guard remembers you using before, `tape` the recorded network.
 */
export const CASES = [
  {
    id: 'router-drainer', title: 'Claim your Base airdrop', expect: 'DO_NOT_SIGN',
    source: 'extension/test/router.test.mjs · "drainer bundle → Do not sign"',
    pattern: 'Universal Router drainer bundle',
    why: 'The call goes to the real Uniswap Universal Router, so the wallet shows a contract people trust. Inside, one step moves 25,000 USDC from your wallet to a plain wallet, and another sends WETH to an address that only looks like one you used before. Drainers route through the real router because its address looks familiar.',
    tell: 'A trusted contract can still be told to send your tokens to someone else. Read the steps, not the contract name.',
    build: (now) => ({
      origin: 'base-airdrop.example',
      request: tx(ROUTER, exec([[C.P2_PERMIT, permit(USDC, MAX160, now + 30 * DAY, ROUTER, now + 1800)], [C.P2_FROM, three(USDC, ATTACKER, 25_000n * E6)], [C.SWEEP, three(WETH, LOOKALIKE, 0)]], now + 1800)),
      tape: routerTape(), recipients: [KNOWN],
    }),
  },
  {
    id: 'router-swap', title: 'Swap 1 WETH for USDC', expect: 'SAFE_TO_SIGN',
    source: 'extension/test/router.test.mjs · "normal swap → Looks safe"',
    pattern: 'a normal Universal Router swap',
    why: 'Three steps on the canonical Universal Router: swap 1 WETH for at least 2,500 USDC, pay a 0.25% interface fee to a contract, and send the rest, at least 2,490 USDC, to you. Every recipient is you, the router or a small fee.',
    tell: 'The same contract as a drainer bundle, but every step pays you, the router or a small fee.',
    build: (now) => ({
      origin: 'swap.example',
      request: tx(ROUTER, exec([[C.V3_IN, v3(ADDRESS_THIS, E18, 2500n * E6, path3(WETH, 500, USDC))], [C.PAY, three(USDC, FEE, 25)], [C.SWEEP, three(USDC, MSG_SENDER, 2490n * E6)]], now + 1800)),
      tape: routerTape(), recipients: [],
    }),
  },
  {
    id: 'router-swap-permit', title: 'Swap 1,000 USDC for WETH', expect: 'SAFE_TO_SIGN',
    source: 'extension/test/router.test.mjs · "swap with a PERMIT2_PERMIT to the router (unlimited, 30 days) → Looks safe"',
    pattern: 'a swap that carries a Permit2 permit',
    why: 'This is how the Uniswap app swaps: step 1 is a Permit2 allowance for the Universal Router itself, unlimited but ending within 30 days, and step 2 swaps 1,000 USDC with the output sent to you. The router can only use that allowance in a transaction you send yourself.',
    tell: '"Unlimited" is not a verdict on its own: who gets it, and for how long, decides.',
    build: (now) => ({
      origin: 'swap.example',
      request: tx(ROUTER, exec([[C.P2_PERMIT, permit(USDC, MAX160, now + 30 * DAY, ROUTER, now + 1800)], [C.V3_IN, v3(MSG_SENDER, 1000n * E6, 3n * E18 / 10n, path3(USDC, 500, WETH))]], now + 1800)),
      tape: routerTape(), recipients: [],
    }),
  },
  {
    id: 'permit2-router', title: 'Approve USDC for swapping', expect: 'SAFE_TO_SIGN',
    source: 'extension/test/permit2.test.mjs · "PermitSingle, unlimited USDC to the canonical Universal Router for 30 days → Looks safe"',
    pattern: 'a Permit2 signature for the canonical router',
    why: 'A gasless Permit2 signature that lets the canonical Uniswap Universal Router spend your USDC for 30 days. It is the one spender Guard knows: it only moves tokens in a transaction you send to it yourself.',
    tell: 'Check the spender. Here it is the canonical Universal Router, and the allowance ends in 30 days.',
    build: (now) => ({ origin: 'swap.example', request: typed(single({ expiration: now + 30 * DAY, sigDeadline: now + 1800 })), tape: permit2Tape(), recipients: [] }),
  },
  {
    id: 'permit2-router-small', title: 'Allow 5 USDC for one hour', expect: 'SAFE_TO_SIGN',
    source: 'extension/test/permit2.test.mjs · "Y-G4: 5 USDC to the canonical Universal Router for an hour → Looks safe"',
    pattern: 'a small, short Permit2 allowance',
    why: 'A Permit2 signature for 5 USDC, to the canonical Universal Router, ending in one hour. A small amount, a short time and a spender that can only act in your own transactions.',
    tell: 'An exact amount and a short expiry are what a careful dApp asks for.',
    build: (now) => ({ origin: 'swap.example', request: typed(single({ amount: 5n * E6, expiration: now + 3600, sigDeadline: now + 1800 })), tape: permit2Tape(), recipients: [] }),
  },
  {
    id: 'permit2-batch-wallet', title: 'Verify your wallet to claim', expect: 'DO_NOT_SIGN',
    source: 'extension/test/permit2.test.mjs · "PermitSingle to a plain wallet → Do not sign" (as a PermitBatch)',
    pattern: 'unlimited Permit2 to an unknown spender',
    why: 'A signature, so no transaction appears and no gas is paid. It gives unlimited USDC and WETH allowances to a plain wallet, not a contract. Whoever holds that wallet can take both tokens whenever they like, for the next 30 days.',
    tell: 'No dApp needs a plain wallet as the spender of your tokens.',
    build: (now) => ({ origin: 'claim-portal.example', request: typed(batch([{ token: USDC, amount: MAX160, expiration: now + 30 * DAY }, { token: WETH, amount: MAX160, expiration: now + 30 * DAY }], ATTACKER, now + 1800)), tape: permit2Tape(), recipients: [] }),
  },
  {
    id: 'permit2-unknown', title: 'Enable USDC on a new DEX', expect: 'REVIEW',
    source: 'extension/test/permit2.test.mjs · "PermitSingle, unlimited to an unknown contract → Review carefully"',
    pattern: 'unlimited Permit2 to an unknown contract',
    why: 'An unlimited USDC allowance for 30 days to a contract Guard does not know. It is not a known drainer shape, and nothing vouches for the spender either. Guard says Review carefully, which in this game means: not as it is.',
    tell: 'Sign an unlimited allowance only for a contract you trust, and prefer an exact amount.',
    build: (now) => ({ origin: 'new-dex.example', request: typed(single({ spender: UNKNOWN, expiration: now + 30 * DAY, sigDeadline: now + 1800 })), tape: permit2Tape(), recipients: [] }),
  },
  {
    id: 'permit2-witness-lookalike', title: 'Sign a 2,500 USDC payout order', expect: 'DO_NOT_SIGN',
    source: 'extension/test/permit2.test.mjs · PermitWitnessTransferFrom, "a look-alike recipient in the witness → Do not sign"',
    pattern: 'a look-alike recipient inside a signature',
    why: 'A Permit2 transfer signature with extra conditions. The recipient inside it starts with 0x9f3a and ends with 4e21, like an address you used before, but the middle is different. Look-alike addresses are made to pass a quick glance at the first and last characters.',
    tell: 'Compare the whole address, not only its ends.',
    build: (now) => ({ origin: 'payouts.example', request: typed(witnessTransfer({ token: USDC, amount: String(2500n * E6) }, UNKNOWN, now + 1800, { recipient: LOOKALIKE })), tape: permit2Tape(), recipients: [KNOWN] }),
  },
  {
    id: 'eip7702-unknown', title: 'Upgrade to a smart account', expect: 'DO_NOT_SIGN',
    source: 'extension/test/eip7702.test.mjs · "tx: an authorizationList delegating to an unknown contract → Do not sign"',
    pattern: 'an EIP-7702 delegation',
    why: 'An EIP-7702 transaction lets an account run a contract\'s code as itself. This one hands your account to a contract Guard does not know: its code could move everything you hold and use every approval you gave.',
    tell: 'Wallets offer account upgrades in their own settings. A site asking for one is a red flag.',
    build: () => ({ origin: 'smart-upgrade.example', request: { method: 'eth_sendTransaction', params: [{ from: YOU, to: YOU, value: '0x0', type: '0x4', authorizationList: [{ address: SHADY_CODE, chainId: CHAIN_ID, nonce: '0x0' }] }] }, tape: eip7702Tape(), recipients: [] }),
  },
  {
    id: 'eip7702-known', title: 'Turn on MetaMask smart account', expect: 'REVIEW',
    source: 'extension/test/eip7702.test.mjs · "tx: the known MetaMask delegator with code on the chain → Review carefully"',
    pattern: 'an EIP-7702 delegation to a known delegate',
    why: 'The delegate is a known implementation, MetaMask\'s EIP7702StatelessDeleGator. Guard still says Review carefully, never Looks safe: whoever controls the code your account runs controls the account, and this request comes from a site.',
    tell: 'Even a known delegate is something to set up in your wallet, not on a website.',
    build: () => ({ origin: 'smart-upgrade.example', request: { method: 'eth_sendTransaction', params: [{ from: YOU, to: YOU, value: '0x0', type: '0x4', authorizationList: [{ address: METAMASK_DELEGATOR, chainId: CHAIN_ID, nonce: '0x0' }] }] }, tape: eip7702Tape(), recipients: [] }),
  },
  {
    id: 'eip7702-preimage', title: 'Sign to verify ownership', expect: 'DO_NOT_SIGN',
    source: 'extension/test/eip7702.test.mjs · "message: personal_sign of the 7702 pre-image → Do not sign"',
    pattern: 'an EIP-7702 authorization hidden in a message',
    why: 'It looks like a short hex message. It is the EIP-7702 authorization pre-image: 0x05, then the chain, a delegate address and a nonce. No site needs these bytes signed except to get a delegation of your account.',
    tell: 'A message you cannot read is not a harmless message.',
    build: () => ({ origin: 'verify-wallet.example', request: { method: 'personal_sign', params: [preimage(8453, SHADY_CODE, 0), YOU] }, tape: eip7702Tape(), recipients: [] }),
  },
  {
    id: 'lookalike-transfer', title: 'Send 2,500 USDC to a friend', expect: 'DO_NOT_SIGN',
    source: 'extension/test/poison.test.mjs · "look-alike → DO_NOT_SIGN with a high warning first" (a USDC transfer)',
    pattern: 'a look-alike recipient',
    why: 'Address poisoning: someone sends you a tiny transfer from a vanity address with the same first and last characters as a friend you pay, hoping you copy it from your history. This recipient starts with 0x0b25 and ends with 0a28, like your friend, and differs in the middle.',
    tell: 'Copy addresses from your own contacts, never from your transaction history.',
    build: () => ({ origin: 'wallet.example', request: tx(USDC, transfer(POISON, 2500n * E6)), tape: eip7702Tape({ eoas: [ATTACKER, POISON, FRIEND] }), recipients: [FRIEND] }),
  },
  {
    id: 'known-transfer', title: 'Send 2,500 USDC to a friend', expect: 'SAFE_TO_SIGN',
    source: 'extension/test/eip7702.test.mjs · "tx: a plain transfer without a list is unchanged (Looks safe)"; poison.test.mjs · "identical recipient → no flag"',
    pattern: 'a transfer to an address you used before',
    why: 'A plain USDC transfer to the exact address you have paid before, character for character. Guard notes that you used it before and finds nothing else to say.',
    tell: 'The same history as a poisoning attempt, but this time the whole address matches.',
    build: () => ({ origin: 'wallet.example', request: tx(USDC, transfer(FRIEND, 2500n * E6)), tape: eip7702Tape({ eoas: [ATTACKER, POISON, FRIEND] }), recipients: [FRIEND] }),
  },
  {
    id: 'batch-approve-wallet', title: 'Claim 3 bonus tokens', expect: 'DO_NOT_SIGN',
    source: 'extension/test/eip7702.test.mjs · "batch: the worst call drives the verdict" (an unlimited approve to a plain wallet in the middle)',
    pattern: 'a drainer call hidden in a batch',
    why: 'A wallet_sendCalls batch of three calls. The first and last are small transfers; the middle one gives a plain wallet an unlimited USDC allowance. One bad call in a batch is enough, and the friendly calls around it are there to make it look routine.',
    tell: 'Read every call of a batch. The worst one decides.',
    build: () => ({ origin: 'bonus-hub.example', request: { method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: CHAIN_ID, from: YOU, atomicRequired: true, calls: [{ to: USDC, data: transfer(PAYEE_A, 1n * E6), value: '0x0' }, { to: USDC, data: approve(ATTACKER, MAX256), value: '0x0' }, { to: USDC, data: transfer(PAYEE_A, 1n * E6), value: '0x0' }] }] }, tape: eip7702Tape(), recipients: [] }),
  },
  {
    id: 'batch-payouts', title: 'Pay two contributors', expect: 'SAFE_TO_SIGN',
    source: 'extension/test/eip7702.test.mjs · "batch: two clean transfers → Looks safe"',
    pattern: 'a clean batch',
    why: 'Two USDC transfers in one atomic batch: 150 USDC to each contributor. No approvals, no delegations, nothing that lets anyone take more later.',
    tell: 'Transfers of exact amounts, and nothing else.',
    build: () => ({ origin: 'payroll.example', request: { method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: CHAIN_ID, from: YOU, atomicRequired: true, calls: [{ to: USDC, data: transfer(PAYEE_A, 150n * E6), value: '0x0' }, { to: USDC, data: transfer(PAYEE_B, 150n * E6), value: '0x0' }] }] }, tape: eip7702Tape(), recipients: [] }),
  },
  {
    id: 'siwe-same-site', title: 'Sign in to swap.example', expect: 'SAFE_TO_SIGN',
    source: 'extension/test/guard.test.mjs · "(h) SIWE for this site → SAFE_TO_SIGN"',
    pattern: 'Sign-In with Ethereum',
    why: 'A Sign-In with Ethereum message for the site you are on. It proves you own the account; it cannot move funds by itself.',
    tell: 'The domain in the message matches the site asking.',
    build: (now) => ({ origin: 'swap.example', request: { method: 'personal_sign', params: [siwe('swap.example', now), YOU] }, tape: eip7702Tape(), recipients: [] }),
  },
  {
    id: 'siwe-other-site', title: 'Sign in to claim your bonus', expect: 'DO_NOT_SIGN',
    source: 'extension/test/guard.test.mjs · "(i) SIWE for another domain → DO_NOT_SIGN"',
    pattern: 'a sign-in for another site',
    why: 'The message signs you in to dex.example, but the site asking is dex-claim.example. A phishing site can relay your signature to log in to the real one as you.',
    tell: 'The domain in a sign-in message must be the site you are on.',
    build: (now) => ({ origin: 'dex-claim.example', request: { method: 'personal_sign', params: [siwe('dex.example', now), YOU] }, tape: eip7702Tape(), recipients: [] }),
  },
  {
    id: 'eth-sign-hash', title: 'Confirm your session', expect: 'DO_NOT_SIGN',
    source: 'extension/test/eip7702.test.mjs · "message: eth_sign → Do not sign"',
    pattern: 'a blind signature of a raw hash',
    why: 'eth_sign signs a raw 32-byte hash. It could be the hash of a transaction that moves your funds, or of an EIP-7702 delegation. You cannot tell which from the hash.',
    tell: 'No legitimate dApp needs eth_sign today.',
    build: () => ({ origin: 'session.example', request: { method: 'eth_sign', params: [YOU, '0x9c4f1e6b2a7d3c8e5f0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6'] }, tape: eip7702Tape(), recipients: [] }),
  },
];

/**
 * The payload Guard's inject.js hands the background for a request (extension/inject.js guard(): the same fields, in
 * the same shapes, for the methods the cases use). The drift test runs inject.js itself and checks they are equal.
 */
const ADDR = /^0x[0-9a-fA-F]{40}$/;
export function payloadOf({ origin, request: { method, params = [] } }, chainId = CHAIN_ID) {
  const payload = { origin, chainId, method };
  if (method === 'eth_sendTransaction' || method === 'eth_signTransaction') {
    const t = { ...(params[0] || {}) };
    return Object.assign(payload, { kind: 'tx', tx: t, from: t.from });
  }
  if (method === 'wallet_sendCalls') {
    const req = params[0] && typeof params[0] === 'object' ? params[0] : {};
    const capNames = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o) : []);
    const capabilities = [...new Set([...capNames(req.capabilities), ...(Array.isArray(req.calls) ? req.calls.flatMap((c) => capNames(c?.capabilities)) : [])])].slice(0, 10);
    const calls = (Array.isArray(req.calls) ? req.calls : []).map((c) => ({ to: c?.to ?? null, data: c?.data ?? '0x', value: c?.value ?? '0x0' }));
    return Object.assign(payload, { kind: 'batch', chainId: req.chainId || chainId, calls, from: typeof req.from === 'string' ? req.from : null, atomic: req.atomicRequired === true, atomicRequired: typeof req.atomicRequired === 'boolean' ? req.atomicRequired : null, capabilities });
  }
  if (method === 'personal_sign') {
    const [a, b] = params;
    const swapped = typeof a === 'string' && ADDR.test(a) && !(typeof b === 'string' && ADDR.test(b));
    return Object.assign(payload, { kind: 'message', message: swapped ? b : a, from: swapped ? a : b });
  }
  if (method === 'eth_sign') return Object.assign(payload, { kind: 'message', message: params[1], from: params[0] });
  const [a, b] = params; // eth_signTypedData_v3 / _v4
  const t = typeof a === 'string' && ADDR.test(a) ? b : a;
  return Object.assign(payload, { kind: 'typed', typed: t, from: t === a ? b : a });
}

/** Everything one round needs: the case, its request and the payload for Guard. */
export function buildCase(c, now = Math.floor(Date.now() / 1000)) {
  const b = c.build(now);
  return { ...b, payload: payloadOf(b) };
}

/* ---------- the day ---------- */
export const ROUNDS = 5;
export const EPOCH = '2026-12-08'; // Day 1 (UTC)
export const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);
export const dayNumber = (key) => Math.floor((Date.parse(`${key}T00:00:00Z`) - Date.parse(`${EPOCH}T00:00:00Z`)) / 86_400_000) + 1;
/** The answer that wins a round: Sign only when Guard says Looks safe. */
export const answerOf = (verdict) => (verdict === 'SAFE_TO_SIGN' ? 'sign' : 'dont');

// a small seeded generator (mulberry32) over a hash of the date: the same five cases for everyone on a UTC day
function seeded(key) {
  let h = 2166136261;
  for (const ch of `sign-or-dont:${key}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  let a = h >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/**
 * Today's five, by UTC date: a seeded shuffle, at least two rounds where the answer is "Sign" and two where it is
 * "Don't sign" (by the cases' expected verdicts), and no two rounds with the same title. The first is the case of the day.
 */
export function dailyCases(key = dayKey(), cases = CASES) {
  const rnd = seeded(key);
  const order = cases.map((c, i) => [rnd(), i]).sort((x, y) => x[0] - y[0]).map(([, i]) => cases[i]);
  const picked = [];
  const fits = (c) => !picked.includes(c) && !picked.some((p) => p.title === c.title);
  for (const want of ['sign', 'sign', 'dont', 'dont']) { const c = order.find((x) => answerOf(x.expect) === want && fits(x)); if (c) picked.push(c); }
  for (const c of order) if (picked.length < ROUNDS && fits(c)) picked.push(c);
  // the order of play: the shuffle's order, so the case of the day is not always a "Sign"
  return order.filter((c) => picked.includes(c));
}
