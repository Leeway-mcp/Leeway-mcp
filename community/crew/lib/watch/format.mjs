// Telegram text for Wallet Watch alerts (parse_mode HTML). Rules:
//   - every dynamic value is HTML-escaped; token names and symbols come from the token contract, i.e. from whoever
//     deployed it, so they are also stripped of control, bidi and zero-width characters, cut short, defused (dots
//     and colons swapped for look-alike punctuation so nothing reads as a link) and shown inside <code>, where
//     Telegram never creates links, mentions or commands;
//   - links only go to the chain's explorer and revoke.cash (LINK_HOSTS), and are built from validated hex only;
//   - addresses are shown checksummed (EIP-55), the same way the bot shows them.
import { getAddress } from 'viem';
import { escapeHtml as esc } from '../../../contest/lib.mjs';
import { formatUnits } from '../../../../server/src/onchain.js';
import { showDiff } from '../../../../extension/lib/poison.js';
import { LINK_HOSTS, addressLink, revokeLink, txLink } from './chains.mjs';
import { PERMIT2 } from './topics.mjs';

/** EIP-55 checksum for display; anything that is not an address is shown as it is. */
export const cs = (a) => { try { return getAddress(String(a).toLowerCase()); } catch { return String(a); } };
const short = (a) => { const c = cs(a); return `${c.slice(0, 6)}…${c.slice(-4)}`; };
const code = (s) => `<code>${esc(s)}</code>`;
const full = (a) => code(cs(a));
const usd = (v) => (v >= 1000 ? `$${Math.round(v).toLocaleString('en-US')}` : Number.isInteger(v) ? `$${v}` : `$${v.toFixed(2)}`);
const KNOWN_SPENDERS = new Map([[PERMIT2, 'Permit2 (Uniswap\'s approval contract)']]);

// C0/C1 controls, bidi overrides and isolates, zero-width characters, line/paragraph separators, BOM, and blank-looking
// characters (braille blank, Hangul fillers, musical invisible formatting, Unicode tag characters)
const UNSAFE_RANGES = [[0x00, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f],
  [0x200b, 0x200f], [0x2028, 0x202e], [0x205f, 0x206f], [0x2800, 0x2800], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff9, 0xfffb],
  [0x1d173, 0x1d17a], [0xe0000, 0xe007f], [0xe0100, 0xe01ef]];
const unsafe = (ch) => { const cp = ch.codePointAt(0); return UNSAFE_RANGES.some(([a, b]) => cp >= a && cp <= b); };
// look-alike punctuation, so a symbol like "claim-airdrop.com" can never read as a link: . : @ /
const DEFUSE = new Map([['.', 0x2024], [':', 0x02d0], ['@', 0xff20], ['/', 0x2215]].map(([k, cp]) => [k, String.fromCodePoint(cp)]));

/** An attacker-controlled label (token symbol or name) made safe to show: plain, short, never a link. */
export function untrusted(s, max = 24) {
  let v = [...String(s ?? '')].filter((ch) => !unsafe(ch)).join('').replace(/\s+/g, ' ').trim();
  v = [...v].map((ch) => DEFUSE.get(ch) ?? ch).join('');
  const chars = [...v];
  if (chars.length > max) v = chars.slice(0, max).join('') + '…';
  return v || '?';
}

/** The token as a line fragment: curated tokens by their known symbol, anything else flagged as unverified. */
export function tokenLabel(t) {
  if (!t) return 'unknown token';
  if (t.native) return esc(t.symbol);
  if (t.curated) return `${esc(t.symbol)} ${code(short(t.address))}`;
  return `${code(untrusted(t.symbol))} ${code(short(t.address))} (name set by the token contract, not verified)`;
}

const symbolOf = (t) => (t?.curated || t?.native ? esc(t.symbol) : code(untrusted(t?.symbol)));
const amountText = (amount, t) => (t && Number.isInteger(t.decimals) ? `${formatUnits(amount, t.decimals, 4)}` : `${amount.toString()} base units`);
const sevLabel = (s) => (s === 'high' ? 'HIGH' : 'MEDIUM');

/** Checks that every link in a rendered alert points to an allowed host; throws otherwise (defence in depth). */
export function assertSafeLinks(text, buttons = []) {
  const urls = [...String(text).matchAll(/href="([^"]*)"/g)].map((m) => m[1]).concat(buttons.flat().map((b) => b.url));
  for (const u of urls) {
    let host;
    try { host = new URL(u).host; } catch { throw new Error('alert link is not a URL'); }
    if (!u.startsWith('https://') || !LINK_HOSTS.has(host)) throw new Error(`alert link to a host that is not allowed: ${host}`);
  }
  return true;
}

