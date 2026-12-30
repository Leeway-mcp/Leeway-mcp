// Home feed: the screen's pure parts (no DOM), tested in node (test/model.test.mjs). Every figure comes from the feed
// (feed.js), which reads it from the crew service, leeway.icu's own files or this device. Nothing is made up here:
// a section without data turns into a card that says so.

import { CONSOLE_SINCE, NEEDS_CONSOLE, meets } from '../../core/versions.js';

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

export function ago(t, now) {
  if (!Number.isFinite(t)) return '';
  const d = Math.max(0, now - t);
  if (d < MIN) return 'just now';
  if (d < HOUR) return `${Math.floor(d / MIN)} min ago`;
  if (d < DAY) return `${Math.floor(d / HOUR)} h ago`;
  const n = Math.floor(d / DAY);
  return n === 1 ? 'yesterday' : `${n} days ago`;
}
/** h:mm:ss under a day, else "N d h h". */
export function left(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00:00';
  const s = Math.floor(ms / 1000);
  if (s >= 86_400) return `${Math.floor(s / 86_400)} d ${Math.floor((s % 86_400) / 3600)} h`;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
}
export const greeting = (hour) => (hour < 5 ? 'Good night' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening');
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const KIND = {
  approval: 'New approval', approval_all: 'Approval for all', permit2: 'Permit2 approval', large_outflow: 'Large outflow', native_outflow: 'Large outflow',
  blocklist: 'Flagged spender', flagged_counterparty: 'Flagged counterparty', new_counterparty: 'New counterparty', incoming: 'Incoming transfer',
};
export const kindLabel = (k) => (Object.prototype.hasOwnProperty.call(KIND, k) ? KIND[k] : String(k || 'Alert').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));
const KIND_TONE = { blocklist: 'no', flagged_counterparty: 'no', approval: 'hold', approval_all: 'hold', permit2: 'hold', large_outflow: 'hold', native_outflow: 'hold' };
export const kindTone = (k) => (Object.prototype.hasOwnProperty.call(KIND_TONE, k) ? KIND_TONE[k] : 'mute');

/** The pass in one word and a tone (the crew screen's states). */
export function passWord(c) {
  if (c.preview) return { word: 'Coming soon', tone: 'mute' };
  if (c.granted) return { word: 'Granted', tone: 'ok' };
  return ({ active: { word: 'Active', tone: 'ok' }, pending: { word: 'Counting down', tone: 'gold' }, grace: { word: 'Grace', tone: 'hold' }, paused: { word: 'Paused', tone: 'no' }, none: { word: 'Not linked', tone: 'mute' } })[c.pass] || { word: 'Unknown', tone: 'mute' };
}
/** When the pass changes next (ms, absolute) and what that moment is, or null. */
export function passDeadline(c, at) {
  if (c.pass === 'pending' && Number.isFinite(c.countdownMs)) return { until: at + c.countdownMs, label: 'until active' };
  if (c.pass === 'grace' && Number.isFinite(c.graceEnds)) return { until: c.graceEnds, label: 'grace left' };
  if (c.pass === 'paused' && Number.isFinite(c.backAt)) return { until: c.backAt, label: 'until it can resume' };
  return null;
}
export const VERDICT = Object.freeze({ ok: { word: 'OK', tone: 'ok' }, careful: { word: 'Careful', tone: 'hold' }, stop: { word: 'Stop', tone: 'no' } });

const off = (id, icon, kicker, title, body, cta = null) => ({ id, icon, kicker, title, value: null, sub: body, tone: 'mute', rows: [], cta, muted: true });
const signedOut = (id, icon, kicker, title) => off(id, icon, kicker, title, 'Open the app from @LeewayProBot in Telegram to see yours.', { text: 'Open in Telegram', href: 'https://t.me/LeewayProBot/app' });
const failed = (id, icon, kicker, title) => ({ ...off(id, icon, kicker, title, 'Could not load this just now.', { text: 'Try again', action: 'refresh' }), tone: 'no' });

