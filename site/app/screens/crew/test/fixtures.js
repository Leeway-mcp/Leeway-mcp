// Dev and test fixtures for the Crew Pass screen: answers shaped exactly like /app-api/crew/* (community/crew/lib/miniapp/
// crew.mjs). Values mirror community/crew/config.json (test/view.test.mjs fails if they drift). Dev only: the real
// screen never reads this file.
import { digestStub } from '../../settings/test/fixtures.js';

export const PERKS = Object.freeze({ free: { wallets: 1, chains: 1 }, crew: { wallets: 10, chains: 2 }, chains: [{ key: 'base', name: 'Base' }, { key: 'robinhood', name: 'Robinhood Chain' }], profiles: 3 });
export const CONFIG = Object.freeze({ threshold: '500,000', windowHours: 72, graceHours: 48, bot: 'LeewayProBot' });
const H = 3600_000;

function pass(state, now, over = {}) {
  return { state, crew: state === 'active' || state === 'grace', granted: null, open: true, countdownMs: null, activeAt: null, graceEnds: null, backAt: null, threshold: CONFIG.threshold, windowHours: CONFIG.windowHours, graceHours: CONFIG.graceHours, current: null, windowMin: null, checkedAt: now - 12 * 60_000, progress: { current: null, windowMin: null }, heldSince: null, ...over };
}
const W1 = { wallet: '0x8aC4…91fE', kind: 'eoa', linkedAt: Date.parse('2026-12-20T09:12:00Z') };
const W2 = { wallet: '0x2B07…c3A1', kind: 'erc1271', linkedAt: Date.parse('2026-12-21T17:40:00Z') };

/** GET /crew/me for a scenario. */
export function meFor(scenario, now) {
  const base = { ok: true, now, open: true, launched: true, preview: false, bot: CONFIG.bot, wallets: [], moves: { out: [], in: [] }, allowance: { tier: 'free', wallets: 1, chains: 1 }, perks: PERKS, counts: { watches: 0, watchesActive: 0, profiles: 0 }, agentAlerts: { on: true, connected: false }, claimCodes: false };
  switch (scenario) {
    case 'none': return { ...base, pass: pass('none', now, { checkedAt: null }), allowance: { tier: 'free', wallets: 0, chains: 0, needsWallet: true } };
    case 'pending': return { ...base, pass: pass('pending', now, { activeAt: now + 41 * H + 12 * 60_000 + 37_000, countdownMs: 41 * H, current: '612,400', windowMin: '612,400', progress: { current: 100, windowMin: 100 } }), wallets: [W1] };
    case 'below': return { ...base, pass: pass('pending', now, { current: '231,000', windowMin: '180,500', progress: { current: 46.2, windowMin: 36.1 } }), wallets: [W1] };
    case 'grace': return { ...base, pass: pass('grace', now, { graceEnds: now + 29 * H + 5 * 60_000, current: '402,000', windowMin: '398,750', progress: { current: 80.4, windowMin: 79.7 } }), wallets: [W1, W2], allowance: { tier: 'crew', wallets: 10, chains: 2 }, counts: { watches: 3, watchesActive: 3, profiles: 1 } };
    case 'paused': return { ...base, pass: pass('paused', now, { current: '120,000', windowMin: '96,000', progress: { current: 24, windowMin: 19.2 } }), wallets: [W1], moves: { out: [{ wallet: W2.wallet, effectiveAt: now + 50 * H }], in: [] } };
    case 'granted': return { ...base, pass: pass('none', now, { crew: true, granted: { until: now + 27 * 24 * H, via: 'code' }, checkedAt: null }), allowance: { tier: 'crew', wallets: 10, chains: 2 }, claimCodes: true };
    case 'preview': return { ...base, launched: false, preview: true, pass: pass('none', now, { checkedAt: null }) };
    case 'closed': return { ...base, open: false, pass: { ...pass('none', now), open: false, threshold: null } };
    default: return { ...base, pass: pass('active', now, { current: '734,210', windowMin: '701,980', progress: { current: 100, windowMin: 100 } }), wallets: [W1, W2], allowance: { tier: 'crew', wallets: 10, chains: 2 }, counts: { watches: 3, watchesActive: 3, profiles: 2 }, agentAlerts: { on: true, connected: true }, claimCodes: true };
  }
}

