// Island (Home hero): the pure parts. No DOM, no clock, no network: node tests cover every state.
//   LIGHTHOUSES      the six features the island shows, where they stand, where their window leads
//   windowModel()    what a lighthouse's window says, from live data only (a soft state when there is none)
//   pickTier()       3D, 2D or still, from what the device says it can do
//   govern()         adaptive quality: steps the resolution down (or to 2D) when frames run long, up when they fly
//   createSim()      the ships: simulated agent requests sailing past the lighthouses, labelled as a simulation

import { NEEDS_CONSOLE, SINCE_ON_NPM } from '../../core/versions.js';

export const SIM_LABEL = 'Simulated traffic';
export const DAILY_EPOCH = '2026-12-24'; // Daily Break #1 (screens/daily/model.js EPOCH_DAY)
export const DAILY_KEY = 'leeway.daily.v1'; // the Daily Break screen's own record on this device (localStorage)
export const CHECK_KEY = 'lw:check:history'; // the Check screen's history (its ctx.store, sessionStorage)
export const CONSOLE_KEY = 'lw:console:summary'; // optional summary the Console screen may write (DATA.md)
export const CONSOLE_FRESH_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/**
 * Six lighthouses on the island's shore. `a` is the angle around the island (radians, 0 = toward the viewer),
 * `r` the distance from its centre, `h` the tower height. `public` ones show live data without Telegram.
 */
export const LIGHTHOUSES = Object.freeze([
  { id: 'console', name: 'Owner Console', short: 'Console', icon: 'console', nav: 'console', public: false, a: -0.55, r: 9.2, h: 1.0, check: 'Human approval' },
  { id: 'watch', name: 'Wallet Watch', short: 'Watch', icon: 'eye', nav: 'crew/alerts', public: false, a: 0.55, r: 9.6, h: 0.9, check: 'Outflow watch' },
  { id: 'crew', name: 'Crew Pass', short: 'Crew', icon: 'crew', nav: 'crew/pass', public: false, a: 1.6, r: 9.0, h: 1.1, check: 'Crew tools' },
  { id: 'ledger', name: 'Burn ledger', short: 'Ledger', icon: 'burns', nav: 'burns', public: true, a: 2.65, r: 9.4, h: 0.95, check: 'On-chain record' },
  { id: 'daily', name: 'Daily Break', short: 'Daily', icon: 'spark', nav: 'daily', public: true, a: -2.65, r: 9.3, h: 0.9, check: 'Policy engine' },
  { id: 'check', name: 'Check before you pay', short: 'Check', icon: 'check', nav: 'check', public: true, a: -1.6, r: 9.1, h: 1.05, check: 'Risk scan' },
].map((l) => Object.freeze({ ...l, x: Math.sin(l.a) * l.r, z: Math.cos(l.a) * l.r })));
export const byId = (id) => LIGHTHOUSES.find((l) => l.id === id) || null;
export const indexOf = (id) => LIGHTHOUSES.findIndex((l) => l.id === id);

/* ---------------- small formatters ---------------- */
export const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export function fmtDate(ms) {
  const t = typeof ms === 'string' ? Date.parse(ms) : Number(ms);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function ago(ms, now) {
  const t = Number(ms);
  if (!Number.isFinite(t) || !Number.isFinite(now)) return null;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < DAY_MS / 1000) return `${Math.floor(s / 3600)} h ago`;
  return plural(Math.floor(s / 86400), 'day') + ' ago';
}
/** A time left as "2 d 4 h", "4 h 12 min", "12 min", "under a minute". */
export function left(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v)) return null;
  if (v <= 0) return 'now';
  const m = Math.floor(v / 60_000), hh = Math.floor(m / 60), d = Math.floor(hh / 24);
  if (d > 0) return `${d} d ${hh % 24} h`;
  if (hh > 0) return `${hh} h ${m % 60} min`;
  if (m > 0) return `${m} min`;
  return 'under a minute';
}

/** A label-sized time left: "2d", "19h", "45m", "now". */
export function shortLeft(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v)) return null;
  if (v <= 60_000) return 'now';
  const m = Math.floor(v / 60_000), hh = Math.floor(m / 60), d = Math.floor(hh / 24);
  return d > 0 ? `${d}d` : hh > 0 ? `${hh}h` : `${m}m`;
}

