// Sample answers of /app-api/digest/* (community/crew/lib/digest/index.mjs) for the dev page, the node tests, the
// browser smoke, the Crew dev page and the local ?demo=1 run (shell/demo.js). Not loaded by the app otherwise.
const DAY = 86_400_000;

/** The next Sunday 17:00 UTC after `t`, plus a fixed 23-minute jitter (the server's is per member). */
export function nextSunday(t) {
  const d = new Date(t);
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 17);
  let at = base + ((7 - d.getUTCDay()) % 7) * DAY;
  if (at <= t) at += 7 * DAY;
  return at + 23 * 60_000;
}

export const PREVIEW_LINES = Object.freeze([
  { k: 'watch', icon: '🛡', label: 'Wallet Watch', text: '3 alerts on 2 wallets · large outflow ×2, look-alike transfer ×1' },
  { k: 'guard', icon: '🔏', label: 'Allowance Guard', text: '1 new approval on 0x7a3f…091c · check each one in the app' },
  { k: 'pass', icon: '🎫', label: 'Crew Pass', text: 'active, 24 days left (ends 18 Jan)' },
  { k: 'daily', icon: '🎯', label: 'Daily Break', text: 'played 5 of 7 days · best rank #3 · streak 4 days' },
  { k: 'burns', icon: '🔥', label: 'Burns', text: '1 burn this week · 14 burns in total' },
]);
export const QUIET_LINES = Object.freeze([
  { k: 'watch', icon: '🛡', label: 'Wallet Watch', text: 'no alerts this week' },
  { k: 'daily', icon: '🎯', label: 'Daily Break', text: 'not played this week' },
]);

export const HOSTILE = Object.freeze({ k: 'radar', icon: '📡', label: 'Radar', text: '<img src=x onerror="window.__pwn=1"> api.example.test' });

/**
 * A stateful stub of the digest routes. available: the service has CREW_DIGEST=1; member: the user has a bot chat;
 * fail: a set of 'settings' | 'preview' | 'toggle' to answer with an error; quiet: the quiet-week preview; hostile: a
 * preview line whose text is markup (it must stay text).
 * Errors are thrown as { code, message, status }, as the session's ApiError carries them.
 */
export function digestStub({ now = () => Date.now(), available = true, member = true, on = false, quiet = false, hostile = false, fail = new Set(), delay = 0 } = {}) {
  const st = { on, lastSentAt: on ? now() - 5 * DAY : null };
  const calls = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const view = () => ({ ok: true, available, member, on: member && st.on, day: 'sun', hourUtc: 17, nextAt: member && st.on ? nextSunday(now()) : null, lastSentAt: member && st.on ? st.lastSentAt : null });
  const no = (code, message, status) => { throw { code, message, status }; };
  async function api(path, { method = 'GET', body } = {}) {
    const p = String(path).replace(/^\/?(app-api\/)?/, '');
    calls.push({ path: p, method, body });
    if (delay) await wait(delay);
    if (p === 'digest/settings' && method === 'GET') {
      if (fail.has('settings')) no('internal', 'Something went wrong. Please try again.', 500);
      return view();
    }
    if (p === 'digest/settings' && method === 'POST') {
      if (!available) no('digest_off', 'The weekly summary in the bot is not switched on yet.', 503);
      if (!body || typeof body.on !== 'boolean') no('bad_on', 'Send { "on": true } or { "on": false }.', 400);
      if (fail.has('toggle')) no('rate_limited', 'Too many changes. Please wait a minute.', 429);
      if (!member) no('not_member', 'Start @LeewayProBot first (open the bot and send /start), then turn this on here.', 409);
      st.on = body.on; st.lastSentAt = null;
      return view();
    }
    if (p === 'digest/preview' && method === 'GET') {
      if (!available) no('digest_off', 'The weekly summary in the bot is not switched on yet.', 503);
      if (fail.has('preview')) no('internal', 'Something went wrong. Please try again.', 500);
      if (!member) no('not_member', 'Start @LeewayProBot first (open the bot and send /start).', 409);
      const to = now(); const from = to - 7 * DAY;
      return { ok: true, label: '18–25 Dec 2026', period: { from, to }, quiet, lines: [...(quiet ? QUIET_LINES : PREVIEW_LINES), ...(hostile ? [HOSTILE] : [])].map((l) => ({ ...l })) };
    }
    no('not_found', 'Not found.', 404);
  }
  return { api, calls, state: st };
}
