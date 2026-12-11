// Wallet Watch test (offline): topics checked with keccak, strict decoding, every alert rule from fixture logs
// (approvals incl. Permit2, unlimited vs bounded, flagged / wallet / new / blocklisted spenders, GoPlus down, large
// outflows, native outflow, address poisoning, blocklist), reorg re-scan dedup, batching math for 5,000 addresses,
// malicious token names, caps and the "+N more" summary, 429 backoff, curated-scope fallback, range / topic limits,
// the chain-failure notice and the Telegram notifier. Fake RPC, fake Telegram, fake clock: no network.
import { keccak256, toBytes } from 'viem';
import { createWatchEngine } from '../lib/watch/engine.mjs';
import { createCaps } from '../lib/watch/caps.mjs';
import { chainConfig, LINK_HOSTS } from '../lib/watch/chains.mjs';
import { assertSafeLinks, cs, renderAlert, untrusted } from '../lib/watch/format.mjs';
import { makeNotifier } from '../lib/watch/notifier.mjs';
import { parseBlocklist } from '../lib/watch/reputation.mjs';
import { RpcError, classify, makeRpc } from '../lib/watch/rpc.mjs';
import { decodeLog, isUnlimited, MAX_UINT160, MAX_UINT256 } from '../lib/watch/rules.mjs';
import { BALANCE_READER_PREFIX, callBudget, readBalances } from '../lib/watch/scan.mjs';
import { memoryStateStore } from '../lib/watch/state.mjs';
import { EVENTS, PERMIT2, TOPIC } from '../lib/watch/topics.mjs';
import {
  approvalForAllLog, approvalLog, createMemoryStore, fakeChain, fakeTelegram, nftTransferLog, permit2Log, transferLog, txHash,
} from './watch-fakes.mjs';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

let clock = Date.parse('2027-01-10T12:00:00Z');
const now = () => clock;
const sleep = async (ms) => { clock += ms; };
const TG_TOKEN = '123456789:AAFakeTokenForTestsOnly_abcdefghijkl';
const logLines = [];
const log = (m) => logLines.push(String(m));

const W1 = '0x1111111111111111111111111111111111111111';
const W2 = '0x2222222222222222222222222222222222222222';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH = '0x4200000000000000000000000000000000000006';
const S_GOOD = '0x5000000000000000000000000000000000000001';
const S_BAD = '0x5000000000000000000000000000000000000002';
const S_EOA = '0x5000000000000000000000000000000000000003';
const S_YOUNG = '0x5000000000000000000000000000000000000004';
const S_BL = '0x5000000000000000000000000000000000000005';
const S_DOWN = '0x5000000000000000000000000000000000000006';
const FAKE = '0xfa4e000000000000000000000000000000000001';
const NFT = '0x7000000000000000000000000000000000000001';
const GENUINE = '0xabcd000000000000000000000000000000005678';
const LOOKALIKE = '0xabcd' + '9'.repeat(32) + '5678';
const DIFFERENT = '0x1234' + '9'.repeat(32) + '5678';
const DRAINER = '0xd000000000000000000000000000000000000bad';
const E6 = 10n ** 6n, E18 = 10n ** 18n;

const PRICES = { [`base:${USDC}`]: 1, [`base:${WETH}`]: 3000, 'coingecko:ethereum': 3000 };
const priceFeed = { down: false, calls: 0 };
const getJSON = async (url) => {
  priceFeed.calls++;
  if (priceFeed.down) throw new Error('coins.llama.fi responded 503');
  if (url.startsWith('https://coins.llama.fi/prices/current/')) {
    const keys = decodeURIComponent(url.split('/').pop()).split(',');
    return { coins: Object.fromEntries(keys.filter((k) => PRICES[k] !== undefined).map((k) => [k, { price: PRICES[k] }])) };
  }
  if (url.includes('api.coingecko.com')) return {};
  throw new Error('unexpected price URL');
};
const GOPLUS = { [S_BAD]: { phishing_activities: '1', stealing_attack: '1', contract_address: '1' } };
const goplus = async (a) => { goplus.counter?.(); if (a === S_DOWN || goplus.down) throw new Error('GoPlus address security unavailable: too many requests (code 4029)'); return GOPLUS[a] || { phishing_activities: '0' }; };

const watchRow = (id, member, chat, address, rules = { largeOutflowUsd: 500 }) => ({ watchId: id, memberId: member, chatId: chat, address, chain: 'base', rules });

function setup({ watches = [watchRow('w1', 'm1', 101, W1)], overrides = {}, blocklist = new Map(), caps, stateStore, store, chain, opsChatId = 'ops' } = {}) {
  const ch = chain || fakeChain({ head: 1000 });
  for (const [a, createdAt] of [[S_GOOD, 0], [S_BAD, 0], [S_BL, 0], [S_DOWN, 0], [S_YOUNG, 995], [PERMIT2, 0]]) if (!ch.codes.has(a)) ch.codes.set(a, { code: '0x6080604052', createdAt });
  if (!ch.tokens.has(FAKE)) ch.tokens.set(FAKE, { symbol: 'SCAM', decimals: 18, totalSupply: 1000n * E18 });
  const tg = fakeTelegram();
  const st = store || createMemoryStore({ watches, chats: { m1: 101, m2: 202 } });
  const notifier = makeNotifier({ token: TG_TOKEN, fetchImpl: tg.fetch, sleep, now, log });
  const engine = createWatchEngine({
    store: st, notifier, opsChatId, chains: ['base'],
    chainOverrides: { base: { rpc: 'https://rpc.invalid', scope: 'full', minRequestGapMs: 0, confirmations: 3, rescanBlocks: 6, ...overrides } },
    stateStore: stateStore || memoryStateStore(), fetchImpl: ch.fetch, addressSecurity: goplus, getJSON, blocklist: () => blocklist,
    caps: caps || createCaps({ now }), now, sleep, log, env: {},
  });
  return { ch, tg, store: st, engine };
}
/** First poll (sets the start block), then logs in the next blocks and a second poll. */
async function run(env, logs, { blocks = 10 } = {}) {
  if (env.engine.status().base.lastProcessed === null) await env.engine.pollOnce('base');
  const start = env.ch.head - 2; // first block after the processed one (confirmations = 3)
  env.ch.logs.push(...logs.map((f) => (typeof f === 'function' ? f(start) : f)));
  env.ch.head += blocks;
  return env.engine.pollOnce('base');
}
const texts = (tg, chat = 101) => tg.to(chat).map((m) => m.text);

/* ---------- topics: keccak, never typed by hand ---------- */
{
  const literal = {
    TRANSFER: '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
    APPROVAL: '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925',
    APPROVAL_FOR_ALL: '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31',
    PERMIT2_APPROVAL: '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b',
    PERMIT2_PERMIT: '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec',
  };
  for (const [k, sig] of Object.entries(EVENTS)) check(`topic ${k} = keccak256("${sig}")`, TOPIC[k] === keccak256(toBytes(sig)) && TOPIC[k] === literal[k]);
  check('Permit2 address is the canonical one', PERMIT2 === '0x000000000022D473030F116dDEE9F6B43aC78BA3'.toLowerCase());
}

