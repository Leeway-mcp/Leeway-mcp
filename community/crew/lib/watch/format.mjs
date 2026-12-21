// Telegram text for Wallet Watch alerts (parse_mode HTML). Rules:
//   - every dynamic value is HTML-escaped; token names and symbols come from the token contract, i.e. from whoever
//     deployed it, so they are also stripped of control, bidi and zero-width characters, cut short, defused (dots
//     and colons swapped for look-alike punctuation so nothing reads as a link) and shown inside <code>, where
//     Telegram never creates links, mentions or commands;
//   - links only go to the chain's explorer and revoke.cash (LINK_HOSTS), and are built from validated hex only;
//   - addresses are shown checksummed (EIP-55), the same way the bot shows them;
//   - the text is in the member's language (lang: 'en' | 'zh' | 'ko', probot/i18n/; the engine passes the watch's lang).
import { getAddress } from 'viem';
import { escapeHtml as esc } from '../../../contest/lib.mjs';
import { formatUnits } from '../../../../server/src/onchain.js';
import { showDiff } from '../../../../extension/lib/poison.js';
import { LINK_HOSTS, addressLink, revokeLink, txLink } from './chains.mjs';
import { PERMIT2 } from './topics.mjs';
import { tr } from '../../../probot/i18n.mjs';

/** EIP-55 checksum for display; anything that is not an address is shown as it is. */
export const cs = (a) => { try { return getAddress(String(a).toLowerCase()); } catch { return String(a); } };
const short = (a) => { const c = cs(a); return `${c.slice(0, 6)}…${c.slice(-4)}`; };
const code = (s) => `<code>${esc(s)}</code>`;
const full = (a) => code(cs(a));
const usd = (v) => (v >= 1000 ? `$${Math.round(v).toLocaleString('en-US')}` : Number.isInteger(v) ? `$${v}` : `$${v.toFixed(2)}`);
const KNOWN_SPENDERS = new Map([[PERMIT2, 'w.permit2']]);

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
export function tokenLabel(t, lang = 'en') {
  if (!t) return tr(lang)('w.unknownToken');
  if (t.native) return esc(t.symbol);
  if (t.curated) return `${esc(t.symbol)} ${code(short(t.address))}`;
  return tr(lang)('w.unverifiedName', { symbol: code(untrusted(t.symbol)), address: code(short(t.address)) });
}

const symbolOf = (t) => (t?.curated || t?.native ? esc(t.symbol) : code(untrusted(t?.symbol)));
const amountText = (amount, t, lang = 'en') => (t && Number.isInteger(t.decimals) ? `${formatUnits(amount, t.decimals, 4)}` : tr(lang)('w.baseUnits', { n: amount.toString() }));
const sevLabel = (s, lang = 'en') => tr(lang)(s === 'high' ? 'w.sev.high' : 'w.sev.medium');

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

function spenderLines(a, t) {
  const s = a.spenderCheck || {};
  const out = [];
  const known = KNOWN_SPENDERS.get(a.spender);
  out.push(t('w.spender', { address: full(a.spender), known: known ? ` · ${esc(t(known))}` : '' }));
  if (s.blocklisted) out.push(t('w.sp.blocklisted', { label: esc(untrusted(s.blocklisted, 60)) }));
  if (s.goplus?.status === 'flagged') out.push(t('w.sp.flagged', { flags: esc(s.goplus.flags.slice(0, 4).map((f) => String(f).slice(0, 40)).join(', ')) }));
  else if (s.goplus?.status === 'clean') out.push(t('w.sp.clean'));
  else if (s.goplus?.reason === 'not checked') out.push(t('w.sp.notChecked'));
  else out.push(t('w.sp.unavailable'));
  if (s.kind === 'wallet') out.push(t('w.sp.wallet'));
  else if (s.kind === 'delegated') out.push(t('w.sp.delegated'));
  if (s.young === true) out.push(t('w.sp.young'));
  return out;
}

