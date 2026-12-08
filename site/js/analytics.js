// Leeway first-party analytics: one pageview per page load, and only after the visitor accepted
// analytics in the consent banner (consent.js). Declined, undecided, Global Privacy Control or
// Do Not Track: nothing is sent, ever.
// What is sent to {apiBase}/t/event (same origin, see ops-config.js):
//   path (no query string), ref (another site's origin only, never its page; our own pages send
//   none, and the service keeps the host only), utm_source / utm_medium / utm_campaign if the URL
//   carries them, the language (primary subtag only, e.g. "en") and the screen size rounded to
//   10 px (e.g. "1440x900").
// Sent with fetch keepalive and credentials: 'omit', so not even the consent cookie goes along.
// The browser adds Origin itself; the backend flags events without Origin or screen as bots.
// No cookies of its own, no client-side identifiers, no third-party scripts.
import { getConsent, onConsent, privacySignal } from './consent.js';
import { apiUrl } from './ops-config.js';
import { referrerFor } from './ops-rules.js';

let sent = false;

const clip = (s, n = 100) => String(s).slice(0, n);

const referrer = () => referrerFor(document.referrer, location.origin);

const r10 = (n) => Math.max(0, Math.round((Number(n) || 0) / 10) * 10);
function screenSize() {
  const w = window.screen?.width || window.innerWidth;
  const h = window.screen?.height || window.innerHeight;
  return `${r10(w)}x${r10(h)}`; // rounded to 10 px, as the privacy policy says
}

function payload() {
  const q = new URLSearchParams(location.search);
  const body = { type: 'pageview', path: clip(location.pathname, 200), ref: referrer() };
  for (const k of ['utm_source', 'utm_medium', 'utm_campaign']) {
    const v = q.get(k);
    if (v) body[k] = clip(v.trim());
  }
  const lang = (navigator.language || '').split('-')[0].toLowerCase();
  if (/^[a-z]{2,3}$/.test(lang)) body.lang = lang;
  body.screen = screenSize();
  return body;
}

function send() {
  if (sent) return;
  const c = getConsent();
  if (!c.analytics || privacySignal()) return;
  sent = true;
  const url = apiUrl('t/event');
  const json = JSON.stringify(payload());
  if (json.length > 2000) return; // backend limit is 2 KB per event; ours are far smaller
  try {
    // fetch keepalive rather than sendBeacon: sendBeacon always sends cookies, this sends none.
    fetch(url, { method: 'POST', body: json, headers: { 'Content-Type': 'application/json' }, keepalive: true, credentials: 'omit', referrerPolicy: 'same-origin' }).catch(() => {});
  } catch { /* the API is optional: never break the page */ }
}

send();
onConsent((c) => { if (c.analytics) send(); });