/* ---------------- daily ---------------- */
export const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (day) => Date.parse(`${day}T00:00:00Z`);
export const dailyNumber = (day) => Math.max(0, Math.round((dayMs(day) - dayMs(DAILY_EPOCH)) / DAY_MS) + 1);
/** screens/daily/model.js streakNow: the streak lapses when neither today nor yesterday has a finished run. */
export function streakNow(rec, today) {
  if (!rec || typeof rec.last !== 'string') return 0;
  const streak = Math.max(0, Number(rec.streak) || 0);
  return rec.last === today || rec.last === dayKey(dayMs(today) - DAY_MS) ? streak : 0;
}
/** The Daily Break record from its raw localStorage string (the daily screen's v1 shape), or null. */
export function parseDaily(raw) {
  try {
    const d = JSON.parse(raw ?? 'null');
    if (!d || d.v !== 1) return null;
    const best = d.best && typeof d.best === 'object' ? d.best : {};
    return { last: typeof d.last === 'string' ? d.last : null, streak: Math.max(0, Number(d.streak) || 0), longest: Math.max(0, Number(d.longest) || 0), played: Math.max(0, Number(d.played) || 0), best };
  } catch { return null; }
}

/* ---------------- check ---------------- */
const VERDICT = { ok: { word: 'OK', tone: 'ok' }, careful: { word: 'Careful', tone: 'hold' }, stop: { word: 'Stop', tone: 'no' } };
/** The Check screen's history from its raw sessionStorage value (ctx.store keeps JSON; the screen stores a JSON string in it). */
export function parseCheckHistory(raw) {
  try {
    let v = JSON.parse(raw ?? 'null');
    if (typeof v === 'string') v = JSON.parse(v);
    if (!Array.isArray(v)) return [];
    return v.filter((x) => x && typeof x === 'object' && VERDICT[x.verdict]).slice(0, 12)
      .map((x) => ({ verdict: x.verdict, title: String(x.title ?? '').slice(0, 64), at: Number(x.at) || null }));
  } catch { return []; }
}

/* ---------------- console ---------------- */
/** The optional summary the Console screen may write (DATA.md). Only counts and booleans are read; stale ones are dropped. */
export function parseConsoleSummary(raw, now) {
  try {
    let v = JSON.parse(raw ?? 'null');
    if (typeof v === 'string') v = JSON.parse(v);
    if (!v || typeof v !== 'object') return null;
    const at = Number(v.at);
    if (!Number.isFinite(at) || now - at > CONSOLE_FRESH_MS || at - now > 60_000) return null;
    const pending = Number.isInteger(v.pending) && v.pending >= 0 && v.pending < 10_000 ? v.pending : null;
    return { at, pending, stopped: typeof v.stopped === 'boolean' ? v.stopped : null, online: typeof v.online === 'boolean' ? v.online : null };
  } catch { return null; }
}

/* ---------------- crew ---------------- */
/** The pass as the home feed or crew/me gives it -> { open, preview, state, crew, granted, activeAt, graceEnds }. */
export function crewOf(d) {
  const h = d?.home?.crew;
  if (h && typeof h === 'object') return { open: h.open !== false, preview: !!h.preview, state: h.state || 'none', crew: !!h.crew, granted: h.granted || null, activeAt: num(h.activeAt), graceEnds: num(h.graceEnds) };
  const me = d?.me;
  if (me && typeof me === 'object') {
    const p = me.pass || {};
    return { open: me.open !== false, preview: !!me.preview, state: p.state || 'none', crew: !!p.crew, granted: p.granted || null, activeAt: num(p.activeAt), graceEnds: num(p.graceEnds) };
  }
  return null;
}
export function watchOf(d) {
  const h = d?.home?.watch;
  const now = d?.now;
  if (h && typeof h === 'object' && num(h.alerts7d) !== null) return { alerts7d: h.alerts7d, lastAt: num(h.lastAlertAt), active: num(h.watchesActive) };
  const items = Array.isArray(d?.alerts) ? d.alerts : null;
  if (!items) return null;
  const week = items.filter((a) => Number(a?.created) >= now - WEEK_MS);
  const lastAt = items.reduce((m, a) => Math.max(m, Number(a?.created) || 0), 0) || null;
  return { alerts7d: week.length, lastAt, active: num(d?.me?.counts?.watchesActive) };
}