/* ---------- strict decoding ---------- */
{
  const ok = decodeLog(transferLog({ token: USDC, from: W1, to: W2, value: 5n, block: 1 }));
  check('decode: ERC-20 Transfer', ok?.type === 'erc20_transfer' && ok.value === 5n && ok.from === W1);
  const dirty = transferLog({ token: USDC, from: W1, to: W2, value: 5n, block: 1 });
  dirty.topics[1] = '0xff' + dirty.topics[1].slice(4);
  check('decode: address topic with dirty upper bytes is ignored', decodeLog(dirty) === null);
  const short = transferLog({ token: USDC, from: W1, to: W2, value: 5n, block: 1 });
  short.data = '0x01';
  check('decode: data of the wrong length is ignored', decodeLog(short) === null);
  check('decode: 4-topic Transfer is an NFT transfer', decodeLog(nftTransferLog({ token: NFT, from: W1, to: W2, tokenId: 7n, block: 1 }))?.type === 'nft_transfer');
  check('decode: Permit2 Approval from Permit2', decodeLog(permit2Log({ owner: W1, token: USDC, spender: S_GOOD, amount: MAX_UINT160, block: 1 }))?.type === 'permit2_approval');
  check('decode: Permit2-shaped event from another contract is ignored', decodeLog(permit2Log({ owner: W1, token: USDC, spender: S_GOOD, amount: MAX_UINT160, block: 1, emitter: FAKE })) === null);
  check('decode: ApprovalForAll with a non-bool word is ignored', decodeLog({ ...approvalForAllLog({ token: NFT, owner: W1, operator: S_GOOD, block: 1 }), data: '0x' + '0'.repeat(63) + '2' }) === null);
  check('unlimited: max uint256 yes, 2^255 yes, 10^30 no', isUnlimited(MAX_UINT256) && isUnlimited(2n ** 255n) && !isUnlimited(10n ** 30n));
  check('unlimited (Permit2): max uint160 yes, 10^30 no', isUnlimited(MAX_UINT160, true) && !isUnlimited(10n ** 30n, true));
}

/* ---------- (a) approvals ---------- */
{
  const env = setup();
  const res = await run(env, [
    (b) => approvalLog({ token: USDC, owner: W1, spender: S_GOOD, value: MAX_UINT256, block: b, logIndex: 1 }),
    (b) => approvalLog({ token: USDC, owner: W1, spender: S_GOOD, value: 100n * E6, block: b + 1, logIndex: 1 }),
    (b) => approvalLog({ token: WETH, owner: W1, spender: S_BAD, value: 1n * E18, block: b + 2, logIndex: 1 }),
    (b) => approvalLog({ token: USDC, owner: W1, spender: S_DOWN, value: 5n * E6, block: b + 3, logIndex: 1 }),
    (b) => approvalLog({ token: USDC, owner: W1, spender: S_EOA, value: 5n * E6, block: b + 4, logIndex: 1 }),
    (b) => approvalLog({ token: USDC, owner: W1, spender: S_YOUNG, value: 5n * E6, block: b + 4, logIndex: 2 }),
  ]);
  const t = texts(env.tg);
  check('approvals: 6 alerts sent', res.sent === 6 && t.length === 6, JSON.stringify(res));
  const unl = t.find((x) => x.includes('unlimited approval of USDC'));
  check('unlimited ERC-20 approval: HIGH, "unlimited", revoke hint', !!unl && unl.includes('HIGH') && unl.includes('Amount: unlimited') && unl.includes('revoke_allowance') && unl.includes('GoPlus has no flags'));
  const bounded = t.find((x) => x.includes('Amount: 100 USDC'));
  check('bounded approval to a clean old contract: MEDIUM with the USD value', !!bounded && bounded.includes('MEDIUM') && bounded.includes('(~$100)'));
  const bad = t.find((x) => x.includes(S_BAD));
  check('approval to a GoPlus-flagged spender: HIGH with the flags', !!bad && bad.includes('HIGH') && bad.includes('flagged by GoPlus: phishing activities, stealing attack'));
  const down = t.find((x) => x.includes(S_DOWN));
  check('GoPlus down: fail-safe "could not check" wording, never "no flags"', !!down && down.includes('could not check (GoPlus did not answer)') && !down.includes('no flags'));
  const eoa = t.find((x) => x.includes(S_EOA));
  check('approval to a plain wallet: HIGH, drainer pattern', !!eoa && eoa.includes('HIGH') && eoa.includes('plain wallet, not a contract'));
  const young = t.find((x) => x.includes(S_YOUNG));
  check('approval to a contract created today: HIGH', !!young && young.includes('HIGH') && young.includes('created within the last 24 hours'));
  const btn = env.tg.to(101)[0].reply_markup.inline_keyboard.flat();
  check('approval buttons: revoke.cash for the chain + the explorer tx', btn[0].url === `https://revoke.cash/address/${W1}?chainId=8453` && btn[1].url.startsWith('https://basescan.org/tx/0x'));
  check('messages: HTML, link previews off', env.tg.to(101).every((m) => m.parse_mode === 'HTML' && m.link_preview_options?.is_disabled === true));
}
{
  const env = setup({ blocklist: parseBlocklist({ version: 1, addresses: [{ address: S_BL, label: 'Inferno-style drainer', source: 'https://example.invalid/report' }] }) });
  const tx1 = txHash(), tx2 = txHash(), tx3 = txHash();
  // the allowance before the spend-down: 50 = the remaining 40 + the 10 just spent (a genuine OZ 4.x transferFrom)
  env.ch.allowances.set(`${USDC.toLowerCase()}:${W1.toLowerCase()}:${S_GOOD.toLowerCase()}`, 50n * E6);
  await run(env, [
    // permit() for a bounded but large amount, then a 1-wei transferFrom by the spender (M1): no allowance before, a grant
    (b) => approvalLog({ token: USDC, owner: W1, spender: S_EOA, value: 2n ** 100n, block: b + 6, tx: tx3, logIndex: 1 }),
    (b) => transferLog({ token: USDC, from: W1, to: S_EOA, value: 1n, block: b + 6, tx: tx3, logIndex: 2 }),
    (b) => approvalLog({ token: USDC, owner: W1, spender: S_BL, value: 1n * E6, block: b, logIndex: 1 }),
    (b) => approvalForAllLog({ token: NFT, owner: W1, operator: S_GOOD, approved: true, block: b + 1, logIndex: 1 }),
    (b) => approvalForAllLog({ token: NFT, owner: W1, operator: S_GOOD, approved: false, block: b + 1, logIndex: 2 }),
    (b) => approvalLog({ token: USDC, owner: W1, spender: S_GOOD, value: 0n, block: b + 2, logIndex: 1 }),
    // OpenZeppelin 4.x transferFrom: Approval with the remainder, then the Transfer: allowance spent, not granted
    (b) => approvalLog({ token: USDC, owner: W1, spender: S_GOOD, value: 40n * E6, block: b + 3, tx: tx1, logIndex: 4 }),
    (b) => transferLog({ token: USDC, from: W1, to: S_GOOD, value: 10n * E6, block: b + 3, tx: tx1, logIndex: 5 }),
    // permit() then transferFrom with an unlimited permit: the unlimited Approval is a real grant
    (b) => approvalLog({ token: USDC, owner: W1, spender: S_GOOD, value: MAX_UINT256, block: b + 4, tx: tx2, logIndex: 1 }),
    (b) => transferLog({ token: USDC, from: W1, to: S_GOOD, value: 10n * E6, block: b + 4, tx: tx2, logIndex: 2 }),
    (b) => approvalLog({ token: FAKE, owner: W1, spender: S_GOOD, value: 5000n * E18, block: b + 5, logIndex: 1 }),
  ]);
  const t = texts(env.tg);
  check('blocklisted spender: HIGH, named', t.some((x) => x.includes(S_BL) && x.includes('HIGH') && x.includes('Leeway blocklist: Inferno-style drainer')));
  const all = t.filter((x) => x.includes('approval for ALL items'));
  check('ApprovalForAll(true): one HIGH alert; ApprovalForAll(false) and approve(0) send nothing', all.length === 1 && all[0].includes('HIGH'));
  check('allowance spend-down (OZ 4.x transferFrom) is not a new approval', !t.some((x) => x.includes('Amount: 40 USDC')));
  check('M1: an Approval + Transfer pair is skipped only when the allowance one block earlier covered both (one eth_call); a permit() + 1-wei pull is alerted', t.some((x) => x.includes(cs(S_EOA)) && /New (huge )?approval/.test(x)) && env.ch.counts.eth_call >= 1);
  check('unlimited permit followed by transferFrom is still reported', t.some((x) => x.includes('unlimited approval of USDC')));
  check('bounded approval >= total supply of an unknown token: "huge", HIGH', t.some((x) => x.includes('New huge approval') && x.includes('HIGH') && x.includes('not verified')));
  check('approval texts so far: 5 (with the M1 permit)', t.length === 5, String(t.length));
}
{
  const env = setup();
  await run(env, [
    (b) => permit2Log({ kind: 'approval', owner: W1, token: USDC, spender: S_GOOD, amount: MAX_UINT160, block: b, logIndex: 1 }),
    (b) => permit2Log({ kind: 'permit', owner: W1, token: WETH, spender: S_GOOD, amount: 2n * E18, block: b + 1, logIndex: 1 }),
    (b) => permit2Log({ kind: 'approval', owner: W1, token: USDC, spender: S_GOOD, amount: MAX_UINT160, block: b + 2, logIndex: 1, emitter: FAKE }),
    (b) => permit2Log({ kind: 'approval', owner: W1, token: USDC, spender: S_GOOD, amount: 0n, block: b + 3, logIndex: 1 }),
    (b) => approvalLog({ token: USDC, owner: W1, spender: PERMIT2, value: MAX_UINT256, block: b + 4, logIndex: 1 }),
  ]);
  const t = texts(env.tg);
  check('Permit2 unlimited approval: HIGH, "through Permit2", expiry shown', t.some((x) => x.includes('unlimited approval of USDC') && x.includes('through Permit2.') && x.includes('HIGH') && x.includes('expires')));
  check('Permit2 Permit (signed message) bounded: MEDIUM, priced', t.some((x) => x.includes('from a signed message') && x.includes('Amount: 2 WETH') && x.includes('~$6,000') && x.includes('MEDIUM')));
  check('fake Permit2 event (other emitter) and Permit2 amount 0: no alert', t.length === 3, String(t.length));
  check('unlimited approval to Permit2 itself: MEDIUM with the Uniswap note', t.some((x) => x.includes('Permit2 (Uniswap') && x.includes('MEDIUM') && x.includes('sign Permit2 messages only on sites you trust')));
}

