// Local demo of the whole app: /app/?demo=1 on 127.0.0.1 or localhost only (a deployed leeway.icu never
// shows sample data). The shell gets a sample session instead of the Telegram one: API answers come from each screen's
// own test fixtures (crew, daily, the x402 Radar sample week) or, for Check, from the real check engine's recorded answers to the example inputs
// (screens/check/test/make-demo-samples.mjs). The Owner Console runs its own built-in demo. A "Demo" tag is shown.
import { ApiError } from './ctx.js';

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/;

/** True for ?demo=1 on a loopback host. */
export function demoMode(loc = globalThis.location) {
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
      if (rel.startsWith('crew/')) return crew(rel, opts);
      if (rel.startsWith('radar/')) return radar(rel, opts);
      if (rel.startsWith('daily/')) return daily(`/app-api/${rel}`, opts);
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
