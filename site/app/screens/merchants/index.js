// x402 Market (the UI name; the code says radar) (#/merchants, #/merchants/<host>; formerly Merchant Explorer): the paid x402 APIs Leeway's open index
// knows, grouped by host, and what leeway-mcp would do with each. Live: the crew service probes every listed endpoint
// without paying every 30 minutes (/app-api/radar/*, community/crew/lib/miniapp/radar.mjs; the views are radar-view.js).
// When the live Radar cannot be reached (signed out, off on the server), the screen falls back to the index the site
// publishes (site/x402-index/index.json, same origin) and says so. "Would Leeway pay this" is leeway-mcp's own policy engine (site/app/engine, built from server/src) on this
// phone with default settings; the pinned-asset table is the server's (data.js X402_USDC, x402-networks.js). Facts,
// not ratings: the list is alphabetical, nothing is scored, and listings' own descriptions are not shown.
import { h, clear, icon, pill, stamp, rise, copyBtn, fmtTime, fmtDay, ICONS } from './dom.js';
import * as M from './model.js';
import { createRadarView } from './radar-view.js';

export const meta = Object.freeze({ id: 'merchants', title: 'x402 Market', icon: 'store', iconPaths: Object.freeze([...ICONS.store]), order: 30, needs: Object.freeze([]), parent: 'more', kicker: 'x402 merchants, probed without paying' });

const PRICE_STEPS = [{ id: 'any', label: 'Any cost', max: null }, { id: 'c1', label: '≤ $0.01', max: 0.01 }, { id: 'c10', label: '≤ $0.10', max: 0.1 }, { id: 'd1', label: '≤ $1', max: 1 }];
const slugOf = (host) => host.replace(/\./g, '_').slice(0, 64);

/**
 * @param {HTMLElement} root
 * @param {object} ctx  the shell's context (CONTRACT.md); tests may add ctx.loadIndex, ctx.loadTools, ctx.now
 */