function spenderLines(a) {
  const s = a.spenderCheck || {};
  const out = [];
  const known = KNOWN_SPENDERS.get(a.spender);
  out.push(`Spender: ${full(a.spender)}${known ? ` · ${esc(known)}` : ''}`);
  if (s.blocklisted) out.push(`• Spender is on the Leeway blocklist: ${esc(untrusted(s.blocklisted, 60))}`);
  if (s.goplus?.status === 'flagged') out.push(`• Spender is flagged by GoPlus: ${esc(s.goplus.flags.slice(0, 4).map((f) => String(f).slice(0, 40)).join(', '))}`);
  else if (s.goplus?.status === 'clean') out.push('• GoPlus has no flags for the spender (not a guarantee)');
  else if (s.goplus?.reason === 'not checked') out.push('• Spender reputation: not checked (many alerts at once). Treat the spender as unknown.');
  else out.push('• Spender reputation: could not check (GoPlus did not answer). Treat the spender as unknown.');
  if (s.kind === 'wallet') out.push('• Spender is a plain wallet, not a contract: a classic drainer pattern');
  else if (s.kind === 'delegated') out.push('• Spender is a wallet with delegated code (EIP-7702), not an app contract');
  if (s.young === true) out.push('• Spender contract was created within the last 24 hours');
  return out;
}

function renderApproval(a, c) {
  const t = a.tokenInfo;
  const L = [];
  let what;
  if (a.approvalType === 'all') what = `approval for ALL items of ${tokenLabel(t)}`;
  else if (a.approvalType === 'nft') what = `approval for item #${esc(a.tokenId.toString().slice(0, 30))} of ${tokenLabel(t)}`;
  else if (a.unlimited) what = `unlimited approval of ${tokenLabel(t)}`;
  else what = `approval of ${tokenLabel(t)}`;
  const via = a.approvalType === 'permit2' ? ' through Permit2' : a.approvalType === 'permit2_permit' ? ' through Permit2, from a signed message' : '';
  L.push(`<b>Leeway Watch · ${sevLabel(a.severity)} · New ${a.unlimited ? 'unlimited ' : a.huge ? 'huge ' : ''}approval</b>`);
  L.push(`Wallet ${code(short(a.address))} on ${esc(c.name)} granted ${what}${via}.`);
  if (a.amount !== null && a.amount !== undefined && a.approvalType !== 'nft' && a.approvalType !== 'all') {
    L.push(`Amount: ${a.unlimited ? 'unlimited' : `${esc(amountText(a.amount, t))} ${symbolOf(t)}`}${a.huge && !a.unlimited ? ' (more than you could ever need)' : ''}${a.usd !== null && a.usd !== undefined && !a.unlimited ? ` (~${esc(usd(a.usd))})` : ''}`);
  }
  if (a.expiration) L.push(`Permit2 allowance expires ${esc(new Date(a.expiration * 1000).toISOString().slice(0, 16).replace('T', ' '))} UTC`);
  L.push(...spenderLines(a));
  if (a.spender === PERMIT2) L.push('Normal if you use Uniswap. From now on, a signed Permit2 message can move this token: sign Permit2 messages only on sites you trust.');
  if (a.approvalType === 'all') L.push('If you just listed on a marketplace you trust, this is expected. Otherwise revoke it now.');
  L.push(`Fix: revoke it on revoke.cash, or with leeway-mcp ${code('revoke_allowance')} (ERC-20 approvals). If you did not do this, move your funds to a new wallet.`);
  return L;
}

function renderLargeOutflow(a, c) {
  const L = [`<b>Leeway Watch · ${sevLabel(a.severity)} · Large outgoing transfer</b>`];
  L.push(`Wallet ${code(short(a.address))} on ${esc(c.name)} sent about ${esc(usd(a.totalUsd))} in one transaction (your alert threshold: ${esc(usd(a.threshold))}).`);
  for (const x of a.transfers.slice(0, 4)) L.push(`• ${esc(amountText(x.value, x.tokenInfo))} ${tokenLabel(x.tokenInfo)} to ${full(x.to)}`);
  if (a.transfers.length > 4) L.push(`• and ${a.transfers.length - 4} more transfer(s)`);
  if (a.sender && a.sender !== a.address) {
    L.push(`Sent by ${full(a.sender)}, not by this wallet: someone used an allowance${a.senderNote ? `, or ${esc(String(a.senderNote).slice(0, 80))}` : ''}.`);
  }
  L.push('If this was not you: revoke approvals on revoke.cash and move what is left to a new wallet.');
  return L;
}