/* ---------- (b) large outflows and native outflow ---------- */
{
  const env = setup({ watches: [watchRow('w1', 'm1', 101, W1), watchRow('w2', 'm2', 202, W2, {})] });
  const own = txHash(), drained = txHash(), w2tx = txHash();
  env.ch.txFrom.set(own, W1); env.ch.txFrom.set(drained, DRAINER); env.ch.txFrom.set(w2tx, W2);
  env.ch.balances.set(W1, 5n * E18); env.ch.balances.set(W2, 5n * E18);
  await env.engine.pollOnce('base'); // snapshot balances
  env.ch.balances.set(W1, 4n * E18); // -1 ETH = $3,000
  env.ch.balances.set(W2, 6n * E18); // went up: nothing
  const res = await run(env, [
    (b) => transferLog({ token: USDC, from: W1, to: S_GOOD, value: 300n * E6, block: b, tx: own, logIndex: 1 }),
    (b) => transferLog({ token: WETH, from: W1, to: S_GOOD, value: E18 / 10n, block: b, tx: own, logIndex: 2 }),
    (b) => transferLog({ token: USDC, from: W1, to: DRAINER, value: 900n * E6, block: b + 1, tx: drained, logIndex: 1 }),
    (b) => transferLog({ token: USDC, from: W2, to: S_GOOD, value: 600n * E6, block: b + 2, tx: w2tx, logIndex: 1 }),
    (b) => transferLog({ token: FAKE, from: W1, to: S_GOOD, value: 10n ** 30n, block: b + 3, logIndex: 1 }),
  ]);
  const t = texts(env.tg);
  const mine = t.find((x) => x.includes('Large outgoing transfer') && x.includes('$600'));
  check('large outflow: USDC + WETH in one tx summed ($600 >= $500), MEDIUM when the wallet sent it', !!mine && mine.includes('MEDIUM') && mine.includes('300 USDC') && mine.includes('0.1 WETH') && !mine.includes('Sent by'));
  const pulled = t.find((x) => x.includes('$900'));
  check('large outflow sent by another address from a plain wallet: HIGH, "someone used an allowance"', !!pulled && pulled.includes('HIGH') && pulled.includes(`Sent by <code>${cs(DRAINER)}</code>`) && pulled.includes('someone used an allowance'));
  check('large outflow below the default $1,000 threshold of another watch: no alert', texts(env.tg, 202).length === 0);
  check('an unknown token never counts toward a large outflow', !t.some((x) => x.includes('SCAM')));
  const nat = t.find((x) => x.includes('ETH outflow'));
  check('native outflow: balance drop between polls, priced, with block range and limits', !!nat && nat.includes('fell by 1 ETH (~$3,000)') && nat.includes('not the transaction'));
  check('native outflow links to the wallet, not a tx', env.tg.to(101).find((m) => m.text.includes('ETH outflow')).reply_markup.inline_keyboard.flat()[0].url === `https://basescan.org/address/${W1}`);
  check('outflow alerts: 3 for w1', res.sent === 3, JSON.stringify(res));
}
{
  const env = setup({ watches: [watchRow('w1', 'm1', 101, W1, { largeOutflowUsd: null })] });
  env.ch.balances.set(W1, 5n * E18);
  const res0 = await env.engine.pollOnce('base');
  env.ch.balances.set(W1, 0n);
  const res = await run(env, [(b) => transferLog({ token: USDC, from: W1, to: S_GOOD, value: 10_000n * E6, block: b, logIndex: 1 })]);
  check('largeOutflowUsd null turns the outflow rules off (no balance reads either)', res.sent === 0 && !env.ch.counts.eth_call && res0.first);
}