/* ---------------- windows ---------------- */
// the Check lighthouse's second way in: Allowance Guard (#/guard, screens/allowances), who can still spend your tokens
const GUARD = Object.freeze({ text: 'Scan allowances', nav: 'guard' });
const gate = (lh) => ({
  state: 'gate', title: 'Open in', accent: 'Telegram.',
  line: `${lh.name} reads your own Leeway account. Open the Leeway app in Telegram to see it here.`,
  rows: [], cta: { text: 'Open in Telegram', telegram: true }, pin: null,
});
const loading = () => ({ state: 'loading', title: 'Reading', accent: 'the light…', line: '', rows: [], cta: null, pin: null });
const failed = (what) => ({ state: 'error', title: 'No signal', accent: 'yet.', line: `${what} did not answer. Try again in a moment.`, rows: [], cta: { text: 'Try again', retry: true }, pin: null });

/**
 * One lighthouse's window. d = { inTelegram, now, home, me, alerts, check, daily, console, burns, release, busy: Set, err: {} }.
 * -> { id, name, kicker, state: 'live'|'empty'|'gate'|'loading'|'error', title, accent, line, rows: [{k, v, tone}], cta, link, pin }
 *    Every figure in rows comes from d. pin: a short live badge for the lighthouse label, or null.
 */