function renderNativeOutflow(a, c) {
  return [
    `<b>Leeway Watch · ${sevLabel(a.severity)} · Large ${esc(c.nativeSymbol)} outflow</b>`,
    `The ${esc(c.nativeSymbol)} balance of wallet ${code(short(a.address))} on ${esc(c.name)} fell by ${esc(formatUnits(a.dropWei, 18, 4))} ${esc(c.nativeSymbol)} (~${esc(usd(a.usd))}) between blocks ${a.fromBlock} and ${a.toBlock} (your alert threshold: ${esc(usd(a.threshold))}).`,
    'This counts everything that left: sends, swaps and gas. Watch sees the balance change, not the transaction: check the wallet on the explorer.',
  ];
}

function renderPoisoning(a, c) {
  const L = [`<b>Leeway Watch · HIGH · Address poisoning</b>`];
  const fake = showDiff(a.lookalike, a.genuine), real = showDiff(a.genuine, a.lookalike);
  if (a.direction === 'incoming') {
    L.push(`Wallet ${code(short(a.address))} on ${esc(c.name)} received ${a.nft ? 'an NFT' : a.value === 0n ? 'a zero-value transfer' : 'a transfer'} of ${tokenLabel(a.tokenInfo)} from a look-alike address:`);
  } else {
    L.push(`A transfer from wallet ${code(short(a.address))} on ${esc(c.name)} to a look-alike address is now in its history${a.value === 0n ? ' (zero value: written by someone else, not by you)' : ''}:`);
  }
  if (a.count > 1) L.push(`(${a.count} look-alike transfers in this one transaction: one alert for all of them.)`);
  L.push(`Look-alike: ${full(a.lookalike)}`);
  L.push(`Genuine: ${full(a.genuine)}`);
  L.push(`They differ in the middle: ${code(fake)} vs ${code(real)}.`);
  L.push(a.direction === 'outgoing' && a.value !== 0n
    ? 'If you meant to pay the genuine address, this went to the wrong one. Never copy addresses from your transaction history.'
    : 'Do not send anything to it. Never copy addresses from your transaction history: use your address book or the original source.');
  return L;
}

function renderBlocklist(a, c) {
  const L = [`<b>Leeway Watch · HIGH · Blocklisted address</b>`];
  const what = a.via === 'token' ? `a token whose contract is on the Leeway blocklist (${esc(untrusted(a.label, 60))})` : `an address on the Leeway blocklist (${esc(untrusted(a.label, 60))})`;
  L.push(`Wallet ${code(short(a.address))} on ${esc(c.name)} ${a.direction === 'incoming' ? 'received a transfer involving' : 'sent a transfer involving'} ${what}:`);
  L.push(`${full(a.counterparty)}`);
  L.push(a.via === 'token' ? 'Do not interact with this token or any site it points to.' : 'Do not send anything to it or approve it. If you did not expect this, revoke your approvals.');
  return L;
}

function renderFlagged(a, c) {
  return [
    '<b>Leeway Watch · HIGH · Sent to a flagged address</b>',
    `Wallet ${code(short(a.address))} on ${esc(c.name)} sent ${a.value !== undefined && a.tokenInfo ? `${esc(amountText(a.value, a.tokenInfo))} ` : ''}${tokenLabel(a.tokenInfo)} to an address GoPlus flags: ${esc((a.flags || []).slice(0, 4).map((f) => String(f).slice(0, 40)).join(', '))}.`,
    `Recipient: ${full(a.counterparty)}`,
    'If you did not mean to pay this address, revoke your approvals on revoke.cash and move what is left to a new wallet.',
  ];
}

const RENDER = { approval: renderApproval, large_outflow: renderLargeOutflow, native_outflow: renderNativeOutflow, poisoning: renderPoisoning, blocklist: renderBlocklist, flagged_counterparty: renderFlagged };

/**
 * @returns {{text:string, buttons:Array<Array<{text,url}>>, summary:string}}  summary: plain text for the alert record.
 */
export function renderAlert(alert, c) {
  const L = RENDER[alert.kind](alert, c);
  if (alert.late) L.splice(1, 0, `<i>Late alert: from blocks ${esc(alert.late)} that could not be read during an outage.</i>`);
  const buttons = [];
  if (alert.txHash && /^0x[0-9a-f]{64}$/.test(alert.txHash)) {
    L.push(`<a href="${txLink(c, alert.txHash)}">View the transaction on the explorer</a>`);
    buttons.push([{ text: 'Transaction', url: txLink(c, alert.txHash) }]);
  } else {
    L.push(`<a href="${addressLink(c, alert.address)}">View the wallet on the explorer</a>`);
    buttons.push([{ text: 'Wallet on explorer', url: addressLink(c, alert.address) }]);
  }
  if (alert.kind === 'approval' || alert.kind === 'large_outflow' || alert.kind === 'blocklist' || alert.kind === 'flagged_counterparty') buttons.unshift([{ text: 'Revoke on revoke.cash', url: revokeLink(c, alert.address) }]);
  // every part is bounded (labels 24 chars, 4 transfer lines, 4 flags), so the text stays far below Telegram's 4,096;
  // it is never cut, because a cut could split an HTML tag and Telegram would refuse the message
  const text = L.join('\n');
  assertSafeLinks(text, buttons);
  return { text, buttons, summary: summaryOf(alert, c) };
}

