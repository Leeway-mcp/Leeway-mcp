// Rules the site shares with Leeway Ops (community/ops, docs/OPS.md): ticket kinds, message length, contact formats,
// the page field, the security-ticket wording and what analytics sends as the referrer.
// community/ops/test/site-contract.test.mjs checks them against the service's own validation, so the form never
// accepts what the API refuses (or refuses what it accepts) and analytics sends nothing the service would throw away.
// Pure functions, no DOM.

export const TICKET_KINDS = ['bug', 'review', 'error', 'question', 'security'];
export const MESSAGE_MIN = 10;
export const MESSAGE_MAX = 4000;
/** The one wording for Security tickets: equal to SECURITY_RESTRICTED in community/ops/lib/tickets.mjs. */
export const SECURITY_RESTRICTED = 'stored as restricted: only the maintainer can open it';

// The same patterns as community/ops/lib/tickets.mjs (normalizeContact).
const EMAIL = /^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const TG = /^@?[A-Za-z][A-Za-z0-9_]{4,31}$/;

/** Length as the service counts it: characters (code points), control characters removed, trimmed. */
export const messageLength = (s) => [...String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()].length;

/** Contact is optional: empty, an email, a Telegram handle (@name or name) or a t.me link. */
export function contactOk(v) {
  const s = String(v ?? '').trim();
  if (!s) return true;
  return EMAIL.test(s) || TG.test(s.replace(/^(https?:\/\/)?t\.me\//i, ''));
}

/** The page field: a path on the site without its query string ("/docs.html?x=1#a" -> "/docs.html#a"); else "/". */
export function pagePath(p) {
  try {
    const u = new URL(String(p ?? ''), 'https://leeway.icu');
    return u.origin === 'https://leeway.icu' ? (u.pathname + u.hash).slice(0, 200) : '/';
  } catch { return '/'; }
}

/**
 * The analytics referrer: another site's address without the page (the service keeps only the host); our own pages
 * and anything that is not a web or Android app referrer count as none.
 */
export function referrerFor(docReferrer, ownOrigin) {
  try {
    if (!docReferrer) return '';
    const r = new URL(docReferrer);
    if (r.protocol === 'android-app:') return r.host ? `android-app://${r.host}`.slice(0, 200) : '';
    if (!/^https?:$/.test(r.protocol) || r.origin === ownOrigin) return '';
    return r.origin.slice(0, 200);
  } catch { return ''; }
}
