// x402 Radar views of the Merchants screen (#/merchants, #/merchants/<host>): the live answers of the crew service
// (/app-api/radar/*). Every figure on screen is one the service measured with an unpaid probe; "last checked" is on every
// row and endpoint; a failed probe is shown as failed, in words, never hidden; the order is A to Z unless the reader
// sorts, and a sort says it is not a rating. "Would Leeway pay this?" is leeway-mcp's own policy engine on this phone.
import { h, svg, clear, icon, pill, stamp, rise, copyBtn } from './dom.js';
import * as R from './radar-model.js';
import * as M from './model.js';

const SEGS = [{ id: 'all', label: 'All' }, { id: 'watching', label: 'Watching' }, { id: 'changes', label: 'Changes' }];

/**
 * @param {object} env
 * @param {object} env.ctx        the shell's ctx (ctx.api, ctx.nav, ctx.ui, ctx.tg)
 * @param {HTMLElement} env.view  where to render
 * @param {object} env.summary    GET radar/summary
 * @param {object} env.state      persisted reader choices (seg, sort, q, valid, payable, changed)
 * @param {Function} env.save     persists env.state
 * @param {Function} env.go       (slug|null) -> navigates (list or one merchant)
 * @param {Function} env.tools    () -> { tables, createEngine } once leeway-mcp's engine is loaded, else null
 * @param {Function} env.onTools    (fn) -> fn is called once the engine is loaded
 * @param {Function} env.now, env.haptic, env.scroller
 */
