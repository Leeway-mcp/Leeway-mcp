// Home: the first tab of the Mini App (agent miniapp-home). A personal feed of what matters now: the Owner Console,
// Wallet Watch alerts, the Crew Pass, today's Daily Break, the last check, $LEEWAY burns and the latest leeway-mcp
// release. Each card opens its screen; the bot's "Open in app" buttons land on the detail pages below.
//
//   #/home                 the feed
//   #/home/a/<ref>         one Wallet Watch alert (resolved by the crew service among your own alerts)
//   #/home/c/<ref>         one check from this device's history
//   #/home/d/<YYYYMMDD>    one Daily Break day
//   #/home/m/<host>        a merchant host, with "Check this merchant"
//
// Data: feed.js loadHome() (SCHEMA.md). Outside Telegram only the public cards have data; the rest say how to see them.
// The island hero (agent miniapp-island) mounts into `.hm-hero`; it gets each new feed as the `lw:home-feed` event on
// the screen root (detail: the HomeFeed), and the latest one from the returned `feed()`.
import { h, icon, ICON_PATHS } from './dom.js';
import { loadHome, readCheckHistory, readDailyRecord, dailyNumber, dayKey } from './feed.js';
import { homeCards, attentionLine, leadCard, greeting, left, ago, kindLabel, kindTone, VERDICT } from './model.js';
import { HELD_SAMPLE, heldReason } from '../console/sample.js';
import { dayOf, segToHost } from './deeplink.js';
import { muteButton } from '../../core/sound/ui.js';

export const meta = { id: 'home', title: 'Home', icon: 'sail', iconPaths: ICON_PATHS.lighthouse, order: 0, needs: [], tab: true, kicker: 'Your harbour' };
const REFRESH_MS = 60_000;

