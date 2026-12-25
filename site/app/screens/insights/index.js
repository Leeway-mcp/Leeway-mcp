// Insights: what your agents spent, where, and what Leeway held or refused. Three sources, all read on this phone:
// the paired Leeway's signed state (Owner Console), a ledger.jsonl or ledger export the owner opens or pastes, or a
// labelled sample. Nothing is uploaded: the only things that leave are the card or the files the owner shares himself.
import { h, header, section, badge, card, button, row, list, empty, segmented, skeleton, amount } from '../../ds/ui.js';
import { anim } from '../../ui/fx.js';
import * as M from './model.js';
import { dayBars, rankBars, splitMeter, budgetMeter, table, dayLabel } from './charts.js';
import { consoleDeps, readLive } from './live.js';

export const meta = {
  id: 'insights', title: 'Insights', icon: 'console', order: 8, needs: [], parent: 'more', keep: true, kicker: 'Insights',
  iconPaths: ['M4 20V11', 'M10 20V5', 'M16 20v-6', 'M21 20H3'],
};

const SRC_LABEL = { ledger: 'Ledger file', 'export-json': 'Ledger export (JSON)', 'export-ndjson': 'Ledger export (NDJSON)', 'export-csv': 'Ledger export (CSV)', console: 'Live', sample: 'Sample ledger' };
const DIMS = [['merchant', 'Merchant'], ['chain', 'Chain'], ['asset', 'Asset'], ['agent', 'Agent']];
const RANGES = [['7d', '7 days'], ['30d', '30 days'], ['all', 'All']];
const LIVE_TEXT = {
  'no-console': ['Owner Console is not in this app yet', 'Once the Console is here and your phone is paired, your Leeway sends these figures itself.'],
  unpaired: ['Pair this phone in Console first', 'Insights reads the state your Leeway signs for this phone. Pair in Console, then come back.'],
  telegram: ['Open this in Telegram', 'The link to your Leeway needs your Telegram session.'],
  'no-state': ['Your Leeway has not sent a state yet', 'Is it running with the Console on? Try again in a minute.'],
  // review 18ba F7: plain words first; the setting itself is behind "How to turn on"
  off: ['Insights are off on this Leeway', 'Your Leeway sends these figures only once you turn insights on where it runs. Or open a ledger export below.', 'Set LEEWAY_CONSOLE_INSIGHTS=on in the environment Leeway runs in (with the Owner Console on), then restart it.'],
  refused: ['This state did not pass the checks', ''],
  error: ['The relay did not answer', ''],
};