function renderApproval(a, c, t) {
  const tok = a.tokenInfo; const lang = t.lang;
  const L = [];
  const token = tokenLabel(tok, lang);
  let what;
  if (a.approvalType === 'all') what = t('w.ap.all', { token });
  else if (a.approvalType === 'nft') what = t('w.ap.nft', { id: esc(a.tokenId.toString().slice(0, 30)), token });
  else if (a.unlimited) what = t('w.ap.unlimited', { token });
  else what = t('w.ap.plain', { token });
  const via = a.approvalType === 'permit2' ? t('w.ap.viaPermit2') : a.approvalType === 'permit2_permit' ? t('w.ap.viaPermit2Sig') : '';
  L.push(t('w.ap.title', { sev: sevLabel(a.severity, lang), kind: a.unlimited ? t('w.ap.kindUnlimited') : a.huge ? t('w.ap.kindHuge') : '' }));
  L.push(t('w.ap.granted', { wallet: code(short(a.address)), chain: esc(c.name), what, via }));
  if (a.amount !== null && a.amount !== undefined && a.approvalType !== 'nft' && a.approvalType !== 'all') {
    L.push(t('w.ap.amount', {
      amount: a.unlimited ? t('w.ap.amountUnlimited') : `${esc(amountText(a.amount, tok, lang))} ${symbolOf(tok)}`,
      huge: a.huge && !a.unlimited ? t('w.ap.huge') : '',
      usd: a.usd !== null && a.usd !== undefined && !a.unlimited ? t('w.usd', { usd: esc(usd(a.usd)) }) : '',
    }));
  }
  if (a.expiration) L.push(t('w.ap.expires', { when: esc(new Date(a.expiration * 1000).toISOString().slice(0, 16).replace('T', ' ')) }));
  L.push(...spenderLines(a, t));
  if (a.spender === PERMIT2) L.push(t('w.ap.permit2Note'));
  if (a.approvalType === 'all') L.push(t('w.ap.allNote'));
  L.push(t('w.ap.fix', { tool: code('revoke_allowance') }));
  return L;
}

function renderLargeOutflow(a, c, t) {
  const lang = t.lang;
  const L = [t('w.lo.title', { sev: sevLabel(a.severity, lang) })];
  L.push(t('w.lo.sent', { wallet: code(short(a.address)), chain: esc(c.name), usd: esc(usd(a.totalUsd)), threshold: esc(usd(a.threshold)) }));
  for (const x of a.transfers.slice(0, 4)) L.push(t('w.lo.item', { amount: esc(amountText(x.value, x.tokenInfo, lang)), token: tokenLabel(x.tokenInfo, lang), to: full(x.to) }));
  if (a.transfers.length > 4) L.push(t('w.lo.more', { n: a.transfers.length - 4 }));
  if (a.sender && a.sender !== a.address) {
    L.push(t('w.lo.sender', { sender: full(a.sender), note: a.senderNote ? t('w.lo.senderNote', { note: esc(String(a.senderNote).slice(0, 80)) }) : '' }));
  }
  L.push(t('w.lo.fix'));
  return L;
}

function renderNativeOutflow(a, c, t) {
  const symbol = esc(c.nativeSymbol);
  return [
    t('w.no.title', { sev: sevLabel(a.severity, t.lang), symbol }),
    t('w.no.fell', { symbol, wallet: code(short(a.address)), chain: esc(c.name), amount: esc(formatUnits(a.dropWei, 18, 4)), usd: esc(usd(a.usd)), from: a.fromBlock, to: a.toBlock, threshold: esc(usd(a.threshold)) }),
    t('w.no.note'),
  ];
}

function renderPoisoning(a, c, t) {
  const L = [t('w.po.title', { sev: sevLabel('high', t.lang) })];
  const fake = showDiff(a.lookalike, a.genuine), real = showDiff(a.genuine, a.lookalike);
  const wallet = code(short(a.address)); const chain = esc(c.name);
  if (a.direction === 'incoming') {
    L.push(t('w.po.incoming', { wallet, chain, what: t(a.nft ? 'w.po.nft' : a.value === 0n ? 'w.po.zero' : 'w.po.transfer'), token: tokenLabel(a.tokenInfo, t.lang) }));
  } else {
    L.push(t('w.po.outgoing', { wallet, chain, zero: a.value === 0n ? t('w.po.zeroNote') : '' }));
  }
  if (a.count > 1) L.push(t('w.po.count', { n: a.count }));
  L.push(t('w.po.lookalike', { address: full(a.lookalike) }));
  L.push(t('w.po.genuine', { address: full(a.genuine) }));
  L.push(t('w.po.differ', { fake: code(fake), real: code(real) }));
  L.push(a.direction === 'outgoing' && a.value !== 0n ? t('w.po.wrongOne') : t('w.po.dontSend'));
  return L;
}

function renderBlocklist(a, c, t) {
  const L = [t('w.bl.title', { sev: sevLabel('high', t.lang) })];
  const what = t(a.via === 'token' ? 'w.bl.token' : 'w.bl.address', { label: esc(untrusted(a.label, 60)) });
  L.push(t(a.direction === 'incoming' ? 'w.bl.received' : 'w.bl.sent', { wallet: code(short(a.address)), chain: esc(c.name), what }));
  L.push(`${full(a.counterparty)}`);
  L.push(t(a.via === 'token' ? 'w.bl.tokenNote' : 'w.bl.addressNote'));
  return L;
}