export function mount(root, ctx = {}) {
  const tg = ctx.tg || {};
  const now = () => (typeof ctx.now === 'function' ? ctx.now() : Date.now());
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  let alive = true, index = null, list = [], tables = null, createEngine = null, sub = ctx.route?.sub?.[0] ?? null, scrollY = 0;
  let radar = null, radarWhy = null, ticker = null, toolsFailed = false;
  const toolWaiters = [];
  const state = { q: '', network: '', cost: 'any', payable: false, listed: false, temp: false, ...readState() };
  const rstate = { seg: 'all', sort: 'az', q: '', valid: false, payable: false, changed: false, ...readState('radar') };

  root.classList.add('scr-merchants');
  clear(root);
  const view = h('div.xp-view');
  root.append(view);
  view.append(loading('Reading the x402 index…'));

  const loadIndex = ctx.loadIndex || (() => M.loadIndex(globalThis.fetch, { signal: ac?.signal }));
  const loadTools = ctx.loadTools || (() => Promise.all([import('../verify/ledger-tools.js'), import('../../engine/leeway-engine.js')]).then(([t, e]) => ({ createLedgerTools: t.createLedgerTools, createEngine: e.createEngine })));
  // the live Radar (signed in through the shell's session) and the published index, side by side
  const radarReady = typeof ctx.api === 'function'
    ? ctx.api('radar/summary').then((r) => { if (r && r.ok && Array.isArray(r.merchants)) radar = r; else radarWhy = 'an unexpected answer'; }).catch((e) => { radarWhy = e?.code === 'radar_off' ? 'off on this server' : ['auth_off', 'no_session', 'no_telegram', 'auth_failed', 'bad_session'].includes(e?.code) ? 'open the app inside Telegram to see it' : String(e?.message || 'not reachable').slice(0, 80); })
    : Promise.resolve().then(() => { radarWhy = 'not available in this preview'; });
  const indexReady = loadIndex().then((j) => { index = j; list = M.merchantsOf(j); });
  indexReady.catch(() => {}); // awaited below, after the Radar answer
  radarReady.then(() => indexReady.catch((e) => { if (!radar) throw e; })).then(() => {
    if (!alive) return;
    if (radar) startRadar();
    render();
    return loadTools().then((t) => {
      if (!alive) return;
      const T = t.createLedgerTools({});
      tables = { pins: T.mod('data.js').X402_USDC, networks: T.mod('x402-networks.js').X402_NETWORKS, limits: T.policy.policy };
      createEngine = t.createEngine;
      if (radar) toolWaiters.splice(0).forEach((fn) => { try { fn(); } catch { /* view gone */ } });
      else render();
    }, (e) => {
      if (!radar) throw e;
      toolsFailed = true; // the live view stays; "Would Leeway pay this?" says the engine did not load
      toolWaiters.splice(0).forEach((fn) => { try { fn(); } catch { /* view gone */ } });
    });
  }).catch((e) => {
    if (!alive) return;
    clear(view).append(h('div.xp-card.xp-error', {}, [h('p.xp-h3', { text: 'The index did not load.' }), h('p.xp-mute', { text: String(e?.message || e).slice(0, 160) }), h('button.xp-btn', { attrs: { type: 'button' }, text: 'Try again', on: { click: () => location.reload() } })]));
  });

  function startRadar() {
    radar = createRadarView({
      ctx, view, summary: radar, state: rstate, save: () => saveState('radar'), go, now, haptic, scroller,
      tools: () => (tables && createEngine ? { tables, createEngine } : null), toolsFailed: () => toolsFailed,
      onTools: (fn) => toolWaiters.push(fn),
    });
    // live: a new refresh on the server shows up within a minute while the screen is open
    ticker = setInterval(() => { if (alive && document.visibilityState !== 'hidden') radar.tick().catch?.(() => {}); }, 60_000);
  }

  function readState(key = 'filters') { try { const v = ctx.store?.get?.(key, null); const o = typeof v === 'string' ? JSON.parse(v) : v; return o && typeof o === 'object' ? o : {}; } catch { return {}; } }
  function saveState(key = 'filters') { try { ctx.store?.set?.(key, JSON.stringify(key === 'radar' ? rstate : state)); } catch { /* storage off */ } }

  function render() {
    if (radar) {
      const host = sub ? radar.hostOf(sub) : null;
      if (host) radar.renderDetail(host); else radar.renderList();
      try { tg.backButton?.(host ? () => go(null) : null); } catch { /* shell without backButton */ }
      return;
    }
    if (!index) return;
    const m = sub ? list.find((x) => slugOf(x.host) === sub) : null;
    if (m) renderDetail(m); else renderList();
    try { tg.backButton?.(m ? () => go(null) : null); } catch { /* shell without backButton */ }
  }
  function go(s) {
    if (s && !sub) scrollY = scroller().scrollTop;
    sub = s;
    if (typeof ctx.nav === 'function' && !ctx.noNav) ctx.nav(s ? `merchants/${s}` : 'merchants');
    render();
    const sc = scroller();
    if (sc) sc.scrollTop = s ? 0 : scrollY;
  }
  const scroller = () => { let el = root; while (el && el !== document.body) { if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el; el = el.parentElement; } return document.scrollingElement; };

  /* ---------------- the list ---------------- */
  function renderList() {
    const f = M.freshness(index, now());
    const head = h('header.xp-head', {}, [
      // review 18ba F9: an index older than STALE_DAYS is a snapshot, said so on top (it is never refreshed from here)
      h('p.xp-kicker', { text: f.stale && f.at ? `x402 index · snapshot from ${fmtDay(f.at)}` : 'x402 index · facts, not ratings' }),
      h('h1.xp-title', {}, ['Who your agent ', h('em', { text: 'could pay.' })]),
      h('p.xp-lede', { text: f.stale ? 'A snapshot of Leeway\'s open x402 index: paid APIs as they answered unpaid probes when it was built, and what Leeway would do with each. Costs and hosts may have changed since.' : 'Paid APIs from Leeway\'s open x402 index, probed without paying. What each asked for, how it changed, and what Leeway would do with it.' }),
    ]);
    const s = index.summary ?? {};
    const facts = h('section.xp-card.xp-card--gold.xp-index', {}, [
      h('div.xp-index__row', {}, [
        stat(String(list.length), 'hosts'),
        stat(String(index.endpoints.length), 'endpoints'),
        stat(Number.isFinite(s.readable_402_this_run) ? String(s.readable_402_this_run) : '—', 'readable 402s'),
      ]),
      h('p.xp-index__meta', {}, [icon('clock'), h('span', { text: `${f.stale ? 'Snapshot from' : 'Built'} ${fmtDay(f.at)}${f.days != null ? ` · ${f.days === 0 ? 'today' : `${f.days} day${f.days === 1 ? '' : 's'} ago`}` : ''} · method ${String(index.method_version ?? '?').slice(0, 12)}` })]),
      f.stale ? h('p.xp-note.xp-note--hold', {}, [icon('alert'), h('span', { text: `Older than ${M.STALE_DAYS} days: Leeway's x402_index policy rules would treat this copy as unknown. The facts below are as of the build.` })]) : null,
      radarWhy ? h('p.xp-note.xp-radar-off', {}, [icon('radar'), h('span', { text: `Live x402 Market: ${radarWhy}. This is the published index as built, not a live check.` })]) : null,
    ]);
    const search = h('input.xp-search__in', { attrs: { type: 'search', placeholder: 'Search a host or a path', 'aria-label': 'Search merchants', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search', maxlength: 120, value: state.q } });
    search.value = state.q;
    search.addEventListener('input', () => { state.q = search.value; saveState(); paintRows(); });
    const tempCount = list.filter((m) => M.isTemporaryHost(m.host)).length;
    const nets = M.networkCounts(list);
    const netChips = h('div.xp-chips', { attrs: { role: 'group', 'aria-label': 'Network' } }, [chip('All networks', !state.network, () => { state.network = ''; }), ...nets.map((n) => chip(`${n.label} · ${n.n}`, state.network === n.id, () => { state.network = state.network === n.id ? '' : n.id; }))]);
    const priceChips = h('div.xp-seg', { attrs: { role: 'group', 'aria-label': 'Cost per call' } }, PRICE_STEPS.map((p) => h(`button.xp-seg__b${state.cost === p.id ? '.is-on' : ''}`, { attrs: { type: 'button', 'aria-pressed': String(state.cost === p.id), disabled: p.max != null && !tables }, text: p.label, on: { click: () => { state.cost = p.id; saveState(); haptic('select'); render(); } } })));
    const toggles = h('div.xp-chips', {}, [
      chip('Leeway pays in', state.payable, () => { state.payable = !state.payable; }, !tables),
      chip('Listed now', state.listed, () => { state.listed = !state.listed; }),
      tempCount ? chip(`Temporary hosts · ${tempCount}`, state.temp, () => { state.temp = !state.temp; }) : null,
    ]);
    const count = h('p.xp-count.xp-mono');
    const rows = h('ul.xp-list', { attrs: { 'aria-label': 'Merchants' } });
    clear(view).append(head, facts, h('div.xp-search', {}, [icon('search'), search]), netChips, priceChips, toggles, count, rows,
      h('p.xp-foot', { text: String(index.disclaimer ?? '').slice(0, 600) }));
    [head, facts].forEach((n, i) => rise(n, i * 60));
    paintRows();
    function paintRows() {
      const maxUsd = PRICE_STEPS.find((p) => p.id === state.cost)?.max ?? null;
      const shown = M.filterMerchants(list, { q: state.q, network: state.network, maxUsd, payable: state.payable, listed: state.listed, hideTemporary: !state.temp }, tables);
      count.textContent = `${shown.length} of ${list.length} hosts · A to Z, not ranked${tempCount && !state.temp ? ` · ${tempCount} temporary host${tempCount === 1 ? '' : 's'} hidden (tunnels, dynamic DNS)` : ''}`;
      clear(rows);
      if (!shown.length) rows.append(h('li.xp-empty', {}, [h('p', { text: 'No host matches.' }), h('p.xp-mute', { text: 'Clear a filter or the search.' })]));
      shown.forEach((m, i) => rows.append(rise(row(m), Math.min(i, 12) * 22)));
    }
  }
  function chip(label, on, fn, disabled = false) {
    return h(`button.xp-chip${on ? '.is-on' : ''}`, { attrs: { type: 'button', 'aria-pressed': String(Boolean(on)), disabled }, text: label, on: { click: () => { fn(); saveState(); haptic('select'); render(); } } });
  }
  const stat = (v, k) => h('div.xp-stat', {}, [h('b.xp-stat__v', { text: v }), h('span.xp-stat__k.xp-mono', { text: k })]);
  function row(m) {
    const pr = tables ? M.priceRange(m, tables) : null;
    const netText = m.networks.length ? `${m.networks.slice(0, 2).map(M.netLabel).join(', ')}${m.networks.length > 2 ? ` +${m.networks.length - 2}` : ''}` : 'no readable 402';
    const badges = [];
    if (m.flags.length) badges.push(pill(`${m.flags.length} pattern flag${m.flags.length === 1 ? '' : 's'}`, 'hold'));
    if (m.statement) badges.push(pill(`statement ${m.statement.status}`, m.statement.status === 'valid' ? 'ok' : 'hold'));
    if (!m.listedNow) badges.push(pill('not listed now', 'mute'));
    return h('li', {}, [h('button.xp-row', { attrs: { type: 'button' }, on: { click: () => { haptic('light'); go(slugOf(m.host)); } } }, [
      h('span.xp-mono.xp-avatar', { text: m.host.replace(/^(www|api|x402|mcp|pay)\./, '').slice(0, 1).toUpperCase(), attrs: { 'aria-hidden': 'true' } }),
      h('span.xp-row__main', {}, [h('span.xp-row__title', { text: m.host }), h('span.xp-row__sub', { text: `${m.endpoints.length} endpoint${m.endpoints.length === 1 ? '' : 's'} · ${netText}` }), badges.length ? h('span.xp-row__badges', {}, badges) : null]),
      h('span.xp-row__aside', {}, [h('span.xp-row__price.xp-num', { text: pr ? (pr.min === pr.max ? M.fmtUsd(pr.min) : `${M.fmtUsd(pr.min)}–${M.fmtUsd(pr.max)}`) : tables ? '—' : '' }), icon('chevron')]),
    ])]);
  }

  /* ---------------- one merchant ---------------- */
  function renderDetail(m) {
    const back = h('button.xp-back', { attrs: { type: 'button', 'aria-label': 'Back to merchants' }, on: { click: () => go(null) } }, [icon('back'), h('span', { text: 'Merchants' })]);
    if (tg.inTelegram) back.classList.add('is-native');
    const head = h('header.xp-head.xp-head--detail', {}, [
      back,
      h('div.xp-hero', {}, [
        h('span.xp-mono.xp-avatar.xp-avatar--l', { text: m.host.replace(/^(www|api|x402|mcp|pay)\./, '').slice(0, 1).toUpperCase(), attrs: { 'aria-hidden': 'true' } }),
        h('div', {}, [h('h1.xp-title.xp-title--host', { text: m.host }), h('p.xp-mute.xp-mono', { text: `${m.endpoints.length} endpoint${m.endpoints.length === 1 ? '' : 's'} · last probe ${fmtTime(m.lastProbeAt) || 'none'}` })]),
      ]),
      h('div.xp-row__badges', {}, [
        pill(m.listedNow ? 'listed now' : 'not listed in the latest crawl', m.listedNow ? 'gold' : 'mute'),
        m.statement ? pill(`merchant statement: ${m.statement.status}`, m.statement.status === 'valid' ? 'ok' : 'hold') : pill('no statement check in this index', 'mute'),
        m.flags.length ? pill(`${m.flags.length} pattern flag${m.flags.length === 1 ? '' : 's'}`, 'hold') : pill('no pattern flag', 'mute'),
      ]),
    ]);
    const body = h('div.xp-stack');
    clear(view).append(head, body);
    rise(head);
    body.append(verdictCard(m));
    body.append(h('h2.xp-h2', {}, ['What it ', h('em', { text: 'asked for' })]));
    m.endpoints.forEach((ep, i) => body.append(rise(endpointCard(m, ep), 60 + i * 40)));
    if (m.payToFacts.length) body.append(h('h2.xp-h2', {}, ['Pay-to on ', h('em', { text: 'Base' })]), payToCard(m));
    if (m.flags.length) body.append(flagsCard(m));
    body.append(h('p.xp-foot', { text: String(index.disclaimer ?? '').slice(0, 600) }));
  }

  function verdictCard(m) {
    const card = h('section.xp-card.xp-card--gold.xp-verdict', { attrs: { 'aria-live': 'polite' } });
    if (!tables || !createEngine) { card.append(loading('Loading leeway-mcp\'s policy engine…')); return card; }
    // the first option Leeway pays in, in the merchant's own order (as x402_pay picks), from endpoints with a readable 402
    let pick = null, firstWhy = null;
    for (const ep of m.endpoints) for (const o of ep.options) {
      const v = M.optionVerdict(o, tables, { version: ep.lastProbe.version });
      if (v.payable && !pick) pick = { ep, o, v };
      if (!v.payable && !firstWhy) firstWhy = v.why;
    }
    const L = tables.limits ?? {};
    const limitsLine = `Default limits: $${L.microAllowanceUsd} micro-allowance, $${L.perTxLimitUsd} per payment, $${L.dailyLimitUsd} a day, hard cap $${L.hardCapUsd}. Nothing spent today, no grants, sessions or policy file.`;
    card.append(h('p.xp-kicker', { text: 'Would Leeway pay this under default limits?' }));
    if (!pick) {
      card.append(h('div.xp-verdict__top', {}, [stamp('Refuses', 'no'), h('div', {}, [h('p.xp-h3', { text: m.endpoints.some((e) => e.options.length) ? 'No option Leeway pays in' : 'No readable 402 in the last probe' }), h('p.xp-mute', { text: firstWhy ?? 'The index holds no payment options for this host: x402_pay would have nothing to sign.' })])]));
      card.append(h('p.xp-fine', { text: 'x402_pay refuses an option it does not pay before anything is signed, and records the refusal (x402_unsupported).' }));
      return card;
    }
    let d;
    try { d = M.defaultDecision(createEngine, { usd: pick.v.usd, host: m.host, payTo: pick.o.payTo, now: now() }); } catch (e) { card.append(h('p.xp-mute', { text: `The engine could not decide: ${String(e?.message ?? e).slice(0, 120)}` })); return card; }
    const w = M.DECISION_WORDS[d.decision] ?? M.DECISION_WORDS.needs_approval;
    card.append(h('div.xp-verdict__top', {}, [stamp(w.word, w.tone), h('div', {}, [
      h('p.xp-h3', { text: w.line }),
      h('p.xp-mute', { text: `${M.fmtUsd(pick.v.usd)} in ${pick.v.symbol} on ${pick.v.chain} for ${pick.ep.path}` }),
    ])]));
    card.append(h('ul.xp-reasons', {}, d.reasons.map((r) => h('li', {}, [icon(d.decision === 'allow' ? 'check' : d.decision === 'deny' ? 'x' : 'alert'), h('span', { text: r })]))));
    card.append(h('p.xp-fine', { text: `${limitsLine} leeway-mcp's own policy engine decided this on this phone.` }));
    card.append(h('p.xp-fine', { text: 'Not run here: the live 402 (the merchant may ask for something else today), the on-chain check of the pinned token, and the reputation lookup x402_pay makes before it signs.' }));
    const actions = h('div.xp-actions', {}, [
      h('button.xp-btn.xp-btn--gold', { attrs: { type: 'button' }, on: { click: () => { haptic('medium'); if (typeof ctx.nav === 'function') ctx.nav(M.checkRoute(pick.ep.key)); } } }, [icon('shield'), h('span', { text: 'Check this merchant' })]),
    ]);
    card.append(actions);
    return card;
  }

  function endpointCard(m, ep) {
    const lp = ep.lastProbe;
    const status = !lp.at ? 'never probed' : !lp.reachable ? 'no answer' : lp.status === 402 ? (lp.readable402 ? `402 · x402 v${lp.version ?? '?'}` : '402, requirements unreadable') : `HTTP ${lp.status ?? '?'}`;
    const card = h('article.xp-card.xp-ep');
    card.append(h('div.xp-ep__head', {}, [
      h('p.xp-ep__path.xp-mono', { text: ep.path, attrs: { title: ep.key } }),
      copyBtn(ep.key, 'Copy the endpoint URL', ctx),
    ]));
    card.append(h('div.xp-ep__facts', {}, [
      fact('Last probe', status, lp.status === 402 && lp.readable402 ? 'ok' : lp.reachable ? 'hold' : 'no'),
      fact('When', fmtTime(lp.at) || '—'),
      fact('Answer time', lp.ms != null ? `${lp.ms} ms` : '—'),
      fact('Probes 7 days', ep.probes7d != null ? String(ep.probes7d) : '—'),
      fact('Up 7 days', ep.uptime7d != null ? `${Math.round(ep.uptime7d * 100)}%` : '—'),
      fact('Listed by', ep.sources.join(', ') || '—'),
    ]));
    if (ep.options.length) {
      card.append(h('p.xp-label.xp-mono', { text: `Advertised options · ${fmtTime(ep.optionsAt) || 'last readable 402'}` }));
      card.append(h('ul.xp-opts', {}, ep.options.map((o) => {
        const v = tables ? M.optionVerdict(o, tables, { version: lp.version }) : null;
        const usd = tables ? M.usdOf(o, tables) : null;
        return h('li.xp-opt', {}, [
          h('div.xp-opt__top', {}, [
            h('span.xp-opt__price.xp-num', { text: usd ? `${M.fmtUsd(usd.usd)} ${usd.symbol}` : M.rawAmount(o) }),
            v ? pill(v.payable ? 'Leeway pays in this' : 'Leeway does not pay this', v.payable ? 'ok' : 'mute') : null,
          ]),
          h('p.xp-opt__line.xp-mono', { text: `${o.scheme || '?'} · ${M.netLabel(o.network)} · ${usd ? usd.chain : M.shortAddr(o.asset)}${o.payTo ? ` · to ${M.shortAddr(o.payTo)}` : ''}` }),
          v && !v.payable ? h('p.xp-opt__why', { text: v.why }) : null,
        ]);
      })));
    } else card.append(h('p.xp-mute', { text: 'No payment options recorded for this endpoint.' }));
    if (ep.prices.length) {
      card.append(h('p.xp-label.xp-mono', { text: 'Observed cost range (index method 2.1.0)' }));
      card.append(h('ul.xp-opts', {}, ep.prices.map((p) => { const lo = tables ? M.usdOf({ ...p, amount: p.min }, tables) : null, hi = tables ? M.usdOf({ ...p, amount: p.max }, tables) : null; return h('li.xp-opt', {}, [h('p.xp-opt__line.xp-mono', { text: `${M.netLabel(p.network)} · ${lo && hi ? `${M.fmtUsd(lo.usd)}–${M.fmtUsd(hi.usd)} ${lo.symbol}` : `${M.groupDigits(p.min)}–${M.groupDigits(p.max)} base units, no USD value`} · ${fmtDay(p.first)}–${fmtDay(p.last)}` })]); })));
    }
    card.append(historyStrip(ep));
    card.append(h('div.xp-actions', {}, [h('button.xp-btn', { attrs: { type: 'button' }, on: { click: () => { haptic('light'); if (typeof ctx.nav === 'function') ctx.nav(M.checkRoute(ep.key)); } } }, [icon('shield'), h('span', { text: 'Check this endpoint' })])]));
    return card;
  }
  const fact = (k, v, tone = '') => h('div.xp-fact', {}, [h('span.xp-fact__k.xp-mono', { text: k }), h(`span.xp-fact__v${tone ? `.xp-tone--${tone}` : ''}`, { text: v })]);

  function historyStrip(ep) {
    const hs = M.historyOf(ep);
    const wrap = h('div.xp-hist');
    wrap.append(h('p.xp-label.xp-mono', { text: `Probe history · ${hs.length} probe${hs.length === 1 ? '' : 's'} kept · cost changes 30 days: ${ep.priceChanges30d ?? '—'} · pay-to changes: ${ep.payToChanges30d ?? '—'}` }));
    const strip = h('ol.xp-hist__strip', { attrs: { 'aria-label': 'Probes, oldest first' } });
    for (const x of hs) {
      const tone = !x.up ? 'no' : x.status === 402 ? 'ok' : 'hold';
      strip.append(h(`li.xp-hist__dot.xp-tone-bg--${tone}${x.priceChanged ? '.is-cost' : ''}${x.payToChanged ? '.is-payto' : ''}`, { attrs: { title: `${fmtTime(x.at)} · ${x.up ? `HTTP ${x.status}` : 'no answer'}${x.ms != null ? ` · ${x.ms} ms` : ''}${x.priceChanged ? ' · cost changed' : ''}${x.payToChanged ? ' · pay-to changed' : ''}` } }));
    }
    wrap.append(strip);
    const changes = hs.filter((x) => x.priceChanged || x.payToChanged);
    wrap.append(h('p.xp-fine', { text: changes.length ? changes.map((x) => `${fmtTime(x.at)}: ${[x.priceChanged && 'advertised options changed', x.payToChanged && 'pay-to changed'].filter(Boolean).join(', ')}`).join(' · ') : hs.length > 1 ? 'No change of the advertised options or pay-to between the probes kept.' : 'One probe kept so far: a change shows from the second readable probe on.' }));
    return wrap;
  }

  function payToCard(m) {
    return h('section.xp-card', {}, [
      h('ul.xp-payto', {}, m.payToFacts.map((f) => h('li', {}, [
        h('div.xp-ep__head', {}, [h('p.xp-mono.xp-ep__path', { text: M.shortAddr(f.address), attrs: { title: f.address } }), copyBtn(f.address, 'Copy the address', ctx)]),
        h('div.xp-ep__facts', {}, [
          fact('Age', f.ageDays != null ? `${f.ageIsLowerBound ? 'at least ' : ''}${Math.floor(f.ageDays)} days` : 'unknown'),
          fact('Contract', f.isContract == null ? 'unknown' : f.isContract ? 'yes' : 'no'),
          fact('Payers 24 h', f.payers24h != null ? String(f.payers24h) : '—'),
          fact('Transfers 24 h', f.transfers24h != null ? String(f.transfers24h) : '—'),
        ]),
        h('p.xp-fine', { text: `USDC on Base, as of ${fmtTime(f.asOf) || 'the build'}. Payers can be manufactured: read them with the age and the history, never alone.` }),
      ]))),
    ]);
  }
  function flagsCard(m) {
    const defs = new Map((index.method?.heuristics ?? []).map((x) => [x.id, x.what]));
    return h('section.xp-card', {}, [
      h('p.xp-kicker', { text: 'Pattern flags' }),
      h('ul.xp-reasons', {}, m.flags.map((id) => h('li', {}, [icon('flag'), h('span', { text: `${id}: ${defs.get(id) ?? ''}` })]))),
      h('p.xp-fine', { text: 'A flag means a text pattern was found in what the endpoint itself served, not that anyone did anything wrong. A missing flag says nothing.' }),
    ]);
  }

  return {
    onRoute(route) { const s = route?.sub?.[0] ?? null; if (s !== sub) { sub = s; render(); } },
    unmount() { alive = false; clearInterval(ticker); try { ac?.abort(); } catch { /* ignore */ } try { tg.backButton?.(null); } catch { /* ignore */ } clear(root); root.classList.remove('scr-merchants'); },
  };
}

function loading(text) { return h('div.xp-loading', {}, [h('i.xp-spin', { attrs: { 'aria-hidden': 'true' } }), h('p.xp-mute', { text })]); }

export default { meta, mount };