export function mount(root, ctx) {
  const S = { src: null, range: '7d', dim: 'merchant', tableDays: false, cap: null, addresses: false, live: { status: 'idle' }, deps: undefined, picked: null };
  const scroll = h('div.lw-stack');
  root.append(header({ kicker: 'Insights', title: 'What your agents', accent: 'spent.', back: true }), scroll);
  const signal = ctx.signal;
  const toast = (m, kind) => ctx.ui?.toast?.(m, { kind });

  /* ---------------- sources ---------------- */
  // the verdict's sound (and its paired haptic): verified = paid, not counted = held, unreadable = error
  const HAPTIC = { paid: 'success', held: 'warning', error: 'error' };
  const say = (n) => { try { if (ctx.sound) ctx.sound.play(n); else ctx.tg.haptic?.(HAPTIC[n]); } catch { /* sound is optional */ } };
  // Verify's tools (leeway-mcp's own ledger check, bundled from server/src), loaded on the first ledger file. When they
  // cannot load, model.js verifyLedgerText checks the chain alone.
  let verifyP = null;
  const verifier = () => (verifyP ||= Promise.all([import('../verify/ledger-tools.js'), import('../verify/model.js')])
    .then(([t, V]) => (o) => V.verifyLedger(t.createLedgerTools, { ...o, now: Date.now() }))
    .catch(() => null));
  async function tryLive({ quiet = false } = {}) {
    S.live = { status: 'loading' }; if (!quiet) render();
    if (S.deps === undefined) S.deps = await consoleDeps();
    const r = await readLive({ api: ctx.api, deps: S.deps, machineId: S.live.machineId ?? null }).catch((e) => ({ status: 'error', message: e?.message }));
    if (signal?.aborted) return;
    // a quiet try on open that finds nothing leaves the choice to the owner, without an error he did not ask for
    S.live = quiet && r.status !== 'ok' ? { status: 'idle' } : r;
    if (r.status === 'ok') {
      S.src = { kind: 'console', insights: r.insights, integrity: r.insights.integrity, label: r.machine?.label || 'Your Leeway', at: Date.now() };
      if (!quiet) say('paid');
    }
    if (!quiet || r.status === 'ok') render();
  }
  async function useText(text, label = '', head = null) {
    try {
      const verify = M.detect(text) === 'ledger' ? await verifier() : null;
      const r = await M.readSource(text, { verify, head });
      S.src = { kind: r.kind, events: r.events, integrity: r.integrity, label, at: Date.now(), text };
      if (r.kind.startsWith('export') && r.range?.since == null && S.range !== 'all') S.range = 'all';
      say(r.integrity.verified ? 'paid' : 'held');
    } catch (e) { say('error'); toast(e.message || 'This file could not be read.', 'no'); return; }
    render();
  }
  // the Policy Lab's sample (screens/lab/sample.js: a ledger written by Leeway's own code under a stated policy), so
  // "Test a policy on this history" hands the Lab the very same entries, merchants and totals
  async function useSample() {
    const { sampleLedger } = await import('../lab/sample.js');
    const s = sampleLedger({ now: Date.now() });
    const r = await M.readSource(s.text);
    S.src = { kind: 'sample', events: r.events, integrity: r.integrity, label: 'Sample', at: Date.now(), text: s.text };
    S.cap = S.cap ?? { usd: Number(s.policy.env.LEEWAY_DAILY_LIMIT_USD), source: 'the sample\u2019s daily limit' };
    render();
  }
  // one file, or ledger.jsonl with its ledger.head.json (the head marker lets the check see a cut end)
  const fileInput = h('input.ins-file', { type: 'file', multiple: true, accept: '.jsonl,.json,.ndjson,.csv,.txt,application/json,text/csv,text/plain', 'aria-label': 'Open a ledger file' });
  fileInput.addEventListener('change', async () => {
    const fs = [...(fileInput.files || [])].slice(0, 2);
    fileInput.value = '';
    if (!fs.length) return;
    if (fs.some((f) => f.size > M.MAX_BYTES)) { toast('This file is larger than 32 MB.', 'no'); return; }
    const texts = await Promise.all(fs.map((f) => f.text()));
    const hi = texts.length === 2 ? texts.findIndex((t) => M.detect(t) === 'head') : -1;
    const mi = hi < 0 ? 0 : 1 - hi;
    await useText(texts[mi], fs[mi].name.slice(0, 60), hi < 0 ? null : texts[hi]);
  });
  function pasteSheet() {
    const ta = h('textarea.ins-paste', { rows: '7', placeholder: 'Paste ledger.jsonl or a ledger export (JSON, NDJSON or CSV)', 'aria-label': 'Ledger text', spellcheck: 'false', autocomplete: 'off' });
    const go = button({ text: 'Read it', kind: 'primary', block: true, onClick: async () => { const t = ta.value; sh.close(); if (t.trim()) await useText(t, 'Pasted text'); } });
    const sh = ctx.ui.sheet({ title: 'Paste a ledger', body: h('div.scr-insights.ins-sheet', null, h('p.ins-note', { text: 'Read on this phone only. Nothing is sent anywhere.' }), ta), actions: [go] });
    setTimeout(() => ta.focus(), 300);
  }
  function capSheet() {
    const inp = h('input.ins-capin', { type: 'number', inputmode: 'decimal', min: '0', step: '0.01', placeholder: '50', 'aria-label': 'Daily limit in USD', value: S.cap?.usd ?? '' });
    const save = button({ text: 'Show the line', kind: 'primary', block: true, onClick: () => { const v = Number(inp.value); S.cap = v > 0 ? { usd: v, source: 'the limit you typed' } : null; sh.close(); render(); } });
    const sh = ctx.ui.sheet({ title: 'Daily limit line', body: h('div.scr-insights.ins-sheet', null, h('p.ins-note', { text: 'A ledger file does not hold your policy. Type your daily limit (leeway-mcp status shows it) to draw it on the chart. It stays on this screen only.' }), inp), actions: [save] });
  }

  /* ---------------- the figures for the current source and range ---------------- */
  function insights() {
    const s = S.src;
    if (!s) return null;
    if (s.kind === 'console') return { ...s.insights, cap: s.insights.cap ?? S.cap };
    const now = Date.now();
    const r = M.rangeOf(S.range, now);
    return M.aggregate(s.events, { ...r, now, cap: S.cap, source: s.kind, integrity: s.integrity });
  }
  function weekInsights() {
    const s = S.src;
    if (!s || s.kind === 'console') return insights();
    const now = Date.now();
    return M.aggregate(s.events, { ...M.rangeOf('7d', now), now, source: s.kind, integrity: s.integrity });
  }

  /* ---------------- render ---------------- */
  function render() {
    const x = insights();
    const out = [];
    if (!S.src) out.push(...pickSource());
    else {
      out.push(sourceBar(x));
      if (!S.src.integrity?.verified) out.push(brokenCard());
      else {
        if (S.src.kind !== 'console') out.push(h('div.ins-range', null, segmented(RANGES, S.range, (k) => { S.range = k; render(); })));
        out.push(...view(x));
      }
    }
    scroll.replaceChildren(...out.filter(Boolean)); // a null part would print as "null"
  }
  function pickSource() {
    const live = S.live;
    const liveBody = live.status === 'loading' ? skeleton({ lines: 2, label: 'Reading your Leeway' })
      : LIVE_TEXT[live.status] ? h('div.ins-live', null, h('b', { text: LIVE_TEXT[live.status][0] }), h('p', { text: live.message ? String(live.message).slice(0, 200) : LIVE_TEXT[live.status][1] }),
        LIVE_TEXT[live.status][2] ? h('details.ins-how', null, h('summary', { text: 'How to turn on' }), h('p.ins-note', { text: LIVE_TEXT[live.status][2] })) : null)
        : h('p.ins-note', { text: 'The figures your Leeway signs for this phone: today, the last 14 days, and the requests it held.' });
    return [
      h('p.lw-lede', { text: 'Spend over time, where it went, and what Leeway held for you or refused, from your own ledger.' }),
      card({ tone: 'gold' }, h('div.ins-opt', null, h('span.lw-kicker', { text: 'Live' }), h('h3', { text: 'From your Leeway' }), liveBody,
        button({ text: live.status === 'idle' ? 'Load from Console' : 'Try again', kind: 'secondary', icon: 'console', block: true, onClick: () => tryLive() }))),
      card({}, h('div.ins-opt', null, h('span.lw-kicker', { text: 'File' }), h('h3', { text: 'Open a ledger or export' }),
        h('p.ins-note', { text: 'ledger.jsonl is checked entry by entry on this phone. Or an export: leeway-mcp ledger export --format json --since 30d --out month.json' }),
        h('div.ins-btns', null,
          h('label.lw-btn.is-primary.is-m.ins-filebtn', null, fileInput, h('span.lw-btn__t', { text: 'Open file' })),
          button({ text: 'Paste', kind: 'secondary', size: 'm', onClick: pasteSheet })))),
      button({ text: 'See it with a sample ledger', kind: 'ghost', block: true, onClick: useSample }),
      h('p.ins-foot', null, h('span.lw-serif', { text: 'Read here, kept here.' }), h('span', { text: ' Files are read on this phone and never uploaded. They are gone when you close the app.' })),
    ];
  }
  function sourceBar(x) {
    const s = S.src;
    const v = s.integrity?.verified;
    const tag = s.kind === 'sample' ? badge('Sample', 'gold') : v ? badge(s.kind === 'console' ? 'Signed' : 'Verified', 'ok') : badge('Not verified', 'no');
    const sub = s.kind === 'console' ? `${s.label} · ${ago(Date.now() - (x?.generated_at || s.at))}` : s.kind === 'sample' ? 'Made-up data on this phone · example names' : `${s.label ? `${s.label} · ` : ''}${s.integrity?.entries ?? 0} entries`;
    return h('div.ins-src', null,
      h('div.ins-src__b', null, h('span.ins-src__t', null, h('span', { text: SRC_LABEL[s.kind] ?? 'Ledger' }), tag), h('span.ins-src__s', { text: sub })),
      h('div.ins-src__acts', null,
        s.kind === 'console' ? button({ text: 'Refresh', kind: 'ghost', size: 'm', onClick: () => tryLive() }) : null,
        button({ text: 'Change', kind: 'ghost', size: 'm', onClick: () => { S.src = null; S.live = { status: 'idle' }; render(); } })));
  }
  function brokenCard() {
    const i = S.src.integrity;
    return card({}, empty({ icon: 'warn', tone: 'no', title: 'Not counted', body: i?.detail || 'This file does not verify.' }),
      h('p.ins-note', { text: 'Leeway only counts a ledger whose hash chain holds. Restore the ledger from a backup and run leeway-mcp ledger verify, or open another export.' }),
      button({ text: 'Check it in Verify', kind: 'ghost', size: 'm', onClick: () => ctx.nav('#/verify') }));
  }

  function view(x) {
    const T = x.totals;
    const nothing = !T.paid.count && !T.held.count && !T.refused.count;
    const out = [];
    // hero: paid, with what Leeway held and refused next to it, each named for exactly what it is
    out.push(card({ tone: 'gold' },
      h('div.ins-hero', null,
        h('span.lw-kicker', { text: `Paid · ${rangeText(x)}` }),
        amount(T.paid.usd, { size: 'xl' }),
        h('p.ins-hero__s', { text: `${T.paid.count} payment${T.paid.count === 1 ? '' : 's'}${x.cap ? ` · daily limit ${M.usdText(x.cap.usd)}` : ''}` }),
        h('div.ins-hero__pair', null,
          tile('Held for you', T.held.usd, `${T.held.count} request${T.held.count === 1 ? '' : 's'} waited for you`, 'hold'),
          tile('Refused by policy', T.refused.usd, `${T.refused.count} attempt${T.refused.count === 1 ? '' : 's'}, not paid`, 'no')))));
    if (nothing) {
      out.push(empty({ icon: 'clock', title: 'Nothing in this range', body: S.src.kind === 'console' ? 'Your Leeway recorded no payments, holds or refusals in these days.' : 'No payment, hold or refusal in this range. Try All.' }));
      out.push(...shareBlock(x));
      return out;
    }
    // 1. spend over time
    const readout = h('p.ins-readout', { 'aria-live': 'polite' });
    const say = (d) => { readout.textContent = `${dayLabel(d.day)} · ${M.usdText(d.usd)} · ${d.paid} paid · ${d.held} held · ${d.refused} refused`; };
    const chart = dayBars(x.days, { cap: x.cap, onPick: say });
    const peak = x.days.reduce((a, d) => (d.usd > (a?.usd ?? -1) ? d : a), null);
    if (peak) { chart.select(x.days.indexOf(peak)); }
    out.push(section('Spend per day', 'UTC'), card({},
      h('p.ins-msg', { text: x.cap ? capMessage(x) : peak && peak.usd > 0 ? `Busiest day: ${dayLabel(peak.day)}, ${M.usdText(peak.usd)}.` : 'No spend in this range.' }),
      S.tableDays ? table([{ label: 'Day', get: (d) => d.day }, { label: 'Paid', num: true, get: (d) => M.usdText(d.usd) }, { label: 'Payments', num: true, get: (d) => String(d.paid) }, { label: 'Held', num: true, get: (d) => String(d.held) }, { label: 'Refused', num: true, get: (d) => String(d.refused) }], [...x.days].reverse()) : [chart.el, readout],
      h('div.ins-chartacts', null,
        button({ text: S.tableDays ? 'Chart' : 'Table', kind: 'ghost', size: 'm', onClick: () => { S.tableDays = !S.tableDays; render(); } }),
        S.src.kind !== 'console' || !x.cap ? button({ text: x.cap ? 'Change limit line' : 'Add limit line', kind: 'ghost', size: 'm', onClick: capSheet }) : null)));
    // 2. paid / held / refused and why
    out.push(section('Paid, held, refused', 'count'), card({},
      h('p.ins-msg', { text: outcomeMessage(T) }),
      splitMeter([{ label: 'Paid', count: T.paid.count, tone: 'ok' }, { label: 'Held', count: T.held.count, tone: 'hold' }, { label: 'Refused', count: T.refused.count, tone: 'no' }], { label: 'Outcomes' }),
      h('dl.ins-facts', null,
        fact('Held for you', `${M.usdText(T.held.usd)}${T.held.unpriced ? ` + ${T.held.unpriced} unpriced` : ''}`, `${T.held.approved} approved · ${T.held.denied} denied · ${T.held.expired} expired${T.held.open ? ` · ${T.held.open} open` : ''}`),
        fact('Refused by policy', M.usdText(T.refused.usd), 'what agents tried to pay and Leeway did not let through'),
        T.stops ? fact('STOPs', String(T.stops), 'times spending was stopped') : null),
      x.reasons.length ? [h('h4.ins-sub', { text: 'Top reasons' }), h('ol.ins-reasons', null, x.reasons.map((r) => h('li', null, h(`span.ins-reasons__as.is-${r.as === 'held' ? 'hold' : 'no'}`, { text: r.as === 'held' ? 'Held' : 'Refused' }), h('span.ins-reasons__t', { text: r.text }), h('b.lw-num', { text: `×${r.count}` }))))] : null));
    // 3. where it went
    const rows = x.by[S.dim] ?? [];
    out.push(section('Where it went', 'paid'), card({},
      segmented(DIMS, S.dim, (k) => { S.dim = k; render(); }),
      rows.length ? [h('p.ins-msg', { text: whereMessage(rows, T.paid.usd, S.dim) }), rankBars(rows, { name: (r) => nameOf(r, S.dim) })] : h('p.ins-note', { text: 'No payments in this range.' })));
    // 4. approvals
    const A = x.approvals;
    if (A.decided || A.expired || A.open) {
      out.push(section('Your approvals'), card({},
        h('div.ins-kpi', null, h('span.ins-kpi__v', { text: M.durationText(A.median_ms) }), h('span.ins-kpi__k', { text: A.median_ms != null ? `median time to decide, over ${A.decided} decision${A.decided === 1 ? '' : 's'}` : 'no decision in this range' })),
        splitMeter([{ label: 'Approved', count: A.approved, tone: 'ok' }, { label: 'Denied', count: A.denied, tone: 'no' }, { label: 'Expired', count: A.expired, tone: 'mute' }, ...(A.open ? [{ label: 'Open', count: A.open, tone: 'hold' }] : [])], { label: 'Decisions' }),
        A.by.length ? h('p.ins-note', { text: `Decided in ${A.by.map((b) => `${b.key} (${b.count})`).join(', ')}.` }) : null));
    }
    // 5. sessions
    if (x.sessions.length) {
      out.push(section('Budget sessions', `${x.sessions.length}`), list(...x.sessions.map((s) => row({
        title: s.merchants.join(', ') || s.id,
        sub: `${M.usdText(s.usd)}${s.budget != null ? ` of ${M.usdText(s.budget)}` : ''} · ${s.payments} payment${s.payments === 1 ? '' : 's'} · ${s.status === 'unknown' ? 'budget not in this file' : s.status}`,
        value: budgetMeter(s.usd, s.budget ?? 0),
      }))));
    }
    // 6. biggest payments
    if (x.biggest.length) {
      out.push(section('Biggest payments'), list(...x.biggest.map((b) => row({
        title: b.address ? M.shortAddress(b.counterparty) : b.counterparty || '(no counterparty)',
        sub: [new Date(b.t).toISOString().slice(0, 16).replace('T', ' '), b.chain, b.amount && b.asset ? `${b.amount} ${b.asset}` : b.asset, b.agent].filter(Boolean).join(' · '),
        value: h('span.lw-num.ins-v', { text: M.usdText(b.usd) }),
      }))));
    }
    out.push(...shareBlock(x));
    out.push(h('p.ins-foot', null, h('span', { text: x.integrity?.detail || '' }), h('span', { text: ' Days are UTC days, as Leeway counts its daily limit. Amounts are the USD values Leeway recorded.' })));
    return out;
  }

  /* ---------------- sharing: only what the owner chooses ---------------- */
  function shareBlock(x) {
    return [section('Policy Lab'), list(row({ icon: 'bolt', title: 'Test a policy on this history', sub: S.src?.kind === 'console' ? 'Needs the ledger file: the Console state carries totals, not each action' : 'Replay these actions under a draft policy, on this phone', onClick: toLab })),
      section('Share and export'), list(
      row({ icon: 'send', title: 'Weekly card', sub: 'Totals and top merchants. No addresses unless you choose.', onClick: () => cardSheet() }),
      row({ icon: 'copy', title: 'Copy as CSV', sub: 'Every table on this screen', onClick: () => copyOut(M.toCsv(x), 'CSV') }),
      row({ icon: 'copy', title: 'Copy as JSON', sub: 'The same, as data', onClick: () => copyOut(M.toJson(x), 'JSON') }),
      row({ icon: 'ext', title: 'Download CSV', sub: 'leeway-insights.csv', onClick: () => download(M.toCsv(x), 'leeway-insights.csv', 'text/csv') }),
      row({ icon: 'ext', title: 'Download JSON', sub: 'leeway-insights.json', onClick: () => download(M.toJson(x), 'leeway-insights.json', 'application/json') }))];
  }
  // the ledger this screen read goes to the Lab in memory, for that one navigation (screens/lab/handoff.js)
  async function toLab() {
    try {
      const { offerLedger } = await import('../lab/handoff.js');
      if (S.src?.kind === 'sample') offerLedger({ sample: true, text: S.src.text });
      else if (S.src?.text) offerLedger({ text: S.src.text, label: S.src.label || 'From Insights' });
    } catch { /* the Lab opens empty */ }
    if (typeof ctx.nav !== 'function' || ctx.nav('#/lab') === false) location.hash = '#/lab';
  }
  async function copyOut(text, what) {
    const ok = await ctx.tg.copy?.(text);
    toast(ok === false ? 'Copy did not work here. Use Download.' : `${what} copied.`, ok === false ? 'no' : 'ok');
  }
  function download(text, name, type) {
    try {
      const url = URL.createObjectURL(new Blob([text], { type }));
      const a = h('a', { href: url, download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch { toast('Download did not work here. Use Copy.', 'no'); }
  }
  async function cardSheet() {
    const { drawCard } = await import('./card.js');
    const wx = weekInsights();
    const img = h('img.ins-cardimg', { alt: 'Summary card' });
    const txt = h('pre.ins-cardtxt');
    const paint = () => {
      const c = M.cardModel(wx, { addresses: S.addresses });
      if (S.src.kind === 'sample') c.source = 'sample';
      txt.textContent = M.cardText(c) + (S.src.kind === 'sample' ? '\n(Sample data.)' : '');
      try { img.src = drawCard(c).toDataURL('image/png'); } catch { img.remove(); }
      return c;
    };
    const tog = h('label.ins-toggle', null, h('input', { type: 'checkbox', ...(S.addresses && { checked: true }), onchange: (e) => { S.addresses = e.target.checked; paint(); } }), h('span', { text: 'Show wallet addresses' }));
    paint();
    const share = button({ text: 'Share as text', kind: 'primary', block: true, icon: 'send', onClick: async () => { const r = await ctx.tg.share?.({ text: txt.textContent }); if (r === 'copied') toast('Copied. Paste it where you like.', 'ok'); } });
    const save = button({ text: 'Save image', kind: 'secondary', block: true, onClick: () => { const a = h('a', { href: img.src, download: 'leeway-week.png' }); document.body.append(a); a.click(); a.remove(); } });
    ctx.ui.sheet({ title: 'Summary card', label: 'Summary card', body: h('div.scr-insights.ins-sheet', null, img, tog, h('p.ins-note', { text: 'Made on this phone. Nothing is sent until you share it. In Telegram, press and hold the picture to save it.' }), txt), actions: [share, save] });
  }

  /* ---------------- copy ---------------- */
  const tile = (label, usd, sub, tone) => h(`div.ins-tile.is-${tone}`, null, h('span.ins-tile__k', null, h(`i.ins-dot.is-${tone}`, { 'aria-hidden': 'true' }), h('span', { text: label })), amount(usd, { size: 'm' }), h('span.ins-tile__s', { text: sub }));
  const fact = (k, v, s) => h('div.ins-fact', null, h('dt', { text: k }), h('dd', null, h('b.lw-num', { text: v }), h('span', { text: s })));
  const nameOf = (r, dim) => (r.key === 'Other' ? `Other (${r.other})` : r.key === '(none)' ? (dim === 'chain' ? 'no chain recorded' : dim === 'asset' ? 'no asset recorded' : '(none)') : r.address ? M.shortAddress(r.key) : r.key);
  function rangeText(x) {
    if (S.src.kind === 'console') return x.days.length ? `last ${x.days.length} days` : 'recent';
    return S.range === '7d' ? 'last 7 days' : S.range === '30d' ? 'last 30 days' : 'all time';
  }
  function capMessage(x) {
    const above = x.days.filter((d) => d.usd > x.cap.usd).length;
    const near = x.days.filter((d) => d.usd <= x.cap.usd && d.usd >= x.cap.usd * 0.8).length;
    const pl = (n) => `${n} day${n === 1 ? '' : 's'}`;
    if (above) return `${pl(above)} above the limit line (${x.cap.source})${near ? `, ${near} within 20% of it` : ''}.`;
    return near ? `${pl(near)} came within 20% of the daily limit (${x.cap.source}).` : `Every day stayed well under the daily limit (${x.cap.source}).`;
  }
  function outcomeMessage(T) {
    const all = T.paid.count + T.held.count + T.refused.count;
    if (!all) return 'Nothing happened in this range.';
    const pct = Math.round(((T.held.count + T.refused.count) / all) * 100);
    return `${pct}% of what your agents asked for was held for you or refused.`;
  }
  function whereMessage(rows, total, dim) {
    const top = rows[0];
    const share = total > 0 ? Math.round((top.usd / total) * 100) : 0;
    const what = { merchant: 'merchant', chain: 'chain', asset: 'asset', agent: 'agent' }[dim];
    return top.key === 'Other' ? `Spread over many ${what}s.` : `${nameOf(top, dim)} took ${share}% of the spend, the top ${what}.`;
  }
  const ago = (ms) => (ms < 90_000 ? 'just now' : ms < 3600_000 ? `${Math.round(ms / 60_000)} min ago` : `${Math.round(ms / 3600_000)} h ago`);

  render();
  // a paired phone gets its own figures without a tap; anything short of that waits for the owner
  tryLive({ quiet: true });
  anim(scroll, [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 420 });
  return {
    unmount() { root.replaceChildren(); },
    show() {},
  };
}