export function createRadarView(env) {
  const { ctx, view, state, save, go, now, haptic } = env;
  let summary = env.summary;
  const details = new Map();
  let events = null, watchInfo = null, current = null, busy = false;
  const watching = () => new Set(summary.watching || []);
  const toast = (m, kind = 'ok') => { try { ctx.ui?.toast?.(m, { kind }); } catch { /* no toast */ } };
  const api = (p, o) => ctx.api(`radar/${p}`, o);

  /* ---------------- data ---------------- */
  async function detail(host, { fresh = false } = {}) {
    if (!fresh && details.has(host)) return details.get(host);
    const d = await api(`merchant/${encodeURIComponent(host)}`);
    details.set(host, d);
    return d;
  }
  async function loadWatches() { watchInfo = await api('watches'); summary = { ...summary, watching: watchInfo.hosts.filter((x) => x.listed).map((x) => x.host) }; return watchInfo; }
  /** Called every minute by the screen: a new refresh on the server re-renders what is on screen. */
  async function tick() {
    let s;
    try { s = await api('summary'); } catch { return false; }
    const changed = (s.cycle?.finishedAt || '') !== (summary.cycle?.finishedAt || '') || s.paused !== summary.paused;
    summary = s;
    if (!changed) return false;
    details.clear(); events = null;
    if (current === null) renderList(); else renderDetail(current, { keepScroll: true });
    return true;
  }

  /* ---------------- small pieces ---------------- */
  const statusDot = (status) => h(`span.xp-dot.xp-dot--${(R.STATUS_WORDS[status] || R.STATUS_WORDS.unchecked).tone}`, { attrs: { 'aria-hidden': 'true' } });
  const avatar = (host, status, big = false) => h(`span.xp-mono.xp-avatar.xp-avatar--dot${big ? '.xp-avatar--l' : ''}`, { attrs: { 'aria-hidden': 'true' } }, [host.replace(/^(www|api|x402|mcp|pay)\./, '').slice(0, 1).toUpperCase(), statusDot(status)]);
  function sparkline(row) {
    const W = 84, H = 26;
    const p = R.sparkPath(row.spark || [], W, H);
    const kids = [];
    if (p.line) kids.push(svg('path.xp-spark__line', { attrs: { d: p.line } }));
    for (const d of p.dots) kids.push(svg('circle.xp-spark__chg', { attrs: { cx: d.x, cy: d.y, r: 2.2 } }));
    if (p.last) kids.push(svg('circle.xp-spark__now', { attrs: { cx: p.last.x, cy: p.last.y, r: 2.6 } }));
    if (!p.line) kids.push(svg('path.xp-spark__none', { attrs: { d: `M3 ${H / 2}H${W - 3}` } }));
    const rib = (row.ribbon || []).map((b, i, a) => svg(`rect.xp-rib--${['none', 'ok', 'mix', 'no'][b] || 'none'}`, { attrs: { x: (i * W) / a.length + 0.4, y: 0, width: Math.max(1, W / a.length - 0.8), height: 3, rx: 1 } }));
    return h('span.xp-spark', { attrs: { role: 'img', 'aria-label': p.line ? `Cost over 7 days, ${p.lo === p.hi ? 'unchanged' : 'changed'}` : 'No valid 402 in 7 days' } }, [
      svg('svg.xp-spark__svg', { attrs: { viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true', focusable: 'false' } }, kids),
      svg('svg.xp-spark__rib', { attrs: { viewBox: `0 0 ${W} 3`, 'aria-hidden': 'true', focusable: 'false', preserveAspectRatio: 'none' } }, rib),
    ]);
  }
  const stat = (v, k) => h('div.xp-stat', {}, [h('b.xp-stat__v', { text: v }), h('span.xp-stat__k.xp-mono', { text: k })]);
  const fact = (k, v, tone = '') => h('div.xp-fact', {}, [h('span.xp-fact__k.xp-mono', { text: k }), h(`span.xp-fact__v${tone ? `.xp-tone--${tone}` : ''}`, { text: v })]);
  function livePill() {
    const off = !summary.on, paused = summary.paused, sample = summary.sample === true;
    return h(`span.xp-live${paused || off || sample ? '.is-off' : ''}`, {}, [h('i.xp-live__dot', { attrs: { 'aria-hidden': 'true' } }), h('span', { text: sample ? 'Sample' : off ? 'Off' : paused ? 'Paused' : 'Live' })]);
  }

  /* ---------------- the list ---------------- */
  function renderList() {
    current = null;
    const rows = summary.merchants || [];
    const c = summary.cycle;
    const validEndpoints = rows.reduce((n, m) => n + (m.valid | 0), 0);
    const changes = rows.reduce((n, m) => n + (m.changes7d | 0), 0);
    const head = h('header.xp-head', {}, [
      // review 18ba F9: "live" and "right now" only while the probes are live; the sample and a paused or off service say what they are
      ...(summary.sample === true
        ? [h('p.xp-kicker', { text: 'x402 Market · sample data' }), h('h1.xp-title', {}, ['Who your agents ', h('em', { text: 'could pay.' })]),
          h('p.xp-lede', { text: 'Made-up merchants (example.* hosts) that show what this screen does: what each paid API asks, whether its 402 is valid, and what changed.' })]
        : !summary.on || summary.paused
          ? [h('p.xp-kicker', { text: 'x402 Market · unpaid probes' }), h('h1.xp-title', {}, ['Who your agents ', h('em', { text: 'could pay.' })]),
            h('p.xp-lede', { text: 'Paid APIs in Leeway\'s x402 index as Leeway last checked them without paying: what each asked, whether its 402 was valid, and what changed.' })]
          : [h('p.xp-kicker', { text: 'x402 Market · live, unpaid probes' }), h('h1.xp-title', {}, ['Who your agents could pay, ', h('em', { text: 'right now.' })]),
            h('p.xp-lede', { text: 'Every paid API in Leeway\'s x402 index, checked by Leeway itself without paying: what it asks now, whether its 402 is valid, and what changed.' })]),
    ]);
    const live = h('section.xp-card.xp-card--gold.xp-livecard', {}, [
      h('div.xp-livecard__top', {}, [livePill(), h('span.xp-mono.xp-mute.xp-small', { text: `every ${summary.cadenceMin} min · ${summary.following?.endpoints ?? 0} endpoints` })]),
      h('div.xp-index__row', {}, [stat(String(rows.length), 'hosts'), stat(String(validEndpoints), 'valid 402 now'), stat(String(changes), 'changes 7 days')]),
      h('p.xp-index__meta', {}, [icon('clock'), h('span', { text: c ? `Last refresh ${R.hhmm(c.finishedAt)} (${R.ago(c.finishedAt, now())}) · ${c.probed} probed, ${c.valid} valid, ${c.failed} failed${summary.nextAt && !summary.paused ? ` · next about ${R.hhmm(summary.nextAt)}` : ''}` : 'No refresh yet: the first one starts shortly after the service starts.' })]),
      summary.paused ? h('p.xp-note.xp-note--hold', {}, [icon('alert'), h('span', { text: 'Probing is paused on the server. What you see is from the last refresh.' })]) : null,
      h('p.xp-fine', { text: `Endpoints from Leeway's open x402 index${summary.index?.generatedAt ? ` (built ${R.dayTime(summary.index.generatedAt).slice(0, 10)})` : ''}. x402 Market sends one GET per endpoint with no payment header, never follows a redirect and never pays.` }),
    ]);
    const mine = watching();
    const seg = h('div.xp-seg', { attrs: { role: 'tablist', 'aria-label': 'x402 Market views' } }, SEGS.map((s) => h(`button.xp-seg__b${state.seg === s.id ? '.is-on' : ''}`, {
      attrs: { type: 'button', role: 'tab', 'aria-selected': String(state.seg === s.id) },
      text: s.id === 'watching' ? `Watching · ${mine.size}` : s.label,
      on: { click: () => { state.seg = s.id; save(); haptic('select'); renderList(); } },
    })));
    clear(view).append(head, live, seg);
    [head, live].forEach((n, i) => rise(n, i * 60));
    if (state.seg === 'changes') { view.append(changesPane()); }
    else {
      if (state.seg === 'watching') view.append(watchPane());
      view.append(...listPane(rows, state.seg === 'watching' ? mine : null));
    }
    view.append(h('p.xp-foot', { text: 'Facts from unpaid probes, not ratings or endorsements. A merchant can answer differently to a paying agent; Leeway checks the live 402 again before it signs anything.' }));
  }

  function listPane(rows, only) {
    const search = h('input.xp-search__in', { attrs: { type: 'search', placeholder: 'Search a host', 'aria-label': 'Search merchants', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', enterkeyhint: 'search', maxlength: 120 } });
    search.value = state.q || '';
    search.addEventListener('input', () => { state.q = search.value; save(); paint(); });
    const chip = (label, key) => h(`button.xp-chip${state[key] ? '.is-on' : ''}`, { attrs: { type: 'button', 'aria-pressed': String(Boolean(state[key])) }, text: label, on: { click: (ev) => { state[key] = !state[key]; save(); haptic('select'); ev.currentTarget.classList.toggle('is-on', state[key]); ev.currentTarget.setAttribute('aria-pressed', String(state[key])); paint(); } } });
    const tempCount = rows.filter((m) => M.isTemporaryHost(m.host)).length;
    const filters = h('div.xp-chips', { attrs: { role: 'group', 'aria-label': 'Filters' } }, [chip('Valid now', 'valid'), chip('Leeway pays in', 'payable'), chip('Changed this week', 'changed'), tempCount ? chip(`Temporary hosts · ${tempCount}`, 'temp') : null]);
    const sorts = h('div.xp-chips.xp-sorts', { attrs: { role: 'group', 'aria-label': 'Order' } }, [h('span.xp-sorts__k', {}, [icon('sort')]), ...R.SORTS.map((s) => h(`button.xp-chip${state.sort === s.id ? '.is-on' : ''}`, { attrs: { type: 'button', 'aria-pressed': String(state.sort === s.id) }, text: s.label, on: { click: () => { state.sort = s.id; save(); haptic('select'); [...sorts.querySelectorAll('.xp-chip')].forEach((b, i) => { const on = R.SORTS[i].id === s.id; b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', String(on)); }); paint(); } } }))]);
    const count = h('p.xp-count.xp-mono');
    const list = h('ul.xp-list', { attrs: { 'aria-label': 'Merchants' } });
    function paint() {
      const shown = R.sortRows(R.filterRows(rows, { q: state.q, valid: state.valid, payable: state.payable, changed: state.changed, watching: only, hideTemporary: !state.temp }), state.sort);
      count.textContent = `${shown.length} of ${only ? only.size : rows.length} hosts · ${R.sortNote(state.sort)}${tempCount && !state.temp && !only ? ` · ${tempCount} temporary host${tempCount === 1 ? '' : 's'} hidden` : ''}`;
      clear(list);
      if (!shown.length) list.append(h('li.xp-empty', {}, [h('p', { text: only && !only.size ? 'You watch no merchant yet.' : 'No host matches.' }), h('p.xp-mute', { text: only && !only.size ? 'Open one and tap "Watch this merchant".' : 'Clear a filter or the search.' })]));
      shown.forEach((m, i) => list.append(rise(row(m), Math.min(i, 12) * 22)));
    }
    paint();
    return [h('div.xp-search', {}, [icon('search'), search]), filters, sorts, count, list];
  }

  function row(m) {
    const st = R.STATUS_WORDS[m.status] || R.STATUS_WORDS.unchecked;
    const badges = [];
    if (watching().has(m.host)) badges.push(pill('watching', 'gold'));
    if (m.status !== 'valid') badges.push(pill(st.word, st.tone));
    if (m.changes7d) badges.push(pill(`${m.changes7d} change${m.changes7d === 1 ? '' : 's'} · 7 d`, 'hold'));
    return h('li', {}, [h('button.xp-row.xp-rrow', { attrs: { type: 'button', 'aria-label': `${m.host}, ${st.word}, ${R.costText(m.cost)}` }, data: { host: m.host }, on: { click: () => { haptic('light'); go(R.slugOf(m.host)); } } }, [
      avatar(m.host, m.status),
      h('span.xp-row__main', {}, [
        h('span.xp-row__title', { text: m.host }),
        h('span.xp-row__sub', { text: `${m.endpoints} endpoint${m.endpoints === 1 ? '' : 's'} · checked ${R.ago(m.lastCheckedAt, now())}` }),
        badges.length ? h('span.xp-row__badges', {}, badges) : null,
      ]),
      h('span.xp-rrow__aside', {}, [h('span.xp-row__price.xp-num', { text: R.costText(m.cost) }), sparkline(m)]),
    ])]);
  }

  function changesPane() {
    const box = h('section.xp-stack');
    const paint = () => {
      clear(box);
      if (!events) { box.append(loading('Reading the changes…')); return; }
      if (!events.length) { box.append(h('div.xp-card', {}, [h('p.xp-h3', { text: 'No change in the last 7 days.' }), h('p.xp-mute', { text: 'A change shows here when an endpoint asks a different cost, names another pay-to, adds or withdraws an option, or stops answering with a valid 402.' })])); return; }
      box.append(h('ul.xp-events', { attrs: { 'aria-label': 'Changes, newest first' } }, events.map((e) => eventItem(e, true))));
    };
    if (!events) api('events').then((r) => { events = r.events || []; paint(); }).catch((e) => { clear(box).append(h('p.xp-note.xp-note--no', {}, [icon('alert'), h('span', { text: String(e?.message || 'The changes could not be read.').slice(0, 160) })])); });
    paint();
    return box;
  }
  function eventItem(e, withHost) {
    const tone = e.type === 'down' ? 'no' : e.type === 'back' ? 'ok' : 'hold';
    const lines = e.type === 'terms' ? (e.lines || []) : e.type === 'down' ? [`${e.path}: ${R.KIND_WORDS[e.kind]?.line ?? 'stopped answering'} twice in a row${e.why ? ` (${R.whyText(e.why)})` : ''}`] : [`${e.path}: a valid 402 again`];
    const title = e.type === 'terms' ? 'Terms changed' : e.type === 'down' ? 'Stopped answering with a valid 402' : 'Back';
    return h('li.xp-event', {}, [
      h(`span.xp-event__mark.xp-tone-bg--${tone}`, { attrs: { 'aria-hidden': 'true' } }),
      h('div.xp-event__main', {}, [
        h('p.xp-event__top', {}, [h('b', { text: title }), h('span.xp-mono.xp-mute', { text: ` · ${R.ago(e.at, now())}` })]),
        withHost ? h('button.xp-event__host.xp-mono', { attrs: { type: 'button' }, text: e.host, on: { click: () => { haptic('light'); go(R.slugOf(e.host)); } } }) : null,
        ...lines.map((l) => h('p.xp-event__line', { text: l })),
      ]),
    ]);
  }

  function watchPane() {
    const box = h('section.xp-card.xp-watchcard');
    const paint = () => {
      clear(box);
      box.append(h('p.xp-kicker', { text: 'Alerts from @LeewayProBot' }));
      if (!watchInfo) { box.append(loading('Reading your watch list…')); return; }
      const a = watchInfo.alerts;
      box.append(h('p.xp-h3', { text: watchInfo.hosts.length ? `You watch ${watchInfo.hosts.length} of at most ${watchInfo.max} merchants` : 'Watch the merchants your agents use' }));
      box.append(alertLine(a));
      box.append(h('p.xp-fine', { text: 'x402 Market keeps your Telegram id and the hosts you watch in its own file, only while you watch something. "Stop watching everything" or /delete in @LeewayProBot removes them.' }));
      if (watchInfo.hosts.length) {
        const acts = h('div.xp-actions');
        if (a.on) acts.append(h('button.xp-btn.xp-btn--sm', { attrs: { type: 'button' }, text: a.account ? 'Pause alerts' : 'Resume alerts', on: { click: () => act(() => api('alerts', { method: 'POST', body: { on: !a.account } }), a.account ? 'Alerts paused' : 'Alerts on') } }));
        acts.append(h('button.xp-btn.xp-btn--sm', { attrs: { type: 'button' }, text: 'Stop watching everything', on: { click: () => act(() => api('watches', { method: 'DELETE' }), 'Watch list cleared') } }));
        box.append(acts);
      }
    };
    const act = async (fn, ok) => { if (busy) return; busy = true; try { watchInfo = await fn(); summary = { ...summary, watching: watchInfo.hosts.filter((x) => x.listed).map((x) => x.host) }; haptic('success'); toast(ok); renderList(); } catch (e) { haptic('error'); toast(String(e?.message || 'That did not work.').slice(0, 120), 'no'); } finally { busy = false; } };
    if (!watchInfo) loadWatches().then(() => { if (current === null && state.seg === 'watching') renderList(); }).catch(() => { watchInfo = { hosts: [], alerts: { on: false, account: false, blocked: false, last: null }, max: 20 }; paint(); });
    paint();
    return box;
  }
  function alertLine(a) {
    if (!a.on) return h('p.xp-note', {}, [icon('bell'), h('span', { text: 'Telegram alerts are off on this server. Watched merchants are still marked in your list.' })]);
    if (a.blocked) return h('p.xp-note.xp-note--no', {}, [icon('alert'), h('span', { text: 'Telegram refused the last alert. Open @LeewayProBot, press Start, then tap "Watch this merchant" again.' })]);
    if (a.account === false) return h('p.xp-note.xp-note--hold', {}, [icon('bell'), h('span', { text: 'Alerts are paused for your account.' })]);
    const last = a.last ? ` Last alert ${R.ago(a.last.at, now())}: ${a.last.result === 'sent' ? 'delivered' : a.last.result === 'capped' ? 'not sent (daily limit of alerts reached)' : 'not delivered'}.` : '';
    return h('p.xp-note', {}, [icon('bell'), h('span', { text: `On: a message when a watched merchant changes its cost per call, pay-to or options.${last}` })]);
  }

  /* ---------------- one merchant ---------------- */
  async function renderDetail(host, { keepScroll = false } = {}) {
    current = host;
    const row0 = (summary.merchants || []).find((m) => m.host === host);
    if (!keepScroll) clear(view).append(backBtn(), loading(`Reading ${host}…`));
    let d;
    try { d = await detail(host, { fresh: keepScroll }); } catch (e) {
      if (current !== host) return;
      clear(view).append(backBtn(), h('div.xp-card.xp-error', {}, [h('p.xp-h3', { text: 'This merchant could not be read.' }), h('p.xp-mute', { text: String(e?.message || '').slice(0, 160) })]));
      return;
    }
    if (current !== host) return;
    const st = R.STATUS_WORDS[row0?.status] || R.STATUS_WORDS.unchecked;
    const last = d.endpoints.map((e) => e.last?.at).filter(Boolean).sort().pop() || null;
    const head = h('header.xp-head.xp-head--detail', {}, [
      backBtn(),
      h('div.xp-hero', {}, [avatar(host, row0?.status || 'unchecked', true), h('div', {}, [h('h1.xp-title.xp-title--host', { text: host }), h('p.xp-mute.xp-mono', { text: `${d.endpoints.length} endpoint${d.endpoints.length === 1 ? '' : 's'} · checked ${R.ago(last, now())}` })])]),
      h('div.xp-row__badges', {}, [pill(st.word, st.tone), watching().has(host) ? pill('watching', 'gold') : null, row0 && Number.isFinite(row0.uptime7d) ? pill(`answers 7 d · ${R.pct(row0.uptime7d)}`, 'mute') : null]),
    ]);
    const body = h('div.xp-stack');
    body.append(watchCard(host), verdictCard(d), chartCard(d));
    body.append(h('h2.xp-h2', {}, ['Endpoints, ', h('em', { text: 'live' })]));
    d.endpoints.forEach((ep, i) => body.append(rise(endpointCard(host, ep), 40 + i * 30)));
    if (d.events.length) body.append(h('h2.xp-h2', {}, ['What ', h('em', { text: 'changed' })]), h('section.xp-card', {}, [h('ul.xp-events', {}, d.events.slice(0, 20).map((e) => eventItem(e, false)))]));
    body.append(h('p.xp-foot', { text: `x402 Market checks every ${d.cadenceMin} minutes without paying (User-Agent "LeewayRadar/1"). A failed probe is shown as failed. Facts, not a rating or an endorsement.` }));
    const sc = keepScroll ? env.scroller?.() : null;
    const y = sc ? sc.scrollTop : 0;
    clear(view).append(head, body);
    if (sc) sc.scrollTop = y;
    else rise(head);
  }
  function backBtn() {
    const b = h('button.xp-back', { attrs: { type: 'button', 'aria-label': 'Back to x402 Market' }, on: { click: () => go(null) } }, [icon('back'), h('span', { text: 'x402 Market' })]);
    if (ctx.tg?.inTelegram) b.classList.add('is-native');
    return b;
  }

  function watchCard(host) {
    const card = h('section.xp-card.xp-watchcard');
    const on = watching().has(host);
    const paint = () => {
      clear(card);
      const isOn = watching().has(host);
      card.append(h('div.xp-watch__top', {}, [h('span.xp-watch__ico', {}, [icon('bell')]), h('div', {}, [
        h('p.xp-h3', { text: isOn ? 'Watching this merchant' : 'Watch this merchant' }),
        h('p.xp-mute.xp-small', { text: isOn ? 'You get a message from @LeewayProBot when its cost per call, pay-to or options change.' : 'Get a message from @LeewayProBot when its cost per call, pay-to or options change.' }),
      ])]));
      if (watchInfo) card.append(alertLine(watchInfo.alerts));
      card.append(h('div.xp-actions', {}, [
        isOn
          ? h('button.xp-btn.xp-btn--block', { attrs: { type: 'button' }, text: 'Stop watching', on: { click: () => toggle(false) } })
          : h('button.xp-btn.xp-btn--gold.xp-btn--block', { attrs: { type: 'button' }, on: { click: () => toggle(true) } }, [icon('bell'), h('span', { text: 'Watch this merchant' })]),
      ]));
    };
    async function toggle(want) {
      if (busy) return;
      busy = true;
      try {
        watchInfo = want ? await api('watches', { method: 'POST', body: { host } }) : await api(`watches/${encodeURIComponent(host)}`, { method: 'DELETE' });
        summary = { ...summary, watching: watchInfo.hosts.filter((x) => x.listed).map((x) => x.host) };
        haptic(want ? 'success' : 'light');
        toast(want ? 'Watching' : 'Stopped watching');
      } catch (e) { haptic('error'); toast(String(e?.message || 'That did not work.').slice(0, 140), 'no'); }
      finally { busy = false; paint(); }
    }
    if (!watchInfo && on) loadWatches().then(paint).catch(() => {});
    paint();
    return card;
  }

  function verdictCard(d) {
    const card = h('section.xp-card.xp-card--gold.xp-verdict', { attrs: { 'aria-live': 'polite' } });
    card.append(h('p.xp-kicker', { text: 'Would Leeway pay this under default limits?' }));
    const t = env.tools();
    if (!t && env.toolsFailed?.()) { card.append(h('p.xp-mute', { text: 'leeway-mcp\'s policy engine did not load on this phone, so this is not decided here. Check this merchant instead.' })); return card; }
    if (!t) { card.append(loading('Loading leeway-mcp\'s policy engine…')); env.onTools(() => { const n = verdictCard(d); card.replaceWith(n); }); return card; }
    const pick = R.pickForVerdict(d);
    if (!pick) {
      card.append(h('div.xp-verdict__top', {}, [stamp('Refuses', 'no'), h('div', {}, [h('p.xp-h3', { text: 'Nothing Leeway would pay right now' }), h('p.xp-mute', { text: R.noPickReason(d) })])]));
      card.append(h('p.xp-fine', { text: 'x402_pay refuses an option it does not pay before anything is signed, and records the refusal.' }));
      return card;
    }
    let dec;
    try { dec = M.defaultDecision(t.createEngine, { usd: pick.option.usd, host: d.host, payTo: pick.option.payTo, now: now() }); } catch (e) { card.append(h('p.xp-mute', { text: `The engine could not decide: ${String(e?.message ?? e).slice(0, 120)}` })); return card; }
    const w = M.DECISION_WORDS[dec.decision] || M.DECISION_WORDS.needs_approval;
    card.append(h('div.xp-verdict__top', {}, [stamp(w.word, w.tone), h('div', {}, [
      h('p.xp-h3', { text: w.line }),
      h('p.xp-mute', { text: `${R.optionCost(pick.option)} on ${M.chainName(pick.option.chain)} for ${pick.endpoint.path}, as its live 402 asked ${R.ago(pick.endpoint.last?.at, now())}` }),
    ])]));
    card.append(h('ul.xp-reasons', {}, dec.reasons.map((r) => h('li', {}, [icon(dec.decision === 'allow' ? 'check' : dec.decision === 'deny' ? 'x' : 'alert'), h('span', { text: r })]))));
    const L = t.tables.limits || {};
    card.append(h('p.xp-fine', { text: `Default limits: $${L.microAllowanceUsd} micro-allowance, $${L.perTxLimitUsd} per payment, $${L.dailyLimitUsd} a day, hard cap $${L.hardCapUsd}. Nothing spent today, no grants, sessions or policy file. leeway-mcp's own policy engine decided this on this phone.` }));
    card.append(h('p.xp-fine', { text: 'Not run here: the on-chain check of the pinned token and the reputation lookup x402_pay makes before it signs.' }));
    card.append(h('div.xp-actions', {}, [h('button.xp-btn.xp-btn--gold', { attrs: { type: 'button' }, on: { click: () => { haptic('medium'); ctx.nav?.(R.checkRoute(pick.endpoint.key)); } } }, [icon('shield'), h('span', { text: 'Check this merchant' })])]));
    return card;
  }

  function chartCard(d) {
    const withCosts = d.endpoints.filter((e) => e.costs.length);
    const card = h('section.xp-card.xp-chart');
    card.append(h('p.xp-kicker', { text: 'Cost per call · 7 days' }));
    if (!withCosts.length) { card.append(h('p.xp-mute', { text: 'No valid 402 in the last 7 days, so no cost to draw.' })); return card; }
    // Open on the endpoint whose cost moved most (A to Z order of paths otherwise): the change is the news.
    const moves = (e) => e.costs.reduce((n, c, i, a) => n + (i > 0 && (c[1] ?? c[2]) !== (a[i - 1][1] ?? a[i - 1][2]) ? 1 : 0), 0);
    let sel = withCosts.reduce((b, e) => (moves(e) > moves(b) ? e : b), withCosts[0]).key;
    const chips = h('div.xp-chips');
    const plot = h('div.xp-chart__plot');
    const paint = () => {
      const ep = withCosts.find((e) => e.key === sel) || withCosts[0];
      const to = Math.floor(now() / 1000), from = to - 7 * 86_400;
      const W = 320, H = 96;
      const p = R.stepPath(ep.costs, from, to, W, H);
      const fmt = (v) => (p.unit === 'usd' ? R.fmtUsd(v) : `${Math.round(v).toLocaleString('en-US')} base units`);
      const hist = R.historyCells(ep.history);
      const fails = hist.filter((x) => x.kind !== 'valid' && x.kind !== 'robots');
      const xOf = (t) => 6 + ((t - from) / (to - from)) * (W - 12);
      clear(plot).append(
        svg('svg.xp-chart__svg', { attrs: { viewBox: `0 0 ${W} ${H + 12}`, role: 'img', 'aria-label': `Cost of ${ep.path} over 7 days: ${p.changes.length ? `${p.changes.length} change${p.changes.length === 1 ? '' : 's'}` : 'no change'}` } }, [
          svg('path.xp-chart__grid', { attrs: { d: `M6 ${H / 2}H${W - 6}M6 ${H - 6}H${W - 6}M6 6H${W - 6}` } }),
          ...fails.map((f) => svg('rect.xp-chart__fail', { attrs: { x: xOf(f.t) - 0.6, y: H + 4, width: 1.4, height: 6 } })),
          svg('path.xp-chart__line', { attrs: { d: p.line } }),
          ...p.changes.map((c) => svg('circle.xp-chart__chg', { attrs: { cx: c.x, cy: c.y, r: 3.2 } })),
        ]),
        h('div.xp-chart__axis.xp-mono', {}, [h('span', { text: '7 days ago' }), h('span', { text: p.lo === p.hi ? fmt(p.lo) : `${fmt(p.lo)} to ${fmt(p.hi)}` }), h('span', { text: 'now' })]),
        h('p.xp-fine', { text: `${p.changes.length ? p.changes.map((c) => `${R.dayTime(new Date(c.t * 1000).toISOString())}: ${fmt(c.from)} → ${fmt(c.to)}`).join(' · ') : 'No cost change in the probes kept.'}${fails.length ? ` Red ticks: ${fails.length} probe${fails.length === 1 ? '' : 's'} without a valid 402.` : ''}` }),
      );
      [...chips.children].forEach((b) => { const on = b.dataset.key === sel; b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', String(on)); });
    };
    if (withCosts.length > 1) for (const e of withCosts) chips.append(h('button.xp-chip.xp-mono', { attrs: { type: 'button', 'aria-pressed': 'false' }, data: { key: e.key }, text: e.path.length > 28 ? `${e.path.slice(0, 27)}…` : e.path, on: { click: () => { sel = e.key; haptic('select'); paint(); } } }));
    card.append(chips, plot);
    paint();
    return card;
  }

  function endpointCard(host, ep) {
    const k = R.KIND_WORDS[ep.last?.kind] || R.KIND_WORDS.unknown;
    const tone = !ep.last ? 'mute' : ep.last.kind === 'open' && ep.last.http >= 500 ? 'no' : k.tone;
    const card = h('article.xp-card.xp-ep');
    card.append(h('div.xp-ep__head', {}, [h('span.xp-ep__name', {}, [h(`span.xp-dot.xp-dot--${tone}`, { attrs: { 'aria-hidden': 'true' } }), h('p.xp-ep__path.xp-mono', { text: ep.path, attrs: { title: ep.key } })]), copyBtn(ep.key, 'Copy the endpoint URL', ctx)]));
    const lastLine = !ep.last ? 'not checked yet' : `${k.word}${ep.last.http ? ` · HTTP ${ep.last.http}` : ''}`;
    card.append(h('div.xp-ep__facts', {}, [
      fact('Now', lastLine, tone),
      fact('Last checked', ep.last ? `${R.ago(ep.last.at, now())} · ${R.hhmm(ep.last.at)}` : '—'),
      fact('Cost now', ep.validNow && ep.cost ? R.optionCost({ usd: ep.cost.usd, symbol: ep.cost.symbol, amountAtomic: ep.cost.atomic }) : '—'),
      fact('Answer time', ep.last?.ms != null ? `${ep.last.ms} ms` : '—'),
      fact('Answers 7 days', ep.probes7d ? `${R.pct(ep.uptime7d)} of ${ep.probes7d}` : '—'),
      fact('Valid 402 7 days', ep.probes7d ? R.pct(ep.valid7d) : '—'),
    ]));
    if (ep.last && ep.last.kind !== 'valid') card.append(h(`p.xp-note${tone === 'no' ? '.xp-note--no' : '.xp-note--hold'}`, {}, [icon('alert'), h('span', { text: `The last check ${k.line}${ep.last.why ? `: ${R.whyText(ep.last.why)}` : ''}.` })]));
    card.append(strip(ep));
    if (ep.terms) {
      card.append(h('p.xp-label.xp-mono', { text: ep.terms.current ? `Live terms · x402 v${ep.terms.x402Version ?? '?'} · unchanged since ${R.dayTime(ep.terms.since)}` : `Last valid terms, seen ${R.dayTime(ep.terms.seenAt)} (not current)` }));
      card.append(h('ul.xp-opts', {}, ep.terms.options.map((o, i) => h('li.xp-opt', {}, [
        h('div.xp-opt__top', {}, [h('span.xp-opt__price.xp-num', { text: R.optionCost(o) }), pill(o.payable ? (i === ep.terms.settle ? 'Leeway pays this one' : 'Leeway pays in this') : 'Leeway does not pay this', o.payable ? 'ok' : 'mute')]),
        h('p.xp-opt__line.xp-mono', { text: `${o.scheme || '?'}${o.upto ? ' (maximum)' : ''} · ${o.chain ? M.chainName(o.chain) : M.netLabel(o.network)} · ${o.symbol || M.shortAddr(o.asset)}${o.payTo ? ` · to ${M.shortAddr(o.payTo)}` : ''}` }),
        !o.payable && o.problem ? h('p.xp-opt__why', { text: o.problem }) : null,
      ]))));
    }
    card.append(h('div.xp-actions', {}, [h('button.xp-btn', { attrs: { type: 'button' }, on: { click: () => { haptic('light'); ctx.nav?.(R.checkRoute(ep.key)); } } }, [icon('shield'), h('span', { text: 'Check this endpoint' })])]));
    return card;
  }
  function strip(ep) {
    const cells = R.historyCells(ep.history);
    const W = 320, H = 14, n = Math.max(cells.length, 1);
    const w = W / Math.max(n, 48);
    return h('div.xp-hist', {}, [
      h('p.xp-label.xp-mono', { text: `Probes · 7 days · ${cells.length} kept, oldest first` }),
      svg('svg.xp-strip', { attrs: { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': `${cells.filter((c) => c.kind === 'valid').length} valid 402 of ${cells.length} probes` } },
        cells.map((c, i) => svg(`rect.xp-strip--${c.tone}`, { attrs: { x: (i * w + 0.2).toFixed(2), y: 0, width: Math.max(0.6, w - 0.4).toFixed(2), height: H, rx: 0.8 } }))),
    ]);
  }

  return {
    renderList, renderDetail, tick,
    has: (slug) => (summary.merchants || []).some((m) => R.slugOf(m.host) === slug),
    hostOf: (slug) => ((summary.merchants || []).find((m) => R.slugOf(m.host) === slug) || {}).host || null,
    get summary() { return summary; },
  };
}

function loading(text) { return h('div.xp-loading', {}, [h('i.xp-spin', { attrs: { 'aria-hidden': 'true' } }), h('p.xp-mute', { text })]); }
