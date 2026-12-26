// Dev page for the home screen on a stub ctx (no shell, no network): ?s=full|stop|grace|new|down|out  &r=a/<ref>|d/<day>|m/<host>
// &demo=on: /app-api/demo/health says the live demo agent is on (default off, as on a server without CREW_DEMO_AGENT_*)
// Sample data only, tagged "Dev preview · sample data" on the page.
import { mount } from '../index.js';

const q = new URLSearchParams(location.search);
const s = q.get('s') || 'full';
const H = 3600_000, now = Date.now();
const REF = '3f9a0c11d2e4b5a6';
const day = new Date(now).toISOString().slice(0, 10);
const crew = { state: 'ok', pass: 'pending', preview: false, open: true, launched: true, granted: false, countdownMs: 26 * H, activeAt: null, graceEnds: null, backAt: null, progress: { current: 140, windowMin: 100 }, wallets: 2, watches: 3, watchesActive: 3, agentAlerts: { on: true, connected: true } };
const alerts = { state: 'ok', keepDays: 7, count: 2, latest: [
  { ref: REF, kind: 'approval', chainName: 'Base', wallet: '0x7A3f…91cE', summary: 'sample approval', created: now - 40 * 60_000, tx: null },
  { ref: '0b1c2d3e4f5a6b7c', kind: 'large_outflow', chainName: 'Base', wallet: '0x7A3f…91cE', summary: 'sample outflow', created: now - 30 * H, tx: null }] };
const home = { ok: true, v: 1, now, crew, alerts, console: { state: 'ok', paired: 1, online: true, lastStateAt: now - 120_000, stopQueued: s === 'stop' },
  daily: { state: 'ok', day, number: 2, scenario: { id: 'sample', title: 'Sample scenario' }, endsAt: Date.parse(`${day}T00:00:00Z`) + 24 * H, you: null } };
if (s === 'grace') Object.assign(crew, { pass: 'grace', countdownMs: null, graceEnds: now + 9 * H });
if (s === 'new') { Object.assign(crew, { pass: 'none', countdownMs: null, wallets: 0, watches: 0, watchesActive: 0 }); home.alerts = { state: 'empty', keepDays: 7, count: 0, latest: [] }; home.console = { state: 'empty', paired: 0 }; }
const api = async (p) => {
  await new Promise((r) => setTimeout(r, 250));
  if (s === 'down') throw Object.assign(new Error('Something went wrong.'), { code: 'internal', status: 500 });
  if (p === 'home') return structuredClone(home);
  if (p === `home/alert/${REF}`) return { ok: true, alert: { ...alerts.latest[0], watchId: 1 } };
  if (p.startsWith('home/alert/')) throw Object.assign(new Error('gone'), { code: 'not_found', status: 404 });
  if (p === 'demo/health') return { ok: true, on: q.get('demo') === 'on' };
  if (p === 'check') return { ok: true, verdict: 'careful', reasons: [{ level: 'careful', title: 'Sample reason', detail: 'Sample detail.' }] };
  throw new Error(p);
};
const r = (q.get('r') || '').split('/').filter(Boolean);
const ctx = {
  api, route: { id: 'home', sub: r }, nav: (path) => { location.search = `?s=${s}${q.get('demo') ? `&demo=${q.get('demo')}` : ''}&r=${String(path).replace(/^#\/home\/?/, '')}`; return true; },
  tg: { inTelegram: s !== 'out', user: s !== 'out' ? { firstName: 'Ada' } : null, haptic() {}, backButton() {}, openLink: (u) => console.log('open', u) },
  store: { get: (k, d) => d, set() {} }, ui: { badge() {} },
};
mount(document.getElementById('root'), ctx);
