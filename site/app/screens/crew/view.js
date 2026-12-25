// Crew Pass screen: view models. Pure functions (no DOM, no clock, no network), so node tests cover every state.
// Every number they produce comes from the /app-api/crew answers (config.json and the crew service's pass rules);
// nothing here types a threshold, a limit or a chain in.

const HOUR = 3600_000;
// own keys only (no Object.prototype names), written for iOS 15 web views
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** "41 h 05 min", "12 min", "under a minute"; null for a missing or negative value. */
export function fmtLeft(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 60_000) return 'under a minute';
  const m = Math.ceil(ms / 60_000); const h = Math.floor(m / 60);
  if (h >= 48) { const d = Math.floor(h / 24); return `${d} d ${h % 24} h`; }
  return h ? `${h} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
}

/** Big countdown parts { h, m, s } (hours not wrapped into days). */
export function clockParts(ms) {
  const t = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return { h: String(Math.floor(t / 3600)), m: String(Math.floor((t % 3600) / 60)).padStart(2, '0'), s: String(t % 60).padStart(2, '0') };
}

/** "just now", "5 min ago", "3 h ago", "2 d ago". */
export function fmtAgo(then, now) {
  const d = Number(now) - Number(then);
  if (!Number.isFinite(d)) return '';
  if (d < 60_000) return 'just now';
  if (d < HOUR) return `${Math.floor(d / 60_000)} min ago`;
  if (d < 48 * HOUR) return `${Math.floor(d / HOUR)} h ago`;
  return `${Math.floor(d / (24 * HOUR))} d ago`;
}

const MONTH = new Intl.DateTimeFormat('en-GB', { month: 'short', timeZone: 'UTC' });
/** "24 Dec 2026, 14:05 UTC" (UTC on purpose: the bot and the site use UTC). */
export function fmtUtc(ms) {
  if (!Number.isFinite(Number(ms))) return '';
  const d = new Date(Number(ms));
  const mon = MONTH.format(d);
  return `${d.getUTCDate()} ${mon} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`;
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The hero: what the pass is doing now. me = GET /app-api/crew/me, now = server-aligned ms.
 * -> { tone: 'crew'|'count'|'grace'|'paused'|'none'|'closed'|'preview', kicker, title, line, ring: 0..1 | null,
 *      clockTo: ms | null (the moment the big clock counts to), clockLabel, cta: 'link'|'more'|null }
 */
export function heroModel(me, now) {
  const p = me?.pass || {};
  const th = p.threshold ? `${p.threshold} $LEEWAY` : null;
  const win = p.windowHours; const grace = p.graceHours;
  if (!me?.open) return { tone: 'closed', kicker: 'Crew Pass', title: 'Opening soon', line: 'Crew Pass is not open yet. Wallet Watch free tier and the open-source tools work without it.', ring: null, clockTo: null, clockLabel: null, cta: null };
  if (me.preview) return { tone: 'preview', kicker: 'Crew Pass · beta', title: 'Launching soon', line: 'Crew Pass opens to everyone shortly. Follow the Leeway channel for the launch.', ring: null, clockTo: null, clockLabel: null, cta: null };
  if (p.granted && !(p.state === 'active' || p.state === 'grace')) {
    return { tone: 'crew', kicker: 'Granted Crew Pass', title: 'You\'re crew.', line: `Crew perks are on until ${fmtUtc(p.granted.until)}. No tokens or wallet needed for a granted pass.`, ring: null, clockTo: p.granted.until, clockLabel: 'Granted pass ends in', cta: null };
  }
  switch (p.state) {
    case 'active':
      return { tone: 'crew', kicker: 'Crew Pass · active', title: 'You\'re crew.', line: th ? `Your linked wallets held at least ${th} for the last ${win} hours. Every crew perk is on.` : 'Every crew perk is on.', ring: 1, clockTo: null, clockLabel: null, cta: 'more' };
    case 'grace': {
      const total = grace * HOUR; const left = Math.max(0, Number(p.graceEnds) - now);
      return { tone: 'grace', kicker: 'Crew Pass · grace period', title: 'Perks still on', line: th ? `The lowest balance over ${win} hours fell below ${th}. Perks stay on until the grace period ends; back at the threshold, the pass carries on.` : 'Perks stay on until the grace period ends.', ring: total > 0 ? Math.min(1, left / total) : null, clockTo: Number(p.graceEnds), clockLabel: 'Grace ends in', cta: null };
    }
    case 'paused':
      if (p.activeAt) {
        const total = win * HOUR; const left = Math.max(0, Number(p.activeAt) - now);
        return { tone: 'count', kicker: 'Crew Pass · resuming', title: 'Coming back', line: th ? `Your wallets hold ${th} again. The pass resumes after ${win} hours of holding.` : 'The pass resumes soon.', ring: total > 0 ? Math.max(0, 1 - left / total) : null, clockTo: Number(p.activeAt), clockLabel: 'Active again in', cta: 'link' };
      }
      return { tone: 'paused', kicker: 'Crew Pass · paused', title: 'Paused', line: th ? `Crew perks are off and watches beyond the free tier are paused, not deleted. Hold ${th} for ${win} hours and the pass resumes by itself.` : 'Crew perks are off for now.', ring: 0, clockTo: null, clockLabel: null, cta: 'link' };
    case 'pending':
      if (p.activeAt) {
        const total = win * HOUR; const left = Math.max(0, Number(p.activeAt) - now);
        return { tone: 'count', kicker: 'Crew Pass · counting down', title: 'Almost crew', line: th ? `Your linked wallets hold ${th}. Keep it for ${win} hours and the pass turns on by itself.` : 'The pass turns on by itself.', ring: total > 0 ? Math.max(0, 1 - left / total) : null, clockTo: Number(p.activeAt), clockLabel: 'Crew in', cta: 'link' };
      }
      return { tone: 'none', kicker: 'Crew Pass · linked', title: 'Below the threshold', line: th ? `Your linked wallets hold less than ${th} together. Once they hold it for ${win} hours, you are crew.` : 'Not at the threshold yet.', ring: 0, clockTo: null, clockLabel: null, cta: 'link' };
    default:
      return { tone: 'none', kicker: 'Crew Pass', title: 'Join the crew', line: th ? `Hold ${th} in wallets you link and the crew gets the full shield: more Wallet Watch, hosted agent alerts and public agent profiles.` : 'Link a wallet to start.', ring: null, clockTo: null, clockLabel: null, cta: 'link' };
  }
}

/**
 * What a non-holder sees first on the Crew tab: Wallet Watch, which works on the free tier without the token.
 * The pass (and its holding requirement) follows as a second section. null when the pass is already on, counting
 * down or paused (the hero is what matters then), and in the pre-launch preview (Watch is not open yet).
 * -> { kicker, title, line, alerts: string[], free: string, cta } | null
 */
export function watchLeadModel(me) {
  if (!me || me.preview) return null;
  const p = me.pass || {};
  if (p.granted || ['active', 'grace', 'paused'].includes(p.state) || (p.state === 'pending' && p.activeAt)) return null;
  const f = me.perks?.free || {};
  const free = Number(f.wallets) > 0 && Number(f.chains) > 0
    ? `Free: ${plural(Number(f.wallets), 'wallet')} on ${plural(Number(f.chains), 'chain')}. No token needed.`
    : 'The free tier needs no token.';
  return {
    kicker: 'Wallet Watch',
    title: 'Know when a wallet is at risk',
    line: 'Watch a wallet and Leeway sends you a Telegram alert, with a fix link, the moment something risky happens on it.',
    alerts: ['An unlimited approval, or one to a brand-new contract', 'A large outflow', 'Address poisoning and known drainers'],
    free,
    cta: 'Watch a wallet',
  };
}

/** Threshold progress rows (window minimum first: that is what the pass uses). */
export function progressModel(me) {
  const p = me?.pass || {};
  if (!p.threshold || (p.current === null && p.windowMin === null)) return null;
  return {
    threshold: p.threshold,
    rows: [
      { key: 'min', label: `Lowest over ${p.windowHours} h`, value: p.windowMin, pct: p.progress?.windowMin ?? null },
      { key: 'now', label: 'Now', value: p.current, pct: p.progress?.current ?? null },
    ].filter((r) => r.value !== null && r.value !== undefined),
    checkedAt: p.checkedAt ?? null,
  };
}

/**
 * Free vs Crew, row for row as docs/design/crew-pass.md section 3. The values in the cells come from the API
 * (config.json freeTier / crewTier / launchChains and the profile limit in community/crew/lib/profiles.mjs).
 * cell: { yes: boolean, text: string }
 */
export function perkRows(perks) {
  const f = perks?.free || {}; const c = perks?.crew || {};
  return [
    { title: 'Leeway MCP server, Guard extension, Firewall, all open-source code', free: { yes: true, text: 'forever' }, crew: { yes: true, text: '' } },
    { title: 'Wallet Watch', note: 'Telegram alerts for risky activity on your wallets', free: { yes: false, text: `${plural(f.wallets, 'wallet')}, ${plural(f.chains, 'chain')}` }, crew: { yes: false, text: `up to ${plural(c.wallets, 'wallet')}, all supported chains` } },
    { title: 'Agent alerts', note: 'Spend radar alerts and daily digest relayed to Telegram', free: { yes: false, text: 'run your own relay (MIT)' }, crew: { yes: false, text: 'hosted relay included' } },
    { title: '"Guarded by Leeway" agent profile', note: 'at leeway.icu/agent/<name>', free: { yes: false, text: '—' }, crew: { yes: false, text: `publish up to ${plural(perks?.profiles, 'profile')}` } },
    { title: 'Early access', note: 'to hosted previews and new Watch chains', free: { yes: false, text: '—' }, crew: { yes: true, text: '' } },
  ];
}

const PAUSED = {
  tier: 'Paused: beyond your current allowance (kept for later)',
  wallet: 'Paused: link a wallet to use Wallet Watch',
  blocked: 'Paused: the bot cannot message you. Send it any message',
  busy: 'Paused: far too many events on this address',
};
export const pausedLabel = (why) => (why ? (has(PAUSED, why) ? PAUSED[why] : 'Paused') : 'Watching');

/** Allowance meter for Wallet Watch: distinct addresses / chains in use vs the tier. */
export function allowanceModel(watches) {
  const al = watches?.allowance || {}; const items = watches?.items || [];
  const addrs = new Set(items.filter((w) => w.active).map((w) => w.address.toLowerCase()));
  const chains = new Set(items.filter((w) => w.active).map((w) => w.chain));
  const tier = al.tier === 'crew' ? 'crew' : 'free';
  return { tier, needsWallet: !!al.needsWallet, used: addrs.size, max: Number(al.wallets) || 0, chainsUsed: chains.size, chainsMax: Number(al.chains) || 0, full: !al.needsWallet && addrs.size >= (Number(al.wallets) || 0) };
}

/** Chain choices for the add form: every launch chain, plus "All chains" when the allowance covers all of them. */
export function chainChoices(watches) {
  const chains = watches?.perks?.chains || [];
  const al = watches?.allowance || {};
  const out = chains.map((c) => ({ key: c.key, label: c.name }));
  if (chains.length > 1 && Number(al.chains) >= chains.length) out.unshift({ key: 'all', label: 'All chains' });
  return out;
}

const KIND = {
  approval: { label: 'New approval', tone: 'warn' },
  large_outflow: { label: 'Large outflow', tone: 'warn' },
  native_outflow: { label: 'Native outflow', tone: 'warn' },
  poisoning: { label: 'Address poisoning', tone: 'bad' },
  flagged_counterparty: { label: 'Flagged counterparty', tone: 'bad' },
  drainer: { label: 'Known drainer', tone: 'bad' },
};
export const alertKind = (k) => (has(KIND, k) ? KIND[k] : { label: String(k || 'Alert').replace(/_/g, ' '), tone: 'info' });

/** Profile status pill. */
export function profileStatus(p, now) {
  if (p.status === 'published' && p.expiresAt && Number(p.expiresAt) <= now) return { label: 'Expired', tone: 'mute' };
  if (p.status === 'published' && p.updatePending) return { label: 'Live · update in review', tone: 'ok' };
  if (p.status === 'published') return { label: 'Live', tone: 'ok' };
  return { label: 'In review', tone: 'warn' };
}

/** Only https links on hosts the API is expected to name (explorers, the site, the bot). */
const LINK_HOSTS = new Set(['leeway.icu', 'basescan.org', 'robinhoodchain.blockscout.com', 'etherscan.io', 'arbiscan.io', 'optimistic.etherscan.io', 'polygonscan.com', 't.me']);
export function safeLink(u) {
  try { const x = new URL(String(u)); return x.protocol === 'https:' && LINK_HOSTS.has(x.hostname) && !x.username && !x.password ? x.href : null; } catch { return null; }
}

/** A watch address typed or pasted: trimmed, 0x + 40 hex. */
export const isAddress = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s ?? '').trim());

/** Sub-pages of the screen (hash #/crew/<sub>): only these. */
export const SUBS = ['pass', 'watch', 'alerts', 'profiles'];
/**
 * Someone who already uses the token (a pass in any state, a grant, a linked wallet) keeps the pass-first Crew tab.
 * Everyone else (review 18ba F5) opens on Wallet Watch, and Crew Pass is the last, optional segment.
 */
export function passFirst(me) {
  if (!me || typeof me !== 'object') return false;
  const p = me.pass || {};
  return !!(p.granted || ['active', 'grace', 'paused', 'pending'].includes(p.state) || (Array.isArray(me.wallets) && me.wallets.length > 0));
}
/** The sub-page to show: a known one as asked, else the default for this person (before crew/me: Wallet Watch). */
export const subOf = (s, me = null) => (SUBS.includes(s) ? s : passFirst(me) ? 'pass' : 'watch');
/** The segment order for this person. */
export const subOrder = (me) => (passFirst(me) ? SUBS.slice() : ['watch', 'alerts', 'profiles', 'pass']);