export function consoleCard(s, now) {
  const k = 'Owner Console', t = 'Approvals and STOP';
  if (s.state === 'signed-out') return signedOut('console', 'console', k, t);
  if (s.state === 'off') return off('console', 'console', k, t, 'The console relay is not switched on yet.', { text: 'Open the offline preview', route: '#/console/demo' });
  if (s.state !== 'ok' && s.state !== 'empty') return failed('console', 'console', k, t);
  if (!s.paired) return { id: 'console', icon: 'console', kicker: k, title: 'Pair your Leeway', value: null, sub: `Approve or refuse your agents\u2019 spends from this phone, and stop every spend with one hold. ${NEEDS_CONSOLE}.`, tone: 'gold', rows: [], cta: { text: 'Pair a Leeway', route: '#/console' } };
  const badge = s.stopQueued ? { text: 'STOP sent', tone: 'no' } : s.online ? { text: 'Online', tone: 'ok' } : { text: 'Offline', tone: 'mute' };
  const value = Number.isInteger(s.pending) ? String(s.pending) : null;
  return {
    id: 'console', icon: 'console', kicker: k, title: value === null ? 'Your Leeway' : (s.pending === 1 ? 'approval waiting' : 'approvals waiting'), value, badge,
    sub: s.stopQueued ? 'STOP is on its way: your Leeway picks it up on its next poll.' : (s.pending > 0 && s.pendingWhere ? `${s.pendingWhere} \u00b7 ` : '') + (s.lastStateAt ? `Last update ${ago(s.lastStateAt, now)} \u00b7 ${plural(s.paired, 'pairing')}` : `${plural(s.paired, 'pairing')} \u00b7 no update from your Leeway yet`),
    tone: s.stopQueued || s.pending > 0 ? 'hold' : 'gold', rows: [], cta: { text: 'Open the console', route: '#/console' },
  };
}

export function alertsCard(s, now) {
  const k = 'Wallet Watch', t = 'Alerts, last 7 days';
  if (s.state === 'signed-out') return signedOut('alerts', 'bell', k, t);
  if (s.state === 'off') return off('alerts', 'bell', k, t, 'Wallet Watch is off on the service.');
  if (s.state !== 'ok' && s.state !== 'empty') return failed('alerts', 'bell', k, t);
  if (!s.count) {
    return { id: 'alerts', icon: 'bell', kicker: k, title: s.watches ? 'All quiet' : 'Watch a wallet', value: '0', unit: 'alerts', sub: s.watches ? `${plural(s.watchesActive, 'watch', 'watches')} running. Alerts are kept 7 days.` : 'Get a Telegram alert when a watched wallet approves a spender or sends a large amount.', tone: s.watches ? 'ok' : 'gold', rows: [], cta: { text: s.watches ? 'Your watches' : 'Add a watch', route: '#/crew/watch' } };
  }
  return {
    id: 'alerts', icon: 'bell', kicker: k, title: t, value: String(s.count), unit: s.count === 1 ? 'alert' : 'alerts',
    sub: `${plural(s.watchesActive, 'watch', 'watches')} running`, tone: s.latest.some((a) => now - a.created < DAY) ? 'hold' : 'gold',
    rows: s.latest.map((a) => ({ title: kindLabel(a.kind), sub: `${a.wallet} \u00b7 ${a.chainName}`, value: ago(a.created, now), tone: kindTone(a.kind), route: a.link.route })),
    cta: { text: 'All alerts', route: '#/crew/alerts' },
  };
}

export function crewCard(s, at) {
  const k = 'Crew Pass', t = 'Hosted protection tools';
  if (s.state === 'signed-out') return signedOut('crew', 'shield', k, t);
  if (s.state !== 'ok') return s.state === 'off' ? off('crew', 'shield', k, t, 'Crew Pass is not available on this service.') : failed('crew', 'shield', k, t);
  const w = passWord(s);
  const dl = passDeadline(s, at);
  const pct = Number.isFinite(s.progress?.windowMin) ? s.progress.windowMin : null;
  const sub = s.preview ? 'Crew Pass is launching soon.' : s.pass === 'none' ? 'Link a wallet to start. Leeway MCP and Guard never need the token.' : (s.wallets ? `${plural(s.wallets, 'linked wallet')}` : '');
  return {
    id: 'crew', icon: 'shield', kicker: k, title: w.word, value: null, badge: { text: w.word, tone: w.tone }, tone: s.pass === 'grace' || s.pass === 'paused' ? 'hold' : 'gold',
    sub, countdown: dl, meter: pct === null || s.pass === 'none' || s.preview ? null : { pct, label: 'of the threshold, lowest in the window' }, rows: [],
    cta: { text: s.pass === 'none' && !s.preview ? 'Link a wallet' : 'Your pass', route: '#/crew/pass' },
  };
}