/* ---------- (c) poisoning and (d) blocklist ---------- */
{
  const env = setup({ watches: [watchRow('w1', 'm1', 101, W1), watchRow('w2', 'm1', 101, W2)] });
  // same window: the real payment first, the look-alike dust right after (attackers react within seconds)
  await run(env, [
    (b) => transferLog({ token: USDC, from: W1, to: GENUINE, value: 50n * E6, block: b, logIndex: 1 }),
    (b) => transferLog({ token: USDC, from: LOOKALIKE, to: W1, value: 0n, block: b + 1, logIndex: 1 }),
    (b) => transferLog({ token: USDC, from: DIFFERENT, to: W1, value: 1n, block: b + 2, logIndex: 1 }),
    (b) => transferLog({ token: USDC, from: W1, to: LOOKALIKE, value: 0n, block: b + 3, logIndex: 1 }), // zero-value spoof "from" the wallet
    (b) => transferLog({ token: FAKE, from: W1, to: '0x9999' + '0'.repeat(32) + '1234', value: 5n * E18, block: b + 4, logIndex: 1 }), // fake-token "payment": not remembered
    (b) => transferLog({ token: USDC, from: '0x9999' + '7'.repeat(32) + '1234', to: W1, value: 0n, block: b + 5, logIndex: 1 }),
    (b) => transferLog({ token: USDC, from: '0x2222' + '3'.repeat(32) + '2222', to: W1, value: 0n, block: b + 6, logIndex: 1 }), // imitates the member's other wallet W2
  ]);
  const t = texts(env.tg).filter((x) => x.includes('Address poisoning'));
  const inc = t.find((x) => x.includes('received a zero-value transfer'));
  check('poisoning: incoming zero-value transfer from a look-alike of a recent counterparty: HIGH, both addresses in full', !!inc && inc.includes(`Look-alike: <code>${cs(LOOKALIKE)}</code>`) && inc.includes(`Genuine: <code>${cs(GENUINE)}</code>`) && inc.includes('differ in the middle'));
  check('poisoning: a genuinely different address (other prefix) is not flagged', !t.some((x) => x.includes(DIFFERENT)));
  check('poisoning: zero-value spoof "from" the wallet to a look-alike is flagged as written by someone else', t.some((x) => x.includes('to a look-alike address is now in its history') && x.includes('written by someone else')));
  check('poisoning: a fake-token "payment" never becomes a trusted counterparty', !t.some((x) => x.includes('0x9999' + '7'.repeat(32) + '1234')));
  check("poisoning: a look-alike of the member's own other wallet is flagged", t.some((x) => x.includes('0x2222' + '3'.repeat(32) + '2222') && x.includes(W2)));
  check('poisoning alerts: 3', t.length === 3, String(t.length));
}
{
  const blocklist = parseBlocklist({ version: 1, addresses: [{ address: DRAINER, label: 'known drainer', source: 'https://example.invalid/a' }, { address: FAKE, label: 'scam token', source: 'https://example.invalid/b' }] });
  const env = setup({ blocklist });
  await run(env, [
    (b) => transferLog({ token: USDC, from: DRAINER, to: W1, value: 1n, block: b, logIndex: 1 }),
    (b) => transferLog({ token: USDC, from: W1, to: DRAINER, value: 2n * E6, block: b + 1, logIndex: 1 }),
    (b) => transferLog({ token: FAKE, from: S_GOOD, to: W1, value: 1n, block: b + 2, logIndex: 1 }),
  ]);
  const t = texts(env.tg).filter((x) => x.includes('Blocklisted address'));
  check('blocklist: incoming from a blocklisted address', t.some((x) => x.includes('received a transfer') && x.includes('known drainer')));
  check('blocklist: outgoing to a blocklisted address', t.some((x) => x.includes('sent a transfer') && x.includes('known drainer')));
  check('blocklist: a token whose contract is blocklisted', t.some((x) => x.includes('token whose contract is on the Leeway blocklist') && x.includes('scam token')));
  let threw = false;
  try { parseBlocklist({ version: 1, addresses: [{ address: DRAINER, label: 'x' }] }); } catch { threw = true; }
  check('blocklist: an entry without a source is refused', threw);
}

/* ---------- reorg re-scan dedup ---------- */
{
  const state = memoryStateStore();
  const store = createMemoryStore({ watches: [watchRow('w1', 'm1', 101, W1)], chats: { m1: 101 } });
  const ch = fakeChain({ head: 1000 });
  const env = setup({ store, stateStore: state, chain: ch });
  const tx = txHash();
  await run(env, [(b) => approvalLog({ token: USDC, owner: W1, spender: S_GOOD, value: MAX_UINT256, block: b + 6, tx, logIndex: 3 })]);
  check('reorg: first alert sent', env.tg.sent.length === 1);
  ch.head += 2; // next poll re-reads the last 6 blocks, which include the approval
  const r2 = await env.engine.pollOnce('base');
  check('reorg: the rescan overlap is read again but nothing is re-sent', r2.from <= 1004 && env.tg.sent.length === 1 && !r2.error, JSON.stringify(r2));
  // restart: a new engine (empty in-process memory) with the same state and store re-reads the overlap
  const env2 = setup({ store, stateStore: state, chain: ch });
  ch.head += 1;
  const r3 = await env2.engine.pollOnce('base');
  check('reorg: after a restart the overlap is evaluated again and the store refuses the duplicate', r3.duplicates >= 1 && env2.tg.sent.length === 0, JSON.stringify(r3));
  // a reorg in the rescan window: the approval moves to a new tx hash in another block, plus a new event
  const old = ch.logs.findIndex((l) => l.transactionHash === tx);
  ch.logs.splice(old, 1, approvalLog({ token: USDC, owner: W1, spender: S_GOOD, value: MAX_UINT256, block: ch.head - 4, tx: txHash(), logIndex: 1 }));
  ch.head += 1;
  const r4 = await env2.engine.pollOnce('base');
  check('reorg: the re-mined event (new tx) alerts once; nothing old is resent', r4.sent === 1 && env2.tg.sent.length === 1, JSON.stringify(r4));
  check('state: the last processed block is persisted', state.loadChain('base').lastProcessed === ch.head - 3);
}

