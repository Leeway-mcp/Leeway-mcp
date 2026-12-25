// Policy Lab: replay your agents' real history under a draft policy, before you tighten (or loosen) it. Every decision
// comes from leeway-mcp's own policy engine running on this phone (engine/replay-engine.js); this screen only shows what
// it decided against what the ledger recorded. Sources: a ledger.jsonl or ledger export the owner opens or pastes, one
// handed over by Insights, or a labelled sample. Drafts: the Policy Builder (#/lab/p1.<token>), pasted settings or a
// policy file, or the quick edits here. Nothing leaves the phone: Apply copies files the owner puts in place himself.
import { h, header, section, badge, card, button, empty, segmented, skeleton, stat, stats, delta } from '../../ds/ui.js';
import * as M from './model.js';
import { pairBars, dayTable, dayLabel } from './charts.js';
import { takeHandoff } from './handoff.js';
import { planOf, replayPlan, ENGINE } from '../../engine/replay-engine.js';
import { SHARE_PREFIX } from '../policy/model.js';

export const meta = {
  id: 'lab', title: 'Policy Lab', icon: 'flask', order: 16, needs: [], parent: 'more', tail: true, kicker: 'Policy Lab',
  iconPaths: ['M9 3h6', 'M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3', 'M7.5 15h9'],
};

const SRC_LABEL = { ledger: 'Ledger file', 'export-json': 'Ledger export', 'export-ndjson': 'Ledger export', 'export-csv': 'Ledger export', sample: 'Sample ledger' };
const STATE_TONE = { paid: 'ok', asked: 'gold', held: 'hold', refused: 'no' };
const QUICK = [
  ['LEEWAY_PER_TX_LIMIT_USD', 'Per payment, USD', 'number'], ['LEEWAY_DAILY_LIMIT_USD', 'Per UTC day, USD', 'number'], ['LEEWAY_MICRO_ALLOWANCE_USD', 'Micro-payment allowance, USD', 'number'],
  ['LEEWAY_MAX_TX_PER_HOUR', 'Payments per hour', 'number'], ['LEEWAY_REQUIRE_APPROVAL', 'Approval for every non-micro payment', 'bool'],
  ['LEEWAY_DENYLIST', 'Denylist (hosts, addresses)', 'text'], ['LEEWAY_ALLOWLIST', 'Allowlist (hosts, addresses)', 'text'], ['LEEWAY_COUNTERPARTY_LIMITS', 'Merchant budgets (host=USD, …)', 'text'],
];
const ROWS = 40;

