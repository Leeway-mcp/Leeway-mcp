// Verify (#/verify): open or paste a Leeway ledger (ledger.jsonl, with ledger.head.json), a ledger export with its
// .manifest.json, or a receipt (a Leeway Verified attestation), and check it on this phone with leeway-mcp's own code:
// ledger-tools.js is built from server/src (policy.js verifyLedgerFull and ledgerAudit, ledgerexport.js buildExport
// and verifyExportManifest, verified-core.js verifyDocument). Files stay in memory: nothing is uploaded or stored.
import { h, clear, icon, pill, stamp, rise, copyBtn, fmtTime, ICONS } from '../merchants/dom.js';
import * as V from './model.js';

export const meta = Object.freeze({ id: 'verify', title: 'Verify', icon: 'seal', iconPaths: Object.freeze([...ICONS.seal]), order: 40, needs: Object.freeze([]), parent: 'more', kicker: 'Ledger and receipts' });

const TABS = [['totals', 'Totals'], ['timeline', 'Timeline'], ['approvals', 'Approvals'], ['sessions', 'Sessions'], ['entries', 'Entries']];
const STATUS_TONE = { pass: 'ok', warn: 'hold', fail: 'no', skip: 'mute' };
const fmtUsdS = (s) => { const n = Number(s); return !Number.isFinite(n) ? String(s ?? '') : n === 0 ? '$0' : n < 0.01 ? `$${s}` : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: n < 1 ? 4 : 2 })}`; };
const shortHash = (x) => { const s = String(x ?? ''); return s.length > 20 ? `${s.slice(0, 10)}…${s.slice(-6)}` : s; };
const kb = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/**
 * @param {HTMLElement} root
 * @param {object} ctx  the shell's context (CONTRACT.md); tests may add ctx.loadTools, ctx.now
 */
export function mount(root, ctx = {}) {
  const tg = ctx.tg || {};
  const now = () => (typeof ctx.now === 'function' ? ctx.now() : Date.now());
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  let alive = true, files = [], result = null, tab = 'totals', busy = false, tools = null, entriesShown = 60;
  const loadTools = ctx.loadTools || (() => Promise.all([import('./ledger-tools.js'), import('./sample.js')]).then(([t, s]) => ({ createLedgerTools: t.createLedgerTools, TOOLS: t.TOOLS, sample: s })));
  const getTools = () => (tools ??= loadTools());

  root.classList.add('scr-verify');
  clear(root);
  const picker = h('input.xp-hidden', { attrs: { type: 'file', multiple: true, accept: '.jsonl,.json,.ndjson,.csv,.pdf,.txt,application/json,text/plain,text/csv,application/pdf', 'aria-hidden': 'true', tabindex: '-1' } });
  picker.addEventListener('change', async () => {
    const list = [...(picker.files ?? [])];
    for (const f of list) {
      if (f.size > V.MAX_BYTES) { toast(`${f.name} is over ${kb(V.MAX_BYTES)}`, 'no'); continue; }
      const bytes = new Uint8Array(await f.arrayBuffer());
      addFile(f.name, bytes);
    }
    picker.value = '';
  });
  const paste = h('textarea.xp-paste', { attrs: { rows: 4, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: 'Paste ledger.jsonl, ledger.head.json, a manifest, an export or a receipt', 'aria-label': 'Paste a file' } });
  const keyIn = h('input.xp-key', { attrs: { type: 'text', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: 'Owner key fingerprint (optional)', 'aria-label': 'Pinned owner key fingerprint or public key', maxlength: 200 } });
  const view = h('div.xp-view');
  root.append(view, picker);

  function toast(msg, kind = '') { if (ctx.ui?.toast) ctx.ui.toast(msg, { kind }); }
  function addFile(name, bytes) {
    const kind = V.detect(bytes);
    files = [...files.filter((f) => !(f.name === name && f.bytes.length === bytes.length)), { name: String(name).slice(0, 80), bytes, kind }];
    result = null;
    haptic(kind === 'unknown' ? 'warning' : 'light');
    render();
  }
  function addPasted() {
    const t = paste.value;
    if (!t.trim()) return;
    const bytes = new TextEncoder().encode(t);
    const kind = V.detect(bytes);
    addFile(`pasted ${V.KINDS[kind] ? V.KINDS[kind].split(' (')[0].toLowerCase() : 'text'}`, bytes);
    paste.value = '';
  }
  async function useSample(which) {
    if (busy) return;
    busy = true; render();
    try {
      const t = await getTools();
      const s = t.sample.sampleLedger(now());
      const x = which === 'tampered' ? t.sample.tamperedSample(s) : which === 'cut' ? t.sample.cutSample(s) : s;
      const enc = (v) => new TextEncoder().encode(v);
      files = [{ name: which === 'clean' ? 'sample ledger.jsonl' : which === 'tampered' ? 'sample ledger, one amount edited.jsonl' : 'sample ledger, last 2 entries cut.jsonl', bytes: enc(x.ledger), kind: 'ledger', sample: true }];
      if (x.head) files.push({ name: 'ledger.head.json', bytes: enc(x.head), kind: 'head', sample: true });
      busy = false;
      await run();
    } catch (e) { busy = false; result = { kind: 'error', message: String(e?.message ?? e) }; render(); }
  }

  async function run() {
    if (busy) return;
    const plan = V.planOf(files);
    if (plan.plan === 'none') { toast('Add a ledger, an export with its manifest, or a receipt', 'no'); return; }
    busy = true; render();
    try {
      const t = await getTools();
      const key = keyIn.value.trim() || null;
      const at = now();
      if (plan.plan === 'ledger') result = V.verifyLedger(t.createLedgerTools, { ledger: plan.ledger.bytes, head: plan.head?.bytes ?? null, now: at });
      else if (plan.plan === 'export') result = plan.exportFile ? await V.verifyExport(t.createLedgerTools, { manifest: plan.manifest.bytes, file: plan.exportFile.bytes, ledger: plan.ledger?.bytes ?? null, key, keys: plan.keys?.bytes ?? null, now: at }) : { kind: 'missing', missing: plan.missing };
      else if (plan.plan === 'receipt') result = await V.verifyReceipt(t.createLedgerTools, { doc: (plan.receipt).bytes, ledger: plan.ledger?.bytes ?? null, key, keys: plan.keys?.bytes ?? null, now: at });
      else if (plan.plan === 'export-only') result = { kind: 'export-only', claimed: V.claimedRows(plan.exportFile.bytes), missing: plan.missing };
      result.at = at; result.tools = t.TOOLS;
      const good = result.kind === 'ledger' ? V.verdictOf(result) === 'ok' : result.verdict === 'valid';
      haptic(good ? 'success' : result.verdict === 'valid-with-warnings' || V.verdictOf?.(result) === 'nohead' ? 'warning' : 'error');
    } catch (e) { result = { kind: 'error', message: String(e?.message ?? e) }; haptic('error'); }
    busy = false; tab = 'totals'; entriesShown = 60;
    render();
    const r = view.querySelector('.xp-result');
    if (r && typeof r.scrollIntoView === 'function') { try { r.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch { r.scrollIntoView(); } }
  }

  /* ---------------- render ---------------- */
  function render() {
    if (!alive) return;
    const head = h('header.xp-head', {}, [
      h('p.xp-kicker', { text: 'Verify · runs on this phone' }),
      h('h1.xp-title', {}, ['Check the ledger, ', h('em', { text: 'not the story.' })]),
      h('p.xp-lede', { text: 'Open a Leeway ledger, an export with its manifest, or a receipt. leeway-mcp\'s own verifier checks every hash here. Nothing is uploaded.' }),
    ]);
    const input = h('section.xp-card.xp-card--gold.xp-in', {}, [
      h('div.xp-in__btns', {}, [
        h('button.xp-btn.xp-btn--gold', { attrs: { type: 'button' }, on: { click: () => picker.click() } }, [icon('file'), h('span', { text: 'Open files' })]),
        h('button.xp-btn', { attrs: { type: 'button' }, on: { click: async () => { try { const t = await navigator.clipboard.readText(); if (t) { paste.value = t; addPasted(); } } catch { paste.focus(); } } } }, [icon('paste'), h('span', { text: 'Paste' })]),
      ]),
      paste,
      h('div.xp-in__row', {}, [h('button.xp-btn.xp-btn--sm', { attrs: { type: 'button' }, on: { click: addPasted } }, [h('span', { text: 'Add pasted text' })])]),
      files.length ? h('ul.xp-files', { attrs: { 'aria-label': 'Files to check' } }, files.map((f, i) => h('li.xp-file', {}, [
        icon(f.kind === 'unknown' ? 'alert' : f.kind === 'receipt' || f.kind === 'statement' || f.kind === 'keys' ? 'seal' : 'file'),
        h('span.xp-file__main', {}, [h('span.xp-file__name', { text: f.name }), h('span.xp-file__kind.xp-mono', { text: `${V.KINDS[f.kind] ?? f.kind} · ${kb(f.bytes.length)}` })]),
        h('button.xp-copy', { attrs: { type: 'button', 'aria-label': `Remove ${f.name}` }, on: { click: () => { files = files.filter((_, k) => k !== i); result = null; render(); } } }, [icon('x')]),
      ]))) : null,
      keyIn,
      h('button.xp-btn.xp-btn--gold.xp-btn--block.xp-go', { attrs: { type: 'button', disabled: busy || !files.length }, on: { click: run } }, [icon('shield'), h('span', { text: busy ? 'Checking…' : 'Verify' })]),
      h('p.xp-fine', {}, [icon('lock'), ' Files stay in this page\'s memory and are gone when you leave. No request is made.']),
    ]);
    const samples = h('section.xp-samples', {}, [
      h('p.xp-label.xp-mono', { text: 'No ledger at hand? A sample, made by the engine on this phone' }),
      h('div.xp-chips', {}, [
        sampleChip('A clean day', 'clean', 'spark'),
        sampleChip('One amount edited', 'tampered', 'alert'),
        sampleChip('Tail cut off', 'cut', 'scissors'),
      ]),
    ]);
    clear(view).append(head, input, samples);
    if (busy) view.append(h('div.xp-loading', {}, [h('i.xp-spin', { attrs: { 'aria-hidden': 'true' } }), h('p.xp-mute', { text: 'Recomputing every hash with leeway-mcp\'s code…' })]));
    if (result && !busy) view.append(resultView(result));
    try { tg.mainButton?.({ text: 'Verify', show: files.length > 0 && !busy && !result, onClick: run }); } catch { /* no main button */ }
  }
  const sampleChip = (label, which, ic) => h('button.xp-chip.xp-chip--ico', { attrs: { type: 'button', disabled: busy }, on: { click: () => useSample(which) } }, [icon(ic), h('span', { text: label })]);

  function resultView(r) {
    const wrap = h('section.xp-result.xp-stack', { attrs: { 'aria-live': 'polite' } });
    if (r.kind === 'error') { wrap.append(h('div.xp-card.xp-error', {}, [h('p.xp-h3', { text: 'The check did not run' }), h('p.xp-mute', { text: r.message.slice(0, 300) })])); return wrap; }
    if (r.kind === 'missing' || r.kind === 'export-only') {
      wrap.append(h('div.xp-card', {}, [h('div.xp-verdict__top', {}, [stamp('Unverified', 'hold'), h('div', {}, [h('p.xp-h3', { text: 'Not enough to verify' }), h('p.xp-mute', { text: `Add ${r.missing.join(' and ')}.` })])]),
        r.claimed ? h('p.xp-fine', { text: `The file states ${r.claimed.rows.length} rows. An export on its own is a claim: its manifest binds its bytes to a ledger head and a key, and a ledger copy rebuilds it.` }) : null]));
      return wrap;
    }
    if (r.kind === 'ledger') return ledgerView(r, wrap);
    return checksView(r, wrap);
  }

  function ledgerView(r, wrap) {
    const v = V.verdictOf(r);
    const W = {
      ok: ['Intact', 'ok', 'Hash chain intact', `${r.entries} entr${r.entries === 1 ? 'y' : 'ies'}, every hash recomputed${r.headGiven ? ', and the head marker matches' : ''}.`],
      broken: ['Broken', 'no', `Broken at entry ${r.firstBad?.seq}`, r.firstBad?.error ?? r.error ?? ''],
      rewound: ['Rewound', 'no', 'The ledger went backwards', r.error ?? ''],
      nohead: ['Chain ok', 'hold', 'Chain intact, tail unchecked', 'Every hash verifies. Without ledger.head.json a cut-off tail cannot be seen: add it (it sits next to ledger.jsonl).'],
    }[v];
    const hero = h('div.xp-card.xp-card--gold.xp-verdict', {}, [
      h('div.xp-verdict__top', {}, [stamp(W[0], W[1]), h('div', {}, [h('p.xp-h3', { text: W[2] }), h('p.xp-mute', { text: W[3] })])]),
      h('div.xp-ep__facts', {}, [
        fact('Entries', String(r.entries)),
        fact(r.chainOk ? 'Head' : 'Verified through', r.chainOk ? `#${r.entries}` : `#${r.verifiedThrough?.seq ?? 0}`),
        fact('Head marker', !r.headGiven ? 'not given' : r.rewind?.rewound ? 'does not match' : r.warning ? 'behind the ledger' : 'matches', !r.headGiven ? 'hold' : r.rewind?.rewound ? 'no' : 'ok'),
        fact('Checked', fmtTime(new Date(r.at).toISOString())),
      ]),
      r.head ? h('div.xp-hash', {}, [h('span.xp-mono', { text: `head ${shortHash(r.chainOk ? r.head : r.verifiedThrough?.hash)}` }), copyBtn(r.chainOk ? r.head : r.verifiedThrough?.hash ?? '', 'Copy the head hash', ctx)]) : null,
      r.warning ? h('p.xp-note.xp-note--hold', {}, [icon('alert'), h('span', { text: r.warning })]) : null,
      h('p.xp-fine', { text: `The same check as leeway-mcp ledger verify and the MCP tool verify_ledger: leeway-mcp ${r.tools?.version ?? ''}'s policy.js, built for this page.` }),
    ]);
    wrap.append(rise(hero));
    if (r.firstBad) {
      wrap.append(rise(h('div.xp-card.xp-error', {}, [
        h('p.xp-kicker.xp-tone--no', { text: `First broken entry · #${r.firstBad.seq}` }),
        h('p.xp-h3', { text: r.firstBad.error }),
        r.firstBad.line ? h('pre.xp-raw', { text: r.firstBad.line }) : h('p.xp-mute', { text: 'The line is missing.' }),
        r.badLines.length > 1 ? h('p.xp-fine', { text: `${r.badLines.length} lines fail the check on their own (${r.badLines.slice(0, 8).map((b) => `#${b.line}`).join(', ')}${r.badLines.length > 8 ? ', …' : ''}). Entries after the first break are not tied to the start of the ledger.` }) : null,
        h('p.xp-fine', { text: 'Restore the ledger from a backup; never edit it by hand. The rows below are a forensic view: every row after the break is marked.' }),
      ]), 60));
    }
    const x = r.view;
    if (!x) { wrap.append(h('p.xp-mute', { text: r.exportError ?? 'No rows.' })); return wrap; }
    const seg = h('div.xp-seg.xp-seg--tabs', { attrs: { role: 'tablist', 'aria-label': 'Ledger views' } }, TABS.map(([id, label]) => h(`button.xp-seg__b${tab === id ? '.is-on' : ''}`, { attrs: { type: 'button', role: 'tab', 'aria-selected': String(tab === id) }, text: label, on: { click: () => { tab = id; haptic('select'); paintTab(); seg.querySelectorAll('.xp-seg__b').forEach((b, i) => { b.classList.toggle('is-on', TABS[i][0] === tab); b.setAttribute('aria-selected', String(TABS[i][0] === tab)); }); } } })));
    const pane = h('div.xp-pane', { attrs: { role: 'tabpanel' } });
    wrap.append(seg, pane);
    paintTab();
    return wrap;
    function paintTab() {
      clear(pane);
      if (tab === 'totals') pane.append(totalsPane(x, r));
      if (tab === 'timeline') pane.append(timelinePane(x));
      if (tab === 'approvals') pane.append(approvalsPane(x));
      if (tab === 'sessions') pane.append(sessionsPane(x));
      if (tab === 'entries') pane.append(entriesPane(x, r));
    }
  }

  function totalsPane(x, r) {
    const t = x.totals;
    const out = h('div.xp-stack');
    out.append(h('div.xp-card', {}, [
      h('div.xp-index__row', {}, [bigStat(fmtUsdS(t.usd_exact ?? t.usd), 'spent'), bigStat(String(t.spends), 'spends'), bigStat(String(Object.values(x.kinds).reduce((a, b) => a + b, 0) - t.spends), 'other entries')]),
      t.unverified ? h('p.xp-note.xp-note--no', {}, [icon('alert'), h('span', { text: `${t.unverified.spends} of these spends (${fmtUsdS(t.unverified.usd_exact)}) are on rows that do not verify.` })]) : null,
      h('p.xp-fine', { text: 'Spends only (plain spends and mandate spends), summed as exact decimals by ledgerexport.js, the code of leeway-mcp ledger export.' }),
    ]));
    out.append(groupCard('By asset', x.byAsset, (k) => (k === '(none)' ? 'not recorded' : k)));
    out.append(groupCard('By chain', x.byChain, (k) => (k === '(none)' ? 'not recorded' : k)));
    out.append(groupCard('By merchant', x.byMerchant, (k) => k));
    if (x.byAgent.some((g) => g.key !== '(none)')) out.append(groupCard('By agent', x.byAgent, (k) => (k === '(none)' ? 'single agent' : k)));
    const kinds = Object.entries(x.kinds).sort((a, b) => b[1] - a[1]);
    out.append(h('div.xp-card', {}, [h('p.xp-kicker', { text: 'Entry kinds' }), h('div.xp-row__badges', {}, kinds.map(([k, n]) => pill(`${k.replace(/_/g, ' ')} · ${n}`, k === 'spend' ? 'gold' : /denied|refused|unsupported/.test(k) ? 'no' : 'mute')))]));
    return out;
  }
  function groupCard(title, groups, label) {
    const max = Math.max(...groups.map((g) => Number(g.usd) || 0), 0) || 1;
    return h('div.xp-card', {}, [
      h('p.xp-kicker', { text: title }),
      groups.length ? h('ul.xp-bars', {}, groups.slice(0, 12).map((g) => h('li.xp-bar', {}, [
        h('div.xp-bar__top', {}, [h('span.xp-bar__k', { text: label(g.key) }), h('span.xp-bar__v.xp-num', { text: `${fmtUsdS(g.usd)} · ${g.spends}` })]),
        h('div.xp-bar__track', {}, [h('i.xp-bar__fill', { vars: { '--w': `${Math.max(2, Math.round((Number(g.usd) / max) * 100))}%` } })]),
      ]))) : h('p.xp-mute', { text: 'No spends.' }),
      groups.length > 12 ? h('p.xp-fine', { text: `${groups.length - 12} more` }) : null,
    ]);
  }
  function timelinePane(x) {
    const max = Math.max(...x.timeline.map((d) => Number(d.usd) || 0), 0) || 1;
    return h('div.xp-card', {}, [
      h('p.xp-kicker', { text: `${x.timeline.length} day${x.timeline.length === 1 ? '' : 's'} (UTC)` }),
      h('ol.xp-days', {}, x.timeline.map((d) => h('li.xp-day', {}, [
        h('div.xp-day__top', {}, [h('span.xp-mono.xp-day__d', { text: d.day }), h('span.xp-num.xp-day__usd', { text: fmtUsdS(d.usd) })]),
        h('div.xp-bar__track', {}, [h('i.xp-bar__fill', { vars: { '--w': `${Math.max(1, Math.round((Number(d.usd) / max) * 100))}%` } })]),
        h('p.xp-day__sub', { text: [`${d.entries} entries`, `${d.spends} spend${d.spends === 1 ? '' : 's'}`, d.approvals ? `${d.approvals} approval step${d.approvals === 1 ? '' : 's'}` : '', d.denied ? `${d.denied} denied or refused` : ''].filter(Boolean).join(' · ') }),
      ]))),
    ]);
  }
  function approvalsPane(x) {
    if (!x.approvals.length) return h('div.xp-card', {}, [h('p.xp-mute', { text: 'No owner approvals in this ledger.' })]);
    return h('div.xp-stack', {}, x.approvals.map((a) => {
      const tone = a.decided?.decision === 'approved' ? 'ok' : a.decided?.decision === 'denied' ? 'no' : 'hold';
      const steps = [
        a.requested && step('Asked', `#${a.requested.seq} · ${fmtTime(a.requested.at)}`, `${a.requested.usd != null ? fmtUsdS(a.requested.usd) : ''}${a.requested.counterparty ? ` to ${a.requested.counterparty}` : ''}${a.requested.why ? ` · ${a.requested.why}` : ''}`),
        a.decided && step(a.decided.decision === 'approved' ? 'Approved' : a.decided.decision === 'denied' ? 'Denied' : a.decided.decision, `#${a.decided.seq} · ${fmtTime(a.decided.at)}`, a.decided.method ? `via ${a.decided.method}` : '', tone),
        a.used && step('Used', `#${a.used.seq} · ${fmtTime(a.used.at)}`, 'single use, bound to the exact payment'),
        ...a.spends.map((s) => step('Paid', `#${s.seq}`, `${fmtUsdS(s.usd)} to ${s.counterparty}`, 'ok')),
      ].filter(Boolean);
      return h('div.xp-card', {}, [h('div.xp-ep__head', {}, [h('p.xp-mono.xp-ep__path', { text: `approval ${a.id}` }), pill(a.decided?.decision ?? 'pending', tone)]), h('ol.xp-steps', {}, steps)]);
    }));
  }
  const step = (k, when, sub, tone = '') => h(`li.xp-step${tone ? `.xp-step--${tone}` : ''}`, {}, [h('span.xp-step__k', { text: k }), h('span.xp-step__when.xp-mono', { text: when }), sub ? h('span.xp-step__sub', { text: sub }) : null]);
  function sessionsPane(x) {
    if (!x.sessions.length) return h('div.xp-card', {}, [h('p.xp-mute', { text: 'No budget sessions in this ledger.' })]);
    return h('div.xp-stack', {}, x.sessions.map((s) => h('div.xp-card', {}, [
      h('div.xp-ep__head', {}, [h('p.xp-mono.xp-ep__path', { text: `session ${s.id}` }), pill(s.ended ? `ended · ${s.ended.reason || 'ended'}` : 'open in this ledger', s.ended ? 'mute' : 'gold')]),
      h('div.xp-ep__facts', {}, [
        fact('Merchants', s.merchants.join(', ') || '—'),
        fact('Budget', s.maxUsdTotal != null ? fmtUsdS(s.maxUsdTotal) : '—'),
        fact('Per payment', s.maxUsdPerPayment != null ? fmtUsdS(s.maxUsdPerPayment) : '—'),
        fact('Spent in it', `${fmtUsdS(s.usd)} · ${s.spends.length}`),
        fact('Started', `#${s.seq} · ${fmtTime(s.at)}`),
        fact('Expires', fmtTime(s.expiresAt) || '—'),
      ]),
    ])));
  }
  function entriesPane(x, r) {
    const rows = x.rows.slice().reverse();
    const list = h('ul.xp-entries', {}, rows.slice(0, entriesShown).map((e) => h(`li.xp-entry${e.status && e.status !== 'verified' ? '.is-bad' : ''}`, {}, [
      h('span.xp-entry__seq.xp-mono', { text: `#${e.seq}` }),
      h('span.xp-entry__main', {}, [
        h('span.xp-entry__kind', { text: `${String(e.kind).replace(/_/g, ' ')}${e.counterparty ? ` · ${e.counterparty}` : ''}` }),
        h('span.xp-entry__sub', { text: [fmtTime(e.time), e.approvedBy, e.decision, e.status && e.status !== 'verified' ? e.status : ''].filter(Boolean).join(' · ') }),
      ]),
      h('span.xp-entry__usd.xp-num', { text: e.usd !== '' && e.usd != null ? fmtUsdS(e.usd) : '' }),
    ])));
    const out = h('div.xp-card', {}, [h('p.xp-kicker', { text: `${x.rows.length} rows · newest first · as ledger export writes them` }), list]);
    if (rows.length > entriesShown) out.append(h('button.xp-btn.xp-btn--block', { attrs: { type: 'button' }, text: `Show ${Math.min(200, rows.length - entriesShown)} more`, on: { click: () => { entriesShown += 200; tab = 'entries'; render(); } } }));
    return out;
  }

  function checksView(r, wrap) {
    const W = r.verdict === 'valid' ? ['Valid', 'ok'] : r.verdict === 'valid-with-warnings' ? ['Warnings', 'hold'] : ['Invalid', 'no'];
    const isExport = r.kind === 'export';
    const title = isExport ? (r.verdict === 'invalid' ? 'This export does not verify' : 'The export matches its manifest') : r.doc === 'keys' ? 'Owner key document' : r.doc === 'statement' ? 'Leeway Verified statement' : 'Receipt: a Leeway Verified attestation';
    const first = r.checks.find((c) => c.status === 'fail') ?? r.checks.find((c) => c.status === 'warn');
    const hero = h('div.xp-card.xp-card--gold.xp-verdict', {}, [
      h('div.xp-verdict__top', {}, [stamp(W[0], W[1]), h('div', {}, [h('p.xp-h3', { text: title }), h('p.xp-mute', { text: first ? first.detail.slice(0, 260) : 'Every check passes.' })])]),
      r.summary ? h('p.xp-summary', { text: String(r.summary).slice(0, 600) }) : null,
      h('p.xp-fine', { text: isExport ? 'The same checks as leeway-mcp ledger verify-export (ledgerexport.js verifyExportManifest). With a ledger copy the export is rebuilt from it and compared byte for byte.' : 'The same checks as leeway-mcp verified verify, offline: the on-chain check is not run from this page.' }),
    ]);
    wrap.append(rise(hero));
    wrap.append(h('ul.xp-checks', { attrs: { 'aria-label': 'Checks' } }, r.checks.map((c, i) => rise(h(`li.xp-check.xp-check--${STATUS_TONE[c.status] ?? 'mute'}`, {}, [
      h('span.xp-check__ico', {}, [icon(c.status === 'pass' ? 'check' : c.status === 'fail' ? 'x' : c.status === 'warn' ? 'alert' : 'dot')]),
      h('span.xp-check__main', {}, [h('span.xp-check__id.xp-mono', { text: `${c.id} · ${c.status}` }), h('span.xp-check__d', { text: c.detail })]),
    ]), 40 + i * 30))));
    if (isExport && r.claimed?.rows?.length) {
      const sum = r.claimed.totals;
      wrap.append(h('div.xp-card', {}, [
        h('p.xp-kicker', { text: r.verdict === 'valid' && r.checks.some((c) => c.id === 'rows' && c.status === 'pass') ? 'Rows, rebuilt from the ledger copy and identical' : 'Rows as the file states them (not proven by the file alone)' }),
        h('div.xp-index__row', {}, [bigStat(String(r.claimed.rows.length), 'rows'), bigStat(sum?.spends != null ? String(sum.spends) : '—', 'spends'), bigStat(sum?.usd_exact != null ? fmtUsdS(sum.usd_exact) : sum?.usd != null ? fmtUsdS(sum.usd) : '—', 'spent')]),
      ]));
    }
    if (!isExport && r.payload && r.doc === 'receipt') {
      const p = r.payload, e = p.entry ?? {};
      wrap.append(h('div.xp-card', {}, [
        h('p.xp-kicker', { text: r.signed ? 'What the issuer signed' : 'What the file claims (the signature does not verify)' }),
        h('div.xp-ep__facts', {}, [
          fact('Entry', e.seq != null ? `#${e.seq}` : '—'),
          fact('Amount', e.value_usd != null ? fmtUsdS(e.value_usd) : '—'),
          fact('Decision', String(p.decision?.path ?? '—')),
          fact('When', fmtTime(e.at) || '—'),
          fact('Counterparty', String(e.counterparty ?? 'not disclosed')),
          fact('Entry hash', shortHash(e.hash)),
        ]),
      ]));
    }
    return wrap;
  }
  const fact = (k, v, tone = '') => h('div.xp-fact', {}, [h('span.xp-fact__k.xp-mono', { text: k }), h(`span.xp-fact__v${tone ? `.xp-tone--${tone}` : ''}`, { text: v })]);
  const bigStat = (v, k) => h('div.xp-stat', {}, [h('b.xp-stat__v', { text: v }), h('span.xp-stat__k.xp-mono', { text: k })]);

  render();
  getTools().catch(() => {});
  return {
    /** For the dev page and tests: add a file by content, or load a sample. */
    add: (name, text) => addFile(name, typeof text === 'string' ? new TextEncoder().encode(text) : text),
    sample: useSample,
    verify: run,
    get result() { return result; },
    get files() { return files.map((f) => ({ name: f.name, kind: f.kind, bytes: f.bytes })); },
    unmount() { alive = false; files = []; result = null; try { tg.mainButton?.({ show: false }); } catch { /* ignore */ } clear(root); root.classList.remove('scr-verify'); },
  };
}

export default { meta, mount };
