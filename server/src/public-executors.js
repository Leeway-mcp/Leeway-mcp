// Public executor contracts (1.12): contracts that anyone can make move the tokens they hold. A token sent to one, by a
// transfer or an EIP-3009 Transfer- or ReceiveWithAuthorization, is not a payment to any one merchant: it can be taken
// by whoever calls the contract next. payees.js makes every address here never a payee, on every chain (set 4). The
// entries marked anyCall call any contract for any caller (the multicalls, Safe's MultiSendCallOnly, the forwarder): an
// allowance to one can be used by anyone, so the firewall refuses a permit whose spender is one (payees.js
// anyCallSpender). The routers and position managers pull only from their own caller: an allowance to one is ordinary.
//
// Each deployment was read on 2026-12-28, read-only, from the chain's public RPC in data.js CHAINS: eth_getCode, and the
// keccak256 of the runtime code is recorded below. A deployment is listed only when both hold on that chain:
//   - the code: Sourcify (sourcify.dev, server API v2) verifies this address on this chain as the named contract, or the
//     code hash equals a Sourcify-verified deployment of the same address, or (seven Universal Router deployments and the
//     V4 PositionManager on Celo) the code has the size of a Sourcify-verified one of the same contract and differs from
//     it only in runs of at most 32 bytes (constructor immutables and the metadata hash);
//   - the behaviour: an eth_call (nothing signed or sent) with a state override that credits the contract 1,000,000 units
//     of a token on that chain (its balance slot set by the override; on Elysium, where no token is known, WETH9's code
//     placed by the override; for the Universal Router on Elysium, one native coin): from an arbitrary address, the
//     contract sent all of it to another arbitrary address, read in the same call, and the same request for one unit
//     more reverted (UniswapInterfaceMulticall: its inner call failed and nothing moved; the V4 PositionManager's SWEEP
//     takes the whole balance, so it has no such case). The two contracts that act only on a signed request
//     (MulticallerWithSigner, BiconomyForwarder) were checked from their verified source: any key may sign (the signer
//     is the request's own field), so anyone can make them call any contract.
// Read at blocks:
//   robinhood 148381387, ethereum 26729211, base 76376336, arbitrum 537456612, polygon 99840072, optimism 161433432
//   sepolia 12430262, avalanche 104299130, base-sepolia 77718870, celo 86564882, bsc 141994500, polygon-amoy 56642783
//   gnosis 50021938, mode 49149029, hyperevm 55111832, elysium 32751557, elysium-testnet 38759404
// Not listed (see the 1.12 notes in docs/POLICY.md): Safe's MultiSend (it refuses a direct call, so it can only be a
// target of a Safe's delegatecall: tokens sent there are stuck, not taken), Gelato's ERC-2771 relays (only Gelato's
// executors may call them), the same addresses on chains where other code lives there or the probe failed, deployments
// whose code could not be verified, and Arc (its public RPCs did not answer from where the table was read).
// Maintenance: server/scripts/public-executors-pin.mjs prints the digest (--digest, offline) and re-reads every code hash
// (--verify, read-only). A chain removed from data.js CHAINS must leave this table in the same change, or payees.js
// refuses to load. Changing the table needs the new pin here and in test/public-executors.js.
//
// No imports: the table is data only. PUBLIC_EXECUTORS_SHA256 pins it (payees.js publicExecutorsDigest: one line per
// deployment, "name\thow\tanyCall\taddress\tchain\tcodehash", sorted, joined by "\n"); payees.js refuses to load a
// table edited without its pin.
const freeze = (o) => { for (const v of Object.values(o)) if (v && typeof v === 'object') freeze(v); return Object.freeze(o); };
/** [{ name, how, anyCall, deployments: { address (lower case): { chain: keccak256 of the runtime code } } }] */
export const PUBLIC_EXECUTORS = freeze([
 {
  name: "Multicall3",
  how: "it calls any contract for any caller: aggregate, aggregate3, tryAggregate",
  anyCall: true,
  deployments: {
   '0xca11bde05977b3631167028862be2a173976ca11': {
    arbitrum: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    avalanche: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    base: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    'base-sepolia': '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    bsc: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    celo: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    elysium: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    'elysium-testnet': '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    ethereum: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    gnosis: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    hyperevm: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    mode: '0x8ec8aa5d07a37e47597b3a254f5cbf39fa2080526ae34db3a564fffed82b99ad',
    optimism: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    polygon: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    'polygon-amoy': '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    robinhood: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
    sepolia: '0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891',
   },
  },
 },
 {
  name: "Multicall2",
  how: "it calls any contract for any caller: aggregate, tryAggregate",
  anyCall: true,
  deployments: {
   '0x275617327c958bd06b5d6b871e7f491d76113dd8': {
    polygon: '0xefc5b48820d264c7fb98c9e333035058166ab49a0bc5b537566b4275ca65233f',
   },
   '0x5ba1e12693dc8f9c48aad8770482f4739beed696': {
    ethereum: '0x2eb09ed2a11f20b657388bed97188a4fb78804f99f4d1963e27f31e92da5f6cc',
   },
  },
 },
 {
  name: "Multicall (v1)",
  how: "it calls any contract for any caller: aggregate",
  anyCall: true,
  deployments: {
   '0xeefba1e63905ef1d7acba5a8513c70307c1ce441': {
    ethereum: '0x88004e820ef1c3d1dab4dc3a2419967e640b9977c6dee6a60a03d7d10da54187',
   },
  },
 },
 {
  name: "Vectorized's Multicaller",
  how: "it calls any contract for any caller: aggregate",
  anyCall: true,
  deployments: {
   '0x0000000000002bdbf1bf3279983603ec279cc6df': {
    arbitrum: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    avalanche: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    base: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    'base-sepolia': '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    bsc: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    celo: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    ethereum: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    gnosis: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    mode: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    optimism: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    polygon: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    'polygon-amoy': '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    robinhood: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
    sepolia: '0x769d3c23ac189c579d57ad681cc9e7d090ce7693494cdc22f8c3017e5c553db8',
   },
  },
 },
 {
  name: "Vectorized's MulticallerWithSender",
  how: "it calls any contract for any caller: aggregateWithSender",
  anyCall: true,
  deployments: {
   '0x00000000002fd5aeb385d324b580fca7c83823a0': {
    arbitrum: '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
    avalanche: '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
    base: '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
    'base-sepolia': '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
    bsc: '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
    ethereum: '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
    mode: '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
    optimism: '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
    polygon: '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
    robinhood: '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
    sepolia: '0x9087468b015b423c114d30d2e44a33d0f5912f4dbbd3d54f9ca3f7f55e3875ee',
   },
  },
 },
 {
  name: "Vectorized's MulticallerWithSigner",
  how: "it calls any contract for a request signed by any key: aggregateWithSigner",
  anyCall: true,
  deployments: {
   '0x000000000000d9ecebf3c23529de49815dac1c4c': {
    arbitrum: '0x0f1320851cf5eaf2f7d5871a45d677c7ebb2a756e0e0d819b600d30493a4dba7',
    base: '0x0f1320851cf5eaf2f7d5871a45d677c7ebb2a756e0e0d819b600d30493a4dba7',
    'base-sepolia': '0x0f1320851cf5eaf2f7d5871a45d677c7ebb2a756e0e0d819b600d30493a4dba7',
    ethereum: '0x0f1320851cf5eaf2f7d5871a45d677c7ebb2a756e0e0d819b600d30493a4dba7',
    mode: '0x0f1320851cf5eaf2f7d5871a45d677c7ebb2a756e0e0d819b600d30493a4dba7',
    optimism: '0x0f1320851cf5eaf2f7d5871a45d677c7ebb2a756e0e0d819b600d30493a4dba7',
    polygon: '0x0f1320851cf5eaf2f7d5871a45d677c7ebb2a756e0e0d819b600d30493a4dba7',
    sepolia: '0x0f1320851cf5eaf2f7d5871a45d677c7ebb2a756e0e0d819b600d30493a4dba7',
   },
  },
 },
 {
  name: "Safe's MultiSendCallOnly 1.3.0",
  how: "it calls any contract for any caller when called directly: multiSend",
  anyCall: true,
  deployments: {
   '0x40a2accbd92bca938b02010e17a5b8929b49130d': {
    arbitrum: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    avalanche: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    base: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    'base-sepolia': '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    bsc: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    celo: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    elysium: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    'elysium-testnet': '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    ethereum: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    gnosis: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    hyperevm: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    mode: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    optimism: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    polygon: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    'polygon-amoy': '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    robinhood: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    sepolia: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
   },
   '0xa1dabef33b3b82c7814b6d82a79e50f4ac44102b': {
    arbitrum: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    avalanche: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    base: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    'base-sepolia': '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    bsc: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    celo: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    elysium: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    ethereum: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    gnosis: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    hyperevm: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    mode: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    optimism: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    polygon: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    'polygon-amoy': '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    robinhood: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
    sepolia: '0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad',
   },
  },
 },
 {
  name: "Safe's MultiSendCallOnly 1.4.1",
  how: "it calls any contract for any caller when called directly: multiSend",
  anyCall: true,
  deployments: {
   '0x9641d764fc13c8b624c04430c7356c1c7c8102e2': {
    arbitrum: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    avalanche: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    base: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    'base-sepolia': '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    bsc: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    celo: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    elysium: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    ethereum: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    gnosis: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    hyperevm: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    mode: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    optimism: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    polygon: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    'polygon-amoy': '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    robinhood: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
    sepolia: '0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939',
   },
  },
 },
 {
  name: "Safe's MultiSendCallOnly 1.5.0",
  how: "it calls any contract for any caller when called directly: multiSend",
  anyCall: true,
  deployments: {
   '0xa83c336b20401af773b6219ba5027174338d1836': {
    arbitrum: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    avalanche: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    base: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    'base-sepolia': '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    bsc: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    celo: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    elysium: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    ethereum: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    gnosis: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    hyperevm: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    mode: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    optimism: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    polygon: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    'polygon-amoy': '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    robinhood: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
    sepolia: '0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663',
   },
  },
 },
 {
  name: "Uniswap V3 NonfungiblePositionManager",
  how: "its sweepToken sends any token it holds to any recipient, for any caller",
  anyCall: false,
  deployments: {
   '0x03a520b32c04bf3beef7beb72e919cf822ed34f1': {
    base: '0x9177a11768996e8f951e0f0013d7165134178b15b21fb9916108f995e6c564bf',
   },
   '0x1238536071e1c677a632429e3655c799b22cda52': {
    sepolia: '0x390d49631aefbf890c9415457b4639243ff16092ded43ce8f885fde8a5a34868',
   },
   '0x27f971cb582bf9e50f397e4d29a5c7a34f11faa2': {
    'base-sepolia': '0x60f3e548ae28f43dfdedd281dc9233b7135dcae55050662c985583df84bc453d',
   },
   '0x3d79edaabc0eab6f08ed885c05fc0b014290d95a': {
    celo: '0x5be93c65c71abd9ced97ce6522beb801e340e9b3bb687a87d089116f58234922',
   },
   '0x655c406ebfa14ee2006250925e54ec43ad184f8b': {
    avalanche: '0x205ff9899554c143a43f678aaed40fbdac7a6339dcfd4992a199314d52bb9ab0',
   },
   '0x7b8a01b39d58278b5de7e48c8449c9f4f5170613': {
    bsc: '0xbc0177f23ffd65c41e41fb201e170cb253489d7d637f8f6a15743a1f861160f5',
   },
   '0xc36442b4a4522e871399cd717abdd847ab11fe88': {
    arbitrum: '0x45b4bff8136324d175c01151fd0fb715c82bcc8923019a4faba3eafb0cc3a20b',
    ethereum: '0x692e658b31cbe3407682854806658d315d61a58c7e4933a2f91d383dc00736c6',
    optimism: '0x8ded00bd0e1fd41d3d876539253086023145272ec80fe30d3354a7c10fbc2523',
    polygon: '0xdcffe49a687c3ea536e42193f2e0bc89c20282c7bd6106eddc2bfc19a091114e',
   },
  },
 },
 {
  name: "Uniswap V4 PositionManager",
  how: "its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller",
  anyCall: false,
  deployments: {
   '0x0b32f74f8365d535783949e014b7754047b64e31': {
    'base-sepolia': '0x3c87fb51995d3b4c4e0a49b22ed3a2497d0e9ba24c29419a56c88c926ad9cbb1',
    'polygon-amoy': '0x34cae68fd29d9b57da69338464bcbbf2f67f1e6fcafb94d6505e51908b2ef274',
   },
   '0x1ec2ebf4f37e7363fdfe3551602425af0b3ceef9': {
    polygon: '0x876d8664907d1fa2b3f00e6f49671585abd614c836f110b36c1e76fd407e67ba',
   },
   '0x3c3ea4b57a46241e54610e5f022e5c45859a1017': {
    optimism: '0xe4322627bfc2ef92e06ca70f93e897a78882ec7023c411c498846e87318f37de',
   },
   '0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4': {
    sepolia: '0xcffd746f78c2b50aafd19076bbe9c48f14446e5248fc5d76b9b4896610e51aab',
   },
   '0x4b2c77d209d3405f41a037ec6c77f7f5b8e2ca80': {
    'base-sepolia': '0xe8329b35b8b34290b6cf03affc0836f7b23205229cc96ffdc66544b93112c076',
   },
   '0x7a4a5c919ae2541aed11041a1aeee68f1287f95b': {
    bsc: '0x07867576e9a6a0fdcead21a487dce04eae6161fb350edc8c56954c09fa015ef0',
   },
   '0x7c5f5a4bbd8fd63184577525326123b519429bdc': {
    base: '0x243f9e091ddf11c7c04e28059fdbbf1bab82b72d414fafb8e096c097aaeb622a',
   },
   '0xb74b1f14d2754acfcbbe1a221023a5cf50ab8acd': {
    avalanche: '0xabd80e476783c8cf55c44af17dcc96990359b5999a61075fd2402858f92311ff',
   },
   '0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e': {
    ethereum: '0x77e36c08b19959a30dde46dec9abe6208e371ff2f56884a56fe1e1a53615528b',
   },
   '0xc9baaaae1c3ca0263336f0a05c1969706df8338a': {
    sepolia: '0x5f06079dd08c8ab66b0420fef286ea2d42eb4531d85d91d07ffe9208098bd549',
   },
   '0xd88f38f930b7952f2db2432cb002e7abbf3dd869': {
    arbitrum: '0x6156ddaa1c8cd2c26d37455a5dc57b1761dc2848856426c0ac261ae0c7fecd68',
   },
   '0xf7965f3981e4d5bc383bfbcb61501763e9068ca9': {
    celo: '0x65ed6522cbf9a8ee5de234f68f7fe798df9ba3aa56a233acf47fc530a595bd0f',
   },
  },
 },
 {
  name: "UniswapInterfaceMulticall",
  how: "it calls any contract for any caller: multicall",
  anyCall: true,
  deployments: {
   '0x0139141cd4ee88df3cdb65881d411bae271ef0c2': {
    avalanche: '0xaa2f42ac8eed7b6fce9828f68d29f3734387c3508e9a71fa83068cdff475cee8',
   },
   '0x091e99cb1c49331a94dd62755d168e941abd0693': {
    base: '0xaa2f42ac8eed7b6fce9828f68d29f3734387c3508e9a71fa83068cdff475cee8',
   },
   '0x1f98415757620b543a52e61c46b32eb19261f984': {
    arbitrum: '0xaa2f42ac8eed7b6fce9828f68d29f3734387c3508e9a71fa83068cdff475cee8',
    ethereum: '0xaa2f42ac8eed7b6fce9828f68d29f3734387c3508e9a71fa83068cdff475cee8',
    optimism: '0xaa2f42ac8eed7b6fce9828f68d29f3734387c3508e9a71fa83068cdff475cee8',
    polygon: '0xaa2f42ac8eed7b6fce9828f68d29f3734387c3508e9a71fa83068cdff475cee8',
   },
   '0x633987602de5c4f337e3dbf265303a1080324204': {
    celo: '0xaa2f42ac8eed7b6fce9828f68d29f3734387c3508e9a71fa83068cdff475cee8',
   },
   '0x963df249ed09c358a4819e39d9cd5736c3087184': {
    bsc: '0xaa2f42ac8eed7b6fce9828f68d29f3734387c3508e9a71fa83068cdff475cee8',
   },
   '0xd7f33bcdb21b359c8ee6f0251d30e94832baad07': {
    sepolia: '0xaa2f42ac8eed7b6fce9828f68d29f3734387c3508e9a71fa83068cdff475cee8',
   },
  },
 },
 {
  name: "PancakeSwap SmartRouter",
  how: "its sweepToken sends any token it holds to any recipient, for any caller",
  anyCall: false,
  deployments: {
   '0x13f4ea83d0bd40e75c8222255bc855a974568dd4': {
    bsc: '0x25cbde77f2ef6d474c31f738e67ab99e604471170d8a0ab4f544cbaba969d078',
    ethereum: '0xfa83427988025833b0c71629cd232e3e8c7bdcc4fe34a5419ccc79b42aa7a637',
   },
   '0x678aa4bf4e210cf2166753e054d5b7c31cc7fa86': {
    base: '0x507ee9a03347da689bb73439e40c475d9581bf9a99c0a5d1bdb780a18652b8c9',
    'base-sepolia': '0xc63f1139d9b4e4ef356b7df10e105563389d14f7bda6081f00e5050e5c7df46d',
    sepolia: '0xef434dd83e0538b2538365852c99448ded64b842ced0d4ddbd86c886a4c1d5bc',
   },
  },
 },
 {
  name: "PancakeSwap V3 NonfungiblePositionManager",
  how: "its sweepToken sends any token it holds to any recipient, for any caller",
  anyCall: false,
  deployments: {
   '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364': {
    arbitrum: '0x377374dbbcb9d3e5f0c3bf7eda78ec6f0c363473958d34a662251e24fca26c0d',
    base: '0xf7fdc94dde21d4b872e43bcdc8b5e92968c7640abb2bfa4852fbae910d7f6d5e',
    'base-sepolia': '0xf7fdc94dde21d4b872e43bcdc8b5e92968c7640abb2bfa4852fbae910d7f6d5e',
    bsc: '0xf64dd82357e77afddcd6dd56f4ba161f44fe90a6f72da5433f8fc6901440197f',
    ethereum: '0x1b3c0226c7c3ea4fc4f411b82c2fd80da3e203f58768c08716c6f7bab9afd03d',
    sepolia: '0x0a7f04cd9bbcd7648c9b1637a6713d4e90f77e9ae97d755a08afba1e23182350',
   },
  },
 },
 {
  name: "PancakeSwap Universal Router",
  how: "its SWEEP command sends any token it holds to any recipient, for any caller",
  anyCall: false,
  deployments: {
   '0x1a0a18ac4becddbd6389559687d1a73d8927e416': {
    bsc: '0xc5af5d1a2b8539337cdb6e3992026ccb3ba8e70f81b56ab471d13c1a268fd724',
   },
   '0x65b382653f7c31bc0af67f188122035461ec9c76': {
    ethereum: '0xdb8dfdb9e10400c36fae415f58c5d4a6a573b28e2bd1e25a6328623a2112d3f6',
   },
  },
 },
 {
  name: "Uniswap SwapRouter",
  how: "its sweepToken sends any token it holds to any recipient, for any caller",
  anyCall: false,
  deployments: {
   '0xe592427a0aece92de3edee1f18e0157c05861564': {
    arbitrum: '0x0c84ebe12118f30206a5dd66607005e72a85606f5e781c6ae99ab01bdae3bb4d',
    ethereum: '0xbb90113d2f9a5e9b7feb15a1d1fff06c1ee1575b3f9b1181778ffd0cf633e7ea',
    optimism: '0x9dffd8411440a087462a2cbbd81ff09516dcb193d6a8d58a367ad9e42a8f622f',
    polygon: '0x337e254015a15cf0284fa2e454033dce87417fd99c898da14ecc78e7d0d3a61d',
   },
  },
 },
 {
  name: "Uniswap SwapRouter02",
  how: "its sweepToken sends any token it holds to any recipient, for any caller",
  anyCall: false,
  deployments: {
   '0x2626664c2603336e57b271c5c0b26f421741e481': {
    base: '0x38bd640f47df62b2fd5a6755a63f4976ad847dc9b946ae0d145d21d16bb124e4',
   },
   '0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e': {
    sepolia: '0xe7f98ee73dfe6d5c96cbf8936920f496b1b82f24326d6a415b4144a2252271de',
   },
   '0x5615cdab10dc425a742d643d949a7f474c01abc4': {
    celo: '0xec8b1d6527bdadca0f0158435b41f0a9518215005a39b1f286d6a3628b7f806c',
   },
   '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45': {
    arbitrum: '0x209f9820ed7257d51c2f96ee837e8ec057b44774899f4be16fc45bd30cbb16f6',
    ethereum: '0x6ec798e80f3a19de650826338677604e54d6664f44a33b53a20b22b1939f402e',
    optimism: '0x3199a91b0b54bb5e4717f543da9c1bd8efd451d200689d52ef0845d3aa7904f0',
    polygon: '0x04cdae9f4e3eea720a4d0ea57b46c20ae0c7f40ee77182f32dc63ddc0dfbba5b',
   },
   '0x94cc0aac535ccdb3c01d6787d6413c739ae12bc4': {
    'base-sepolia': '0x60e9352f5af4eee63b41456f85bf80c63044e98123ad599d41d87f2d068de0be',
   },
   '0xb971ef87ede563556b2ed4b1c0b0019111dd85d2': {
    bsc: '0xb5d42e79aedc88b789afbba7720e705afc985a56083c52f1ac66d094f31ef76b',
   },
   '0xbb00ff08d01d300023c629e8ffffcb65a5a578ce': {
    avalanche: '0xdb7c09d1148af8ddb943f20bce08232d25b74c65cadbc1b1f13241a56466632b',
   },
  },
 },
 {
  name: "Biconomy's trusted forwarder (BiconomyForwarder)",
  how: "it forwards a request signed by any key to any contract: executePersonalSign, executeEIP712",
  anyCall: true,
  deployments: {
   '0x84a0856b038eaad1cc7e297cf34a7e72685a8693': {
    ethereum: '0x0b9cb88c85fa41c686717f34a7f9adf702c94bb6e3709a421ad198c031b52865',
   },
   '0x86c80a8aa58e0a4fa09a69624c31ab2a6cad56b8': {
    bsc: '0x0b9cb88c85fa41c686717f34a7f9adf702c94bb6e3709a421ad198c031b52865',
    gnosis: '0x0b9cb88c85fa41c686717f34a7f9adf702c94bb6e3709a421ad198c031b52865',
    polygon: '0x0b9cb88c85fa41c686717f34a7f9adf702c94bb6e3709a421ad198c031b52865',
   },
  },
 },
 {
  name: "Uniswap Universal Router",
  how: "its SWEEP command sends any token it holds to any recipient, for any caller",
  anyCall: false,
  deployments: {
   '0x1095692a6237d83c6a72f3f5efedb9a670c49223': {
    bsc: '0xcce7316a5fce11c6c4f929a17f94f9bb90c4bec70d84a264dbed476c92de9f95',
    optimism: '0xcce7316a5fce11c6c4f929a17f94f9bb90c4bec70d84a264dbed476c92de9f95',
    polygon: '0xcce7316a5fce11c6c4f929a17f94f9bb90c4bec70d84a264dbed476c92de9f95',
   },
   '0x1906c1d672b88cd1b9ac7593301ca990f94eae07': {
    base: '0x4899c516cf2f0b82251ab88630a9b326d1a2668855c553f9f5a0ea2de993e63b',
    bsc: '0x4899c516cf2f0b82251ab88630a9b326d1a2668855c553f9f5a0ea2de993e63b',
   },
   '0x23617e59a5925b2a4bf75d73ff6711cd0b29de85': {
    ethereum: '0x55e6b334152096d60367d7ab24241948b31e8d0e66adc8b81cba049a19f9d2ac',
   },
   '0x2d01411773c8c24805306e89a41f7855c3c4fe65': {
    arbitrum: '0x51536ca9d25ebbc535351834b75115ba1843fb402c003d65ead6c760be6cc1c0',
   },
   '0x3a9d48ab9751398bbfa63ad67599bb04e4bdf98b': {
    sepolia: '0x14f7c9253a5406bafa90cb512f4a2db2a10513886603e7a9b4a2e72329e944f4',
   },
   '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad': {
    arbitrum: '0xe72a84fbd7054ee6bb516ee3af88481bec25218171060230d860fc25f8c8c8f6',
    avalanche: '0x7639b416e4c4853d03bb79f344a4a18a880dcfd5b6c7eabc593228ffc44c00b5',
    base: '0x22012aadd3eee0619c2f965721019fa66ae1b6218556ef7f985f842a9b72c899',
    bsc: '0x60382f8619d7b2db89efaf667ae32ea543cf9b2f0a483db5c245e9b04cd0f6c6',
    celo: '0x25d117f8052e1969230d501eafee6cccd9e8abdb28c5e24924d9d4dd4961f7d9',
    ethereum: '0xc4f0904cd0f741bb3ab2a16013d23b4d72eec59e3cb24879f0f0ba0c3fea24d9',
    optimism: '0x2b131fe9527e63685fdc18cb71a094c78ac2a6679502511e6b918cf487efde3b',
    polygon: '0xa1709b1c4ae6696f2f3e2cabfdd9bd08e74b03209790fd150f3116d9e1b27ea9',
    sepolia: '0xfeb950c4e4bcc9e7da91e38175d5a4355909112eb8cb162aca00777ad219110f',
   },
   '0x4c60051384bd2d3c01bfc845cf5f4b44bcbe9de5': {
    arbitrum: '0xa244981ab07751747d6a0f5aaadd2fffe587fc35c2e93797eef1cb5234cc2b22',
    ethereum: '0xe066f52c2bd02cdc6091e3a8bab3274febe4ebc49ddd79e0583920d443ddbd44',
    polygon: '0xf5582a6c0f8c313be717a087ae7694d1564ff22c5df366fe46f98fa359d98445',
   },
   '0x4c82d1fbfe28c977cbb58d8c7ff8fcf9f70a2cca': {
    ethereum: '0x70c9ea2b275087aea3d57ae48e2d30e272a07ff5b6c7974bd47c21478b37face',
   },
   '0x4dae2f939acf50408e13d58534ff8c2776d45265': {
    avalanche: '0x5a523a26f7bd265196644e625e633d30054cc18a28dc46559e5e6cefa261b0b3',
    bsc: '0x58441c7476ff60acb59bc7793d05c6e6f8dc8cfd4101b88dcddbd900798e30c1',
    sepolia: '0x05ad1a86fe19903fd24dcbc94bf5e737e61987a7ca42aada6ac5a7dcb185d3e0',
   },
   '0x5dc88340e1c5c6366864ee415d6034cadd1a9897': {
    bsc: '0x67d4de1a221951f553c8cb00b4ee8bcf1e57fcfa196af0e4bcb670e7bc099720',
   },
   '0x5e325eda8064b456f4781070c0738d849c824258': {
    arbitrum: '0x48e9b982377e2c3fa10bba22b247624b5e225a8883a8e8015377d4b493cf20c1',
   },
   '0x643770e279d5d0733f21d6dc03a8efbabf3255b4': {
    celo: '0x349ab1c0a6bb69dab4e7d3f5bce5fcf4ea7e3e9ad4986a6b4597c162138791ce',
    polygon: '0x77cf62ceec06a3c81123232e69ef6bbdeaba25949364664e660d94cc82234113',
   },
   '0x661e93cca42afacb172121ef892830ca3b70f08d': {
    avalanche: '0x39821d3bb1dd8bd39de51a4f9ebd6ca19e41085645765cf4576405ee31c7dd83',
   },
   '0x66a9893cc07d91d95644aedd05d03f95e1dba8af': {
    arbitrum: '0x6a5f46971b50c6e1b7eef97902311444e479d734e4f80ad88367783cf373fe7f',
    base: '0x6a5f46971b50c6e1b7eef97902311444e479d734e4f80ad88367783cf373fe7f',
    bsc: '0x6a5f46971b50c6e1b7eef97902311444e479d734e4f80ad88367783cf373fe7f',
    ethereum: '0x6a5f46971b50c6e1b7eef97902311444e479d734e4f80ad88367783cf373fe7f',
    hyperevm: '0x6a5f46971b50c6e1b7eef97902311444e479d734e4f80ad88367783cf373fe7f',
    optimism: '0x6a5f46971b50c6e1b7eef97902311444e479d734e4f80ad88367783cf373fe7f',
    polygon: '0x6a5f46971b50c6e1b7eef97902311444e479d734e4f80ad88367783cf373fe7f',
    robinhood: '0x6a5f46971b50c6e1b7eef97902311444e479d734e4f80ad88367783cf373fe7f',
   },
   '0x6ff5693b99212da76ad316178a184ab56d299b43': {
    arbitrum: '0x27713951fb0660a1422b710122022d90723d883dc7b72949be79cb2957d234e0',
    avalanche: '0x27713951fb0660a1422b710122022d90723d883dc7b72949be79cb2957d234e0',
    base: '0x27713951fb0660a1422b710122022d90723d883dc7b72949be79cb2957d234e0',
    bsc: '0x27713951fb0660a1422b710122022d90723d883dc7b72949be79cb2957d234e0',
    elysium: '0x27713951fb0660a1422b710122022d90723d883dc7b72949be79cb2957d234e0',
    ethereum: '0x27713951fb0660a1422b710122022d90723d883dc7b72949be79cb2957d234e0',
    optimism: '0x27713951fb0660a1422b710122022d90723d883dc7b72949be79cb2957d234e0',
    robinhood: '0x27713951fb0660a1422b710122022d90723d883dc7b72949be79cb2957d234e0',
   },
   '0x7dfd4f31be6814d2906bde155c3e1b146eac1468': {
    sepolia: '0xc246ba93f1265ad63a06c9cdf895852e120e14f6283ce5d6cdc7e3ae5a6d035a',
   },
   '0x7e4f6c5e954da5c61b3423d81e2277431ac043f3': {
    sepolia: '0x6959fe4bd59d006ce09ec87807835c28bb7dcc3f89854390c398e4e381638c7c',
   },
   '0x82635af6146972cd6601161c4472ffe97237d292': {
    avalanche: '0x6d76510e6139ea96dd8fb0cb95be1e592bd92dee8639fc19ca18bc1014682de9',
   },
   '0x851116d9223fabed8e56c0e6b8ad0c31d98b3507': {
    base: '0x4f6c277b785393c8af39c5aeb47e5b48810f43de789a747434873dd2c40d945e',
    bsc: '0x4f6c277b785393c8af39c5aeb47e5b48810f43de789a747434873dd2c40d945e',
    ethereum: '0x4f6c277b785393c8af39c5aeb47e5b48810f43de789a747434873dd2c40d945e',
    optimism: '0x4f6c277b785393c8af39c5aeb47e5b48810f43de789a747434873dd2c40d945e',
    sepolia: '0x4f6c277b785393c8af39c5aeb47e5b48810f43de789a747434873dd2c40d945e',
   },
   '0x8702463e73f74d0b6765abceb314ef07acb92650': {
    'base-sepolia': '0x2aa613cbe4bce524d53cb3ed1d6a8924d9ef1ccd00b250b64aa77c8eb376bf7e',
   },
   '0x8b844f885672f333bc0042cb669255f93a4c1e6b': {
    arbitrum: '0x044f2b705121c45ed323e44121bf020ce429925e4fd3d8e659a43974d86569ee',
    avalanche: '0xc544aacdea882c94f7058ebe5bb43c274e92a9d107c76946470fade16baa6d4c',
    'base-sepolia': '0x01577a50bc57965c0eb0e4081ff096f02924449a8954b75323517f83c7d6ca2b',
    bsc: '0x080335c24226d69ac77599e549142816c09dc99e206a0e7bb977d8ceb4472f31',
    celo: '0xeab01935e1c24047c146880c0301d9a208c04f69f873210316909397024421fe',
    optimism: '0x0f90866ae08546645fe610bc122ef1ce1d3f10e256068c19e63819ede22c375e',
    polygon: '0xc5d286e502a7078af6bb28cd02fa525b47809c351d54cc660465f3fa8d68476f',
    sepolia: '0x6e02ba3d21d0e795cba7ff279e08bf3fd65cff616cfc4c1a175000f5f16f9f77',
   },
   '0x95273d871c8156636e114b63797d78d7e1720d81': {
    'base-sepolia': '0x6e2a7f12b9d5fa07e47700c58deb39b59e25899209cde0e97e503067adbc14a5',
    sepolia: '0x4f96dc309d9615fcc7758718e16d40a3c9f477c5ecc71c17b1a6ccb6e35f97e4',
   },
   '0xa51afafe0263b40edaef0df8781ea9aa03e381a3': {
    arbitrum: '0xc15e8e18812f640245cac34716a18270e3d3288e99b328a410401888ff484720',
    base: '0xc15e8e18812f640245cac34716a18270e3d3288e99b328a410401888ff484720',
    ethereum: '0xc15e8e18812f640245cac34716a18270e3d3288e99b328a410401888ff484720',
    optimism: '0xc15e8e18812f640245cac34716a18270e3d3288e99b328a410401888ff484720',
   },
   '0xb555edf5dcf85f42ceef1f3630a52a108e55a654': {
    optimism: '0x6ca3e455e9c9e77ea11f5c368e849ffb9d443a89921d7833187551f68d090da4',
   },
   '0xc09255d86db563cbc11c2fcf4a0c512e160111b4': {
    optimism: '0xba894f04adabac264993bc9ef53287533533d1448b8c20704db67d04ef514ef2',
   },
   '0xcb1355ff08ab38bbce60111f1bb2b784be25d7e8': {
    optimism: '0xb802ddd2475fd3da72325995cb33acc04904036f8b77e36d8b103445c9baa4a4',
    sepolia: '0x0ad6fdc2b5b8368a24f03ec9f3ffefae45f510a8e90cb90ccd87b53c25f8f565',
   },
   '0xd6145b2d3f379919e8cdeda7b97e37c4b2ca9c40': {
    base: '0x816c75fe7f6ccf8fe8b14825091e8dff301fe7ffd4b962f89b2981a747facc08',
   },
   '0xdc264714f68d84cf29bc605589405e78bdbe7c9f': {
    bsc: '0xe867d0c9a826a351e9d8cefc0fa947d71a497b9ecb0395380814a064fc8465a4',
    polygon: '0x370874a6575cc7bd5cef1d58b30d0ce5905a90a54e955695573d2e896f1e9733',
   },
   '0xec7be89e9d109e7e3fec59c222cf297125fefda2': {
    optimism: '0xbf5a4dd31f439c33bb57e7954dd9db4b52be2160f0990f0d23a43637cf13f8fd',
    polygon: '0xca4217d92cbf15d249d5d3a0900186d9a058999a0620e586090bbd8e2ffeb145',
    sepolia: '0x05ad1a86fe19903fd24dcbc94bf5e737e61987a7ca42aada6ac5a7dcb185d3e0',
   },
   '0xec8b0f7ffe3ae75d7ffab09429e3675bb63503e4': {
    arbitrum: '0x63efaba02b0a5186569dedb59ef43f65c8a1baa97af465409ebf689fcc8fcc6c',
    base: '0xbee1ab9c385cd0c1650595f09184f767073439e5092f04b7d8e8481f53d3c8a5',
    bsc: '0x02b5e180a26e88ffae672d36eeb153a8232cc0d7b0c00132e85ad49f066b620c',
    celo: '0x349ab1c0a6bb69dab4e7d3f5bce5fcf4ea7e3e9ad4986a6b4597c162138791ce',
    optimism: '0xd185f013b0d85be2c4ec1d1451cba4389b5a7c48d5fcbfbc3c8f7967ef796a5d',
   },
   '0xef1c6e67703c7bd7107eed8303fbe6ec2554bf6b': {
    ethereum: '0x986ec41ff2d7c67fa2e502d2a864033149dc120ef11e516fa584a7e3eceac346',
   },
   '0xfdf682f51fe81aa4898f0ae2163d8a55c127fbc7': {
    base: '0x4436f45787722467059726381c27a999d0725a7a8b6ae2c4217223987275e3ef',
   },
  },
 },
]);
/** SHA-256 of PUBLIC_EXECUTORS (payees.js publicExecutorsDigest). */
export const PUBLIC_EXECUTORS_SHA256 = '612c83356837c6cacf6df35565c261284d8d689fcfae404d6fda3b63d8874f36';