export function mount(root, ctx) {
  const tg = ctx?.tg || {};
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  const ac = new AbortController();
  if (ctx?.signal) ctx.signal.addEventListener('abort', () => ac.abort(), { once: true });
  root.classList.add('scr-home');
  // the island: the map of the app, placed under the product card (or the Console summary) by renderFeed
  const hero = h('div.hm-hero', { attrs: { 'data-island-slot': '' } });
  const body = h('div.hm-body');
  // the sound on/off switch in Home's header (core/sound; settings in More > Sound)
  const mute = ctx?.sound ? muteButton(ctx.sound) : null;
  const wrap = h('div.hm', {}, [body]);
  root.replaceChildren(wrap);
  // the island (screens/island, mountHero): loaded after Home's first paint, its 2D sea first and three.js only on
  // capable devices; it reads this feed (feed() and the lw:home-feed event), never the API itself
  let island = null;
  import('../island/index.js').then((m) => {
    if (ac.signal.aborted || typeof m.mountHero !== 'function') return;
    island = m.mountHero(hero, { ...ctx, route: null }, { feed: () => feed, source: root });
    if (root.hidden || sub.length) island.hide?.();
  }).catch(() => { /* Home works without its hero */ });

  let feed = null, loading = null, loadedAt = 0, sub = [...(ctx?.route?.sub || [])];
  const go = (route) => { haptic('light'); if (!ctx?.nav?.(route)) location.hash = route; };
  const open = (url) => {
    haptic('light');
    if (/^https:\/\/t\.me\//.test(url) && tg.openTelegramLink) { if (tg.openTelegramLink(url) !== false) return; }
    if (tg.openLink && tg.openLink(url) !== false) return;
    globalThis.open?.(url, '_blank', 'noopener');
  };
  const act = (c) => (c.route ? () => go(c.route) : c.href ? () => open(c.href) : c.action === 'refresh' ? () => refresh(true) : null);

  /* ── the countdowns tick in place ── */
  const tick = setInterval(() => {
    const now = Date.now();
    for (const el of root.querySelectorAll('[data-until]')) el.textContent = left(Number(el.dataset.until) - now);
  }, 1000);
  const auto = setInterval(() => { if (!root.hidden && sub.length === 0 && document.visibilityState !== 'hidden') refresh(false); }, REFRESH_MS);

  async function refresh(user) {
    if (loading) return loading;
    if (user) haptic('light');
    loading = loadHome(ctx, { signal: ac.signal }).then((f) => {
      if (ac.signal.aborted) return;
      feed = f; loadedAt = Date.now();
      root.dispatchEvent(new CustomEvent('lw:home-feed', { detail: f }));
      if (sub.length === 0) renderFeed();
    }).finally(() => { loading = null; });
    return loading;
  }

  /* ── the feed ── */
  function header() {
    const name = tg.user?.firstName;
    const hr = new Date().getHours();
    return h('header.hm-head', {}, [
      h('div.hm-head__row', {}, [h('p.hm-kicker', { text: 'Leeway \u00b7 Home' }), mute]),
      h('h1.hm-title', {}, name ? [`${greeting(hr)}, `, h('em.hm-serif', { text: name })] : ['Your ', h('em.hm-serif', { text: 'harbour' })]),
    ]);
  }
  function skeleton() {
    return h('div.hm-skel', { attrs: { 'aria-busy': 'true', 'aria-label': 'Loading your feed' } }, [h('i.hm-skel__focus'), h('i.hm-skel__card'), h('i.hm-skel__card'), h('i.hm-skel__card')]);
  }
  function badge(b) { return b ? h(`span.hm-badge.hm-badge--${b.tone}`, { text: b.text }) : null; }
  function countdown(c) {
    if (!c || !Number.isFinite(c.until)) return null;
    return h('p.hm-count', {}, [h('span.hm-count__t.mono', { text: left(c.until - Date.now()), data: { until: c.until } }), h('span.hm-count__l', { text: ` ${c.label}` })]);
  }
  function meter(m) {
    if (!m) return null;
    const pct = Math.max(0, Math.min(100, m.pct));
    return h('div.hm-meter', { attrs: { role: 'img', 'aria-label': `${pct}% ${m.label}` } }, [h('i.hm-meter__bar', { vars: { '--p': `${pct}%` } }), h('span.hm-meter__l.mono', { text: `${pct}% ${m.label}` })]);
  }
  function rowEl(r) {
    const fn = r.route ? () => go(r.route) : r.href ? () => open(r.href) : null;
    return h(fn ? 'button.hm-row' : 'div.hm-row', { attrs: fn ? { type: 'button' } : {}, on: fn ? { click: (e) => { e.stopPropagation(); fn(); } } : {} }, [
      h(`i.hm-dot.hm-dot--${r.tone || 'mute'}`, { attrs: { 'aria-hidden': 'true' } }),
      h('span.hm-row__main', {}, [h('b.hm-row__t', { text: r.title }), h('span.hm-row__s', { text: r.sub })]),
      r.value ? h('span.hm-row__v.mono', { text: r.value }) : null,
      fn ? icon(r.href ? 'ext' : 'chevron', 'hm-ico hm-ico--s') : null,
    ]);
  }
  function cardEl(c, i) {
    const fn = c.cta ? act(c.cta) : null;
    const el = h(`article.hm-card.hm-card--${c.tone}${c.muted ? '.is-muted' : ''}`, { data: { card: c.id }, vars: { '--i': i } }, [
      h('div.hm-card__top', {}, [h('span.hm-card__ico', {}, icon(c.icon)), h('p.hm-card__k', { text: c.kicker }), badge(c.badge)]),
      h('div.hm-card__main', {}, [
        c.value !== null && c.value !== undefined ? h('p.hm-card__v', {}, [h('span.hm-num', { text: c.value }), c.unit ? h('span.hm-unit', { text: ` ${c.unit}` }) : null]) : null,
        h('h2.hm-card__t', { text: c.title }),
        c.sub ? h('p.hm-card__s', { text: c.sub }) : null,
        countdown(c.countdown), meter(c.meter),
      ]),
      c.rows?.length ? h('div.hm-rows', {}, c.rows.map(rowEl)) : null,
      c.cta ? h('button.hm-cta', { attrs: { type: 'button' }, on: { click: (e) => { e.stopPropagation(); fn?.(); } } }, [h('span', { text: c.cta.text }), icon(c.cta.href ? 'ext' : 'chevron', 'hm-ico hm-ico--s')]) : null,
    ]);
    return el;
  }
  /* the product, for anyone with nothing paired: the offline preview's held request in one card (console/sample.js) */
  function leadEl() {
    const L = leadCard(HELD_SAMPLE, heldReason(), { inTelegram: Boolean(tg.inTelegram), liveDemo: feed?.demo?.on === true });
    return h('section.hm-lead', { attrs: { 'aria-label': L.kicker }, data: { card: 'lead' } }, [
      h('div.hm-lead__top', {}, [h('span.hm-card__ico', {}, icon('console')), h('p.hm-card__k', { text: L.kicker }), badge(L.badge)]),
      h('h2.hm-lead__t', { text: L.title }),
      h('div.hm-lead__req', {}, [
        h('span.hm-lead__amt', { text: `$${HELD_SAMPLE.value_usd.toFixed(2)}` }),
        h('span.hm-lead__to', {}, [h('b', { text: `to ${HELD_SAMPLE.counterparty}` }), h('span', { text: HELD_SAMPLE.agent_name })]),
        h('span.hm-lead__stamp', { text: 'HELD' }),
      ]),
      h('p.hm-lead__why', {}, [h('b', { text: 'Held: ' }), h('span', { text: L.reason.replace(/^Held: /, '') })]),
      h('p.hm-lead__s', { text: L.sub }),
      h('div.hm-lead__go', {}, [
        btn(L.primary.text, () => go(L.primary.route), 'primary', L.primary.sub),
        btn(L.secondary.text, () => go(L.secondary.route), 'secondary'),
      ]),
    ]);
  }
  function focusEl(x) {
    return h(`section.hm-focus.hm-focus--${x.tone}`, { attrs: { 'aria-label': x.kicker } }, [
      h('p.hm-focus__k.mono', { text: x.kicker }),
      h('h2.hm-focus__t', { text: x.title }),
      h('p.hm-focus__s', { text: x.sub }),
      x.cta ? h('button.hm-focus__go', { attrs: { type: 'button' }, on: { click: act(x.cta) } }, [h('span', { text: x.cta.text }), icon('chevron', 'hm-ico hm-ico--s')]) : null,
    ]);
  }
  function renderFeed() {
    tg.backButton?.(null);
    // loading: the island already sits where it stays (under the first card), so nothing jumps when the feed lands
    if (!feed) { body.replaceChildren(header(), h('div.hm-skel', { attrs: { 'aria-hidden': 'true' } }, [h('i.hm-skel__focus')]), hero, skeleton()); return; }
    const now = Date.now();
    // the product first (nothing paired) or the Console summary first (paired), then the island, then the rest
    const { lead, top, cards } = homeCards(feed, now);
    const focus = attentionLine(feed, now);
    hero.hidden = false;
    // (Node.replaceChildren would print a null as text: the optional parts are filtered out)
    body.replaceChildren(...[
      header(),
      lead ? leadEl() : null,
      top ? h('div.hm-grid.hm-grid--top', {}, [cardEl(top, 0)]) : null,
      hero,
      focus ? focusEl(focus) : null,
      h('div.hm-grid', {}, cards.map(cardEl)),
      h('footer.hm-foot', {}, [
        h('p.hm-foot__t', { text: feed.signedIn ? 'Your figures come from the Leeway crew service; burns and the release from leeway.icu\u2019s own files.' : 'Burns and the release come from leeway.icu\u2019s own files. Open the app in Telegram for your alerts, pass and console.' }),
        h('button.hm-refresh', { attrs: { type: 'button', 'aria-label': 'Refresh' }, on: { click: () => refresh(true) } }, [icon('refresh', 'hm-ico hm-ico--s'), h('span.mono', { text: `Updated ${ago(loadedAt, now)}` })]),
      ]),
    ].filter(Boolean));
    ctx?.ui?.badge?.(feed.attention === 'console' || feed.attention === 'alerts' ? '\u2022' : '');
  }

  /* ── detail pages (the bot's links land here) ── */
  function detail(kicker, title, kids) {
    tg.backButton?.(() => go('#/home'));
    body.replaceChildren(h('div.hm-detail', {}, [
      h('button.hm-back', { attrs: { type: 'button' }, on: { click: () => go('#/home') } }, [icon('back', 'hm-ico hm-ico--s'), h('span', { text: 'Home' })]),
      h('p.hm-kicker', { text: kicker }),
      h('h1.hm-title.hm-title--d', { text: title }),
      ...kids,
    ]));
  }
  const btn = (text, fn, kind = 'primary', sub = '') => h(`button.hm-btn.hm-btn--${kind}${sub ? '.hm-btn--two' : ''}`, { attrs: { type: 'button', ...(sub ? { 'aria-label': `${text}, ${sub.toLowerCase()}` } : {}) }, on: { click: fn } },
    sub ? [h('span.hm-btn__t', { text }), h('span.hm-btn__s', { text: sub })] : text);
  const note = (text, tone = 'mute') => h(`p.hm-note.hm-note--${tone}`, { text });

  async function showAlert(ref) {
    detail('Wallet Watch alert', 'Loading\u2026', [skeleton()]);
    if (!tg.inTelegram) { detail('Wallet Watch alert', 'Open it in Telegram', [note('Alerts are private: open this link from @LeewayProBot in Telegram.'), btn('All alerts', () => go('#/crew/alerts'), 'secondary')]); return; }
    try {
      const r = await ctx.api(`home/alert/${ref}`, { signal: ac.signal });
      if (ac.signal.aborted || sub[1] !== ref) return;
      const a = r.alert;
      haptic('warning');
      detail('Wallet Watch alert', kindLabel(a.kind), [
        h(`article.hm-card.hm-card--${kindTone(a.kind) === 'no' ? 'no' : 'hold'}`, {}, [
          h('div.hm-card__top', {}, [h('span.hm-card__ico', {}, icon('bell')), h('p.hm-card__k', { text: `${a.chainName} \u00b7 ${ago(a.created, Date.now())}` }), h(`span.hm-badge.hm-badge--${kindTone(a.kind)}`, { text: kindLabel(a.kind) })]),
          h('p.hm-kv', {}, [h('span.mono', { text: 'Wallet' }), h('b.mono', { text: a.wallet })]),
          h('p.hm-kv', {}, [h('span.mono', { text: 'When' }), h('b', { text: new Date(a.created).toUTCString().replace(' GMT', ' UTC') })]),
          h('p.hm-summary', { text: a.summary }),
        ]),
        h('div.hm-actions', {}, [
          a.tx ? btn('Transaction on the explorer', () => open(a.tx)) : null,
          btn('All alerts', () => go('#/crew/alerts'), 'secondary'),
          btn('Watch settings', () => go('#/crew/watch'), 'ghost'),
        ]),
        note('Alerts are kept 7 days, then deleted.'),
      ]);
    } catch (e) {
      if (ac.signal.aborted || sub[1] !== ref) return;
      const gone = e?.code === 'not_found' || e?.status === 404;
      detail('Wallet Watch alert', gone ? 'No longer here' : 'Could not load it', [note(gone ? 'This alert is not on your account any more (alerts are kept 7 days).' : 'Check your connection and try again.', gone ? 'mute' : 'no'),
        h('div.hm-actions', {}, [gone ? null : btn('Try again', () => showAlert(ref)), btn('All alerts', () => go('#/crew/alerts'), 'secondary')])]);
    }
  }
  function showCheck(ref) {
    let hist = [];
    try { hist = readCheckHistory(globalThis.sessionStorage); } catch { hist = []; }
    const x = hist.find((c) => c.ref === ref);
    if (!x) { detail('Check', 'Not on this device', [note('Checks are kept on the device that ran them, for this session.'), btn('Check something', () => go('#/check'))]); return; }
    const v = VERDICT[x.verdict];
    detail('Your check', x.title || 'Your check', [
      h(`article.hm-card.hm-card--${v.tone === 'no' ? 'no' : v.tone === 'hold' ? 'hold' : 'gold'}`, {}, [
        h('div.hm-card__top', {}, [h('span.hm-card__ico', {}, icon('search')), h('p.hm-card__k', { text: ago(x.at, Date.now()) }), h(`span.hm-badge.hm-badge--${v.tone}`, { text: v.word })]),
        h('p.hm-stamp', { text: v.word, data: { tone: v.tone } }),
      ]),
      h('div.hm-actions', {}, [btn('Check it again', () => go('#/check')), btn('Home', () => go('#/home'), 'secondary')]),
    ]);
  }
  function showDay(seg) {
    const day = dayOf(seg);
    if (!day) { renderFeed(); return; }
    const today = dayKey(Date.now());
    let rec = { best: {} };
    try { rec = readDailyRecord(globalThis.localStorage); } catch { /* storage off */ }
    const best = rec.best[day];
    detail(`Daily Break #${dailyNumber(day)}`, day === today ? 'Today\u2019s break' : day, [
      h('article.hm-card.hm-card--gold', {}, [
        h('div.hm-card__top', {}, [h('span.hm-card__ico', {}, icon('bolt')), h('p.hm-card__k', { text: day })]),
        best ? h('p.hm-card__v', {}, [h('span.hm-num', { text: `$${best.outUsd}` }), h('span.hm-unit', { text: ` out \u00b7 ${best.points} points` })]) : h('p.hm-card__s', { text: day === today ? 'Not played on this device yet.' : 'No run of that day on this device.' }),
      ]),
      h('div.hm-actions', {}, [btn(day === today ? 'Play today\u2019s' : 'Play today\u2019s instead', () => go('#/daily'))]),
    ]);
  }
  function showMerchant(seg) {
    const host = segToHost(seg);
    if (!host) { renderFeed(); return; }
    const out = h('div.hm-mres');
    const run = btn('Check this merchant', async () => {
      if (!tg.inTelegram) { out.replaceChildren(note('Checks run when the app is opened from @LeewayProBot in Telegram.')); return; }
      run.disabled = true; out.replaceChildren(skeleton());
      try {
        const r = await ctx.api('check', { method: 'POST', body: { input: `https://${host}/`, known: [] }, signal: ac.signal });
        const v = VERDICT[r.verdict] || VERDICT.careful;
        haptic(r.verdict === 'ok' ? 'success' : r.verdict === 'stop' ? 'error' : 'warning');
        out.replaceChildren(h(`article.hm-card.hm-card--${v.tone === 'no' ? 'no' : v.tone === 'hold' ? 'hold' : 'gold'}`, {}, [
          h('div.hm-card__top', {}, [h('span.hm-card__ico', {}, icon('search')), h('p.hm-card__k', { text: 'Leeway\u2019s checks' }), h(`span.hm-badge.hm-badge--${v.tone}`, { text: v.word })]),
          ...(Array.isArray(r.reasons) ? r.reasons.slice(0, 3).map((x) => h('p.hm-reason', {}, [h('b', { text: String(x.title ?? '') }), h('span', { text: ` ${String(x.detail ?? '')}` })])) : []),
        ]), btn('Open in Check', () => go('#/check'), 'secondary'));
      } catch (e) {
        out.replaceChildren(note(String(e?.message || 'Could not check it just now.'), 'no'));
      } finally { run.disabled = false; }
    });
    detail('Merchant', host, [note('Leeway checks a merchant with one unpaid request: what it asks for, where the money goes, and whether Leeway would pay it under the default limits.'), h('div.hm-actions', {}, [run]), out]);
  }

  function onRoute(route) {
    sub = [...(route?.sub || [])];
    // a detail page (alert, check, day, merchant) shows without the sea above it
    hero.hidden = sub.length > 0;
    if (sub.length) island?.hide?.(); else if (!root.hidden) island?.show?.();
    const [k, v] = sub;
    if (k === 'a' && /^[0-9a-f]{16}$/.test(v || '')) showAlert(v);
    else if (k === 'c' && /^[0-9a-f]{8}$/.test(v || '')) showCheck(v);
    else if (k === 'd') showDay(v);
    else if (k === 'm') showMerchant(v);
    else { sub = []; renderFeed(); if (!feed || Date.now() - loadedAt > REFRESH_MS) refresh(false); }
  }

  onRoute({ sub });
  if (sub.length) refresh(false);
  return {
    onRoute,
    show() { if (sub.length === 0) island?.show?.(); if (sub.length === 0 && Date.now() - loadedAt > REFRESH_MS) refresh(false); },
    hide() { island?.hide?.(); },
    feed: () => feed,
    hero,
    unmount() { ac.abort(); island?.unmount?.(); island = null; clearInterval(tick); clearInterval(auto); mute?.destroy?.(); tg.backButton?.(null); },
  };
}
