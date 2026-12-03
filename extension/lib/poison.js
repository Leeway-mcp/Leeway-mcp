// Address-poisoning check. Scammers send dust or zero-value transfers from vanity addresses
// that share the first and last characters with an address you really use, hoping you copy
// the fake one from your history. Guard remembers the counterparties you actually used (on
// this device only) and flags a new address that imitates one of them.
// Pure: no browser APIs, no network. Storage glue lives in background.js.
export const MEMORY_CAP = 200;
const ADDR = /^0x[0-9a-f]{40}$/;
const lc = (s) => String(s ?? '').toLowerCase();

/** The address a transaction sends value to or approves: native transfer, ERC-20 transfer / transferFrom / approve, NFT setApprovalForAll(operator, true). */
export function counterparty(tx = {}) {
  const data = lc(tx.data || tx.input || '0x');
  const word = (i) => `0x${data.slice(10 + 64 * i + 24, 10 + 64 * (i + 1))}`;
  let address = null, action = null;
  if (data === '0x' || data === '') { address = lc(tx.to); action = 'transfer'; }
  else if (data.startsWith('0xa9059cbb') && data.length >= 138) { address = word(0); action = 'transfer'; }
  else if (data.startsWith('0x23b872dd') && data.length >= 202) { address = word(1); action = 'transfer'; }
  else if (data.startsWith('0x095ea7b3') && data.length >= 138) { address = word(0); action = 'approve'; }
  else if (data.startsWith('0xa22cb465') && data.length >= 138 && /[1-9a-f]/.test(data.slice(74, 138))) { address = word(0); action = 'approve'; }
  return ADDR.test(address || '') && !/^0x0{40}$/.test(address) ? { address, action } : null;
}

/** Adds or refreshes one counterparty; keeps the `cap` most recently used. Returns a new list. */
export function recordRecipient(list, address, now = Date.now(), cap = MEMORY_CAP) {
  const a = lc(address);
  if (!ADDR.test(a)) return list || [];
  const prev = (list || []).find((e) => e.address === a);
  const rest = (list || []).filter((e) => e.address !== a);
  return [{ address: a, lastUsed: now, count: (prev?.count || 0) + 1 }, ...rest].sort((x, y) => y.lastUsed - x.lastUsed).slice(0, cap);
}

/** `0x1234…<first differing chars>…abcd`, so two look-alikes visibly differ. */
export function showDiff(a, b) {
  a = lc(a); b = lc(b);
  let i = 2;
  while (i < 42 && a[i] === b[i]) i++;
  const at = Math.min(Math.max(i, 6), 32);
  return `${a.slice(0, 6)}…${a.slice(at, at + 6)}…${a.slice(-4)}`;
}

/**
 * Compares a target with the remembered counterparties (case-insensitive).
 *   lookalike: same first 4 and last 4 hex chars as a remembered address, but different → Do not sign
 *   suffix:    same last 4 hex chars only, and the target was never used → Review
 *   known:     the target itself was used before (info line)
 *   null:      nothing to say
 */
export function checkRecipient(list, target) {
  const t = lc(target);
  if (!ADDR.test(t)) return null;
  const mem = (list || []).filter((e) => ADDR.test(e?.address || ''));
  const known = mem.find((e) => e.address === t);
  if (known) return { level: 'known', count: known.count || 1, severity: 'info', message: `You have used ${t.slice(0, 6)}…${t.slice(-4)} ${known.count || 1} time${(known.count || 1) === 1 ? '' : 's'} before` }; // named, so each call of a batch says which address
  const head = t.slice(2, 6), tail = t.slice(-4);
  const twin = mem.find((e) => e.address.slice(2, 6) === head && e.address.slice(-4) === tail);
  if (twin) return { level: 'lookalike', match: twin.address, severity: 'high', message: `Look-alike address: ${showDiff(t, twin.address)} looks like ${showDiff(twin.address, t)} you used before, but it is a different address` };
  const end = mem.find((e) => e.address.slice(-4) === tail);
  if (end) return { level: 'suffix', match: end.address, severity: 'medium', message: `New address ${showDiff(t, end.address)} ends like ${showDiff(end.address, t)} you used before: compare the full address before you continue` };
  return null;
}

/** The most serious of several checks (look-alike > suffix > known), or null. */
export function worstCheck(checks) {
  const order = { lookalike: 3, suffix: 2, known: 1 };
  return (checks || []).filter(Boolean).sort((a, b) => order[b.level] - order[a.level])[0] ?? null;
}

/** Folds a recipient check into an analysis result: look-alike → DO_NOT_SIGN, suffix-only → at least REVIEW. */
export function withRecipientCheck(result, check) {
  if (!check) return result;
  const warnings = [...(result.warnings || [])];
  let verdict = result.verdict, summary = result.summary;
  if (check.level === 'lookalike') {
    warnings.unshift({ severity: 'high', message: check.message });
    verdict = 'DO_NOT_SIGN';
    summary = 'This address imitates one you used before: a common address-poisoning scam.';
  } else if (check.level === 'suffix') {
    warnings.unshift({ severity: 'medium', message: check.message });
    if (verdict === 'SAFE_TO_SIGN') verdict = 'REVIEW';
  } else {
    warnings.push({ severity: 'info', message: check.message });
  }
  return { ...result, verdict, warnings, ...(summary && { summary }), recipient_check: check.level };
}
