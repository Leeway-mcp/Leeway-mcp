// Settings: pure view models for the "Weekly summary in the bot" card (no DOM, no network), shared by the Settings screen
// and the Crew screen's Alerts tab. Data: GET/POST /app-api/digest/settings and GET /app-api/digest/preview
// (community/crew/lib/digest/index.mjs). Tested by test/model.test.mjs.

export const PATHS = Object.freeze({ settings: 'digest/settings', preview: 'digest/preview' });
export const DAYS = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
const DAY_NAMES = Object.freeze({ sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday' });
const MONTH = new Intl.DateTimeFormat('en-GB', { month: 'short', timeZone: 'UTC' }); // as screens/crew/view.js
const WEEK_MIN = 7 * 1440;
const pad = (n) => String(n).padStart(2, '0');

/** A string from the server, trimmed to `max` characters with control characters dropped (it goes in with textContent). */
export function clean(v, max = 200) {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * "Sundays at 17:00 UTC", and the same moment on this phone's clock when it differs ("Sundays at 20:00 your time").
 * offsetMin: minutes east of UTC (-new Date().getTimezoneOffset()).
 */
export function slotLabel(day, hourUtc, offsetMin = 0) {
  const d = DAYS.indexOf(day);
  const hr = Number.isInteger(hourUtc) && hourUtc >= 0 && hourUtc <= 23 ? hourUtc : null;
  if (d < 0 || hr == null) return { utc: 'Once a week', local: '' };
  const utc = `${DAY_NAMES[day]}s at ${pad(hr)}:00 UTC`;
  const off = Number.isFinite(offsetMin) ? Math.round(offsetMin) : 0;
  if (!off || Math.abs(off) > 14 * 60) return { utc, local: '' };
  const t = (((d * 1440 + hr * 60 + off) % WEEK_MIN) + WEEK_MIN) % WEEK_MIN;
  const ld = DAYS[Math.floor(t / 1440)]; const m = t % 1440;
  return { utc, local: `${DAY_NAMES[ld]}s at ${pad(Math.floor(m / 60))}:${pad(m % 60)} your time` };
}

/** "in 2 days" / "in 5 h" / "in 40 min" / "any minute now"; null for a time that is not a number. */
export function fmtIn(at, now) {
  if (!Number.isFinite(at) || !Number.isFinite(now)) return null;
  const ms = at - now;
  if (ms < 60_000) return 'any minute now';
  const min = Math.round(ms / 60_000);
  if (min < 60) return `in ${min} min`;
  const h = Math.round(ms / 3_600_000);
  if (h < 36) return `in ${h} h`;
  const d = Math.round(ms / 86_400_000);
  return `in ${d} ${d === 1 ? 'day' : 'days'}`;
}

/** "27 Dec" (UTC, as the bot dates its messages). */
export function fmtDay(at) {
  if (!Number.isFinite(at)) return '';
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? '' : `${d.getUTCDate()} ${MONTH.format(d)}`;
}

/**
 * The card's state from GET /digest/settings (or an error code from it):
 *   unavailable  the service has the digest switched off (CREW_DIGEST): shown, the switch disabled
 *   start        no bot chat yet (not a member): the switch disabled, a "start the bot" step
 *   on | off     the switch works
 *   error        could not load: a retry
 */
export function digestState(settings, { error = '', now = Date.now(), offsetMin = 0 } = {}) {
  if (error) {
    if (error === 'digest_off') return base('unavailable');
    if (error === 'not_member') return base('start');
    return { ...base('error'), note: errorText(error) };
  }
  const s = settings && typeof settings === 'object' ? settings : null;
  if (!s || s.ok !== true) return { ...base('error'), note: errorText('bad_reply') };
  const slot = slotLabel(typeof s.day === 'string' ? s.day : '', s.hourUtc, offsetMin);
  if (!s.available) return { ...base('unavailable'), slot };
  if (!s.member) return { ...base('start'), slot };
  const on = s.on === true;
  const nextAt = on && Number.isFinite(s.nextAt) ? s.nextAt : null;
  const lastAt = on && Number.isFinite(s.lastSentAt) ? s.lastSentAt : null;
  return {
    ...base(on ? 'on' : 'off'), on, slot,
    next: nextAt ? `Next one ${fmtDay(nextAt)}, ${fmtIn(nextAt, now)}` : '',
    last: lastAt ? `Last one ${fmtDay(lastAt)}` : '',
  };
}
function base(state) {
  const can = state === 'on' || state === 'off';
  return { state, on: false, canToggle: can, slot: { utc: '', local: '' }, next: '', last: '', note: NOTES[state] || '' };
}
const NOTES = {
  off: 'Off. Turn it on for one message a week.',
  on: '',
  unavailable: 'Not switched on in the bot yet. It shows up here as soon as it is.',
  start: 'Open @LeewayProBot and send /start first, then turn this on here.',
};

/** Short English text for an error code from the digest routes or the session. */
export function errorText(code) {
  return ({
    rate_limited: 'Too many changes. Please wait a minute.',
    not_member: NOTES.start,
    digest_off: NOTES.unavailable,
    network: 'No connection. Check it and try again.',
    timeout: 'The bot took too long to answer. Try again.',
    auth_failed: 'Telegram sign-in was not accepted. Reopen the app.',
    bad_reply: 'Could not read the answer. Try again.',
  })[code] || 'Could not load this right now. Try again.';
}

/** The switch after a tap: optimistic, rolled back by the caller when the POST fails. */
export function toggled(state) {
  if (!state || !state.canToggle) return state;
  const on = !state.on;
  return { ...state, state: on ? 'on' : 'off', on, next: on ? 'Saving…' : '', last: '', note: on ? '' : NOTES.off };
}

const ICON = /^[\p{Extended_Pictographic}\u200d\ufe0f]{1,8}$/u;
const KEYS = new Set(['watch', 'guard', 'radar', 'pass', 'daily', 'burns']);
/** GET /digest/preview → the lines to show (at most 8), every field cleaned; null when the answer is not a preview. */
// the app calls token allowances "Allowances" (Check > Allowances); the bot's line still says "Allowance Guard" and
// "approval", so the preview here uses the app's words for the same thing
const appWords = (l) => (l.k === 'guard' ? { ...l, label: l.label === 'Allowance Guard' ? 'Allowances' : l.label, text: l.text.replace(/\bnew approvals?\b/g, (m) => (m.endsWith('s') ? 'new allowances' : 'new allowance')) } : l);
export function previewLines(preview) {
  if (!preview || preview.ok !== true || !Array.isArray(preview.lines)) return null;
  const lines = preview.lines.slice(0, 8).filter((l) => l && typeof l === 'object' && KEYS.has(l.k)).map((l) => ({
    k: l.k, icon: typeof l.icon === 'string' && ICON.test(l.icon) ? l.icon : '•', label: clean(l.label, 40), text: clean(l.text, 220),
  })).filter((l) => l.label && l.text).map(appWords);
  return { label: clean(preview.label, 40), quiet: preview.quiet === true, lines };
}