export function watchesFor(scenario, now) {
  const me = meFor(scenario, now);
  const items = scenario === 'none' || scenario === 'preview' || scenario === 'closed' ? [] : scenario === 'paused' || scenario === 'below' || scenario === 'pending'
    ? [{ id: 400211, address: '0x8aC4e5Bd1c0f7aE2bB6a1E0cC3d4F5a6B7c891fE', wallet: '0x8aC4…91fE', chain: 'base', chainName: 'Base', active: true, pausedBy: null, largeOutflowUsd: 1000, created: now - 70 * H },
      ...(scenario === 'paused' ? [{ id: 400212, address: '0x51F0aa1B2c3D4e5F60718293a4B5c6D7e8F9a0b2', wallet: '0x51F0…a0b2', chain: 'robinhood', chainName: 'Robinhood Chain', active: false, pausedBy: 'tier', largeOutflowUsd: 1000, created: now - 60 * H }] : [])]
    : [
      { id: 400211, address: '0x8aC4e5Bd1c0f7aE2bB6a1E0cC3d4F5a6B7c891fE', wallet: '0x8aC4…91fE', chain: 'base', chainName: 'Base', active: true, pausedBy: null, largeOutflowUsd: 1000, created: now - 70 * H },
      { id: 400212, address: '0x8aC4e5Bd1c0f7aE2bB6a1E0cC3d4F5a6B7c891fE', wallet: '0x8aC4…91fE', chain: 'robinhood', chainName: 'Robinhood Chain', active: true, pausedBy: null, largeOutflowUsd: 1000, created: now - 70 * H },
      { id: 400213, address: '0x51F0aa1B2c3D4e5F60718293a4B5c6D7e8F9a0b2', wallet: '0x51F0…a0b2', chain: 'base', chainName: 'Base', active: true, pausedBy: null, largeOutflowUsd: 2500, created: now - 20 * H },
    ];
  return { ok: true, allowance: me.allowance, perks: PERKS, items };
}

export function alertsFor(scenario, now) {
  const quiet = scenario !== 'active' && scenario !== 'grace';
  return {
    ok: true, keepDays: 7, agentAlerts: meFor(scenario, now).agentAlerts,
    items: quiet ? [] : [
      { id: 3, watchId: 400211, kind: 'approval', chain: 'base', chainName: 'Base', wallet: '0x8aC4…91fE', summary: 'approval base 0x8aC4…91fE erc20 unlimited spender 0x9f3a0000000000000000000000000000000c41d2', created: now - 26 * 60_000, tx: `https://basescan.org/tx/0x${'3c'.repeat(32)}` },
      { id: 2, watchId: 400213, kind: 'poisoning', chain: 'base', chainName: 'Base', wallet: '0x51F0…a0b2', summary: 'poisoning base 0x51F0…a0b2 incoming lookalike 0x51F0dead…a0b2 of 0x51F0aa1B…a0b2 <img src=x onerror=alert(1)>', created: now - 5 * H, tx: `https://basescan.org/tx/0x${'7e'.repeat(32)}` },
      { id: 1, watchId: 400212, kind: 'native_outflow', chain: 'robinhood', chainName: 'Robinhood Chain', wallet: '0x8aC4…91fE', summary: 'native_outflow robinhood 0x8aC4…91fE ~$1840 blocks 1200-1260', created: now - 30 * H, tx: null },
    ],
  };
}

export function profilesFor(scenario, now) {
  const crew = ['active', 'grace', 'granted'].includes(scenario);
  return {
    ok: true, limit: PERKS.profiles, crew,
    items: !crew ? [] : [
      { slug: 'atlas-pay', name: 'Atlas Pay Agent', status: 'published', expiresAt: now + 40 * 24 * H, expired: false, publishedAt: now - 9 * 24 * H, reviewedAt: now - 9 * 24 * H, updatePending: false, url: 'https://leeway.icu/agent/atlas-pay', fingerprint: 'ed25519:4f9c1a77e0b2' },
      ...(scenario === 'active' ? [{ slug: 'night-runner', name: 'Night Runner', status: 'pending', expiresAt: now + 60 * 24 * H, expired: false, publishedAt: null, reviewedAt: null, updatePending: false, url: null, fingerprint: 'ed25519:a01be93c55d0' }] : []),
    ],
  };
}