export function checkCard(s, now) {
  if (s.state !== 'ok' || !s.last) return { id: 'check', icon: 'search', kicker: 'Check before you pay', title: 'Paste before you pay', value: null, sub: 'An address, a payment link or a paid URL: Leeway\u2019s own checks say OK, Careful or Stop.', tone: 'gold', rows: [], cta: { text: 'Check something', route: '#/check' } };
  const v = VERDICT[s.last.verdict];
  return { id: 'check', icon: 'search', kicker: 'Last check', title: s.last.title || 'Your last check', value: null, badge: { text: v.word, tone: v.tone }, sub: `${ago(s.last.at, now)} \u00b7 ${plural(s.count, 'check')} on this device`, tone: v.tone === 'no' ? 'no' : 'gold', rows: [], cta: { text: 'See it', route: s.link.route } };
}

/**
 * Setup or Health (screens/setup, screens/health). Once the Owner Console has reported (f.health) the card is the health
 * score from those facts; before that, while no Leeway is paired, it is the way in to the setup wizard; else nothing.
 */
export function setupCard(f) {
  const hs = f?.health;
  if (hs?.state === 'ok') {
    const facts = [hs.machine, hs.stopped ? 'payments stopped' : null, hs.ledgerOk === false ? 'ledger needs a look' : null].filter(Boolean).join(' \u00b7 ');
    return {
      id: 'health', icon: 'shield', kicker: 'Health', title: hs.score === null ? 'Health score' : 'health score', value: hs.score === null ? null : String(hs.score), unit: hs.score === null ? '' : 'of 100',
      sub: `${hs.grade || 'From your Owner Console'}${facts ? ` \u00b7 ${facts}` : ''}. Paste doctor's output to score the rest.`,
      tone: hs.stopped || hs.ledgerOk === false ? 'hold' : 'gold', rows: [], cta: { text: 'Open the health card', route: '#/health' },
    };
  }
  const c = f?.console;
  const unpaired = !c || c.state === 'signed-out' || c.state === 'off' || ((c.state === 'ok' || c.state === 'empty') && !c.paired);
  if (!unpaired) return null;
  return { id: 'setup', icon: 'bolt', kicker: 'Setup', title: 'Connect your agent', value: null, sub: 'Pick your client, the chains and the limits: one command protects it. Then check that it worked.', tone: 'gold', rows: [], cta: { text: 'Start setup', route: '#/setup' } };
}

/**
 * Allowances (screens/allowances, the Check tab's Allowances segment; #/guard): a way in, no figures (a scan is the
 * user's own, on demand). "Approvals" is the Console's queue of held payments only.
 */
export function allowancesCard(f) {
  return {
    id: 'allowances', icon: 'shield', kicker: 'Allowances', title: 'Who can spend your tokens', value: null,
    sub: 'Token allowances your wallet gave, on 11 chains. Read-only: Leeway never signs; a revoke is sent by your own wallet.',
    tone: 'gold', muted: !f?.signedIn, rows: [], cta: f?.signedIn ? { text: 'Scan allowances', route: '#/guard' } : { text: 'Open in Telegram', href: 'https://t.me/LeewayProBot/app' },
  };
}