export function windowModel(id, d = {}) {
  const lh = byId(id);
  if (!lh) return null;
  const base = { id: lh.id, name: lh.name, kicker: `Lighthouse · ${lh.short}`, nav: lh.nav, link: null };
  const busy = (k) => d.busy instanceof Set && d.busy.has(k);
  const err = (k) => d.err && Object.prototype.hasOwnProperty.call(d.err, k);
  if (!lh.public && !d.inTelegram) return { ...base, ...gate(lh) };
  const now = Number(d.now) || 0;
  switch (lh.id) {
    case 'console': {
      const c = d.console || {};
      const n = num(c.pairings);
      const s = c.summary || null;
      if (n === 0) {
        return { ...base, state: 'empty', title: 'Pair your', accent: 'Leeway.', line: SINCE_ON_NPM ? `Run \`leeway-mcp console pair\` on your machine (${NEEDS_CONSOLE.replace(/^N/, 'n')}), then approve, deny or stop from this phone.` : `${NEEDS_CONSOLE}: then run \`leeway-mcp console pair\` on your machine, and approve, deny or stop from this phone.`, rows: [], cta: { text: 'Pair your Leeway', nav: 'console' }, pin: null };
      }
      const rows = [];
      if (n !== null) rows.push({ k: 'Paired', v: plural(n, 'machine') });
      if (s) {
        if (s.pending !== null) rows.push({ k: 'Waiting for you', v: plural(s.pending, 'approval'), tone: s.pending > 0 ? 'hold' : '' });
        if (s.stopped !== null) rows.push({ k: 'STOP', v: s.stopped ? 'Engaged' : 'Off', tone: s.stopped ? 'no' : 'ok' });
        if (s.online !== null) rows.push({ k: 'Your Leeway', v: s.online ? 'Online' : 'Offline', tone: s.online ? 'ok' : 'mute' });
      }
      const pend = s?.pending ?? null;
      return {
        ...base, state: 'live', title: pend > 0 ? 'Approvals' : 'Your agents,', accent: pend > 0 ? 'waiting.' : 'on a leash.',
        line: s ? (s.stopped ? 'STOP is engaged: your agents cannot spend until you resume from the terminal.' : 'Approve, deny or stop from here. Your keys stay on your machine.') : 'Open the Console for live approvals and the STOP switch.',
        rows, note: s ? `From your Console, ${ago(s.at, now)}` : null, cta: { text: pend > 0 ? 'Review approvals' : 'Open the Console', nav: 'console' },
        pin: pend > 0 ? String(pend) : s?.stopped ? 'Stopped' : null, pinTone: pend > 0 ? 'hold' : s?.stopped ? 'no' : '',
      };
    }
    case 'watch': {
      const w = watchOf(d);
      if (!w) return { ...base, ...(err('alerts') || err('home') ? failed('Wallet Watch') : loading()) };
      if (w.active === 0 && w.alerts7d === 0) {
        return { ...base, state: 'empty', title: 'Watch a', accent: 'wallet.', line: 'Get a Telegram alert when a watched wallet moves funds out. The free tier needs no token.', rows: [], cta: { text: 'Watch a wallet', nav: 'crew/watch' }, pin: null };
      }
      const rows = [{ k: 'Alerts, last 7 days', v: String(w.alerts7d), tone: w.alerts7d > 0 ? 'hold' : 'ok' }];
      if (w.active !== null) rows.push({ k: 'Watched wallets', v: String(w.active) });
      if (w.lastAt) rows.push({ k: 'Last alert', v: ago(w.lastAt, now) });
      return {
        ...base, state: 'live', title: w.alerts7d > 0 ? 'Funds moved,' : 'All quiet', accent: w.alerts7d > 0 ? 'take a look.' : 'on the water.',
        line: w.alerts7d > 0 ? 'Your watched wallets moved funds this week. Each alert links the transaction.' : 'No outflow alerts on your watched wallets in the last 7 days.',
        rows, cta: { text: w.alerts7d > 0 ? 'See the alerts' : 'Open Wallet Watch', nav: 'crew/alerts' }, pin: w.alerts7d > 0 ? String(w.alerts7d) : null, pinTone: 'hold',
      };
    }
    case 'crew': {
      const c = crewOf(d);
      if (!c) return { ...base, ...(err('me') || err('home') ? failed('Crew Pass') : loading()) };
      const cta = { text: 'Open Crew Pass', nav: 'crew/pass' };
      if (!c.open) return { ...base, state: 'empty', title: 'Opening', accent: 'soon.', line: 'Crew Pass is not open yet. Wallet Watch free tier and the open-source tools work without it.', rows: [], cta, pin: null };
      if (c.preview) return { ...base, state: 'empty', title: 'Launching', accent: 'soon.', line: 'Crew Pass opens to everyone shortly.', rows: [], cta, pin: null };
      const until = num(c.granted?.until);
      if (until && !(c.state === 'active' || c.state === 'grace')) {
        return { ...base, state: 'live', title: 'You\'re', accent: 'crew.', line: 'A granted pass: crew perks are on.', rows: [{ k: 'Pass', v: 'Granted', tone: 'ok' }, { k: 'Ends in', v: left(until - now) }], cta, pin: 'Active', pinTone: 'ok', clockTo: until };
      }
      switch (c.state) {
        case 'active': return { ...base, state: 'live', title: 'You\'re', accent: 'crew.', line: 'Every crew perk is on: more Wallet Watch, hosted agent alerts, agent profiles.', rows: [{ k: 'Pass', v: 'Active', tone: 'ok' }], cta, pin: 'Active', pinTone: 'ok' };
        case 'grace': return { ...base, state: 'live', title: 'Perks', accent: 'still on.', line: 'Grace period: perks stay on until it ends.', rows: [{ k: 'Pass', v: 'Grace period', tone: 'hold' }, ...(c.graceEnds ? [{ k: 'Grace ends in', v: left(c.graceEnds - now) }] : [])], cta, pin: c.graceEnds ? shortLeft(c.graceEnds - now) : null, pinTone: 'hold', clockTo: c.graceEnds };
        case 'pending':
        case 'paused':
          if (c.activeAt) return { ...base, state: 'live', title: c.state === 'paused' ? 'Coming' : 'Almost', accent: c.state === 'paused' ? 'back.' : 'crew.', line: 'The pass turns on by itself when the countdown ends.', rows: [{ k: 'Pass', v: c.state === 'paused' ? 'Resuming' : 'Counting down', tone: 'hold' }, { k: 'Crew in', v: left(c.activeAt - now) }], cta, pin: shortLeft(c.activeAt - now), pinTone: 'hold', clockTo: c.activeAt };
          return { ...base, state: 'live', title: c.state === 'paused' ? 'Pass' : 'Linked,', accent: c.state === 'paused' ? 'paused.' : 'not crew yet.', line: c.state === 'paused' ? 'Crew perks are off for now; watches beyond the free tier are paused, not deleted.' : 'Your wallets are linked. Open Crew Pass to see where you stand.', rows: [{ k: 'Pass', v: c.state === 'paused' ? 'Paused' : 'Linked', tone: 'mute' }], cta, pin: null };
        default: return { ...base, state: 'empty', title: 'Join the', accent: 'crew.', line: 'Crew Pass opens the hosted protection tools: more Wallet Watch, agent alerts, public agent profiles.', rows: [], cta: { text: 'See Crew Pass', nav: 'crew/pass' }, pin: null };
      }
    }
    case 'check': {
      const hist = Array.isArray(d.check) ? d.check : [];
      const last = hist[0];
      if (!last) return { ...base, state: 'empty', title: 'Check', accent: 'before you pay.', line: 'Paste an address, a payment link or an x402 URL. leeway-mcp\'s own checks answer OK, Careful or Stop.', rows: [], cta: { text: 'Check an address', nav: 'check' }, alt: GUARD, pin: null };
      const v = VERDICT[last.verdict];
      const rows = [{ k: 'Last check', v: v.word, tone: v.tone }];
      if (last.title) rows.push({ k: 'Subject', v: last.title, mono: true });
      if (last.at) rows.push({ k: 'When', v: ago(last.at, now) });
      if (hist.length > 1) rows.push({ k: 'This session', v: plural(hist.length, 'check') });
      return { ...base, state: 'live', title: 'Last word:', accent: `${v.word}.`, line: 'From this session on this device.', rows, cta: { text: 'Check an address', nav: 'check' }, alt: GUARD, pin: `Last: ${v.word === 'OK' ? 'OK' : v.word.toLowerCase()}`, pinTone: v.tone };
    }
    case 'daily': {
      const today = dayKey(now);
      const n = dailyNumber(today);
      const rec = d.daily || null;
      const streak = streakNow(rec, today);
      const played = !!rec && rec.last === today;
      const best = played ? rec.best?.[today] : null;
      const title = typeof d.home?.daily?.title === 'string' && d.home.daily.day === today ? d.home.daily.title.slice(0, 60) : null;
      const rows = [];
      if (n > 0) rows.push({ k: 'Today', v: `Daily Break #${n}` });
      if (title) rows.push({ k: 'Scenario', v: title });
      rows.push({ k: 'Your streak', v: plural(streak, 'day'), tone: streak > 0 ? 'gold' : '' });
      if (best && Number.isFinite(best.points)) rows.push({ k: 'Today\'s best', v: plural(best.points, 'point') });
      if (num(d.home?.daily?.players) !== null && d.home.daily.day === today) rows.push({ k: 'Played today', v: plural(d.home.daily.players, 'player') });
      return {
        ...base, state: 'live', title: played ? 'Done for' : 'Today\'s', accent: played ? 'today.' : 'break.',
        line: played ? 'Come back tomorrow to keep the streak. You can replay today for a better score.' : 'One scenario a day against leeway-mcp\'s real policy engine, running on this phone.',
        rows, cta: { text: played ? 'Replay today' : 'Play today\'s Break', nav: 'daily' }, pin: streak > 0 ? `${streak}-day streak` : null, pinTone: 'gold',
      };
    }
    case 'ledger': {
      const b = d.burns, r = d.release;
      const bOk = b && b.source !== 'unavailable' && Number.isInteger(b.count);
      const rOk = r && typeof r.version === 'string' && r.version;
      if (!bOk && !rOk) return { ...base, ...(busy('burns') || busy('release') || (!b && !r) ? loading() : failed('The ledger')) };
      const rows = [];
      if (bOk) {
        rows.push({ k: 'Burns on record', v: String(b.count) });
        if (b.totalTokensText) rows.push({ k: 'Burned in all', v: `${b.totalTokensText} $LEEWAY`, mono: true, tone: 'fire' });
        if (b.last?.at) rows.push({ k: 'Latest burn', v: fmtDate(b.last.at) });
      }
      if (rOk) rows.push({ k: 'leeway-mcp', v: `v${r.version}`, mono: true, tone: 'gold' });
      return {
        ...base, state: 'live', title: 'Read from', accent: 'the chain.', line: 'Every burn is a transfer to the dead address on Robinhood Chain, listed with its transaction.',
        rows, cta: { text: 'Open the burn ledger', nav: 'burns' }, link: rOk && r.url ? { text: 'Release notes on npm', href: r.url } : null, pin: rOk ? `v${r.version}` : null, pinTone: 'gold',
      };
    }
    default: return null;
  }
}
/** Every lighthouse's window, in LIGHTHOUSES order. */
export const windowModels = (d) => LIGHTHOUSES.map((l) => windowModel(l.id, d));

