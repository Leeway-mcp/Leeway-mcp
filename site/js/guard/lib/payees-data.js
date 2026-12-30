// GENERATED from extension/lib/payees-data.js by `npm run sync-site`. Do not edit here.
// GENERATED from server/src/payees.js by extension/scripts/sync-core.mjs. Do not edit here.
// Never a payee (1.12) and the pinned payment data, from server/src/payees.js, x402index.js, data.js, circle.js, onchain.js
// and onchainLimits.js, computed when the extension is synced: no imports, nothing read from the network. The three
// functions below are the server's own (their source text); the tables are the server's pins.
export const PERMIT2_ADDRESS = "0x000000000022d473030f116ddee9f6b43ac78ba3";
/** The x402 upto proxy (x402UptoPermit2Proxy): the Permit2 spender of an x402 "upto" payment; it pays witness.to. */
export const X402_UPTO_PROXY = "0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002";
const BURN_PAY_TO_SOLANA = ["11111111111111111111111111111111","1nc1nerator11111111111111111111111111111111"];
const BURN_PAY_TO_EXACT = ["0xdead000000000000000042069420694206942069"];
export const BURN_PAY_TO_HINT = "no one can spend from it, so a payment there is lost. Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this";
const NOT_CREDITED_HINT = 'a token sent there with a transfer authorization is credited to no one, so a payment there is lost. Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this';
const lc = (s) => String(s ?? '').toLowerCase();
/** The never-a-payee contracts (payees.js NEVER_A_PAYEE): lower-case address -> { kind: 'infrastructure' | 'stablecoin', name }. */
export const NEVER_A_PAYEE = new Map([
 ["0x000000000022d473030f116ddee9f6b43ac78ba3",{"kind":"infrastructure","name":"Permit2"}],
 ["0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002",{"kind":"infrastructure","name":"the x402 upto proxy (x402UptoPermit2Proxy)"}],
 ["0x0077777d7eba4688bdef3e311b846f25870a19b9",{"kind":"infrastructure","name":"Circle's GatewayWallet (testnet)"}],
 ["0x77777777dcc4d5a8b6e418fd04d8997ef11000ee",{"kind":"infrastructure","name":"Circle's GatewayWallet"}],
 ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",{"kind":"stablecoin","name":"the USDC token contract on base"}],
 ["0x036cbd53842c5426634e7929541ec2318f3dcf7e",{"kind":"stablecoin","name":"the USDC token contract on base-sepolia"}],
 ["0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",{"kind":"stablecoin","name":"the USDC token contract on polygon"}],
 ["0x41e94eb019c0762f9bfcf9fb1e58725bfb0e7582",{"kind":"stablecoin","name":"the USDC token contract on polygon-amoy"}],
 ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",{"kind":"stablecoin","name":"the USDC token contract on ethereum"}],
 ["0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",{"kind":"stablecoin","name":"the USDC token contract on sepolia"}],
 ["0xaf88d065e77c8cc2239327c5edb3a432268e5831",{"kind":"stablecoin","name":"the USDC token contract on arbitrum"}],
 ["0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e",{"kind":"stablecoin","name":"the USDC token contract on avalanche"}],
 ["0x5fc5360d0400a0fd4f2af552add042d716f1d168",{"kind":"stablecoin","name":"the USDG token contract on robinhood"}],
 ["0x3600000000000000000000000000000000000000",{"kind":"stablecoin","name":"the USDC token contract on arc-testnet"}],
 ["0xdac17f958d2ee523a2206206994597c13d831ec7",{"kind":"stablecoin","name":"the USDT token contract on ethereum"}],
 ["0x6b175474e89094c44da98b954eedeac495271d0f",{"kind":"stablecoin","name":"the DAI token contract on ethereum"}],
 ["0x50c5725949a6f0c72e6c4a641f24049a917db0cb",{"kind":"stablecoin","name":"the DAI token contract on base"}],
 ["0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",{"kind":"stablecoin","name":"the USDT token contract on arbitrum"}],
 ["0x0b2c639c533813f4aa9d7837caf62653d097ff85",{"kind":"stablecoin","name":"the USDC token contract on optimism"}],
 ["0x94b008aa00579c1307b0ef2c499ad98a8ce58e58",{"kind":"stablecoin","name":"the USDT token contract on optimism"}],
 ["0xc2132d05d31c914a87c6611c10748aeb04b58e8f",{"kind":"stablecoin","name":"the USDT token contract on polygon"}],
 ["0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d",{"kind":"stablecoin","name":"the USDC token contract on bsc"}],
 ["0x55d398326f99059ff775485246999027b3197955",{"kind":"stablecoin","name":"the USDT token contract on bsc"}],
 ["0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7",{"kind":"stablecoin","name":"the USDT token contract on avalanche"}],
 ["0xca11bde05977b3631167028862be2a173976ca11",{"kind":"public-executor","name":"Multicall3","how":"it calls any contract for any caller: aggregate, aggregate3, tryAggregate","chains":["arbitrum","avalanche","base","base-sepolia","bsc","celo","elysium","elysium-testnet","ethereum","gnosis","hyperevm","mode","optimism","polygon","polygon-amoy","robinhood","sepolia"],"anyCall":true}],
 ["0x275617327c958bd06b5d6b871e7f491d76113dd8",{"kind":"public-executor","name":"Multicall2","how":"it calls any contract for any caller: aggregate, tryAggregate","chains":["polygon"],"anyCall":true}],
 ["0x5ba1e12693dc8f9c48aad8770482f4739beed696",{"kind":"public-executor","name":"Multicall2","how":"it calls any contract for any caller: aggregate, tryAggregate","chains":["ethereum"],"anyCall":true}],
 ["0xeefba1e63905ef1d7acba5a8513c70307c1ce441",{"kind":"public-executor","name":"Multicall (v1)","how":"it calls any contract for any caller: aggregate","chains":["ethereum"],"anyCall":true}],
 ["0x0000000000002bdbf1bf3279983603ec279cc6df",{"kind":"public-executor","name":"Vectorized's Multicaller","how":"it calls any contract for any caller: aggregate","chains":["arbitrum","avalanche","base","base-sepolia","bsc","celo","ethereum","gnosis","mode","optimism","polygon","polygon-amoy","robinhood","sepolia"],"anyCall":true}],
 ["0x00000000002fd5aeb385d324b580fca7c83823a0",{"kind":"public-executor","name":"Vectorized's MulticallerWithSender","how":"it calls any contract for any caller: aggregateWithSender","chains":["arbitrum","avalanche","base","base-sepolia","bsc","ethereum","mode","optimism","polygon","robinhood","sepolia"],"anyCall":true}],
 ["0x000000000000d9ecebf3c23529de49815dac1c4c",{"kind":"public-executor","name":"Vectorized's MulticallerWithSigner","how":"it calls any contract for a request signed by any key: aggregateWithSigner","chains":["arbitrum","base","base-sepolia","ethereum","mode","optimism","polygon","sepolia"],"anyCall":true}],
 ["0x40a2accbd92bca938b02010e17a5b8929b49130d",{"kind":"public-executor","name":"Safe's MultiSendCallOnly 1.3.0","how":"it calls any contract for any caller when called directly: multiSend","chains":["arbitrum","avalanche","base","base-sepolia","bsc","celo","elysium","elysium-testnet","ethereum","gnosis","hyperevm","mode","optimism","polygon","polygon-amoy","robinhood","sepolia"],"anyCall":true}],
 ["0xa1dabef33b3b82c7814b6d82a79e50f4ac44102b",{"kind":"public-executor","name":"Safe's MultiSendCallOnly 1.3.0","how":"it calls any contract for any caller when called directly: multiSend","chains":["arbitrum","avalanche","base","base-sepolia","bsc","celo","elysium","ethereum","gnosis","hyperevm","mode","optimism","polygon","polygon-amoy","robinhood","sepolia"],"anyCall":true}],
 ["0x9641d764fc13c8b624c04430c7356c1c7c8102e2",{"kind":"public-executor","name":"Safe's MultiSendCallOnly 1.4.1","how":"it calls any contract for any caller when called directly: multiSend","chains":["arbitrum","avalanche","base","base-sepolia","bsc","celo","elysium","ethereum","gnosis","hyperevm","mode","optimism","polygon","polygon-amoy","robinhood","sepolia"],"anyCall":true}],
 ["0xa83c336b20401af773b6219ba5027174338d1836",{"kind":"public-executor","name":"Safe's MultiSendCallOnly 1.5.0","how":"it calls any contract for any caller when called directly: multiSend","chains":["arbitrum","avalanche","base","base-sepolia","bsc","celo","elysium","ethereum","gnosis","hyperevm","mode","optimism","polygon","polygon-amoy","robinhood","sepolia"],"anyCall":true}],
 ["0x03a520b32c04bf3beef7beb72e919cf822ed34f1",{"kind":"public-executor","name":"Uniswap V3 NonfungiblePositionManager","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["base"],"anyCall":false}],
 ["0x1238536071e1c677a632429e3655c799b22cda52",{"kind":"public-executor","name":"Uniswap V3 NonfungiblePositionManager","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["sepolia"],"anyCall":false}],
 ["0x27f971cb582bf9e50f397e4d29a5c7a34f11faa2",{"kind":"public-executor","name":"Uniswap V3 NonfungiblePositionManager","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["base-sepolia"],"anyCall":false}],
 ["0x3d79edaabc0eab6f08ed885c05fc0b014290d95a",{"kind":"public-executor","name":"Uniswap V3 NonfungiblePositionManager","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["celo"],"anyCall":false}],
 ["0x655c406ebfa14ee2006250925e54ec43ad184f8b",{"kind":"public-executor","name":"Uniswap V3 NonfungiblePositionManager","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["avalanche"],"anyCall":false}],
 ["0x7b8a01b39d58278b5de7e48c8449c9f4f5170613",{"kind":"public-executor","name":"Uniswap V3 NonfungiblePositionManager","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["bsc"],"anyCall":false}],
 ["0xc36442b4a4522e871399cd717abdd847ab11fe88",{"kind":"public-executor","name":"Uniswap V3 NonfungiblePositionManager","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["arbitrum","ethereum","optimism","polygon"],"anyCall":false}],
 ["0x0b32f74f8365d535783949e014b7754047b64e31",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["base-sepolia","polygon-amoy"],"anyCall":false}],
 ["0x1ec2ebf4f37e7363fdfe3551602425af0b3ceef9",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["polygon"],"anyCall":false}],
 ["0x3c3ea4b57a46241e54610e5f022e5c45859a1017",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["optimism"],"anyCall":false}],
 ["0x429ba70129df741b2ca2a85bc3a2a3328e5c09b4",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["sepolia"],"anyCall":false}],
 ["0x4b2c77d209d3405f41a037ec6c77f7f5b8e2ca80",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["base-sepolia"],"anyCall":false}],
 ["0x7a4a5c919ae2541aed11041a1aeee68f1287f95b",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["bsc"],"anyCall":false}],
 ["0x7c5f5a4bbd8fd63184577525326123b519429bdc",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["base"],"anyCall":false}],
 ["0xb74b1f14d2754acfcbbe1a221023a5cf50ab8acd",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["avalanche"],"anyCall":false}],
 ["0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["ethereum"],"anyCall":false}],
 ["0xc9baaaae1c3ca0263336f0a05c1969706df8338a",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["sepolia"],"anyCall":false}],
 ["0xd88f38f930b7952f2db2432cb002e7abbf3dd869",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["arbitrum"],"anyCall":false}],
 ["0xf7965f3981e4d5bc383bfbcb61501763e9068ca9",{"kind":"public-executor","name":"Uniswap V4 PositionManager","how":"its SWEEP action (modifyLiquidities) sends any token it holds to any recipient, for any caller","chains":["celo"],"anyCall":false}],
 ["0x0139141cd4ee88df3cdb65881d411bae271ef0c2",{"kind":"public-executor","name":"UniswapInterfaceMulticall","how":"it calls any contract for any caller: multicall","chains":["avalanche"],"anyCall":true}],
 ["0x091e99cb1c49331a94dd62755d168e941abd0693",{"kind":"public-executor","name":"UniswapInterfaceMulticall","how":"it calls any contract for any caller: multicall","chains":["base"],"anyCall":true}],
 ["0x1f98415757620b543a52e61c46b32eb19261f984",{"kind":"public-executor","name":"UniswapInterfaceMulticall","how":"it calls any contract for any caller: multicall","chains":["arbitrum","ethereum","optimism","polygon"],"anyCall":true}],
 ["0x633987602de5c4f337e3dbf265303a1080324204",{"kind":"public-executor","name":"UniswapInterfaceMulticall","how":"it calls any contract for any caller: multicall","chains":["celo"],"anyCall":true}],
 ["0x963df249ed09c358a4819e39d9cd5736c3087184",{"kind":"public-executor","name":"UniswapInterfaceMulticall","how":"it calls any contract for any caller: multicall","chains":["bsc"],"anyCall":true}],
 ["0xd7f33bcdb21b359c8ee6f0251d30e94832baad07",{"kind":"public-executor","name":"UniswapInterfaceMulticall","how":"it calls any contract for any caller: multicall","chains":["sepolia"],"anyCall":true}],
 ["0x13f4ea83d0bd40e75c8222255bc855a974568dd4",{"kind":"public-executor","name":"PancakeSwap SmartRouter","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["bsc","ethereum"],"anyCall":false}],
 ["0x678aa4bf4e210cf2166753e054d5b7c31cc7fa86",{"kind":"public-executor","name":"PancakeSwap SmartRouter","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["base","base-sepolia","sepolia"],"anyCall":false}],
 ["0x46a15b0b27311cedf172ab29e4f4766fbe7f4364",{"kind":"public-executor","name":"PancakeSwap V3 NonfungiblePositionManager","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["arbitrum","base","base-sepolia","bsc","ethereum","sepolia"],"anyCall":false}],
 ["0x1a0a18ac4becddbd6389559687d1a73d8927e416",{"kind":"public-executor","name":"PancakeSwap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["bsc"],"anyCall":false}],
 ["0x65b382653f7c31bc0af67f188122035461ec9c76",{"kind":"public-executor","name":"PancakeSwap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["ethereum"],"anyCall":false}],
 ["0xe592427a0aece92de3edee1f18e0157c05861564",{"kind":"public-executor","name":"Uniswap SwapRouter","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["arbitrum","ethereum","optimism","polygon"],"anyCall":false}],
 ["0x2626664c2603336e57b271c5c0b26f421741e481",{"kind":"public-executor","name":"Uniswap SwapRouter02","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["base"],"anyCall":false}],
 ["0x3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48e",{"kind":"public-executor","name":"Uniswap SwapRouter02","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["sepolia"],"anyCall":false}],
 ["0x5615cdab10dc425a742d643d949a7f474c01abc4",{"kind":"public-executor","name":"Uniswap SwapRouter02","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["celo"],"anyCall":false}],
 ["0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45",{"kind":"public-executor","name":"Uniswap SwapRouter02","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["arbitrum","ethereum","optimism","polygon"],"anyCall":false}],
 ["0x94cc0aac535ccdb3c01d6787d6413c739ae12bc4",{"kind":"public-executor","name":"Uniswap SwapRouter02","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["base-sepolia"],"anyCall":false}],
 ["0xb971ef87ede563556b2ed4b1c0b0019111dd85d2",{"kind":"public-executor","name":"Uniswap SwapRouter02","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["bsc"],"anyCall":false}],
 ["0xbb00ff08d01d300023c629e8ffffcb65a5a578ce",{"kind":"public-executor","name":"Uniswap SwapRouter02","how":"its sweepToken sends any token it holds to any recipient, for any caller","chains":["avalanche"],"anyCall":false}],
 ["0x84a0856b038eaad1cc7e297cf34a7e72685a8693",{"kind":"public-executor","name":"Biconomy's trusted forwarder (BiconomyForwarder)","how":"it forwards a request signed by any key to any contract: executePersonalSign, executeEIP712","chains":["ethereum"],"anyCall":true}],
 ["0x86c80a8aa58e0a4fa09a69624c31ab2a6cad56b8",{"kind":"public-executor","name":"Biconomy's trusted forwarder (BiconomyForwarder)","how":"it forwards a request signed by any key to any contract: executePersonalSign, executeEIP712","chains":["bsc","gnosis","polygon"],"anyCall":true}],
 ["0x1095692a6237d83c6a72f3f5efedb9a670c49223",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["bsc","optimism","polygon"],"anyCall":false}],
 ["0x1906c1d672b88cd1b9ac7593301ca990f94eae07",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["base","bsc"],"anyCall":false}],
 ["0x23617e59a5925b2a4bf75d73ff6711cd0b29de85",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["ethereum"],"anyCall":false}],
 ["0x2d01411773c8c24805306e89a41f7855c3c4fe65",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["arbitrum"],"anyCall":false}],
 ["0x3a9d48ab9751398bbfa63ad67599bb04e4bdf98b",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["sepolia"],"anyCall":false}],
 ["0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["arbitrum","avalanche","base","bsc","celo","ethereum","optimism","polygon","sepolia"],"anyCall":false}],
 ["0x4c60051384bd2d3c01bfc845cf5f4b44bcbe9de5",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["arbitrum","ethereum","polygon"],"anyCall":false}],
 ["0x4c82d1fbfe28c977cbb58d8c7ff8fcf9f70a2cca",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["ethereum"],"anyCall":false}],
 ["0x4dae2f939acf50408e13d58534ff8c2776d45265",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["avalanche","bsc","sepolia"],"anyCall":false}],
 ["0x5dc88340e1c5c6366864ee415d6034cadd1a9897",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["bsc"],"anyCall":false}],
 ["0x5e325eda8064b456f4781070c0738d849c824258",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["arbitrum"],"anyCall":false}],
 ["0x643770e279d5d0733f21d6dc03a8efbabf3255b4",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["celo","polygon"],"anyCall":false}],
 ["0x661e93cca42afacb172121ef892830ca3b70f08d",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["avalanche"],"anyCall":false}],
 ["0x66a9893cc07d91d95644aedd05d03f95e1dba8af",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["arbitrum","base","bsc","ethereum","hyperevm","optimism","polygon","robinhood"],"anyCall":false}],
 ["0x6ff5693b99212da76ad316178a184ab56d299b43",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["arbitrum","avalanche","base","bsc","elysium","ethereum","optimism","robinhood"],"anyCall":false}],
 ["0x7dfd4f31be6814d2906bde155c3e1b146eac1468",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["sepolia"],"anyCall":false}],
 ["0x7e4f6c5e954da5c61b3423d81e2277431ac043f3",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["sepolia"],"anyCall":false}],
 ["0x82635af6146972cd6601161c4472ffe97237d292",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["avalanche"],"anyCall":false}],
 ["0x851116d9223fabed8e56c0e6b8ad0c31d98b3507",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["base","bsc","ethereum","optimism","sepolia"],"anyCall":false}],
 ["0x8702463e73f74d0b6765abceb314ef07acb92650",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["base-sepolia"],"anyCall":false}],
 ["0x8b844f885672f333bc0042cb669255f93a4c1e6b",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["arbitrum","avalanche","base-sepolia","bsc","celo","optimism","polygon","sepolia"],"anyCall":false}],
 ["0x95273d871c8156636e114b63797d78d7e1720d81",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["base-sepolia","sepolia"],"anyCall":false}],
 ["0xa51afafe0263b40edaef0df8781ea9aa03e381a3",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["arbitrum","base","ethereum","optimism"],"anyCall":false}],
 ["0xb555edf5dcf85f42ceef1f3630a52a108e55a654",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["optimism"],"anyCall":false}],
 ["0xc09255d86db563cbc11c2fcf4a0c512e160111b4",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["optimism"],"anyCall":false}],
 ["0xcb1355ff08ab38bbce60111f1bb2b784be25d7e8",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["optimism","sepolia"],"anyCall":false}],
 ["0xd6145b2d3f379919e8cdeda7b97e37c4b2ca9c40",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["base"],"anyCall":false}],
 ["0xdc264714f68d84cf29bc605589405e78bdbe7c9f",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["bsc","polygon"],"anyCall":false}],
 ["0xec7be89e9d109e7e3fec59c222cf297125fefda2",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["optimism","polygon","sepolia"],"anyCall":false}],
 ["0xec8b0f7ffe3ae75d7ffab09429e3675bb63503e4",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["arbitrum","base","bsc","celo","optimism"],"anyCall":false}],
 ["0xef1c6e67703c7bd7107eed8303fbe6ec2554bf6b",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["ethereum"],"anyCall":false}],
 ["0xfdf682f51fe81aa4898f0ae2163d8a55c127fbc7",{"kind":"public-executor","name":"Uniswap Universal Router","how":"its SWEEP command sends any token it holds to any recipient, for any caller","chains":["base"],"anyCall":false}]
]);
const INFRA = NEVER_A_PAYEE;
export const isBurnPayTo = (payTo) => {
  if (typeof payTo !== 'string') return false;
  if (BURN_PAY_TO_SOLANA.includes(payTo)) return true;
  if (!/^0x[0-9a-f]{40}$/i.test(payTo)) return false;
  const h = payTo.slice(2).toLowerCase();
  if (h === '000000000000000000000000000000000000dead') return true;
  if (BURN_PAY_TO_EXACT.includes(`0x${h}`)) return true;
  return h.startsWith('0'.repeat(36)); // 0x0 to 0xffff
};
export const burnPayToName = (payTo) => {
  if (!isBurnPayTo(payTo)) return null;
  if (payTo === BURN_PAY_TO_SOLANA[0]) return 'the Solana system program address';
  if (payTo === BURN_PAY_TO_SOLANA[1]) return 'the Solana incinerator address';
  const h = payTo.slice(2).toLowerCase();
  if (/^0{40}$/.test(h)) return 'the zero address';
  if (BURN_PAY_TO_EXACT.includes(`0x${h}`)) return `the burn address 0x${h}`;
  if (h.endsWith('dead')) return 'the burn address 0x000000000000000000000000000000000000dEaD';
  const n = parseInt(h.slice(36), 16);
  if (n <= 0x11 || n === 0x100) return `the precompile address 0x${h}`;
  return `the reserved low address 0x${h} (0x0 to 0xffff: precompiles and chain system addresses, such as ArbOS on Arbitrum)`;
};
export function neverAPayee(chain, address) {
  if (typeof address !== 'string') return null;
  const burn = burnPayToName(address);
  if (burn) return { kind: 'burn', what: burn, hint: BURN_PAY_TO_HINT };
  const a = lc(address);
  if (!/^0x[0-9a-f]{40}$/.test(a)) return null;
  const c = INFRA.get(a);
  if (c?.kind === 'public-executor') {
    const ask = 'Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this';
    // a chain the table does not list it on (its code there was not read, or is other code): the address may
    // hold other code there, or none (the refusal stays)
    if (typeof chain === 'string' && chain && !c.chains.includes(chain)) return { kind: c.kind, what: `the ${c.name} address (${a})`, hint: `this address holds ${c.name}, a public executor, on ${c.chains.join(', ')}: there anyone can make it move tokens it holds (${c.how}). On ${chain} the table does not list it (its code there was not read, or is other code): the address may hold other code there, or none. It is never a payee on any chain. ${ask}` };
    return { kind: c.kind, what: `${c.name} (${a})`, hint: `${c.name}: anyone can make it move tokens it holds (${c.how}), so tokens sent there can be taken by whoever calls it next and a payment there is lost. ${ask}` };
  }
  if (c) return { kind: c.kind, what: `${c.name} (${a})`, hint: c.kind === 'stablecoin' ? `a token contract is never a merchant's account: ${NOT_CREDITED_HINT}` : `a contract Leeway uses to sign payments, not a merchant's account: ${NOT_CREDITED_HINT}` };
  return null;
}
/** The pinned payment tokens: lower-case address -> [{ chain, chainId, symbol, decimals, x402? }]. */
export const PAY_TOKENS = Object.fromEntries([
 ["0x036cbd53842c5426634e7929541ec2318f3dcf7e",[{"chain":"base-sepolia","chainId":84532,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x0b2c639c533813f4aa9d7837caf62653d097ff85",[{"chain":"optimism","chainId":10,"symbol":"USDC","decimals":6}]],
 ["0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",[{"chain":"sepolia","chainId":11155111,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x3600000000000000000000000000000000000000",[{"chain":"arc","chainId":5042,"symbol":"USDC","decimals":6,"x402":true},{"chain":"arc-testnet","chainId":5042002,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",[{"chain":"polygon","chainId":137,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x41e94eb019c0762f9bfcf9fb1e58725bfb0e7582",[{"chain":"polygon-amoy","chainId":80002,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x50c5725949a6f0c72e6c4a641f24049a917db0cb",[{"chain":"base","chainId":8453,"symbol":"DAI","decimals":18}]],
 ["0x55d398326f99059ff775485246999027b3197955",[{"chain":"bsc","chainId":56,"symbol":"USDT","decimals":18}]],
 ["0x5fc5360d0400a0fd4f2af552add042d716f1d168",[{"chain":"robinhood","chainId":4663,"symbol":"USDG","decimals":6,"x402":true}]],
 ["0x6b175474e89094c44da98b954eedeac495271d0f",[{"chain":"ethereum","chainId":1,"symbol":"DAI","decimals":18}]],
 ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",[{"chain":"base","chainId":8453,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d",[{"chain":"bsc","chainId":56,"symbol":"USDC","decimals":18}]],
 ["0x94b008aa00579c1307b0ef2c499ad98a8ce58e58",[{"chain":"optimism","chainId":10,"symbol":"USDT","decimals":6}]],
 ["0x9702230a8ea53601f5cd2dc00fdbc13d4df4a8c7",[{"chain":"avalanche","chainId":43114,"symbol":"USDT","decimals":6}]],
 ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",[{"chain":"ethereum","chainId":1,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0xaf88d065e77c8cc2239327c5edb3a432268e5831",[{"chain":"arbitrum","chainId":42161,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e",[{"chain":"avalanche","chainId":43114,"symbol":"USDC","decimals":6,"x402":true}]],
 ["0xc2132d05d31c914a87c6611c10748aeb04b58e8f",[{"chain":"polygon","chainId":137,"symbol":"USDT","decimals":6}]],
 ["0xdac17f958d2ee523a2206206994597c13d831ec7",[{"chain":"ethereum","chainId":1,"symbol":"USDT","decimals":6}]],
 ["0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9",[{"chain":"arbitrum","chainId":42161,"symbol":"USDT","decimals":6}]]
]);
/** Circle Gateway (circle.js): the EIP-712 domain name and version of a batched USDC payment, the pinned GatewayWallet per chain. */
export const GATEWAY = { name: "GatewayWalletBatched", version: "1", wallets: Object.fromEntries([
 ["arbitrum",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":42161}],
 ["arc",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":5042}],
 ["arc-testnet",{"address":"0x0077777d7eba4688bdef3e311b846f25870a19b9","chainId":5042002}],
 ["avalanche",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":43114}],
 ["base",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":8453}],
 ["base-sepolia",{"address":"0x0077777d7eba4688bdef3e311b846f25870a19b9","chainId":84532}],
 ["ethereum",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":1}],
 ["optimism",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":10}],
 ["polygon",{"address":"0x77777777dcc4d5a8b6e418fd04d8997ef11000ee","chainId":137}],
 ["polygon-amoy",{"address":"0x0077777d7eba4688bdef3e311b846f25870a19b9","chainId":80002}],
 ["sepolia",{"address":"0x0077777d7eba4688bdef3e311b846f25870a19b9","chainId":11155111}]
]) };
/** Coinbase SpendPermissionManager (onchainLimits.js): address, EIP-712 domain, the signed struct, the native-token marker. */
export const SPEND_PERMISSION = {
 manager: "0xf85210b21cc50302f477ba56686d2019dc9b67ad",
 name: "Spend Permission Manager",
 version: "1",
 type: "SpendPermission(address account,address spender,address token,uint160 allowance,uint48 period,uint48 start,uint48 end,uint256 salt,bytes extraData)",
 fields: [{"name":"account","type":"address"},{"name":"spender","type":"address"},{"name":"token","type":"address"},{"name":"allowance","type":"uint160"},{"name":"period","type":"uint48"},{"name":"start","type":"uint48"},{"name":"end","type":"uint48"},{"name":"salt","type":"uint256"},{"name":"extraData","type":"bytes"}],
 native: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
};
