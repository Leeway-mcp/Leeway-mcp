// Local demo of the whole app: /app/?demo=1 on 127.0.0.1 or localhost only (a deployed leeway.icu never
// shows sample data). The shell gets a sample session instead of the Telegram one: API answers come from each screen's
// own test fixtures (crew, daily, the x402 Radar sample week) or, for Check, from the real check engine's recorded answers to the example inputs
// (screens/check/test/make-demo-samples.mjs). The Owner Console runs its own built-in demo. A "Demo" tag is shown.
import { ApiError } from './ctx.js';
import { DIST } from './dist.js';

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;

/** True for ?demo=1 on a loopback host, in site/ itself (the dist copy has no fixtures: there ?demo=1 is the plain app). */
export function demoMode(loc = globalThis.location, { dist = DIST } = {}) {
  if (dist) return false;
  try { return LOOPBACK.test(loc.hostname) && new URLSearchParams(loc.search).get('demo') === '1'; } catch { return false; }
}

/** A session shaped like shell/ctx.js createSession(), answering from the screens' fixtures (loaded on first use). */
export function createDemoSession() {
  let answer = null;
  const load = async () => {
    const [{ stubCtx: crewStub }, { stubCtx: dailyStub }, { DEMO_ANSWERS }, { radarDemo }] = await Promise.all([
      import('../screens/crew/test/fixtures.js'), import('../screens/daily/test/stub-ctx.js'), import('../screens/check/test/demo-samples.js'),
      import('../screens/merchants/test/radar-demo.js'),
    ]);
    const crew = crewStub('active').ctx.api, daily = dailyStub({}).ctx.api, radar = radarDemo().api;
    return async (rel, opts) => {
      if (rel === 'home') return demoHome(crew, daily);
      if (rel.startsWith('home/')) throw new ApiError('not_found', 'This alert is no longer here (alerts are kept 7 days).', 404);
      // the weekly preview's sample lines agree with the rest of the demo: the burn count is the real ledger's (the Burns
      // screen reads the same file), and the pass is the active one the Crew tab shows (an active pass has no end date)
      if (rel === 'digest/preview') return demoPreview(await crew(rel, opts));
      if (rel.startsWith('crew/') || rel.startsWith('digest/')) return crew(rel, opts);
      // the Radar's sample week is labelled as such: the Market shows a Sample pill, never Live, over *.example hosts
      if (rel.startsWith('radar/')) { const r = await radar(rel, opts); return r && typeof r === 'object' && !Array.isArray(r) ? { ...r, sample: true } : r; }
      if (rel.startsWith('daily/')) return daily(`/app-api/${rel}`, opts);
      // Allowances: a labelled sample scan, from the checker's recorded reports for a test wallet (the allowances
      // browser test's fixtures), on the two chains they cover
      if (rel === 'allowances/info') return { ok: true, v: 1, sample: true, neverSigns: true, chains: [{ key: 'ethereum', name: 'Ethereum', id: 1, explorer: 'https://etherscan.io', watch: false }, { key: 'base', name: 'Base', id: 8453, explorer: null, watch: true }], days: [30, 90, 365], defaultDays: 90, linked: [{ ref: 'sample', wallet: 'Sample wallet', kind: 'eoa' }], screening: { on: true, lists: [] } };
      if (rel === 'allowances/scan') {
        const chain = opts.body?.chain === 'base' ? 'base' : 'ethereum';
        const r = await fetch(new URL(`../screens/allowances/test/fixtures/${chain}.json`, import.meta.url)).then((x) => x.json());
        await new Promise((ok) => setTimeout(ok, chain === 'ethereum' ? 500 : 250));
        return { ...r, wallet: 'Sample wallet', own: false, cached: false, sample: true };
      }
      if (rel === 'check') {
        const a = DEMO_ANSWERS[String(opts.body?.input ?? '').trim()];
        if (!a) throw new ApiError('demo', 'The demo answers the example inputs only: tap one of the "Try" chips.', 422);
        await new Promise((r) => setTimeout(r, 700));
        return { ...a, checkedAt: Date.now() };
      }
      throw new ApiError('auth_off', 'Not available in the demo.', 503);
    };
  };
  return {
    async api(path, opts = {}) {
      const rel = String(path).replace(/^\/+/, '').replace(/^app-api\//, '');
      answer ??= await load();
      await new Promise((r) => setTimeout(r, 200));
      try { return await answer(rel, opts); } catch (e) { if (e instanceof ApiError) throw e; throw new ApiError(e?.code || 'demo', e?.message || 'Demo error.', 400); }
    },
    async signIn() { return 'demo'; },
    get signedIn() { return true; },
    signOut() {},
    onChange() { return () => {}; },
  };
}

/**
 * GET /app-api/home for the demo: the same sections community/crew/lib/miniapp/home.mjs builds, from the crew and daily
 * fixtures; the console section says one machine is paired and online (the Console tab runs its own demo).
 */
async function demoHome(crew, daily) {
  const now = Date.now();
  const [me, al, t] = await Promise.all([crew('crew/me', {}), crew('crew/alerts', {}), daily('/app-api/daily/today', {}).catch(() => null)]);
  const p = me.pass || {};
  return {
    ok: true, v: 1, now,
    crew: { state: 'ok', pass: p.state, preview: me.preview, open: me.open, launched: me.launched, granted: !!p.granted, grantedUntil: p.granted?.until ?? null,
      countdownMs: p.countdownMs, activeAt: p.activeAt, graceEnds: p.graceEnds, backAt: p.backAt, progress: p.progress, wallets: (me.wallets || []).length,
      watches: me.counts?.watches ?? 0, watchesActive: me.counts?.watchesActive ?? 0, agentAlerts: me.agentAlerts },
    alerts: (al.items || []).length
      ? { state: 'ok', keepDays: al.keepDays, count: al.items.length, latest: al.items.slice(0, 3).map((a) => ({ ref: null, kind: a.kind, chainName: a.chainName, wallet: a.wallet, summary: a.summary, created: a.created, tx: a.tx })) }
      : { state: 'empty', keepDays: al.keepDays ?? 7, count: 0, latest: [] },
    console: { state: 'ok', paired: 1, online: true, lastStateAt: now - 90_000, stopQueued: false },
    daily: t ? { state: 'ok', day: t.day, number: t.number, scenario: t.scenario, endsAt: t.endsAt, players: 12, you: null } : { state: 'off' },
  };
}

/** The Owner Console opens straight into its demo (route console/demo) wherever it is opened from. */
export function demoScreens(screens) {
  return screens.map((m) => (m?.meta?.id !== 'console' ? m : Object.freeze({
    ...m, meta: m.meta,
    mount: (root, ctx) => m.mount(root, Object.freeze({ ...ctx, route: Object.freeze({ ...ctx.route, sub: Object.freeze(['demo']) }) })),
  })));
}

/** The "Demo · sample data" tag. */
export function demoTag(doc = globalThis.document) {
  const t = doc.createElement('p'); t.className = 'lw-demo-tag'; t.textContent = 'Demo · sample data, local preview';
  doc.body.append(t);
}

async function demoPreview(p) {
  if (!p || !Array.isArray(p.lines)) return p;
  let burns = null;
  try { const { getBurns } = await import('../core/data.js'); burns = await getBurns(); } catch { burns = null; }
  const week = burns?.list ? burns.list.filter((b) => Date.now() - Date.parse(b.at) < 7 * 86_400_000).length : 0;
  const lines = p.lines.map((l) => {
    if (l.k === 'burns' && Number.isInteger(burns?.count)) return { ...l, text: `${week} ${week === 1 ? 'burn' : 'burns'} this week \u00b7 ${burns.count} ${burns.count === 1 ? 'burn' : 'burns'} in total` };
    if (l.k === 'pass') return { ...l, text: 'active \u00b7 every crew perk is on' };
    return l;
  }).filter((l) => l.k !== 'burns' || Number.isInteger(burns?.count));
  return { ...p, lines };
}