/* ---------- batching math: 5,000 watched addresses ---------- */
{
  const watches = Array.from({ length: 5000 }, (_, i) => watchRow(`w${i}`, `m${i % 900}`, 1000 + (i % 900), '0x' + (0x100000 + i).toString(16).padStart(40, '0')));
  const env = setup({ watches, overrides: { addressesPerFilter: 500, balancesPerCall: 500, maxBlockRange: 2000 } });
  await env.engine.pollOnce('base');
  env.ch.counts = {};
  const quiet = await run(env, [], { blocks: 150 });
  const budget = callBudget({ addresses: 5000, windowBlocks: quiet.to - quiet.from + 1, addressesPerFilter: 500, maxBlockRange: 2000, balancesPerCall: 500 });
  check('budget formula: 5,000 addresses = 20 getLogs + 10 balance calls + 1', budget.getLogs === 20 && budget.balances === 10 && budget.total === 31, JSON.stringify(budget));
  check('5,000 addresses, quiet window: requests = the formula (no per-address calls)', quiet.requests === budget.total && env.ch.counts.eth_getLogs === 20 && env.ch.counts.eth_call === 10 && !env.ch.counts.eth_getBalance, JSON.stringify({ r: quiet.requests, c: env.ch.counts }));
  env.ch.counts = {};
  const busy = await run(env, Array.from({ length: 300 }, (_, i) => (b) => transferLog({ token: FAKE, from: S_GOOD, to: watches[i * 7].address, value: 1n, block: b + (i % 100), logIndex: i })), { blocks: 150 });
  check('5,000 addresses, 300 events in the window: log reads stay at 20 (independent of activity)', env.ch.counts.eth_getLogs === 20 && busy.events === 300, JSON.stringify(env.ch.counts));
  check('a per-address design would need 10,000+ requests for the same poll', 5000 * 2 > 50 * budget.total);
}

