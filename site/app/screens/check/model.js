// Check before you pay: the screen's pure parts (no DOM), tested in node (test/model.test.mjs).

export const HISTORY_MAX = 12;
export const SAVED_MAX = 200;

/** A hint while typing; the API decides what the text really is. */
export function hintOf(raw) {
  const t = String(raw ?? '').trim();
  if (!t) return { kind: 'empty', label: 'Address, payment link or paid URL', ok: false };
  if (/^0x[0-9a-fA-F]{40}$/.test(t) || /^(eip155:\d{1,12}|[a-z][a-z0-9-]{1,20}):0x[0-9a-fA-F]{40}$/i.test(t) && !/^ethereum:/i.test(t)) return { kind: 'address', label: 'Address', ok: true };
  if (/^ethereum:/i.test(t)) return { kind: 'link', label: 'Payment link (EIP-681)', ok: true };
  if (/^https?:\/\/\S+$/i.test(t)) return { kind: 'url', label: 'Paid URL (x402)', ok: true };
  if (/^0x[0-9a-fA-F]*$/.test(t)) return { kind: 'partial', label: `${Math.max(0, t.length - 2)} of 40 hex characters`, ok: false };
  return { kind: 'unknown', label: 'Not an address, link or URL', ok: false };
}

/**
 * What a link asks Check to look at: `#/check?url=<encoded>` (Merchants' "Check this endpoint"). The shell's router puts
 * the query on route.query and keeps only the path in the address bar; a page opened at that hash before the shell
 * routed it still has it in location.hash, so both are read. Only text Check can check is taken (hintOf ok); it only
 * fills the field, the user starts the check.
 */
export function prefillOf(route, hash = '') {
  let v = route && typeof route === 'object' && route.query && typeof route.query.url === 'string' ? route.query.url : '';
  if (!v && typeof hash === 'string' && hash.length <= 8192) {
    const q = hash.indexOf('?');
    if (q >= 0 && /^#?\/?check(?:[/?]|$)/.test(hash)) {
      try { v = new URLSearchParams(hash.slice(q + 1)).get('url') || ''; } catch { v = ''; }
    }
  }
  const t = String(v).trim();
  return t.length <= 2048 && hintOf(t).ok ? t : '';
}

const WORDS = {
  ok: { stamp: 'OK', headline: 'Nothing wrong found' },
  careful: { stamp: 'Careful', headline: 'Look closer before paying' },
  stop: { stamp: 'Stop', headline: 'Do not pay this' },
};
export const verdictWords = (v) => WORDS[v] ?? WORDS.careful;
export const levelIcon = (l) => ({ stop: '✕', careful: '!', ok: '✓', info: 'i' }[l] ?? '·');

// 8 + 8 hex characters: more than the 4 + 4 a poisoner grinds, so a look-alike never shows the same short form
export const short = (a) => (typeof a === 'string' && /^0x[0-9a-f]{40}$/i.test(a) ? `${a.slice(0, 10)}…${a.slice(-8)}` : String(a ?? ''));
const KIND = { address: 'Address', payment_link: 'Payment link', x402: 'Paid URL' };

/** What the card is about: subject line, chips, the address that may be saved. */
export function summarize(r) {
  const chips = [];
  let subject = '', full = '', saveable = null;
  if (r.kind === 'x402') {
    subject = r.x402?.host ?? ''; full = r.x402?.url ?? '';
    const s = r.x402?.settles;
    if (s) { chips.push(`$${s.amountUsd >= 1 ? s.amountUsd.toFixed(2).replace(/\.00$/, '') : String(Number(s.amountUsd.toFixed(6)))} ${s.symbol}`, s.chain, `to ${short(s.payTo)}`); saveable = s.payTo; }
  } else {
    const a = r.address?.address ?? '';
    subject = a; full = a; saveable = a || null;
    if (r.kind === 'payment_link' && r.link) {
      if (r.link.chain) chips.push(r.link.chain);
      if (r.link.token) chips.push(r.link.token.symbol ?? `token ${short(r.link.token.address)}`);
    }
    if (r.address?.tokens?.length) chips.push(`${r.address.tokens[0].symbol} contract`);
    else if (r.address?.contractOn?.length) chips.push('contract');
    else if (r.address?.delegatedOn?.length) chips.push('delegated wallet');
    else if (r.address?.chainsChecked) chips.push('wallet');
  }
  return { subject, full, chips: chips.filter(Boolean).slice(0, 4), saveable, kindLabel: KIND[r.kind] ?? 'Check' };
}

/** One line for sharing: the verdict and the strongest reason, nothing about the user. */
export function shareText(r) {
  const s = summarize(r);
  const top = r.reasons?.find((x) => x.level === r.verdict) ?? r.reasons?.[0];
  const w = verdictWords(r.verdict).stamp.toUpperCase();
  return `Leeway check: ${w} for ${short(s.subject)}${top ? `: ${top.title.toLowerCase()}` : ''}. Check before you pay:`;
}