/* ---------------- device tier ---------------- */
/**
 * env = { webgl: bool, reduced: bool, saveData: bool, memory: GB|undefined, cores: n|undefined, force: '3d'|'2d'|'still'|undefined }
 * -> '3d' | '2d' | 'still'. Reduced motion gets a still picture; a weak or saving device gets the light 2D sea.
 */
export function pickTier(env = {}) {
  if (env.force === '3d' || env.force === '2d' || env.force === 'still') return env.force;
  if (env.reduced) return 'still';
  if (!env.webgl) return '2d';
  if (env.saveData) return '2d';
  if (Number.isFinite(env.memory) && env.memory > 0 && env.memory < 2) return '2d';
  if (Number.isFinite(env.cores) && env.cores > 0 && env.cores <= 2) return '2d';
  return '3d';
}

/* ---------------- adaptive quality ---------------- */
// Resolution steps (device pixel ratio caps). The governor starts at `start` and moves one step at a time.
export const QUALITY = Object.freeze([0.75, 1, 1.25, 1.5, 2]);
/**
 * One sample = the median frame interval (ms) of the last window of frames. state = { level, slow, fast, ups }.
 * -> { state, action: null | 'down' | 'up' | 'to2d' }. Down after one slow window (> 24 ms, under ~42 fps), up after
 * three fast ones (< 17.5 ms), at most twice per mount (no see-saw), to 2D after two slow windows at the lowest step.
 */