/* ---------- malicious token names ---------- */
{
  const RLO = String.fromCodePoint(0x202e); // right-to-left override
  const evil = 'USDC<b>x</b><a href="https://evil.example/claim">claim</a>' + RLO + '\n@drainer_bot /start visit claim-usdc.com';
  const env = setup();
  env.ch.tokens.set(FAKE, { symbol: evil, decimals: 6, totalSupply: 10n ** 30n });
  await run(env, [(b) => approvalLog({ token: FAKE, owner: W1, spender: S_GOOD, value: 5n * E6, block: b, logIndex: 1 })]);
  const m = env.tg.to(101)[0];
  check('malicious symbol: no raw HTML from the token', !!m && !m.text.includes('<b>x') && !m.text.includes('<a href="https://evil') && m.text.includes('&lt;b&gt;'));
  check('malicious symbol: shown inside <code>, flagged as unverified', /<code>USDC&lt;b&gt;x&lt;∕b&gt;[^<]*<\/code>/.test(m.text) && m.text.includes('not verified'));
  check('malicious symbol: bidi override and newline removed, cut short', !m.text.includes(RLO) && !m.text.includes('claim-usdc'));
  check('malicious symbol: every link and button goes to an allowed host', assertSafeLinks(m.text, m.reply_markup.inline_keyboard) && [...m.text.matchAll(/href="([^"]+)"/g)].every((x) => LINK_HOSTS.has(new URL(x[1]).host)));
  check('untrusted(): dots, colons, @ and slashes are defused', !/[.:@/]/.test(untrusted('https://a.b/c @x', 40)));
  let threw = false;
  try { assertSafeLinks('<a href="https://evil.example/x">x</a>'); } catch { threw = true; }
  check('assertSafeLinks refuses other hosts', threw);
  let threw2 = false;
  try { renderAlert({ kind: 'native_outflow', severity: 'medium', address: 'javascript:alert(1)', txHash: null, dropWei: 1n, usd: 1, fromBlock: 1, toBlock: 2, threshold: 1 }, chainConfig('base', {}, {})); } catch { threw2 = true; }
  check('links are only built from validated hex', threw2);
  const cfg = chainConfig('base', {}, {});
  const long = 'X'.repeat(5000);
  const worst = [
    renderAlert({ kind: 'approval', severity: 'high', address: W1, txHash: txHash(), logIndex: 1, approvalType: 'permit2_permit', spender: S_BAD, amount: MAX_UINT160 - 1n, unlimited: false, huge: true, usd: 1e12, expiration: 1_900_000_000, tokenInfo: { address: FAKE, symbol: long, decimals: 0, curated: false }, spenderCheck: { blocklisted: long, goplus: { status: 'flagged', flags: Array(50).fill(long) }, kind: 'wallet', young: true } }, cfg),
    renderAlert({ kind: 'large_outflow', severity: 'high', address: W1, txHash: txHash(), logIndex: 1, totalUsd: 1e15, threshold: 1, sender: DRAINER, senderNote: long, transfers: Array.from({ length: 40 }, () => ({ value: MAX_UINT256, to: DRAINER, tokenInfo: { address: USDC, symbol: 'USDC', decimals: 6, curated: true } })) }, cfg),
  ];
  check('worst-case alert texts stay under Telegram\'s 4,096 characters', worst.every((x) => x.text.length < 4096), worst.map((x) => x.text.length).join());
}

/* ---------- caps and summary ---------- */
{
  const caps = createCaps({ perWatchHour: 10, perMemberHour: 30, fundsPerMemberHour: 10, now });
  const env = setup({ caps });
  const pull = txHash();
  env.ch.txFrom.set(pull, W1);
  const res = await run(env, [
    ...Array.from({ length: 15 }, (_, i) => (b) => approvalLog({ token: FAKE, owner: W1, spender: S_GOOD, value: BigInt(i + 1), block: b + (i % 5), logIndex: 10 + i })),
    (b) => transferLog({ token: USDC, from: W1, to: S_GOOD, value: 700n * E6, block: b + 6, tx: pull, logIndex: 1 }),
  ]);
  check('caps: 10 approvals for one wallet sent, 5 held back', res.sent === 11 && res.suppressed === 5, JSON.stringify(res));
  check('caps: the large outflow is delivered despite the spam (own budget, sent first)', texts(env.tg)[0].includes('Large outgoing transfer'));
  check('caps: held-back alerts are still recorded (never re-sent later)', [...env.store.alerts.values()].filter((a) => a.kind === 'approval').length === 15);
  clock += 3600_000;
  env.ch.head += 1;
  await env.engine.pollOnce('base');
  const sum = texts(env.tg).find((x) => x.includes('+5 more alerts'));
  check('caps: one "+5 more alerts" summary after the hour, with the wallet', !!sum && sum.includes('5 approval') && sum.includes(`${W1.slice(0, 6)}…${W1.slice(-4)}`));
  const before = env.tg.sent.length;
  clock += 3600_000; env.ch.head += 1;
  await env.engine.pollOnce('base');
  check('caps: the summary is sent once', env.tg.sent.length === before);
  const c2 = createCaps({ perWatchHour: 100, perMemberHour: 3, now });
  const w = (id) => ({ kind: 'approval', watch: { memberId: 'm', watchId: id, chain: 'base', address: W1 } });
  const verdicts = ['a', 'b', 'c', 'd'].map((id) => c2.admit(w(id), 1));
  check('caps: the per-member cap spans all wallets of the member', verdicts.join() === 'send,send,send,suppress');
}
{
  // lookups (GoPlus, spender code, token metadata) run only for alerts that pass dedup and the caps
  const env = setup({ caps: createCaps({ perWatchHour: 10, now }) });
  await env.engine.pollOnce('base');
  const spenders = Array.from({ length: 25 }, (_, i) => '0x6' + (i + 1).toString(16).padStart(39, '0'));
  let lookups = 0;
  const counted = goplus.counter;
  goplus.counter = () => { lookups++; };
  env.ch.counts = {};
  const res = await run(env, spenders.map((s, i) => (b) => approvalLog({ token: FAKE, owner: W1, spender: s, value: BigInt(i + 1), block: b, logIndex: i })));
  goplus.counter = counted;
  check('lookups bounded by the caps and by the unverified-token budget: 25 fake-token approvals, 10 sent, only 5 looked up (GoPlus, spender code)', res.sent === 10 && res.suppressed === 15 && lookups === 5 && res.unenriched === 5 && env.ch.counts.eth_getCode <= 10, JSON.stringify({ res, lookups, code: env.ch.counts.eth_getCode }));
}

/* ---------- 429 backoff, failures, recovery ---------- */
{
  const env = setup();
  await env.engine.pollOnce('base');
  env.ch.rateLimit = { method: 'eth_getLogs', times: 2, retryAfter: 3 };
  const t0 = clock;
  const res = await run(env, [(b) => approvalLog({ token: USDC, owner: W1, spender: S_GOOD, value: MAX_UINT256, block: b, logIndex: 1 })]);
  check('429: retried after Retry-After, poll succeeds, alert sent', !res.error && res.sent === 1 && env.ch.counts.rateLimited === 2 && clock - t0 >= 6000, JSON.stringify({ res, waited: clock - t0 }));
  check('429: status shows the rate limits', env.engine.status().base.rpc.rateLimited === 2);
  env.ch.rateLimit = { method: null, times: 1000, retryAfter: 1 };
  const failing = await env.engine.pollOnce('base');
  check('429 that never ends: the poll fails without throwing, block not advanced', !!failing.error && /429/.test(failing.error));
  const opsBefore = env.tg.to('ops').length;
  clock += 16 * 60_000;
  await env.engine.pollOnce('base');
  await env.engine.pollOnce('base');
  const opsMsgs = env.tg.to('ops').map((m) => m.text);
  check('chain failing > 15 min: the owner is told once', opsMsgs.length - opsBefore === 1 && opsMsgs.at(-1).includes('polling Base has failed for'), JSON.stringify(opsMsgs));
  check('failure notice carries no RPC URL', !opsMsgs.some((x) => x.includes('rpc.invalid')));
  env.ch.rateLimit = null;
  env.ch.head += 5;
  const ok = await env.engine.pollOnce('base');
  check('recovery: next poll reads the missed blocks and the owner is told once', !ok.error && env.tg.to('ops').at(-1).text.includes('recovered'));
}
{
  // the rpc client alone: backoff doubles, Retry-After wins when longer, other errors are not retried
  const ch = fakeChain({ head: 50 });
  ch.rateLimit = { method: 'eth_blockNumber', times: 3, retryAfter: 0 };
  const waits = [];
  const rpc = makeRpc({ url: 'https://rpc.invalid', fetchImpl: ch.fetch, sleep: async (ms) => { waits.push(ms); }, now, random: () => 0.5, baseBackoffMs: 1000 });
  const head = await rpc.call('eth_blockNumber');
  check('rpc: exponential backoff on 429 (1 s, 2 s, 4 s)', head === '0x32' && waits.filter((x) => x >= 1000).join() === '1000,2000,4000', waits.join());
  let kind = null;
  try { await rpc.call('eth_nope'); } catch (e) { kind = e instanceof RpcError ? e.kind : 'other'; }
  check('rpc: a plain JSON-RPC error is not retried', kind === 'rpc' && rpc.stats.retries === 3);
  check('classify: publicnode "specify an address" -> needs_address', classify({ code: -32701, message: 'Please specify an address in your request' }) === 'needs_address');
  check('classify: Robinhood "exceed max topics" -> too_many_selectors', classify({ code: -32602, message: 'invalid argument 0: exceed max topics' }) === 'too_many_selectors');
  check('classify: "query spans 50001 blocks ... only 30000 are allowed" -> too_large', classify({ code: -32602, message: 'query spans 50001 blocks (1 to 50001), but only 30000 are allowed for this request; narrow the block range' }) === 'too_large');
  check('classify: Base "request limit reached" (-32011) -> rate_limit', classify({ code: -32011, message: 'request limit reached' }) === 'rate_limit');
  check('classify: Robinhood "logs matched by query exceeds limit of 10000" -> too_large', classify({ code: -32000, message: 'logs matched by query exceeds limit of 10000' }) === 'too_large');
  check('classify: drpc "ranges over 100 blocks are not supported" -> too_large', classify({ status: 400, code: 35, message: 'ranges over 100 blocks are not supported on free plan' }) === 'too_large');
}

/* ---------- curated scope, range and topic limits ---------- */
{
  const ch = fakeChain({ head: 1000 });
  ch.requireAddress = true;
  const env = setup({ chain: ch, overrides: { scope: 'auto' } });
  const res = await run(env, [
    (b) => transferLog({ token: USDC, from: W1, to: GENUINE, value: 5n * E6, block: b, logIndex: 1 }),
    (b) => transferLog({ token: USDC, from: LOOKALIKE, to: W1, value: 0n, block: b + 1, logIndex: 1 }),
    (b) => approvalForAllLog({ token: NFT, owner: W1, operator: S_GOOD, block: b + 2, logIndex: 1 }),
  ]);
  check('curated fallback: a node that needs an address switches the chain to curated scope', res.scope === 'curated' && !res.error, JSON.stringify(res));
  check('curated fallback: filters name the curated tokens and Permit2', ch.getLogsFilters.at(-1).address.includes(USDC) && ch.getLogsFilters.at(-1).address.includes(PERMIT2));
  check('curated fallback: owner told once, with the env variable to fix it', env.tg.to('ops').length === 1 && env.tg.to('ops')[0].text.includes('CREW_WATCH_RPC_BASE'));
  check('curated fallback: USDC poisoning still detected; NFT approvals are out of scope', texts(env.tg).some((x) => x.includes('Address poisoning')) && !texts(env.tg).some((x) => x.includes('ALL items')));
  ch.head += 5;
  await env.engine.pollOnce('base');
  check('curated fallback: remembered (no second notice, no topic-only retry)', env.tg.to('ops').length === 1 && ch.getLogsFilters.slice(-2).every((f) => f.address));
}
{
  const ch = fakeChain({ head: 1000 });
  ch.maxRange = 50;
  ch.maxTopics = 300;
  const watches = Array.from({ length: 1000 }, (_, i) => watchRow(`w${i}`, `m${i}`, 5000 + i, '0x' + (0x200000 + i).toString(16).padStart(40, '0')));
  const env = setup({ chain: ch, watches, overrides: { addressesPerFilter: 1000, maxBlockRange: 400 } });
  const target = watches[777].address;
  const res = await run(env, [(b) => approvalLog({ token: USDC, owner: target, spender: S_GOOD, value: MAX_UINT256, block: b + 150, logIndex: 1 })], { blocks: 200 });
  check('limits: range and topic refusals are split until the node accepts, and the event is found', !res.error && res.sent === 1, JSON.stringify(res));
  check('limits: learned tuning (range <= 50, batch <= 300) is kept for the next poll', env.engine.status().base.tuning.maxBlockRange <= 50 && env.engine.status().base.tuning.addressesPerFilter <= 300, JSON.stringify(env.engine.status().base.tuning));
}

/* ---------- balance reader ---------- */
{
  const ch = fakeChain({ head: 100 });
  const addrs = Array.from({ length: 7 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
  addrs.forEach((a, i) => ch.balances.set(a, BigInt(i) * E18));
  const rpc = makeRpc({ url: 'https://rpc.invalid', fetchImpl: ch.fetch, sleep, now });
  const b1 = await readBalances(rpc, addrs, 99, { perCall: 3 });
  check('balance reader: deployless eth_call, 3 per call -> 3 calls, values right', ch.counts.eth_call === 3 && b1.get(addrs[6]) === 6n * E18);
  check('balance reader: init code prefix is the documented one (36 bytes)', BALANCE_READER_PREFIX.length === 2 + 72);
  ch.refuseBalanceReader = true; ch.counts = {}; ch.http = 0;
  const b2 = await readBalances(rpc, addrs, 99, { perCall: 500, perBatch: 4 });
  check('balance reader: a node that refuses it falls back to JSON-RPC batches of eth_getBalance', b2.get(addrs[5]) === 5n * E18 && ch.counts.eth_getBalance === 7 && ch.http === 3);
}

/* ---------- red team J: M2 caps never hide curated approvals, M4 load limits, L4-L6, L11, INFO 5 ---------- */
{
  // M2: ten zero-value USDC transferFrom(victim, look-alike, 0) in ONE transaction: one poisoning alert, not ten
  const V = '0x1a2b' + '00'.repeat(16) + '9c8d';
  const env = setup({ watches: [watchRow('w1', 'm1', 101, V)], caps: createCaps({ perWatchHour: 3, now }) });
  const spam = txHash();
  const r1 = await run(env, Array.from({ length: 10 }, (_, i) => (b) => transferLog({ token: USDC, from: V, to: '0x1a2b' + (i + 1).toString(16).padStart(32, 'e') + '9c8d', value: 0n, block: b, tx: spam, logIndex: i })));
  const pois = texts(env.tg).filter((x) => /Address poisoning/.test(x));
  check('M2: look-alike spam in one transaction collapses to one alert (with the count)', pois.length === 1 && /10 look-alike transfers in this one transaction/.test(pois[0]) && r1.sent === 1, JSON.stringify(r1));
  // more spam over the cap, then a real curated approval: it still goes out (one-line form), never suppressed
  for (let k = 0; k < 4; k++) await run(env, [(b) => transferLog({ token: USDC, from: V, to: '0x1a2b' + (k + 20).toString(16).padStart(32, 'd') + '9c8d', value: 0n, block: b, logIndex: 0 })]);
  const r2 = await run(env, [(b) => approvalLog({ token: USDC, owner: V, spender: S_GOOD, value: MAX_UINT256, block: b, logIndex: 0 }), (b) => approvalLog({ token: FAKE, owner: V, spender: S_BAD, value: MAX_UINT256, block: b, logIndex: 1 })]);
  const brief = texts(env.tg).find((x) => /over the hourly cap, short form/.test(x));
  check('M2: over the cap, a curated-token approval is sent in a one-line form with the spender in full; a fake-token one is held back', r2.brief === 1 && !!brief && brief.includes(cs(S_GOOD)) && /USDC/.test(brief) && r2.suppressed >= 1, JSON.stringify(r2));
  clock += 3601_000; await env.engine.flushSummaries();
  const sum = texts(env.tg).find((x) => /more alert/.test(x));
  check('M2: the hourly summary names the suppressed approvals and their spenders', !!sum && /Approvals among them/.test(sum) && sum.includes(cs(S_BAD)), sum);
}
{
  // M4: one spam transaction aimed at many watches: capped per transaction across members, lookups within budget,
  // and chats served in parallel
  const N = 40;
  const ws = Array.from({ length: N }, (_, i) => watchRow(`s${i}`, `m${i}`, 1000 + i, '0x5b' + i.toString(16).padStart(38, '0'), { largeOutflowUsd: null }));
  const env = setup({ watches: ws });
  let lookups = 0; const counted = goplus.counter; goplus.counter = () => { lookups++; };
  const spamTx = txHash();
  const t0 = clock;
  const r = await run(env, ws.flatMap((w, i) => [0, 1, 2].map((k) => (b) => approvalLog({ token: FAKE, owner: w.address, spender: '0xe0a' + (i * 3 + k).toString(16).padStart(37, '0'), value: MAX_UINT256, block: b, tx: spamTx, logIndex: i * 3 + k }))));
  goplus.counter = counted;
  check('M4: 120 alerts from one spam transaction: at most 25 go out (per-transaction cap across members), the rest are held', r.sent <= 25 && r.suppressed >= 95, JSON.stringify(r));
  check('M4: lookups stay within the unverified-token budget (5 GoPlus checks, not one per alert)', lookups <= 5, String(lookups));
  check('M4: messages to different chats go out in parallel (the poll is not 25 x 1.1 s long)', clock - t0 < 25 * 1100, String(clock - t0));
}
{
  // L4: /delete -> forgetMember: no summary goes to that chat afterwards
  const env = setup({ caps: createCaps({ perWatchHour: 1, now }) });
  await run(env, [0, 1, 2].map((i) => (b) => approvalLog({ token: FAKE, owner: W1, spender: '0x6' + (i + 1).toString(16).padStart(39, '0'), value: BigInt(i + 1), block: b, logIndex: i })));
  env.engine.forgetMember('m1');
  const before = env.tg.sent.length; clock += 3601_000; await env.engine.flushSummaries();
  check('L4: after forgetMember (/delete) no "+N more alerts" summary is sent', env.tg.sent.length === before);
}
{
  // L5: a busy address: stored suppressed rows are capped, the watch is paused once (onBusy) and the member told
  const busy = [];
  const st = createMemoryStore({ watches: [watchRow('w1', 'm1', 101, W1, { largeOutflowUsd: 1 })], chats: { m1: 101 } });
  const ch = fakeChain({ head: 1000 }); const tg = fakeTelegram();
  const engine = createWatchEngine({ store: st, notifier: makeNotifier({ token: TG_TOKEN, fetchImpl: tg.fetch, sleep, now, log }), opsChatId: null, chains: ['base'], onBusy: (id) => { busy.push(id); return { chatId: 101 }; },
    chainOverrides: { base: { rpc: 'https://rpc.invalid', scope: 'full', minRequestGapMs: 0, confirmations: 3, rescanBlocks: 6 } }, stateStore: memoryStateStore(), fetchImpl: ch.fetch, addressSecurity: goplus, getJSON, blocklist: () => new Map(),
    caps: createCaps({ now, busyPerWatchHour: 200, storeSuppressedPerWatchHour: 20 }), now, sleep, log, env: {} });
  await engine.pollOnce('base');
  const start = ch.head - 2;
  for (let i = 0; i < 600; i++) ch.logs.push(transferLog({ token: USDC, from: W1, to: '0xc' + (i + 1).toString(16).padStart(39, '0'), value: 5n * E6, block: start, tx: txHash(), logIndex: i }));
  ch.head += 10;
  const r = await engine.pollOnce('base');
  check('L5: a busy address: at most a few dozen alert rows stored (not one per event), the watch is paused once and the member told', st.alerts.size <= 60 && busy.length === 1 && tg.to(101).some((m) => /far too many events/.test(m.text)), JSON.stringify({ rows: st.alerts.size, busy, r: { sent: r.sent, sup: r.suppressed, unstored: r.unstored } }));
}
{
  // L6: a long outage: the gap is kept, the member is told, and its blocks are read later with late alerts
  const env = setup({ overrides: { maxLagBlocks: 100, maxBlocksPerPoll: 50 } });
  await env.engine.pollOnce('base');
  const b0 = env.ch.head - 2;
  env.ch.logs.push(approvalLog({ token: USDC, owner: W1, spender: S_GOOD, value: MAX_UINT256, block: b0 + 1, logIndex: 0 }));
  env.ch.head += 400;
  await env.engine.pollOnce('base');
  const told = texts(env.tg).some((x) => /could not be read for about/.test(x));
  for (let i = 0; i < 12; i++) { env.ch.head += 1; await env.engine.pollOnce('base'); }
  const late = texts(env.tg).find((x) => /Late alert/.test(x) && /New unlimited approval/.test(x));
  check('L6: after a long outage the member is told, and the approval inside the gap is alerted later, marked late', told && !!late, texts(env.tg).map((x) => x.slice(0, 60)).join(' | '));
}
{
  // L6: a log node that lags behind its head answers [] for new blocks: the range is read again a little later
  const env = setup();
  await env.engine.pollOnce('base');
  const b = env.ch.head - 2;
  const pending = approvalLog({ token: USDC, owner: W1, spender: S_GOOD, value: MAX_UINT256, block: b, logIndex: 0 });
  env.ch.head += 10; await env.engine.pollOnce('base'); // the log node does not have block b yet
  env.ch.logs.push(pending); // now it has
  for (let i = 0; i < 12; i++) { clock += 15_000; env.ch.head += 5; await env.engine.pollOnce('base'); }
  check('L6: an event the log node returned late is still alerted (each range is read again later)', texts(env.tg).some((x) => /New unlimited approval/.test(x)));
}
{
  // L11: a transfer of a curated token to a GoPlus-flagged address is an alert (GoPlus asked within a budget)
  const env = setup({ watches: [watchRow('w1', 'm1', 101, W1, { largeOutflowUsd: 1_000_000 })] });
  await run(env, [(b) => transferLog({ token: USDC, from: W1, to: S_BAD, value: 900n * E6, block: b, logIndex: 0 })]);
  check('L11: a $900 USDC transfer to a GoPlus-flagged address raises "Sent to a flagged address"', texts(env.tg).some((x) => /Sent to a flagged address/.test(x) && x.includes(cs(S_BAD))));
}
check('INFO 5: untrusted() drops Unicode tag characters and braille blanks', untrusted('US\u{E0044}DC\u2800\u2800') === 'USDC');

/* ---------- notifier ---------- */
{
  const tg = fakeTelegram();
  const lines = [];
  const n = makeNotifier({ token: TG_TOKEN, fetchImpl: tg.fetch, sleep, now, log: (m) => lines.push(m) });
  tg.fail.push({ status: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } } });
  const t0 = clock;
  const r1 = await n.send(101, 'hello', [[{ text: 'Transaction', url: 'https://basescan.org/tx/0x' + '1'.repeat(64) }]]);
  check('notifier: 429 waits retry_after and delivers', r1.ok && clock - t0 >= 7000 && tg.sent.length === 1);
  tg.fail.push({ status: 403, body: { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' } });
  const r2 = await n.send(102, 'x');
  check('notifier: 403 is not retried and reports blocked', !r2.ok && r2.blocked === true && tg.urls.length === 3);
  tg.fail.push('network', 'network', 'network', 'network');
  const r3 = await n.send(103, 'x');
  check('notifier: network errors retried, then a clean failure', !r3.ok && /network error/.test(r3.error));
  const t1 = clock;
  await n.send(104, 'a'); await n.send(104, 'b');
  check('notifier: messages to one chat are spaced >= 1.1 s', clock - t1 >= 1100);
  const leak = [...lines, r2.error, r3.error, ...logLines].some((x) => String(x).includes('AAFakeTokenForTestsOnly'));
  check('notifier: the bot token never appears in logs or errors', !leak);
  let threw = false;
  try { makeNotifier({ token: '', fetchImpl: tg.fetch }); } catch (e) { threw = /CREW_BOT_TOKEN/.test(e.message); }
  check('notifier: refuses to start without CREW_BOT_TOKEN', threw);
}

/* ---------- config ---------- */
{
  const base = chainConfig('base', {}, {});
  const rh = chainConfig('robinhood', {}, {});
  check('config: default RPCs are the ones the MCP server uses', base.rpc === 'https://base-rpc.publicnode.com' && rh.rpc === 'https://rpc.mainnet.chain.robinhood.com');
  check('config: CREW_WATCH_RPC_<CHAIN> overrides, http:// refused', chainConfig('base', {}, { CREW_WATCH_RPC_BASE: 'https://example.invalid/rpc' }).rpc === 'https://example.invalid/rpc' && (() => { try { chainConfig('base', {}, { CREW_WATCH_RPC_BASE: 'http://x.example' }); return false; } catch { return true; } })());
  check('config: seconds become blocks (Base 5 s = 25, Robinhood 5 s = 50)', base.confirmations === 25 && rh.confirmations === 50 && base.rescanBlocks === 150);
  check('config: curated scope contracts = server TOKENS + Permit2', base.curatedContracts.includes(USDC) && base.curatedContracts.includes(PERMIT2) && rh.curatedContracts.length === 2);
  check('config: unsupported chain refused', (() => { try { chainConfig('ethereum', {}, {}); return false; } catch { return true; } })());
  check('logs never carry watched addresses', !logLines.some((l) => l.includes(W1) || l.includes(LOOKALIKE)));
}

console.log(failed ? `\n${failed} check(s) FAILED, ${passed} passed` : `\nall ${passed} wallet watch checks passed`);
process.exit(failed ? 1 : 0);