/**
 * The one-line form of an approval over the hourly cap (curated tokens and Permit2 are never held back): no lookups,
 * the spender in full, a revoke button.
 */
export function renderBrief(a, c) {
  const what = a.unlimited ? 'unlimited approval' : 'approval';
  const tok = a.curated && c.tokens.get(a.token) ? esc(c.tokens.get(a.token).symbol) : a.approvalType === 'permit2' || a.approvalType === 'permit2_permit' ? `Permit2 ${code(short(a.token))}` : code(short(a.token));
  const text = `<b>Leeway Watch · ${sevLabel(a.severity)} · New ${what}</b> (over the hourly cap, short form): wallet ${code(short(a.address))} on ${esc(c.name)} approved ${tok} to spender ${full(a.spender)}.${a.late ? ' <i>Late: from an outage.</i>' : ''}`;
  const buttons = [[{ text: 'Revoke on revoke.cash', url: revokeLink(c, a.address) }]];
  if (a.txHash && /^0x[0-9a-f]{64}$/.test(a.txHash)) buttons.push([{ text: 'Transaction', url: txLink(c, a.txHash) }]);
  assertSafeLinks(text, buttons);
  return { text, buttons, summary: summaryOf(a, c) };
}

/** Short plain-text record of an alert (stored by the alert log; no Telegram ids, no names). */
export function summaryOf(a, c) {
  // written before the lookups run (dedup comes first), so it holds only facts from the logs, not the final severity
  const head = `${a.kind} ${c.key} ${short(a.address)}`;
  if (a.kind === 'approval') return `${head} ${a.approvalType} ${a.unlimited ? 'unlimited' : a.amount !== null && a.amount !== undefined ? `amount ${a.amount}` : ''} spender ${a.spender}`.replace(/\s+/g, ' ');
  if (a.kind === 'large_outflow') return `${head} ~$${Math.round(a.totalUsd)}`;
  if (a.kind === 'native_outflow') return `${head} ~$${Math.round(a.usd)} blocks ${a.fromBlock}-${a.toBlock}`;
  if (a.kind === 'poisoning') return `${head} ${a.direction} lookalike ${a.lookalike} of ${a.genuine}${a.count > 1 ? ` (${a.count} in this tx)` : ''}`;
  if (a.kind === 'flagged_counterparty') return `${head} outgoing to flagged ${a.counterparty}`;
  return `${head} ${a.direction} ${a.counterparty}`;
}

/** The "+N more alerts" message after an hourly cap. */
export function renderCapSummary({ total, byKind, wallets, approvals = [] }, chainsByKey) {
  const kinds = Object.entries(byKind).sort((x, y) => y[1] - x[1]).map(([k, n]) => `${n} ${k.replace('_', ' ')}`).join(', ');
  const L = [`<b>Leeway Watch · +${total} more alert${total === 1 ? '' : 's'}</b>`,
    `In the last hour your wallets triggered ${total} more alert${total === 1 ? '' : 's'} than the hourly cap sends one by one (${esc(kinds)}).`];
  const buttons = [];
  for (const w of wallets.slice(0, 3)) {
    const c = chainsByKey[w.chain];
    if (!c) continue;
    L.push(`• ${code(short(w.address))} on ${esc(c.name)}: ${w.count}`);
    buttons.push([{ text: `${short(w.address)} on explorer`, url: addressLink(c, w.address) }]);
  }
  if (wallets.length > 3) L.push(`• and ${wallets.length - 3} more wallet(s)`);
  if (approvals.length) {
    L.push('Approvals among them (check each spender):');
    for (const ap of approvals) {
      const c = chainsByKey[ap.chain];
      if (!c) continue;
      const tok = ap.curated && c.tokens?.get?.(ap.token) ? esc(c.tokens.get(ap.token).symbol) : ap.token ? code(short(ap.token)) : 'a token';
      L.push(`• ${code(short(ap.address))} on ${esc(c.name)}: ${ap.unlimited ? 'unlimited ' : ''}${tok} to spender ${full(ap.spender)}`);
    }
  }
  L.push('Check these wallets on the explorer. A burst like this is often spam (fake tokens, dust), but look for anything you did not do.');
  const text = L.join('\n');
  assertSafeLinks(text, buttons);
  return { text, buttons };
}