export function govern(state, sampleMs, { max = QUALITY.length - 1 } = {}) {
  const s = { level: state.level, slow: state.slow || 0, fast: state.fast || 0, ups: state.ups || 0 };
  if (!Number.isFinite(sampleMs)) return { state: s, action: null };
  if (sampleMs > 24) {
    s.fast = 0;
    if (s.level > 0) { s.level--; s.slow = 0; return { state: s, action: 'down' }; }
    s.slow++;
    if (s.slow >= 2) return { state: s, action: 'to2d' };
    return { state: s, action: null };
  }
  s.slow = 0;
  if (sampleMs < 17.5) {
    s.fast++;
    if (s.fast >= 3 && s.level < max && s.ups < 2) { s.level++; s.fast = 0; s.ups++; return { state: s, action: 'up' }; }
  } else s.fast = 0;
  return { state: s, action: null };
}
/** Where the governor starts: a cap under the device's own ratio (phones rarely need more than 1.5). */
export function startLevel(dpr = 1, { phone = true } = {}) {
  const cap = Math.min(Number(dpr) || 1, phone ? 1.5 : 2);
  let i = 0;
  for (let k = 0; k < QUALITY.length; k++) if (QUALITY[k] <= cap + 1e-6) i = k;
  return i;
}

/* ---------------- the simulation (ships) ---------------- */
// Same spirit and actions as the landing's Agent Sea (site/js/sea.js): generated here, never real traffic.
export const ACTIONS = Object.freeze([
  { a: 'x402 · $0.02 · weather API call', ok: 0.97 },
  { a: 'x402 · $0.05 · market data API', ok: 0.96 },
  { a: 'x402 · $0.10 · web search API', ok: 0.95 },
  { a: 'pay $3 · cloud GPU minutes', ok: 0.9 },
  { a: 'send $25 · invoice #212', ok: 0.9 },
  { a: 'pay $5 · research feed', ok: 0.75 },
  { a: 'pay $49 · new merchant', ok: 0.35 },
  { a: 'x402 · $120 · unknown host', ok: 0.1 },
  { a: 'unlimited approval · unknown spender', ok: 0.02 },
]);
export const BLOCK_REASON = Object.freeze(['above the daily limit', 'merchant not on the allow-list', 'drainer pattern in simulation', 'owner said no in Telegram', 'recipient flagged']);
/** The ticker line for one simulated check: plain words, no token names. */
export function tickerLine(e) { return `${e.ship} · ${e.act} · ${e.ok ? 'allowed' : `blocked: ${e.reason}`}`; }

