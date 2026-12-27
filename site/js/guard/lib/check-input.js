// GENERATED from extension/lib/check-input.js by `npm run sync-site`. Do not edit here.
// VENDORED for Leeway Guard: the Mini App's community/crew/lib/miniapp/check-input.mjs (git blob bb17c81c, origin/main
// @ 111e1696, leeway-mcp 1.9.1), byte for byte below this note. It has no imports. The popup's "Check an address" box
// reads pasted text the way the Mini App's "Check before you pay" does, so the desktop and Telegram agree on what an
// address, a CAIP-10 address or an EIP-681 payment link is. test/popup.test.mjs checks the bytes (git blob id).
// (end of the vendor note)
// "Check before you pay": what the pasted text is. Pure (no network, no Node APIs). The API decides; the screen only
// shows a hint while typing.
//
//   0x… (40 hex)                         an address
//   eip155:<chainId>:0x…  (CAIP-10)      an address on a chain
//   <chain>:0x…  (base:0x…, …)           an address on a chain (a Leeway chain name)
//   ethereum:<0x…>[@<chainId>][/transfer?address=<0x…>&uint256=<n>]   an EIP-681 payment link: native value to the
//                                        target, or an ERC-20 transfer (target = the token, address = the recipient)
//   https://…                            a paid URL (x402)
// Anything else: { kind: 'unknown' }. Input is trimmed and cut at MAX_INPUT characters first.

export const MAX_INPUT = 2048;
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ADDR_ANY = /0x[0-9a-fA-F]{40}/;

/** Chain ids "Check before you pay" knows (server/src/data.js CHAINS, mainnets and the x402 testnets). */
export const CHAIN_IDS = Object.freeze({
  1: 'ethereum', 8453: 'base', 42161: 'arbitrum', 10: 'optimism', 137: 'polygon', 56: 'bsc', 43114: 'avalanche',
  4663: 'robinhood', 100: 'gnosis', 42220: 'celo', 34443: 'mode', 84532: 'base-sepolia', 11155111: 'sepolia', 80002: 'polygon-amoy',
});
const CHAIN_NAMES = new Set(Object.values(CHAIN_IDS));

const dec = (s) => { try { return decodeURIComponent(s); } catch { return null; } };

/** -> { kind: 'address'|'payment_link'|'url'|'unknown', … } */
export function classify(raw) {
  const text = String(raw ?? '').trim().slice(0, MAX_INPUT);
  if (!text) return { kind: 'unknown', why: 'empty' };
  if (ADDR.test(text)) return { kind: 'address', address: text.toLowerCase(), chain: null };
  const caip = /^eip155:(\d{1,12}):(0x[0-9a-fA-F]{40})$/.exec(text);
  if (caip) return { kind: 'address', address: caip[2].toLowerCase(), chain: CHAIN_IDS[caip[1]] ?? null, chainId: Number(caip[1]) };
  const named = /^([a-z][a-z0-9-]{1,20}):(0x[0-9a-fA-F]{40})$/i.exec(text);
  if (named && CHAIN_NAMES.has(named[1].toLowerCase()) && named[1].toLowerCase() !== 'ethereum') return { kind: 'address', address: named[2].toLowerCase(), chain: named[1].toLowerCase() };
  if (/^ethereum:/i.test(text)) return paymentLink(text);
  if (/^https?:\/\//i.test(text)) {
    try { const u = new URL(text); return { kind: 'url', url: u.href, host: u.host }; } catch { return { kind: 'unknown', why: 'bad_url' }; }
  }
  return { kind: 'unknown', why: ADDR_ANY.test(text) ? 'embedded' : 'unrecognised' };
}

// EIP-681: ethereum:[pay-]<target>[@<chain id>][/<function>][?<params>]
function paymentLink(text) {
  const m = /^ethereum:(?:pay-)?(0x[0-9a-fA-F]{40})(?:@(\d{1,12}))?(?:\/([A-Za-z0-9_]{1,40}))?(?:\?(.*))?$/i.exec(text);
  if (!m) return { kind: 'unknown', why: 'bad_link' };
  const target = m[1].toLowerCase();
  const chainId = m[2] ? Number(m[2]) : 1;
  const chain = CHAIN_IDS[chainId] ?? null;
  const fn = m[3] ?? null;
  const params = new Map();
  for (const part of (m[4] ?? '').split('&').filter(Boolean).slice(0, 16)) {
    const i = part.indexOf('=');
    const k = dec(i < 0 ? part : part.slice(0, i)); const v = dec(i < 0 ? '' : part.slice(i + 1));
    if (k == null || v == null || params.has(k)) return { kind: 'unknown', why: 'bad_link' };
    params.set(k, v);
  }
  const num = (v) => (v != null && /^\d{1,78}$/.test(v) ? v : v != null && /^\d+(\.\d+)?e\d{1,2}$/i.test(v) ? sci(v) : null);
  if (fn == null) {
    return { kind: 'payment_link', chain, chainId, recipient: target, token: null, amountRaw: num(params.get('value')), standard: 'EIP-681' };
  }
  if (fn.toLowerCase() === 'transfer') {
    const to = params.get('address');
    if (!to || !ADDR.test(to)) return { kind: 'unknown', why: 'bad_link' };
    return { kind: 'payment_link', chain, chainId, recipient: to.toLowerCase(), token: target, amountRaw: num(params.get('uint256')), standard: 'EIP-681' };
  }
  return { kind: 'unknown', why: 'link_function' };
}
// "2.014e18" -> "2014000000000000000" (EIP-681 allows scientific notation), or null when it is not a whole number
function sci(v) {
  const [mant, exp] = v.toLowerCase().split('e');
  const [i, f = ''] = mant.split('.');
  const e = Number(exp);
  if (f.length > e) return null;
  const s = (i + f + '0'.repeat(e - f.length)).replace(/^0+(?=\d)/, '');
  return /^\d{1,78}$/.test(s) ? s : null;
}

/** `0x1234…abcd` for display. */
export const shortAddr = (a) => (typeof a === 'string' && a.length === 42 ? `${a.slice(0, 6)}…${a.slice(-4)}` : String(a ?? ''));
