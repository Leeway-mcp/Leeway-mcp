// Settings screen: node tests of the "Weekly summary in the bot" view models (no DOM, no network), the sample stub the dev
// page and the Crew dev page use, and the copy rules. Run: node site/app/screens/settings/test/model.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PATHS, DAYS, clean, digestState, errorText, fmtDay, fmtIn, previewLines, slotLabel, toggled } from '../model.js';
import { digestStub, nextSunday, PREVIEW_LINES, QUIET_LINES } from './fixtures.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let failed = 0; let passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const NOW = Date.parse('2026-12-24T12:00:00Z'); // a Thursday
const H = 3_600_000; const D = 24 * H;
const J = (x) => JSON.stringify(x);
// index.js pulls in ds/ui.js and ui/fx.js, which are not ES modules to Node 18 (site/ has no package.json): its meta is
// read from the source here; shell/test/router.test.mjs checks the registered one
const metaSrc = /export const meta = (?:Object\.freeze\()?(\{[^\n]*\})\)?;/.exec(fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8'))?.[1];
const meta = metaSrc ? new Function(`return (${metaSrc});`)() : {};

/* meta: a child of More, not a tab (the bar stays at five tabs) */
check('meta: settings under More, not a tab, needs nothing (the Sound settings work anywhere; the weekly card needs Telegram)', meta.id === 'settings' && meta.parent === 'more' && !meta.tab && J(meta.needs) === '[]' && meta.title === 'Settings');
check('paths: the digest routes of the Crew service', PATHS.settings === 'digest/settings' && PATHS.preview === 'digest/preview' && DAYS.length === 7);

/* the send slot */
check('slotLabel: UTC only when the phone is on UTC', J(slotLabel('sun', 17, 0)) === J({ utc: 'Sundays at 17:00 UTC', local: '' }));
check('slotLabel: Moscow (+180) reads 20:00 the same day', slotLabel('sun', 17, 180).local === 'Sundays at 20:00 your time');
check('slotLabel: Tokyo (+540) rolls over to Monday 02:00', slotLabel('sun', 17, 540).local === 'Mondays at 02:00 your time');
check('slotLabel: New York (-300) and a half-hour zone (+330)', slotLabel('sun', 17, -300).local === 'Sundays at 12:00 your time' && slotLabel('sat', 22, 330).local === 'Sundays at 03:30 your time');
check('slotLabel: Saturday 23:00 UTC at -720 stays Saturday; Sunday 00:00 at -60 is Saturday', slotLabel('sat', 23, -720).local === 'Saturdays at 11:00 your time' && slotLabel('sun', 0, -60).local === 'Saturdays at 23:00 your time');
check('slotLabel: bad day or hour is "Once a week"; a silly offset is ignored', slotLabel('xyz', 17).utc === 'Once a week' && slotLabel('sun', 24).utc === 'Once a week' && slotLabel('sun', 1.5).utc === 'Once a week' && slotLabel('sun', 17, 99999).local === '');

/* relative time and dates */
check('fmtIn: minutes, hours, days, any minute now', fmtIn(NOW + 40 * 60_000, NOW) === 'in 40 min' && fmtIn(NOW + 5 * H, NOW) === 'in 5 h' && fmtIn(NOW + 3 * D + 5 * H, NOW) === 'in 3 days' && fmtIn(NOW + 30_000, NOW) === 'any minute now' && fmtIn(NOW - H, NOW) === 'any minute now');
check('fmtIn: 1 day, null for bad input', fmtIn(NOW + 40 * H, NOW) === 'in 2 days' && fmtIn(NOW + 30 * H, NOW) === 'in 30 h' && fmtIn(NaN, NOW) === null && fmtIn('x', NOW) === null);
check('fmtDay: UTC day and month', fmtDay(Date.parse('2026-12-27T17:23:00Z')) === '27 Dec' && fmtDay(Date.parse('2027-01-03T00:30:00Z')) === '3 Jan' && fmtDay(NaN) === '');

/* states from GET /digest/settings */
const S = (o = {}) => ({ ok: true, available: true, member: true, on: false, day: 'sun', hourUtc: 17, nextAt: null, lastSentAt: null, ...o });
const off = digestState(S(), { now: NOW, offsetMin: 180 });
check('state off: the switch works, off, the slot in UTC and local time', off.state === 'off' && off.canToggle && !off.on && off.slot.utc === 'Sundays at 17:00 UTC' && off.slot.local === 'Sundays at 20:00 your time' && off.next === '' && /one message a week/.test(off.note));
const nextAt = Date.parse('2026-12-27T17:23:00Z');
const on = digestState(S({ on: true, nextAt, lastSentAt: Date.parse('2026-12-20T17:41:00Z') }), { now: NOW });
check('state on: next one with date and countdown, last one', on.state === 'on' && on.on && on.canToggle && on.next === 'Next one 27 Dec, in 3 days' && on.last === 'Last one 20 Dec' && on.note === '', J(on));
check('state on without a last send yet', digestState(S({ on: true, nextAt }), { now: NOW }).last === '');
const un = digestState(S({ available: false }), { now: NOW });
check('state unavailable: service flag off, switch disabled, honest note', un.state === 'unavailable' && !un.canToggle && /Not switched on in the bot yet/.test(un.note));
const st = digestState(S({ member: false }), { now: NOW });
check('state start: no bot chat yet, switch disabled, /start step', st.state === 'start' && !st.canToggle && /send \/start/.test(st.note));
check('state from error codes', digestState(null, { error: 'digest_off' }).state === 'unavailable' && digestState(null, { error: 'not_member' }).state === 'start' && digestState(null, { error: 'network' }).state === 'error' && digestState(null, { error: 'network' }).note === errorText('network'));
check('state error for a reply that is not ours', digestState({ ok: false }).state === 'error' && digestState(null).state === 'error' && digestState('x').state === 'error' && !digestState(null).canToggle);
check('state ignores nextAt/lastSentAt while off and bad numbers', digestState(S({ on: false, nextAt, lastSentAt: nextAt })).next === '' && digestState(S({ on: true, nextAt: 'soon' }), { now: NOW }).next === '');

/* the optimistic switch */
const t1 = toggled(off);
check('toggled: off → on (optimistic), saving shown', t1.on === true && t1.state === 'on' && t1.next === 'Saving…' && t1.note === '');
const t2 = toggled(on);
check('toggled: on → off, the off note back', t2.on === false && t2.state === 'off' && t2.next === '' && t2.last === '' && /one message a week/.test(t2.note));
check('toggled: a disabled switch does not move', toggled(un) === un && toggled(st) === st && toggled(null) === null);

/* preview */
const pv = previewLines({ ok: true, label: '18–25 Dec 2026', quiet: false, lines: PREVIEW_LINES });
check('preview: every line kept, label, not quiet', pv && pv.lines.length === PREVIEW_LINES.length && pv.label === '18–25 Dec 2026' && !pv.quiet && pv.lines[0].icon === '🛡' && pv.lines[0].label === 'Wallet Watch');
const g = pv.lines.find((l) => l.k === 'guard');
check('preview: the bot\'s "Allowance Guard / new approval" line reads in the app\'s words (Allowances / new allowance)', g.label === 'Allowances' && /1 new allowance on/.test(g.text) && !/approval/.test(g.text));
check('preview: the plural reads "new allowances"', previewLines({ ok: true, lines: [{ k: 'guard', icon: '🔏', label: 'Allowance Guard', text: '2 new approvals on 2 wallets' }] }).lines[0].text === '2 new allowances on 2 wallets');
const evil = previewLines({ ok: true, label: 'x\u2028y', lines: [
  { k: 'watch', icon: '<img src=x onerror=alert(1)>', label: 'Wallet\nWatch', text: 'a'.repeat(500) },
  { k: 'evil', icon: '🔥', label: 'Nope', text: 'nope' },
  { k: 'burns', icon: '🔥', label: '', text: 'no label' },
  null, 'x',
  ...Array.from({ length: 12 }, () => ({ k: 'daily', icon: '🎯', label: 'Daily Break', text: 'ok' })),
] });
check('preview: markup icon replaced, control chars dropped, long text cut, unknown keys and empty labels out, at most 8', evil.lines[0].icon === '•' && evil.lines[0].label === 'Wallet Watch' && evil.lines[0].text.length === 220 && evil.lines[0].text.endsWith('…') && !evil.lines.some((l) => l.k === 'evil') && evil.lines.length <= 8 && evil.label === 'x y', J(evil.lines.slice(0, 2)));
check('preview: null for a reply that is not a preview', previewLines(null) === null && previewLines({ ok: true }) === null && previewLines({ ok: false, lines: [] }) === null);
check('preview: quiet flag', previewLines({ ok: true, label: 'w', quiet: true, lines: QUIET_LINES }).quiet === true);
check('clean: non-strings are empty', clean(5) === '' && clean(null) === '' && clean('  a  b ') === 'a b');

/* the stub the dev pages use behaves like the routes */
{
  const s = digestStub({ now: () => NOW });
  const a = await s.api('digest/settings');
  const b = await s.api('/app-api/digest/settings', { method: 'POST', body: { on: true } });
  const c = await s.api('digest/preview');
  check('stub: off → on, next Sunday 17:23 UTC, preview', a.on === false && b.on === true && b.nextAt === Date.parse('2026-12-27T17:23:00Z') && c.ok && c.lines.length === PREVIEW_LINES.length);
  let e1 = null; try { await s.api('digest/settings', { method: 'POST', body: { on: 'yes' } }); } catch (e) { e1 = e; }
  const un2 = digestStub({ available: false }); let e2 = null; try { await un2.api('digest/settings', { method: 'POST', body: { on: true } }); } catch (e) { e2 = e; }
  const nm = digestStub({ member: false }); let e3 = null; try { await nm.api('digest/preview'); } catch (e) { e3 = e; }
  check('stub: bad_on 400, digest_off 503, not_member 409 (the server\'s codes)', e1?.code === 'bad_on' && e1.status === 400 && e2?.code === 'digest_off' && e2.status === 503 && e3?.code === 'not_member' && e3.status === 409);
  check('nextSunday: Thursday → Sunday; Sunday after 17:00 → next Sunday', nextSunday(NOW) === Date.parse('2026-12-27T17:23:00Z') && nextSunday(Date.parse('2026-12-27T18:00:00Z')) === Date.parse('2027-01-03T17:23:00Z'));
}

/* the copy: English, no "partner", no "saved", no price or yield talk, data only through textContent */
{
  const files = ['index.js', 'model.js', 'digest-card.js', 'test/fixtures.js'].map((f) => [f, fs.readFileSync(path.join(here, '..', f), 'utf8')]);
  const strings = (src) => (src.replace(/\/\/[^\n]*/g, '').match(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) || []).join('\n');
  // (APY/APR in capitals only: "Apr" is April in the date formatter)
  const bad = /\b(partners?|saved|price[sd]?|yield|earn\w*|profit\w*|hold to earn|guarantee\w*)\b/i;
  const rates = /\b(APY|APR)\b/;
  check('copy: no partner, saved, price, yield or earn wording', files.every(([, s]) => !bad.test(strings(s)) && !rates.test(strings(s))), files.filter(([, s]) => bad.test(strings(s))).map(([f, s]) => `${f}: ${strings(s).match(bad)[0]}`).join(', '));
  check('copy: no innerHTML or insertAdjacentHTML in the screen and the card', files.every(([, s]) => !/innerHTML|insertAdjacentHTML|outerHTML/.test(s)));
  const css = fs.readFileSync(path.join(here, '..', 'settings.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  check('settings.css: every rule under .scr-settings', [...css.matchAll(/(^|\})\s*([^{}@]+)\{/g)].every((m) => m[2].split(',').every((x) => x.trim().startsWith('.scr-settings'))));
  const card = fs.readFileSync(path.join(here, '..', 'digest-card.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/@keyframes[^{]+\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g, '');
  check('digest-card.css: every rule is a .dgc class (shared by Settings and Crew)', [...card.matchAll(/(^|\})\s*([^{}@]+)\{/g)].every((m) => m[2].split(',').every((x) => x.trim().startsWith('.dgc'))));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