/**
 * A stub ctx (CONTRACT.md) over the fixtures: api, tg, nav, store, t. calls/opened/main record what the screen did.
 * opts.fail: set of api paths that throw; opts.delay ms.
 */
export function stubCtx(scenario = 'active', { now = Date.now(), fail = new Set(), delay = 0, sub } = {}) {
  const rec = { calls: [], opened: [], main: [], haptics: [], nav: [] };
  const data = { me: meFor(scenario, now), watches: watchesFor(scenario, now), alerts: alertsFor(scenario, now), profiles: profilesFor(scenario, now) };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const digest = digestStub(); // /app-api/digest/* (the weekly summary card in Alerts)
  const api = async (path, { method = 'GET', body } = {}) => {
    const p = String(path).replace(/^\/?(app-api\/)?/, '');
    rec.calls.push({ path: p, method, body });
    if (delay) await wait(delay);
    if (fail.has(p)) throw { code: 'internal', message: 'Something went wrong. Please try again.' };
    if (p === 'crew/me') return { ...data.me, now: Date.now() };
    if (p === 'crew/watches' && method === 'GET') return data.watches;
    if (p === 'crew/watches' && method === 'POST') {
      const al = data.watches.allowance; const used = new Set(data.watches.items.map((w) => w.address.toLowerCase()));
      if (!used.has(body.address.toLowerCase()) && used.size >= al.wallets) throw { code: 'LIMIT', message: `Not added. Free tier: ${al.wallets} wallet on ${al.chains} chain. Remove one to swap, or join the crew.` };
      const chains = body.chain === 'all' ? PERKS.chains.map((c) => c.key) : [body.chain];
      const added = chains.map((c, i) => ({ id: 500000 + data.watches.items.length + i, address: body.address, wallet: `${body.address.slice(0, 6)}…${body.address.slice(-4)}`, chain: c, chainName: PERKS.chains.find((x) => x.key === c).name, active: true, pausedBy: null, largeOutflowUsd: 1000, created: Date.now() }));
      data.watches = { ...data.watches, items: [...data.watches.items, ...added] };
      return { ok: true, added, skipped: [] };
    }
    const del = /^crew\/watches\/(\d+)$/.exec(p);
    if (del && method === 'DELETE') { data.watches = { ...data.watches, items: data.watches.items.filter((w) => String(w.id) !== del[1]) }; return { ok: true, removed: Number(del[1]) }; }
    if (p === 'crew/alerts') return data.alerts;
    if (p === 'crew/profiles') return data.profiles;
    if (p.startsWith('digest/')) return digest.api(p, { method, body });
    if (p === 'crew/join') return { ok: true, url: 'https://leeway.icu/crew/join.html?c=AAAAAAAAAAAAAAAAAAAAAAAA', expiresAt: Date.now() + 10 * 60_000 };
    if (p === 'crew/claim') { if (body.code === 'C'.repeat(24)) return { ok: true, grant: { until: Date.now() + 30 * 24 * H } }; throw { code: 'claim_bad', message: 'That code does not work. Check it and try again.' }; }
    throw { code: 'not_found', message: 'Not found.' };
  };
  const mem = new Map();
  const ctx = {
    api,
    tg: {
      inTelegram: false, user: { firstName: 'Ada' }, initData: '', theme: {},
      ready: () => {}, haptic: (k) => rec.haptics.push(k),
      mainButton: (o) => rec.main.push({ text: o.text, show: o.show }), backButton: () => {},
      openLink: (u) => rec.opened.push(u), openTelegramLink: (u) => rec.opened.push(u),
    },
    nav: (p) => rec.nav.push(p),
    store: { get: (k) => mem.get(k) ?? null, set: (k, v) => mem.set(k, v) },
    t: (k) => k,
    sub,
  };
  return { ctx, rec, data };
}