export function mount(root, ctx) {
  const S = { ledger: null, draft: null, baseline: null, range: '14', filter: 'all', run: null, busy: false, table: false, shown: ROWS, keptOpen: false };
  const scroll = h('div.lw-stack');
  root.classList.add('scr-lab');
  root.append(header({ kicker: 'Policy Lab', title: 'Test a policy on', accent: 'your history.', back: true }), scroll);
  const toast = (m, kind) => ctx.ui?.toast?.(m, { kind });
  const haptic = (k) => { try { ctx.tg?.haptic?.(k); } catch { /* not in Telegram */ } };
  let alive = true;

  /* ---------------- inputs ---------------- */
  function draftFromTail(route) {
    const tail = typeof route === 'string' ? route : route?.tail ?? '';
    if (!tail || !tail.startsWith(SHARE_PREFIX)) return false;
    try { const d = M.readPolicyText(tail); S.draft = { ...d, label: M.draftLabel(d), source: 'Policy Builder' }; S.run = null; return true; } catch { toast('That Policy Builder link could not be read.', 'no'); return false; }
  }
  async function useLedger(text, { label = '', kind = null } = {}) {
    try {
      const r = await M.readLedger(text);
      if (!alive) return;
      const bound = M.boundEntries(r.entries);
      const plan = planOf(bound.entries);
      S.ledger = { kind: kind ?? r.kind, label, integrity: r.integrity, approximate: Boolean(r.approximate), entries: bound.entries, cut: bound.cut, plan };
      S.run = null;
      haptic(r.integrity.verified || kind === 'sample' ? 'success' : 'warning');
    } catch (e) { haptic('error'); toast(e.message || 'This file could not be read.', 'no'); return; }
    render();
  }
  // text: the very sample ledger Insights showed (handed over), so the Lab replays the same entries, merchants and totals
  async function useSample(text = null) {
    scroll.replaceChildren(skeleton({ lines: 4, label: 'Writing a sample ledger with Leeway\u2019s own code' }));
    await frame();
    const { sampleLedger, SAMPLE_POLICY, SAMPLE_DRAFT } = await import('./sample.js');
    const s = typeof text === 'string' && text ? { text, policy: SAMPLE_POLICY, draft: SAMPLE_DRAFT, label: 'Sample ledger (fictional merchants)' } : sampleLedger({ now: Date.now() });
    S.baseline = { ...s.policy, label: s.policy.label, source: 'the sample\u2019s own policy' };
    if (!S.draft) S.draft = { env: { ...s.draft.env }, policyText: s.draft.policyText, label: M.draftLabel(s.draft), source: 'a first draft for the sample', ignored: [] };
    await useLedger(s.text, { label: s.label, kind: 'sample' });
  }
  const fileInput = h('input.lab-file', { type: 'file', accept: '.jsonl,.json,.ndjson,.csv,.txt,application/json,text/csv,text/plain', 'aria-label': 'Open a ledger file' });
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (!f) return;
    if (f.size > M.MAX_BYTES) { toast('This file is larger than 32 MB.', 'no'); return; }
    await useLedger(await f.text(), { label: f.name.slice(0, 60) });
  });
  function pasteSheet(what) {
    const ph = what === 'ledger' ? 'Paste ledger.jsonl or a ledger export' : 'Paste the env block (KEY=value), the MCP client config, leeway.policy.json, or a Policy Builder link';
    const ta = h('textarea.lab-paste', { rows: '8', placeholder: ph, 'aria-label': ph, spellcheck: 'false', autocomplete: 'off' });
    const go = button({ text: 'Read it', kind: 'primary', block: true, onClick: async () => {
      const t = ta.value; sh.close();
      if (!t.trim()) return;
      if (what === 'ledger') { await useLedger(t, { label: 'Pasted text' }); return; }
      try {
        const d = M.readPolicyText(t);
        const prev = what === 'baseline' ? S.baseline : S.draft;
        // a policy file alone keeps the settings it is pasted onto
        const next = d.env === undefined ? { env: { ...(prev?.env ?? {}) }, policyText: d.policyText, ignored: [] } : d;
        const full = { ...next, label: M.draftLabel(next), source: d.source };
        if (what === 'baseline') S.baseline = full; else S.draft = full;
        S.run = null;
        if (d.ignored?.length) toast(`${d.ignored.length} setting${d.ignored.length === 1 ? '' : 's'} not replayed (listed under the policy)`, '');
        haptic('success');
      } catch (e) { haptic('error'); toast(e.message, 'no'); }
      render();
    } });
    const note = what === 'ledger' ? 'Read on this phone only. Nothing is sent anywhere.' : what === 'baseline' ? 'The policy your Leeway runs now. With it the Lab first checks that it reproduces your ledger, so you know how far to trust the replay.' : 'Settings and a policy file are read here, never sent. Unknown or non-policy settings are listed, not used.';
    const sh = ctx.ui.sheet({ title: what === 'ledger' ? 'Paste a ledger' : what === 'baseline' ? 'Your policy now' : 'Paste a draft policy', body: h('div.scr-lab.lab-sheet', null, h('p.lab-note', { text: note }), ta), actions: [go] });
    setTimeout(() => ta.focus(), 300);
  }
  function quickSheet() {
    const base = S.draft?.env ?? {};
    const inputs = QUICK.map(([key, label, type]) => {
      const v = base[key] ?? '';
      const el = type === 'bool'
        ? h('select.lab-in', { 'aria-label': label, 'data-key': key }, h('option', { value: '', text: 'Leeway default (on)' }), h('option', { value: 'true', text: 'On' }), h('option', { value: 'false', text: 'Off' }))
        : h('input.lab-in', { type: type === 'number' ? 'number' : 'text', inputmode: type === 'number' ? 'decimal' : 'text', min: type === 'number' ? '0' : null, step: type === 'number' ? 'any' : null, 'aria-label': label, 'data-key': key, autocapitalize: 'off', spellcheck: 'false' });
      el.value = String(v);
      return h('label.lab-field', null, h('span.lab-field__l', null, label, h('span.lab-env', { text: key })), el);
    });
    const save = button({ text: 'Use these limits', kind: 'primary', block: true, onClick: () => {
      const env = { ...base };
      for (const wrap of inputs) { const el = wrap.querySelector('[data-key]'); const k = el.dataset.key; const v = String(el.value ?? '').trim(); if (v) env[k] = v; else delete env[k]; }
      const d = { env, policyText: S.draft?.policyText ?? '', ignored: [] };
      S.draft = { ...d, label: M.draftLabel(d), source: 'edited here' };
      S.run = null; sh.close(); haptic('light'); render();
    } });
    const sh = ctx.ui.sheet({ title: 'Draft limits', body: h('div.scr-lab.lab-sheet', null, h('p.lab-note', { text: 'Empty means Leeway\u2019s default. A policy file on the draft stays as it is; build chains, assets and a daily ceiling in the Policy Builder.' }), ...inputs), actions: [save] });
  }

  /* ---------------- the replay ---------------- */
  const frame = () => new Promise((r) => setTimeout(r, 40));
  async function run() {
    if (!S.ledger || !S.draft || S.busy) return;
    S.busy = true; render(); await frame();
    try {
      const plan = S.ledger.plan;
      const loadAt = Date.now();
      const out = replayPlan(plan, { env: S.draft.env, policyText: S.draft.policyText, loadAt });
      const base = S.baseline ? replayPlan(plan, { env: S.baseline.env, policyText: S.baseline.policyText, loadAt, trace: false }) : null;
      S.run = { out, base, fid: base?.ok ? M.fidelity(plan, base) : null, digest: base?.ok ? M.digestMatch(S.ledger.entries, base.digest) : null, draftDigest: out.ok ? M.digestMatch(S.ledger.entries, out.digest) : null, at: loadAt };
      haptic(out.ok ? 'success' : 'error');
    } catch (e) { S.run = { error: String(e?.message ?? e).slice(0, 300) }; haptic('error'); }
    S.busy = false; S.shown = ROWS;
    if (alive) render();
  }

  /* ---------------- render ---------------- */
  function render() {
    const out = [];
    if (!S.ledger) out.push(...pickSource());
    else {
      out.push(sourceBar());
      if (!S.ledger.integrity.verified && S.ledger.kind !== 'sample') out.push(card({}, empty({ icon: 'warn', tone: 'no', title: 'Not replayed', body: S.ledger.integrity.detail })));
      else {
        out.push(policyCard());
        if (S.busy) out.push(card({}, skeleton({ lines: 5, label: 'Replaying every action through Leeway\u2019s policy engine' })));
        else if (S.run?.error) out.push(card({}, empty({ icon: 'warn', tone: 'no', title: 'The replay stopped', body: S.run.error })));
        else if (S.run && !S.run.out.ok) out.push(card({}, empty({ icon: 'warn', tone: 'no', title: 'Leeway would not start with this draft', body: S.run.out.errors.slice(0, 3).join(' · ') })));
        else if (S.run) out.push(...results());
      }
    }
    // Node.replaceChildren prints a null as the text "null": optional parts (no draft yet) are dropped first
    scroll.replaceChildren(...out.filter(Boolean));
  }
  function pickSource() {
    return [
      h('p.lw-lede', { text: 'Replay every action your agents took through Leeway\u2019s own policy engine, under a draft policy, and see exactly what would have changed.' }),
      S.draft ? h('div.lab-pending', null, h('span.lw-kicker', { text: 'Draft ready' }), h('b', { text: S.draft.label }), h('span.lab-pol__s', { text: `from ${S.draft.source}. Now pick the history to test it on.` })) : null,
      card({ tone: 'gold' }, h('div.lab-opt', null, h('span.lw-kicker', { text: 'Your ledger' }), h('h3', { text: 'Open ledger.jsonl' }),
        h('p.lab-note', { text: 'From the state folder of the machine Leeway runs on (~/.leeway-mcp/ledger.jsonl). Its hash chain is checked here first. An export works too (leeway-mcp ledger export --format json), with fewer facts.' }),
        h('div.lab-btns', null,
          h('label.lw-btn.is-primary.is-m.lab-filebtn', null, fileInput, h('span.lw-btn__t', { text: 'Open file' })),
          button({ text: 'Paste', kind: 'secondary', size: 'm', onClick: () => pasteSheet('ledger') })))),
      card({}, h('div.lab-opt', null, h('span.lw-kicker', { text: 'Console' }), h('h3', { text: 'From your paired Leeway' }),
        h('p.lab-note', { text: 'The Owner Console state carries totals, not each action, so it cannot be replayed. Open the ledger file above; Insights can hand it over too.' }))),
      button({ text: 'Try it on a sample ledger', kind: 'ghost', block: true, onClick: useSample }),
      foot(),
    ];
  }
  const foot = () => h('p.lab-foot', null, h('span.lw-serif', { text: 'Replayed here, kept here.' }), h('span', { text: ` Leeway ${ENGINE.version} policy code runs on this phone; the ledger and the policy never leave it.` }));
  function sourceBar() {
    const L = S.ledger, c = L.plan.counts;
    const tag = L.kind === 'sample' ? badge('Sample', 'gold') : L.integrity.verified ? badge('Verified', 'ok') : badge('Not verified', 'no');
    const span = L.plan.first != null ? `${dayLabel(M.dayOf(L.plan.first))} to ${dayLabel(M.dayOf(L.plan.last))}` : 'no actions';
    return h('div.lab-src', null,
      h('div.lab-src__b', null,
        h('span.lab-src__t', null, h('span', { text: SRC_LABEL[L.kind] ?? 'Ledger' }), tag),
        h('span.lab-src__s', { text: `${L.label ? `${L.label} · ` : ''}${L.plan.actions.length} payment actions${Number.isFinite(L.integrity?.entries) && L.integrity.entries !== L.plan.actions.length ? ` of ${L.integrity.entries} entries` : ''} · ${span}` }),
        h('span.lab-src__s', { text: `${c.exact} exact · ${c.approximate} approximate · ${c.kept} kept as recorded` })),
      button({ text: 'Change', kind: 'ghost', size: 'm', onClick: () => { S.ledger = null; S.run = null; render(); } }));
  }
  function policyRow(kind, p) {
    const title = kind === 'draft' ? 'Draft' : 'Your policy now';
    return h('div.lab-pol', { 'data-pol': kind }, h('div.lab-pol__b', null,
      h('span.lw-kicker', { text: title }),
      h('b.lab-pol__t', { text: p ? p.label : kind === 'draft' ? 'No draft yet' : 'Optional' }),
      h('span.lab-pol__s', { text: p ? `from ${p.source}${p.policyText ? ' · with a policy file' : ''}` : kind === 'draft' ? 'Edit limits here, paste settings, or come from the Policy Builder' : 'Add it to check that the replay reproduces your ledger' }),
      p?.ignored?.length ? h('span.lab-pol__s.is-warn', { text: `Not replayed: ${p.ignored.map((x) => x.key).join(', ')}` }) : null));
  }
  function policyCard() {
    const ex = S.draft ? M.exportsOf(S.draft) : null;
    return card({}, h('div.lab-pols', null,
      policyRow('draft', S.draft),
      h('div.lab-btns.is-wrap', null,
        button({ text: S.draft ? 'Edit limits' : 'Set limits', kind: 'secondary', size: 'm', onClick: quickSheet }),
        button({ text: 'Paste', kind: 'ghost', size: 'm', onClick: () => pasteSheet('draft') }),
        ex?.builderToken ? button({ text: 'Policy Builder', kind: 'ghost', size: 'm', onClick: () => go(`#/policy/${ex.builderToken}`) }) : button({ text: 'Policy Builder', kind: 'ghost', size: 'm', onClick: () => go('#/policy') })),
      h('i.lab-rule'),
      policyRow('baseline', S.baseline),
      h('div.lab-btns.is-wrap', null, button({ text: S.baseline ? 'Replace' : 'Add your policy now', kind: 'ghost', size: 'm', onClick: () => pasteSheet('baseline') }), S.baseline ? button({ text: 'Remove', kind: 'ghost', size: 'm', onClick: () => { S.baseline = null; S.run = null; render(); } }) : null),
      button({ text: S.run ? 'Replay again' : `Replay ${S.ledger.plan.actions.length} actions`, kind: 'primary', block: true, icon: 'bolt', onClick: run }),
      !S.draft ? h('p.lab-note', { text: 'Set a draft first: its limits are what the replay runs.' }) : null));
  }
  const go = (path) => { if (typeof ctx.nav === 'function' ? ctx.nav(path) === false : true) location.hash = path; };

  function results() {
    const plan = S.ledger.plan, R = S.run;
    const win = M.windowOf(plan, S.range);
    const c = M.compare(plan, R.out, win);
    const rangeLabel = M.RANGES.find(([k]) => k === S.range)?.[1] ?? '';
    const out = [h('div.lab-range', null, segmented(M.RANGES, S.range, (k) => { S.range = k; S.shown = ROWS; render(); }))];
    // the summary diff
    const tile = (k, label) => {
      const a = c.before[k], b = c.after[k];
      const d = b.count - a.count;
      // ds stat (design pass): the draft's count, the change against the record as a neutral delta (more held is not
      // "bad" and fewer paid is not "good" here: it is the owner's call), and what the record said
      const el = stat({ label, value: String(b.count), delta: d ? delta(d, { good: d > 0 ? 'up' : 'down' }) : null,
        sub: `${d === 0 ? 'same as' : 'vs'} ${a.count} recorded · ${M.usdText(b.usd)} (was ${M.usdText(a.usd)})` });
      el.classList.add('lab-tile', `is-${STATE_TONE[k]}`);
      return el;
    };
    out.push(card({ tone: 'gold' }, h('div.lab-sum', null,
      h('span.lw-kicker', { text: `With this policy · last ${rangeLabel}` }),
      h('ul.lab-head', null, c.headline.map((x) => h(`li.is-${x.tone}`, null, h(`i.lab-dot.is-${x.tone}`), h('span', { text: x.text })))),
      stats(tile('paid', 'Paid'), tile('asked', 'Asked you'), tile('held', 'Held'), tile('refused', 'Refused')),
      h('p.lab-note', { text: `${c.counts.replayed} of ${c.counts.actions} actions replayed through Leeway\u2019s policy engine${c.counts.approximate ? ` (${c.counts.approximate} approximate)` : ''}${c.counts.kept ? `; ${c.counts.kept} kept as recorded` : ''}. Held payments count as paid only where you approved the same request then.` }))));
    // fidelity: the policy now, replayed
    if (R.fid) {
      const f = R.fid;
      out.push(section('Does the replay match your ledger?'), card({}, h('div.lab-fid', null,
        h('b.lab-fid__v', { text: `${f.same} of ${f.replayed}` }),
        h('p', { text: `recorded decisions come out the same when your policy now (${S.baseline.label}) is replayed.${f.differ.length ? ` ${f.differ.length} differ${f.differ.filter((x) => x.caveat).length ? ', flagged where the ledger lacks what they depend on' : ': the policy then was not this one, or the ledger lacks an input'}.` : ' The replay can be trusted for this ledger.'}` }),
        R.digest?.spends ? h('p.lab-note', { text: `Limits digest: ${R.digest.same} of ${R.digest.spends} payments were guarded by exactly these limits (each spend entry records the digest of the limits in force).` }) : null)));
    }
    // per-day chart
    if (c.days.length) {
      const chart = pairBars(c.days);
      out.push(section('Paid per day', 'UTC'), card({},
        h('p.lab-msg', { text: c.capHits.length ? `The draft\u2019s daily limit is reached on ${c.capHits.length} day${c.capHits.length === 1 ? '' : 's'}: after that, payments wait for you.` : 'The draft\u2019s daily limit is never reached in this range.' }),
        S.table ? dayTable(c.days) : chart.el,
        h('div.lab-chartacts', null, button({ text: S.table ? 'Chart' : 'Table', kind: 'ghost', size: 'm', onClick: () => { S.table = !S.table; render(); } }))));
    }
    // the changed actions
    out.push(section('What changes', `${c.changes.length}`), card({ pad: false }, changesList(plan, R.out, c)));
    // not replayed, honestly
    out.push(...honesty(plan, c));
    // apply
    out.push(section('Apply'), applyCard(c, rangeLabel));
    out.push(foot());
    return out;
  }
  function changesList(plan, out, c) {
    const pick = S.filter;
    const rows = pick === 'kept' ? c.kept.map((i) => ({ i, kept: true }))
      : c.changes.filter((x) => pick === 'all' || (pick === 'held' && (x.to === 'held' || x.to === 'asked') && x.from !== 'held' && x.from !== 'asked') || (pick === 'refused' && x.to === 'refused') || (pick === 'through' && x.to === 'paid'));
    const list = rows.slice(0, S.shown).map((x) => {
      const a = plan.actions[x.i], r = out.results[x.i];
      const s0 = M.stateOfRecorded(a), s1 = x.kept ? s0 : M.stateOfResult(r);
      const why = x.kept ? a.missing[0] : (M.CHANGE[`${s0}>${s1}`] ?? '');
      return h('button.lab-act', { type: 'button', 'data-act': a.id, onclick: () => explainSheet(x.i) },
        h('span.lab-act__l', null,
          h('b', { text: `${M.usdText(a.usd)} · ${shownParty(a.counterparty)}` }),
          h('span.lab-act__s', { text: `${M.timeText(a.t)} UTC · ${a.tool || a.kind}${a.status === 'approximate' ? ' · approximate' : ''}${r?.caveat ? ' · see note' : ''}` }),
          h('span.lab-act__w', { text: why })),
        h('span.lab-act__r', null, h(`span.lab-pill.is-${STATE_TONE[s0]}`, { text: M.STATE_LABEL[s0] }), h('i.lab-arrow', { 'aria-hidden': 'true', text: '→' }), h(`span.lab-pill.is-${STATE_TONE[s1]}`, { text: x.kept ? 'Kept' : M.STATE_LABEL[s1] })));
    });
    return h('div.lab-changes', null,
      h('div.lab-filters', null, segmented(M.FILTERS, S.filter, (k) => { S.filter = k; S.shown = ROWS; render(); })),
      list.length ? h('div.lab-acts', null, list) : h('p.lab-note.lab-pad', { text: pick === 'kept' ? 'Every action in this range was replayed.' : 'Nothing of this kind changes.' }),
      rows.length > S.shown ? button({ text: `Show ${Math.min(ROWS, rows.length - S.shown)} more of ${rows.length - S.shown}`, kind: 'ghost', block: true, onClick: () => { S.shown += ROWS; render(); } }) : null);
  }
  function honesty(plan, c) {
    const items = [];
    if (c.counts.kept) items.push(`${c.counts.kept} action${c.counts.kept === 1 ? ' is' : 's are'} kept as recorded on both sides: what decided ${c.counts.kept === 1 ? 'it' : 'them'} is not in the ledger, or was not the policy (filter: Kept).`);
    if (c.counts.approximate) items.push(`${c.counts.approximate} replayed as approximate: an input the executor had (a transaction simulation, an agent\u2019s own limits, a session host) is inferred from what the entry kept. Each says which.`);
    if (c.counts.caveat) items.push(`${c.counts.caveat} decision${c.counts.caveat === 1 ? '' : 's'} rest on who you know (new recipient, look-alike), and this ledger has spend grants whose counterparties it does not name.`);
    items.push(...plan.notes);
    if (S.ledger.cut) items.push(`Only the newest ${M.MAX_ACTIONS.toLocaleString('en-US')} actions are replayed, from ${S.ledger.cut.before.slice(0, 10)}: who the owner knew before that starts empty.`);
    if (S.ledger.approximate) items.push('An export carries fewer facts than ledger.jsonl: every action is approximate.');
    items.push('The replay assumes an owner key and a Telegram owner chat, as leeway-mcp setup makes them. Past payments are screened against the screening lists this app ships today. Times are UTC, as Leeway counts its days.');
    if (S.draft?.ignored?.length) items.push(`Not replayed from the draft: ${S.draft.ignored.map((x) => `${x.key} (${x.why})`).join('; ')}.`);
    return [section('What the replay cannot know'), card({}, h('ul.lab-honest', null, items.map((t) => h('li', { text: t }))))];
  }
  function applyCard(c, rangeLabel) {
    const ex = M.exportsOf(S.draft);
    const copy = async (text, what) => { const ok = typeof ctx.tg?.copy === 'function' ? (await ctx.tg.copy(text)) !== false : await copyText(text); haptic(ok ? 'success' : 'warning'); toast(ok ? `${what} copied` : 'Select and copy it', ok ? 'ok' : ''); };
    // a Console that can take a policy (a later Owner Console protocol) gets the draft; the machine still asks its owner
    const push = typeof ctx.console?.pushPolicy === 'function' ? button({ text: 'Send to my Leeway', kind: 'secondary', block: true, onClick: async () => { try { await ctx.console.pushPolicy({ env: S.draft.env, policyText: S.draft.policyText }); toast('Sent: confirm it on your machine', 'ok'); } catch (e) { toast(e?.message || 'Not sent', 'no'); } } }) : null;
    return card({}, h('div.lab-apply', null,
      h('p.lab-note', { text: 'The Lab never changes your Leeway. Put these where Leeway runs: the settings in your MCP client config env, the policy file at LEEWAY_POLICY_FILE. A looser change is held at the next start until you confirm it with your owner key.' }),
      button({ text: 'Copy the settings', kind: 'primary', block: true, icon: 'copy', onClick: () => copy(ex.env, 'Settings') }),
      ex.policy ? button({ text: 'Copy the policy file', kind: 'secondary', block: true, icon: 'copy', onClick: () => copy(ex.policy, 'Policy file') }) : null,
      ex.builderLink ? button({ text: 'Copy a Policy Builder link', kind: 'ghost', block: true, onClick: () => copy(ex.builderLink, 'Link') }) : null,
      h('div.lab-btns', null,
        button({ text: 'Download leeway.env', kind: 'ghost', size: 'm', onClick: () => download(ex.env, 'leeway.env', 'text/plain') }),
        ex.policy ? button({ text: 'Download policy', kind: 'ghost', size: 'm', onClick: () => download(ex.policy, 'leeway.policy.json', 'application/json') }) : null),
      button({ text: 'Copy this summary', kind: 'ghost', block: true, onClick: () => copy(M.summaryText(c, { draft: S.draft, rangeLabel }), 'Summary') }),
      push,
      h('pre.lab-pre', { tabindex: '0', text: ex.env })));
  }

  function download(text, name, type) {
    try {
      const url = URL.createObjectURL(new Blob([text], { type }));
      const a = h('a', { href: url, download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch { toast('Download did not work here. Use Copy.', 'no'); }
  }

  /* ---------------- Explain ---------------- */
  function explainSheet(i) {
    const x = M.explain(S.ledger.plan, S.run.out, i, S.draft);
    const pill = (st, kept) => h(`span.lab-pill.is-${STATE_TONE[st]}`, { text: kept ? 'Kept as recorded' : M.STATE_LABEL[st] });
    const block = [];
    block.push(h('p.lab-ex__what', { text: `${M.usdText(x.usd)} to ${shownParty(x.counterparty, true)} · ${x.tool || x.kind}${x.chain ? ` on ${x.chain}` : ''} · ${M.timeText(Date.parse(x.at))} UTC${x.seq ? ` · entry ${x.seq}` : ''}` }));
    block.push(h('div.lab-ex__vs', null,
      h('div', null, h('span.lw-kicker', { text: 'Recorded' }), pill(x.recorded.state), x.recorded.reasons.length ? h('ul.lab-reasons', null, x.recorded.reasons.map((r) => h('li', { text: r }))) : h('p.lab-note', { text: x.recorded.state === 'paid' ? 'Allowed by the policy then.' : '' })),
      h('div', null, h('span.lw-kicker', { text: 'With this policy' }), pill(x.after.state, x.after.kept), x.after.kept ? h('p.lab-note', { text: x.after.reason }) : h('ul.lab-reasons', null, (x.after.reasons ?? []).map((r) => h('li', { text: r }))))));
    if (x.replayed) {
      block.push(h('h4.lab-sub', { text: 'Why: the rule that decided' }));
      for (const k of x.deciding) block.push(ruleBlock(k));
      if (x.others.length) { block.push(h('h4.lab-sub', { text: 'Also true' })); for (const k of x.others) block.push(ruleBlock(k, true)); }
      if (x.totals.length) block.push(h('h4.lab-sub', { text: 'Totals at that moment (UTC day)' }), h('dl.lab-totals', null, x.totals.map((t) => h('div', null, h('dt', { text: t.label }), h('dd', null, h('b', { text: t.value }), t.of ? h('span', { text: ` ${t.of}` }) : null)))));
      if (x.trace.length) block.push(h('h4.lab-sub', { text: 'Policy file, rule by rule' }), h('ul.lab-trace', null, x.trace.map((t) => h(`li${t.matched ? '.is-on' : ''}`, null, h('b', { text: t.rule }), h('span', { text: t.matched ? ` matched${t.effect ? `: ${t.effect}` : ''}${t.budget ? ` · $${t.budget.spent} of $${t.budget.daily} spent today before it` : ''}` : ` did not match${t.failed ? ` (${t.failed})` : ''}` }), t.lines ? h('span.lab-mute', { text: ` · lines ${t.lines.from}-${t.lines.to}` }) : null))));
    }
    if (x.caveat) block.push(h('p.lab-warn', { text: x.caveat }));
    if (x.missing.length) block.push(h('h4.lab-sub', { text: x.status === 'kept' ? 'Why it is not replayed' : 'Not in the ledger' }), h('ul.lab-honest', null, x.missing.map((m) => h('li', { text: m }))));
    block.push(h('p.lab-note', { text: `${x.status === 'exact' ? 'Exact replay: every input came from the entry.' : x.status === 'approximate' ? 'Approximate replay: see what the ledger did not hold.' : 'Not replayed.'} Decided by Leeway ${ENGINE.version} policy code on this phone.` }));
    ctx.ui.sheet({ title: 'Explain this decision', body: h('div.scr-lab.lab-ex', null, block) });
  }
  function ruleBlock(k, quiet = false) {
    const lines = [];
    if (k.policy) lines.push(h('pre.lab-code', { text: k.policy.text, 'data-lines': `${k.policy.from}` }), h('span.lab-mute', { text: `leeway.policy.json, lines ${k.policy.from}-${k.policy.to}` }));
    else if (k.rule === 'policy_file') lines.push(h('span.lab-mute', { text: 'In the draft\u2019s policy file.' }));
    for (const s of k.settings ?? []) lines.push(h('pre.lab-code', { text: s.unset ? s.text : `${s.line}  ${s.text}` }));
    if (!k.policy && !(k.settings ?? []).length && k.setting && k.setting !== '-') lines.push(h('span.lab-mute', { text: `Comes from: ${k.setting}` }));
    return h(`div.lab-rulebox${quiet ? '.is-quiet' : ''}`, null, h('b', { text: k.name }), h('p', { text: k.reason }), lines);
  }
  const shownParty = (p, full = false) => (/^0x[0-9a-f]{40}$/i.test(String(p)) ? (full ? String(p) : `${String(p).slice(0, 6)}…${String(p).slice(-4)}`) : String(p || 'no counterparty').slice(0, 60));

  /* ---------------- start ---------------- */
  draftFromTail(ctx.route);
  const handed = takeHandoff();
  if (handed?.text && !handed.sample) useLedger(handed.text, { label: handed.label });
  else if (handed?.sample) useSample(handed.text);
  else render();
  return {
    onRoute(route) { if (draftFromTail(route)) render(); },
    unmount() { alive = false; root.classList.remove('scr-lab'); },
    // for the tests
    get state() { return S; }, run, useSample,
  };
}

async function copyText(text) {
  try { if (globalThis.navigator?.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* fall back */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', '');
    Object.assign(ta.style, { position: 'fixed', left: '-9999px', top: '0', opacity: '0' });
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}