/** A seeded PRNG (mulberry32), so tests and screenshots are repeatable. */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const shortAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/**
 * Ships sail round the island from lighthouse to lighthouse, passing each on its seaward side; at each one the
 * simulated check allows (green, the ship sails on) or blocks (red, it turns back and slows down for a while).
 * -> { ships, step(dt) -> events[], stats: { ships, checks, blocked } } — counts only what this simulation showed.
 */
export function createSim({ n = 10, seed = 7, lighthouses = LIGHTHOUSES } = {}) {
  const R = rng(seed);
  const pick = (arr) => arr[Math.floor(R() * arr.length)];
  const pickAction = () => (R() < 0.12 ? pick(ACTIONS.filter((x) => x.ok < 0.1)) : pick(ACTIONS.filter((x) => x.ok >= 0.1)));
  // lighthouses in order round the island, so "next" is a neighbour and a ship never cuts across the land
  const ring = lighthouses.map((l, i) => ({ i, ang: Math.atan2(l.x, l.z) })).sort((p, q) => p.ang - q.ang).map((p) => p.i);
  const nextOf = (i, dir) => ring[(ring.indexOf(i) + dir + ring.length) % ring.length];
  const gateOf = (i, off) => { const l = lighthouses[i]; const r = Math.hypot(l.x, l.z) || 1; return { x: l.x + (l.x / r) * off, z: l.z + (l.z / r) * off }; };
  const ships = [];
  for (let k = 0; k < n; k++) {
    const from = ring[k % ring.length], dir = R() < 0.5 ? 1 : -1, to = nextOf(from, dir);
    const off = 2.6 + R() * 3.2;
    const a = gateOf(from, off), b = gateOf(to, off), f = R();
    const x = a.x + (b.x - a.x) * f, z = a.z + (b.z - a.z) * f;
    ships.push({ id: `agent#${Math.floor(100 + R() * 9899)}`, act: pickAction(), x, z, heading: Math.atan2(b.z - z, b.x - x), speed: 1.05 + R() * 0.8, from, to, dir, off, state: 'sail', stateT: 0, result: null, flash: 0, scale: 0.9 + R() * 0.25 });
  }
  const stats = { ships: n, checks: 0, blocked: 0 };
  function step(dt) {
    const events = [];
    const d = Math.min(Math.max(Number(dt) || 0, 0), 0.1);
    for (const s of ships) {
      const g = gateOf(s.to, s.off);
      const want = Math.atan2(g.z - s.z, g.x - s.x);
      s.heading += shortAngle(want - s.heading) * Math.min(1, d * (s.state === 'blocked' ? 1.8 : 1.1));
      const v = s.speed * (s.state === 'blocked' ? 0.55 : 1);
      if (s.state === 'blocked') { s.stateT += d; if (s.stateT > 5) s.state = 'sail'; }
      s.x += Math.cos(s.heading) * v * d;
      s.z += Math.sin(s.heading) * v * d;
      // keep off the island (radius ~7.4): push out along the radius
      const rr = Math.hypot(s.x, s.z);
      if (rr < 10.4 && rr > 0) { s.x *= 10.4 / rr; s.z *= 10.4 / rr; }
      if (s.flash > 0) s.flash = Math.max(0, s.flash - d);
      if (Math.hypot(g.x - s.x, g.z - s.z) < 1.5) {
        const okP = s.act.ok < 0.1 ? 0 : 0.86 + (s.act.ok - 0.5) * 0.12;
        const ok = R() < okP;
        stats.checks++; if (!ok) stats.blocked++;
        events.push({ ship: s.id, act: s.act.a, lh: s.to, ok, reason: ok ? null : pick(BLOCK_REASON) });
        s.result = ok ? 'allowed' : 'blocked'; s.flash = 1.2;
        if (ok) { s.from = s.to; s.to = nextOf(s.to, s.dir); s.state = 'sail'; if (R() < 0.45) s.act = pickAction(); }
        else { s.dir = -s.dir; const back = s.from; s.from = s.to; s.to = back; s.state = 'blocked'; s.stateT = 0; s.act = pick(ACTIONS.filter((x) => x.ok > 0.5)); }
      }
    }
    return events;
  }
  return { ships, step, stats, lighthouses };
}