function renderFlagged(a, c, t) {
  return [
    t('w.fl.title', { sev: sevLabel('high', t.lang) }),
    t('w.fl.sent', {
      wallet: code(short(a.address)), chain: esc(c.name),
      amount: a.value !== undefined && a.tokenInfo ? `${esc(amountText(a.value, a.tokenInfo, t.lang))} ` : '',
      token: tokenLabel(a.tokenInfo, t.lang), flags: esc((a.flags || []).slice(0, 4).map((f) => String(f).slice(0, 40)).join(', ')),
    }),
    t('w.fl.recipient', { address: full(a.counterparty) }),
    t('w.fl.fix'),
  ];
}

const RENDER = { approval: renderApproval, large_outflow: renderLargeOutflow, native_outflow: renderNativeOutflow, poisoning: renderPoisoning, blocklist: renderBlocklist, flagged_counterparty: renderFlagged };

/**
 * @returns {{text:string, buttons:Array<Array<{text,url}>>, summary:string}}  summary: plain text for the alert record.
 */
export function renderAlert(alert, c, lang = 'en') {
  const t = tr(lang);
  const L = RENDER[alert.kind](alert, c, t);
  if (alert.late) L.splice(1, 0, t('w.late', { blocks: esc(alert.late) }));
  const buttons = [];
  if (alert.txHash && /^0x[0-9a-f]{64}$/.test(alert.txHash)) {
    L.push(`<a href="${txLink(c, alert.txHash)}">${t('w.viewTx')}</a>`);
    buttons.push([{ text: t('w.btnTx'), url: txLink(c, alert.txHash) }]);
  } else {
    L.push(`<a href="${addressLink(c, alert.address)}">${t('w.viewWallet')}</a>`);
    buttons.push([{ text: t('w.btnWallet'), url: addressLink(c, alert.address) }]);
  }
  if (alert.kind === 'approval' || alert.kind === 'large_outflow' || alert.kind === 'blocklist' || alert.kind === 'flagged_counterparty') buttons.unshift([{ text: t('w.btnRevoke'), url: revokeLink(c, alert.address) }]);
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
export function renderBrief(a, c, lang = 'en') {
  const t = tr(lang);
  const tok = a.curated && c.tokens.get(a.token) ? esc(c.tokens.get(a.token).symbol) : a.approvalType === 'permit2' || a.approvalType === 'permit2_permit' ? `Permit2 ${code(short(a.token))}` : code(short(a.token));
  const text = t('w.br.text', { sev: sevLabel(a.severity, lang), what: t(a.unlimited ? 'w.br.unlimited' : 'w.br.approval'), wallet: code(short(a.address)), chain: esc(c.name), token: tok, spender: full(a.spender), late: a.late ? t('w.br.late') : '' });
  const buttons = [[{ text: t('w.btnRevoke'), url: revokeLink(c, a.address) }]];
  if (a.txHash && /^0x[0-9a-f]{64}$/.test(a.txHash)) buttons.push([{ text: t('w.btnTx'), url: txLink(c, a.txHash) }]);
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
export function renderCapSummary({ total, byKind, wallets, approvals = [] }, chainsByKey, lang = 'en') {
  const t = tr(lang);
  const kinds = Object.entries(byKind).sort((x, y) => y[1] - x[1]).map(([k, n]) => t('w.cap.kindCount', { n, kind: Object.hasOwn(RENDER, k) ? t(`w.kind.${k}`) : k.replace('_', ' ') })).join(', ');
  const L = [t(total === 1 ? 'w.cap.head.one' : 'w.cap.head.other', { n: total, kinds: esc(kinds) })];
  const buttons = [];
  for (const w of wallets.slice(0, 3)) {
    const c = chainsByKey[w.chain];
    if (!c) continue;
    L.push(t('w.cap.wallet', { wallet: code(short(w.address)), chain: esc(c.name), n: w.count }));
    buttons.push([{ text: t('w.cap.btnWallet', { wallet: short(w.address) }), url: addressLink(c, w.address) }]);
  }
  if (wallets.length > 3) L.push(t('w.cap.moreWallets', { n: wallets.length - 3 }));
  if (approvals.length) {
    L.push(t('w.cap.approvals'));
    for (const ap of approvals) {
      const c = chainsByKey[ap.chain];
      if (!c) continue;
      const tok = ap.curated && c.tokens?.get?.(ap.token) ? esc(c.tokens.get(ap.token).symbol) : ap.token ? code(short(ap.token)) : t('w.cap.aToken');
      L.push(t('w.cap.approval', { wallet: code(short(ap.address)), chain: esc(c.name), unlimited: ap.unlimited ? t('w.cap.unlimited') : '', token: tok, spender: full(ap.spender) }));
    }
  }
  L.push(t('w.cap.foot'));
  const text = L.join('\n');
  assertSafeLinks(text, buttons);
  return { text, buttons };
}