export function dailyCard(s, now) {
  const title = s.scenario?.title || `Daily Break #${s.number}`;
  const played = s.playedToday;
  return {
    id: 'daily', icon: 'bolt', kicker: `Daily Break #${s.number}`, title, value: s.streak ? String(s.streak) : null, unit: s.streak ? (s.streak === 1 ? 'day streak' : 'days streak') : '',
    sub: played ? (s.best ? `Today: $${fmtUsd(s.best.outUsd)} out, ${s.best.points} points${s.you ? ` \u00b7 #${s.you.rank} of ${s.you.players}` : ''}` : 'Played today.') : 'One attack on the real policy engine. New every day at 00:00 UTC.',
    countdown: { until: s.endsAt, label: 'until the next one' }, tone: played ? 'ok' : 'gold', rows: [],
    cta: { text: played ? 'Play again' : 'Play today\u2019s', route: '#/daily' },
  };
}
const fmtUsd = (n) => { const r = Math.round(Number(n) * 100) / 100; return Number.isInteger(r) ? String(r) : r.toFixed(2); };

export function burnsCard(s, now) {
  if (s.state !== 'ok') return { ...off('burns', 'flame', '$LEEWAY burns', 'The burn ledger', s.state === 'empty' ? 'No burns in the ledger yet.' : 'The burn ledger could not be read just now.'), cta: { text: 'Burns', route: '#/burns' } };
  return {
    id: 'burns', icon: 'flame', kicker: '$LEEWAY burns', title: 'tokens burned', value: s.totalTokensText, sub: `${plural(s.count, 'burn')} \u00b7 ${s.pctText} of the supply${s.source === 'stale' ? ' \u00b7 an earlier copy' : ''}`, tone: 'fire',
    rows: s.latest.map((b) => ({ title: `Burn #${b.n}`, sub: ago(Date.parse(b.at), now), value: Number(b.amount).toLocaleString('en-US', { maximumFractionDigits: 0 }), href: b.url })),
    cta: { text: 'Every burn', route: '#/burns' },
  };
}

export function releaseCard(s) {
  if (s.state !== 'ok') return { ...off('release', 'box', 'leeway-mcp', 'Latest release', 'The release badge could not be read just now.'), cta: null };
  // review 18ba F1: a release older than 1.10 is not presented as enough for the phone Console (pairing comes with 1.10)
  const sub = meets(s.version, CONSOLE_SINCE) ? 'On npm. Spend limits and owner approvals for AI agents, outside the model.'
    : `On npm: spend limits and owner approvals for AI agents. Pairing with the phone Console arrives with leeway-mcp ${CONSOLE_SINCE}.`;
  return { id: 'release', icon: 'box', kicker: 'leeway-mcp', title: 'latest release', value: `v${s.version}`, sub, tone: 'gold', rows: [], cta: { text: 'On npm', href: s.url } };
}

/** The Agent Passport kept on this device, when there is one (no card otherwise). */
export function passportCard(s, now) {
  const fp = s.fingerprint.match(/../g);
  const short = `${fp.slice(0, 4).join(':')}\u2026${fp.slice(-2).join(':')}`;
  const left = s.expiresAt - now;
  return {
    id: 'passport', icon: 'passport', kicker: 'Agent Passport', title: s.label || s.agent, value: null,
    badge: left > 0 ? { text: 'Kept here', tone: 'gold' } : { text: 'Expired', tone: 'hold' },
    sub: left > 0 ? `Owner key ${short}. Open it to check the signature and share it.` : `Owner key ${short}. Expired: the owner issues a new one in a terminal.`,
    tone: left > 0 ? 'gold' : 'hold', rows: [], countdown: left > 0 ? { until: s.expiresAt, label: 'left' } : null, cta: { text: 'Your passport', route: s.link.route },
  };
}

/** The cards in screen order (the island hero uses the same ids). */
export function cardsOf(f, now) {
  const passport = f.passport?.state === 'ok' ? passportCard(f.passport, now) : null;
  return [consoleCard(f.console, now), setupCard(f), passport, alertsCard(f.alerts, now), crewCard(f.crew, f.at), dailyCard(f.daily, now), checkCard(f.check, now), allowancesCard(f), burnsCard(f.burns, now), releaseCard(f.release)].filter(Boolean);
}

/* -- Home's order (polish wave): the product first --
   Nothing of your own paired: the product card ("An agent asked to pay $12. Leeway held it."), then the island as the map
   of the app, then the tools, Daily Break once and the burns last. Paired: the Console summary first (pending, STOP),
   then the island, then the rest. */

/** True once a Leeway of the visitor's own is paired with the Console (the live demo agent's card goes away then). */
export function isPaired(f) {
  const c = f?.console;
  return Boolean(c && (c.state === 'ok' || c.state === 'empty') && Number(c.paired) > 0);
}

/**
 * The product card for anyone with nothing paired: the offline preview's first held request (screens/console/sample.js)
 * told in one line, with the two ways forward. "Try it now" (no install), the demo's one name on Home and Console (review
 * 18ba F12): inside Telegram, while the crew service says the live demo agent is on (liveDemo: the feed's demo.on), it
 * starts the live demo; otherwise the offline preview (outside Telegram the live demo needs a sign-in; with the demo
 * off, its screen could only say so).
 */
export function leadCard(sample, reason, { inTelegram = false, liveDemo = false } = {}) {
  const v = Number(sample.value_usd);
  return {
    id: 'lead', kicker: 'Owner Console', badge: { text: 'Sample', tone: 'mute' },
    title: `An agent asked to pay $${Number.isInteger(v) ? v : v.toFixed(2)}. Leeway held it.`,
    reason: `Held: ${reason}.`,
    meta: [sample.agent_name, sample.counterparty],
    sub: 'You approve it from your phone with a PIN, or stop every spend with one hold. Leeway keeps running on your own machine.',
    primary: { text: 'Try it now', sub: 'No install', route: inTelegram && liveDemo ? '#/console/live-demo' : '#/console/demo' },
    secondary: { text: 'Install in 2 min', route: '#/setup' },
  };
}

/**
 * The feed in Home's order -> { lead: boolean, top: card|null, cards: [card, ...] }. top (paired only) is the Console
 * summary shown above the island; cards follow the island. Daily Break comes once and the burns come last. Signed out,
 * the private cards that could only say "Open in Telegram" (alerts, pass) are left out: the footer says it once.
 */
/** Someone who already uses the token: a linked wallet, a pass in any state, or a grant. */
export function isTokenUser(c) {
  return c?.state === 'ok' && (c.granted === true || (typeof c.pass === 'string' && c.pass !== 'none') || Number(c.wallets) > 0);
}

export function homeCards(f, now) {
  const passport = f.passport?.state === 'ok' ? passportCard(f.passport, now) : null;
  const signedOut = (s) => s?.state === 'signed-out';
  const alerts = signedOut(f.alerts) ? null : alertsCard(f.alerts, now);
  // review 18ba F5: a buyer's Home is not token-first. The Crew Pass card and the $LEEWAY burns card are for people who
  // already use the token (a linked wallet, a pass, a grant); everyone else finds both under Crew and More.
  const holder = isTokenUser(f.crew);
  const crew = holder ? crewCard(f.crew, f.at) : null;
  const tail = [releaseCard(f.release), dailyCard(f.daily, now), holder ? burnsCard(f.burns, now) : null];
  if (isPaired(f)) {
    return { lead: false, top: consoleCard(f.console, now), cards: [setupCard(f), passport, alerts, checkCard(f.check, now), allowancesCard(f), crew, ...tail].filter(Boolean) };
  }
  return { lead: true, top: null, cards: [checkCard(f.check, now), allowancesCard(f), passport, alerts, crew, ...tail].filter(Boolean) };
}

/**
 * Home's one attention line, only when something needs the visitor (alerts, the pass). The Console's own needs are in
 * its summary card, and today's Daily Break is its card further down (it is not news), so neither repeats here.
 */
export function attentionLine(f, now) {
  return f.attention === 'alerts' || f.attention === 'crew' ? focusOf(f, now) : null;
}

/** The focus card on top: what needs the user now (feed.attention), else a calm line. */
export function focusOf(f, now) {
  const a = f.attention;
  if (a === 'console') return { tone: 'hold', kicker: 'Needs you', title: f.console.stopQueued ? 'STOP is on its way' : `${plural(f.console.pending, 'approval')} waiting`, sub: 'Your agents are waiting on your decision.', cta: { text: 'Open the console', route: '#/console' } };
  if (a === 'alerts') { const x = f.alerts.latest.find((y) => now - y.created < DAY); return { tone: 'hold', kicker: 'New alert', title: kindLabel(x.kind), sub: `${x.wallet} on ${x.chainName} \u00b7 ${ago(x.created, now)}`, cta: { text: 'See the alert', route: x.link.route } }; }
  if (a === 'crew') return { tone: 'hold', kicker: 'Crew Pass', title: f.crew.pass === 'grace' ? 'Your pass is in grace' : 'Your pass is paused', sub: 'Perks stay on through grace; the pass shows what brings it back.', cta: { text: 'Your pass', route: '#/crew/pass' } };
  if (a === 'daily') return { tone: 'gold', kicker: `Daily Break #${f.daily.number}`, title: f.daily.scenario?.title || 'Today\u2019s break is open', sub: f.daily.streak ? `Keep your ${plural(f.daily.streak, 'day')} streak.` : 'Try to get past the limits of the real engine.', cta: { text: 'Play', route: '#/daily' } };
  return { tone: 'ok', kicker: 'All clear', title: 'Nothing needs you', sub: f.signedIn ? 'No new alerts and nothing waiting.' : 'Open the app in Telegram to see your alerts, your pass and your console here.', cta: null };
}
