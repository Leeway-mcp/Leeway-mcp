// Policy Builder screen of the Leeway Mini App (#/policy). The owner builds a Leeway setup (limits, micro-allowance,
// approvals, who may be paid, chains and assets, budget sessions, the stop switch, the agent's tools) from a preset
// that mirrors a real template, throws sample agent actions at it and reads leeway-mcp's own answer for each, then
// exports the exact MCP client config, env file, policy file and commands. The simulator is leeway-mcp's policy code
// bundled for the browser (site/app/engine), loaded on demand; nothing here needs the network.
import { ICONS, clear, h, icon, s } from './dom.js';
import { CHAINS, CHAINS_NEXT, ASSETS, GROUPS, FIELD } from './fields.js';
import {
  PRESETS, PRESET, FIELDS, DECK, CARD, VERDICT, SOURCE, MAX_ACTIONS, defaultSetup, presetSetup, normalizeSetup, valueOf, setField, setPart,
  policyDocOf, policyTextOf, mcpConfigText, envFileText, commandsOf, shareLink, shareToken, readShareToken, homeChain, cardHint,
  describeAction, fmt, clock, tally, timelineOf, customAction, WORLD,
} from './model.js';
import { encodeQr, qrPath } from './qr.js';
import { SINCE_ON_NPM, TEMPLATES_SINCE } from '../../core/versions.js';

export const meta = Object.freeze({ id: 'policy', title: 'Policy Builder', icon: 'logo', iconPaths: ICONS.logo, order: 15, needs: Object.freeze([]) });

const TABS = [{ id: 'build', label: 'Build', icon: 'build' }, { id: 'sim', label: 'Simulate', icon: 'play' }, { id: 'export', label: 'Export', icon: 'export' }];
const EXPORTS = [{ id: 'mcp', label: 'MCP config' }, { id: 'env', label: 'Env file' }, { id: 'policy', label: 'Policy file' }, { id: 'cmds', label: 'Commands' }];
const usd = (n) => (n == null ? '' : `$${fmt(n)}`);

/**
 * @param {HTMLElement} root
 * @param {object} ctx  the shell's context (CONTRACT.md): tg, nav, store, t; ctx.loadSim and ctx.route for tests.
 */
export function mount(root, ctx = {}) {
  const tg = ctx.tg || {};
  const store = {
    get: (k) => { try { return ctx.store?.get ? ctx.store.get(k) : ctx.store?.getItem?.(k) ?? null; } catch { return null; } },
    set: (k, v) => { try { if (ctx.store?.set) ctx.store.set(k, v); else ctx.store?.setItem?.(k, v); } catch { /* ignore */ } },
  };
  const haptic = (k) => { try { tg.haptic?.(k); } catch { /* not in Telegram */ } };
  let alive = true, SIM = null, day = null, busy = false, timer = 0, flash = null, linked = false;
  let tab = 'build', exportTab = 'mcp', qrMode = 'link', custom = { kind: 'x402', usd: '4', host: 'new-shop.example', to: WORLD.stranger, chain: '' };
  const open = new Set(['limits']);
  let setup = defaultSetup(), cards = [];

  // a link to a setup (#/policy/p1.…) wins over the stored one
  const route = String(ctx.route ?? (typeof location !== 'undefined' ? location.hash : '') ?? '');
  const tok = (/#?\/?policy\/(p1\.[A-Za-z0-9_-]+)/.exec(route) || [])[1];
  const fromLink = tok ? readShareToken(tok) : null;
  if (fromLink) { setup = fromLink; linked = true; } else {
    try {
      const saved = JSON.parse(store.get('state') || 'null');
      if (saved && typeof saved === 'object') {
        const st = readShareToken(saved.setup);
        if (st) setup = st;
        if (Array.isArray(saved.cards)) cards = saved.cards.filter((c) => (typeof c === 'string' && CARD[c]) || (c && typeof c === 'object' && customAction(c.custom))).slice(0, MAX_ACTIONS);
        if (TABS.some((t) => t.id === saved.tab)) tab = saved.tab;
      }
    } catch { /* a fresh start */ }
  }
  const persist = () => store.set('state', JSON.stringify({ setup: shareToken(setup), cards, tab }));

  root.classList.add('scr-policy');
  clear(root);
  const top = h('header.pb-top');
  const tabsEl = h('nav.pb-tabs', { attrs: { role: 'tablist', 'aria-label': 'Policy Builder' } });
  const body = h('div.pb-body');
  root.append(top, tabsEl, body);

  const load = ctx.loadSim || (() => import('./sim.js'));
  load().then((m) => { if (!alive) return; SIM = m; rebuild(true); }).catch((e) => {
    if (!alive) return;
    day = { failed: String(e?.message || e).slice(0, 160) };
    render();
  });

  /* ---------------- state changes ---------------- */
  function change(next, { keepCards = true } = {}) {
    setup = normalizeSetup(next);
    if (!keepCards) cards = [];
    persist();
    render();
    schedule();
  }
  function schedule() { clearTimeout(timer); timer = setTimeout(() => rebuild(false), 220); }
  // a fresh engine with the setup, then the cards again (a setting changed: every answer may change)
  function rebuild(first) {
    if (!alive || !SIM) return;
    busy = true;
    if (!first) renderStatus();
    setTimeout(() => {
      if (!alive) return;
      try {
        day = SIM.openDay(setup);
        if (day.ok) for (const c of cards) day.play(c);
      } catch (e) { day = { failed: String(e?.message || e).slice(0, 200) }; }
      busy = false;
      render();
    }, 0);
  }
  function play(card) {
    if (!day?.ok || busy) return;
    if (day.results.length >= MAX_ACTIONS) { flash = { tone: 'hold', text: `The sample day holds ${MAX_ACTIONS} actions. Reset it to start again.` }; render(); return; }
    let rs;
    try { rs = day.play(card); } catch (e) { flash = { tone: 'no', text: String(e.message) }; render(); return; }
    cards.push(card);
    persist();
    const tones = rs.map((r) => VERDICT[r.verdict]?.tone);
    haptic(tones.includes('no') ? 'error' : tones.includes('hold') ? 'warning' : 'light');
    flash = null;
    render();
    const first = body.querySelector('.pb-feed__item');
    if (first) first.classList.add('is-fresh');
  }
  function resetDay() { cards = []; persist(); rebuild(false); }
  function setTab(id) { tab = id; persist(); render(); try { root.scrollIntoView?.({ block: 'start' }); } catch { /* ignore */ } }

  /* ---------------- render ---------------- */
  function render() {
    if (!alive) return;
    renderTop();
    renderTabs();
    clear(body);
    if (tab === 'build') renderBuild();
    else if (tab === 'sim') renderSim();
    else renderExport();
    mainButton();
  }
  function renderTop() {
    clear(top).append(
      h('div.pb-brand', {}, [icon('logo', 'pb-brand__ico'), h('span.pb-mono', { text: 'Policy Builder' })]),
      h('span.pb-engine', { attrs: { title: day?.sourceHash ? `sources ${day.sourceHash.slice(0, 12)}` : '' }, text: day?.version ? `engine · leeway-mcp ${day.version}` : 'engine · loading' }),
    );
  }
  function renderTabs() {
    clear(tabsEl);
    for (const t of TABS) {
      const n = t.id === 'sim' && day?.results?.length ? day.results.length : null;
      tabsEl.append(h(`button.pb-tab${tab === t.id ? '.is-on' : ''}`, { attrs: { type: 'button', role: 'tab', 'aria-selected': tab === t.id ? 'true' : 'false' }, data: { tab: t.id }, on: { click: () => setTab(t.id) } }, [icon(t.icon), h('span', { text: t.label }), n ? h('b.pb-tab__n', { text: n }) : null]));
    }
  }
  function renderStatus() {
    const el = body.querySelector('.pb-status');
    if (el) el.replaceWith(statusCard());
  }
  function statusCard() {
    if (!SIM && !day?.failed) return h('div.pb-status.is-wait', {}, [h('i.pb-spin', { attrs: { 'aria-hidden': 'true' } }), h('p', { text: 'Starting leeway-mcp\'s policy engine on this phone…' })]);
    if (day?.failed) return h('div.pb-status.is-no', {}, [icon('alert'), h('div', {}, [h('p', { text: 'The engine did not load.' }), h('p.pb-mute', { text: day.failed })])]);
    if (busy || !day) return h('div.pb-status.is-wait', {}, [h('i.pb-spin', { attrs: { 'aria-hidden': 'true' } }), h('p', { text: 'Checking the settings with the engine…' })]);
    if (!day.ok) {
      return h('div.pb-status.is-no', { attrs: { role: 'alert' } }, [icon('alert'), h('div', {}, [
        h('p', { text: 'Leeway would refuse to start with these settings:' }),
        h('ul.pb-errs', {}, day.errors.slice(0, 6).map((x) => h('li.pb-line', { text: x }))),
      ])]);
    }
    return h('div.pb-status.is-ok', {}, [icon('check'), h('div', {}, [
      h('p', { text: `leeway-mcp ${day.version} starts with these settings${policyDocOf(setup) ? ' and this policy file' : ''}.` }),
      ...day.warnings.slice(0, 3).map((w) => h('p.pb-mute.pb-small', { text: `Warning: ${w}` })),
    ])]);
  }

  /* ---------------- Build ---------------- */
  function renderBuild() {
    const p = setup.preset ? PRESET[setup.preset] : null;
    body.append(h('section.pb-hero', {}, [
      h('h1.pb-title', { text: 'Your agent\u2019s rules' }),
      h('p.pb-lede', { text: 'Start from a preset, tune it, then throw sample actions at it. Every answer comes from leeway-mcp\u2019s own policy engine, running on this phone.' }),
      linked ? h('p.pb-linked', {}, [icon('link'), h('span', { text: 'Opened from a shared link.' })]) : null,
    ]));
    body.append(h('h2.pb-h2', { text: 'Start from' }), presetRail(PRESETS.filter((x) => !x.more)), h('h2.pb-h2.pb-h2--sub', {}, ['More, from the agent templates', SINCE_ON_NPM ? null : h('span.pb-next', { text: ` coming in ${TEMPLATES_SINCE}` })]), presetRail(PRESETS.filter((x) => x.more)));
    if (p) body.append(provenance(p));
    body.append(statusCard(), summary());
    for (const g of GROUPS) body.append(groupCard(g));
    body.append(h('div.pb-actions', {}, [
      h('button.pb-btn.pb-btn--gold', { attrs: { type: 'button' }, data: { go: 'sim' }, on: { click: () => setTab('sim') } }, [icon('play'), h('span', { text: 'Simulate a day' })]),
      h('button.pb-btn', { attrs: { type: 'button' }, data: { go: 'export' }, on: { click: () => setTab('export') } }, [icon('export'), h('span', { text: 'Export' })]),
    ]));
    body.append(labButton());
    body.append(h('p.pb-foot', {}, [h('button.pb-link', { attrs: { type: 'button' }, data: { act: 'defaults' }, text: 'Back to Leeway\u2019s defaults', on: { click: () => change(defaultSetup(), { keepCards: true }) } })]));
  }
  function presetRail(list) {
    return h('div.pb-rail', { attrs: { role: 'list' } }, list.map((p) => h(`button.pb-preset${setup.preset === p.id ? '.is-on' : ''}`, { attrs: { type: 'button', role: 'listitem', 'aria-pressed': setup.preset === p.id ? 'true' : 'false' }, data: { preset: p.id }, on: { click: () => { haptic('light'); change(presetSetup(p.id)); } } }, [
      h('span.pb-preset__tag', { text: p.tag }),
      h('b.pb-preset__title', { text: p.title }),
      h('span.pb-preset__blurb', { text: p.blurb }),
      h('span.pb-preset__src', {}, [p.source.next ? h(SINCE_ON_NPM ? 'span.pb-src' : 'span.pb-next', { text: SINCE_ON_NPM ? 'agent template' : `${TEMPLATES_SINCE} template` }) : h('span.pb-src', { text: 'policy template' }), h('span.pb-mono', { text: p.source.name })]),
    ])));
  }
  function provenance(p) {
    const rows = Object.entries(p.from || {}).filter(([, v]) => v && typeof v === 'object' && v.builder).map(([k, v]) => h('li', {}, [h('b.pb-mono', { text: k === 'chains' || k === 'assets' || k === 'sessions' ? k : k.replace(/^LEEWAY_/, '') }), h('span', { text: ` ${v.builder}` })]));
    const src = p.source.kind === 'agent-template'
      ? `Mirrors the ${p.source.name} agent template${p.source.companion ? ` (with its ${p.source.companion} companion)` : ''}${SINCE_ON_NPM ? '. `leeway-mcp init --template` writes it on a new install; every setting below also works in the client config env.' : `. The template command is coming in ${TEMPLATES_SINCE}; every setting below already works in this version\u2019s client config env.`}`
      : `Mirrors the ${p.source.name} policy template (${p.source.path}), as settings.`;
    return h('div.pb-prov', {}, [h('p', { text: src }), rows.length ? h('p.pb-mute.pb-small', { text: 'The builder\u2019s own choices:' }) : null, rows.length ? h('ul.pb-prov__list', {}, rows) : null]);
  }
  function summary() {
    const v = (k) => valueOf(setup, k);
    const cell = (label, value, note) => h('div.pb-sum__cell', {}, [h('span.pb-mono.pb-mute', { text: label }), h('b.pb-sum__big', { text: value }), note ? h('span.pb-small.pb-mute', { text: note }) : null]);
    return h('div.pb-sum', {}, [
      cell('Per payment', usd(v('LEEWAY_PER_TX_LIMIT_USD')), v('LEEWAY_REQUIRE_APPROVAL') ? 'above micro: you approve' : 'inside: passes'),
      cell('Per day', usd(v('LEEWAY_DAILY_LIMIT_USD')), setup.ceiling ? `refused past ${usd(setup.ceiling)}` : 'then you approve'),
      cell('Hard cap', usd(v('LEEWAY_HARD_CAP_USD')), 'refused above'),
    ]);
  }
  function groupSummary(id) {
    const v = (k) => valueOf(setup, k);
    const list = (k) => String(setup.env[k] || '').split(',').filter(Boolean).length;
    switch (id) {
      case 'limits': return `${usd(v('LEEWAY_PER_TX_LIMIT_USD'))} · ${usd(v('LEEWAY_DAILY_LIMIT_USD'))}/day · cap ${usd(v('LEEWAY_HARD_CAP_USD'))}`;
      case 'micro': return v('LEEWAY_MICRO_ALLOWANCE_USD') > 0 ? `up to ${usd(v('LEEWAY_MICRO_ALLOWANCE_USD'))} · ${v('LEEWAY_MAX_MICRO_PER_HOUR')}/hour` : 'none';
      case 'approvals': return `${v('LEEWAY_REQUIRE_APPROVAL') ? 'every payment above micro' : 'only above the limits'}${v('LEEWAY_NEW_RECIPIENT') !== 'off' ? ` · new payees: ${String(FIELD.LEEWAY_NEW_RECIPIENT.optionLabels[v('LEEWAY_NEW_RECIPIENT')] || v('LEEWAY_NEW_RECIPIENT')).toLowerCase()}` : ''}`;
      case 'merchants': return [list('LEEWAY_ALLOWLIST') ? `${list('LEEWAY_ALLOWLIST')} allowed` : 'anyone', list('LEEWAY_DENYLIST') ? `${list('LEEWAY_DENYLIST')} denied` : null, list('LEEWAY_COUNTERPARTY_LIMITS') ? `${list('LEEWAY_COUNTERPARTY_LIMITS')} budgets` : null].filter(Boolean).join(' · ');
      case 'chains': return `${setup.chains ? `${setup.chains.length} chain${setup.chains.length > 1 ? 's' : ''}` : 'any chain'} · ${setup.assets ? setup.assets.map((a) => (a === 'usdc' ? 'USDC' : 'native')).join(' + ') : 'any asset'}${setup.ceiling ? ` · ceiling ${usd(setup.ceiling)}` : ''}`;
      case 'sessions': return setup.sessions.length ? `${setup.sessions.length} session${setup.sessions.length > 1 ? 's' : ''}` : 'none started';
      case 'velocity': return `${v('LEEWAY_MAX_TX_PER_HOUR')}/hour · look-alike ${v('LEEWAY_LOOKALIKE_PREFIX')}+${v('LEEWAY_LOOKALIKE_SUFFIX')}`;
      case 'stop': return v('LEEWAY_AGENT_SELF_STOP') ? 'owner + agent' : 'owner';
      case 'tools': return setup.env.LEEWAY_TOOLS ? 'exact tool list' : (FIELD.LEEWAY_PROFILE.optionLabels[setup.env.LEEWAY_PROFILE || ''] || setup.env.LEEWAY_PROFILE);
      case 'radar': return setup.env.LEEWAY_RADAR_PAUSE_ON ? 'pause rules set' : 'alerts only';
      default: return '';
    }
  }
  function groupCard(g) {
    const isOpen = open.has(g.id);
    const head = h('button.pb-group__head', { attrs: { type: 'button', 'aria-expanded': isOpen ? 'true' : 'false' }, data: { group: g.id }, on: { click: () => { if (open.has(g.id)) open.delete(g.id); else open.add(g.id); render(); } } }, [
      h('span.pb-group__t', {}, [h('b', { text: g.title }), h('span.pb-group__sum', { text: groupSummary(g.id) })]), icon('chevron', 'pb-group__chev'),
    ]);
    const card = h(`section.pb-group${isOpen ? '.is-open' : ''}`, { data: { id: g.id } }, [head]);
    if (!isOpen) return card;
    const inner = h('div.pb-group__body', {}, [h('p.pb-mute.pb-small', { text: g.note })]);
    if (g.id === 'chains') inner.append(chainsEditor());
    if (g.id === 'sessions') inner.append(sessionsEditor());
    if (g.id === 'stop') inner.append(h('p.pb-small', { text: 'Try it in Simulate: \u201cYou press Stop, then $1\u201d.' }));
    if (g.id === 'radar') inner.append(h('p.pb-small.pb-mute', { text: 'Rule names: radar.js RULES (first_counterparty, spend_spike, denial_burst, limit_probing, …), or all.' }));
    for (const f of FIELDS.filter((x) => x.group === g.id)) inner.append(fieldRow(f));
    card.append(inner);
    return card;
  }

  function fieldRow(f) {
    const set = setup.env[f.key] != null;
    const def = f.def == null ? f.defText : f.type === 'usd' ? usd(f.def) : f.type === 'bool' || f.type === 'flag' ? (f.def ? 'on' : 'off') : f.type === 'enum' ? f.optionLabels[f.def] : f.def === '' ? 'none' : String(f.def);
    const reset = set ? h('button.pb-reset', { attrs: { type: 'button', 'aria-label': `Reset ${f.label}` }, on: { click: () => change(setField(setup, f.key, '')) } }, [icon('x')]) : null;
    const head = h('div.pb-field__head', {}, [h('label.pb-field__label', { attrs: { for: `pb-${f.key}` }, text: f.label }), h('span.pb-env', { text: f.key }), reset]);
    const row = h(`div.pb-field${set ? '.is-set' : ''}`, { data: { key: f.key } }, [head]);
    let ctl;
    const v = setup.env[f.key] ?? '';
    if (['usd', 'count', 'hours', 'chars'].includes(f.type)) {
      ctl = h('div.pb-num', {}, [f.type === 'usd' ? h('span.pb-num__pre', { text: '$' }) : null, h('input.pb-input', {
        attrs: { id: `pb-${f.key}`, type: 'number', inputmode: f.type === 'usd' ? 'decimal' : 'numeric', min: f.min ?? 0, max: f.max ?? null, step: f.type === 'usd' ? 'any' : '1', placeholder: String(f.def ?? '') || '–', 'aria-describedby': `pb-h-${f.key}` },
        props: { value: v }, on: { change: (e) => change(setField(setup, f.key, e.target.value)) },
      })]);
    } else if (f.type === 'bool' || f.type === 'flag') {
      const on = valueOf(setup, f.key);
      ctl = h(`button.pb-switch${on ? '.is-on' : ''}`, { attrs: { id: `pb-${f.key}`, type: 'button', role: 'switch', 'aria-checked': on ? 'true' : 'false' }, on: { click: () => { haptic('light'); change(setField(setup, f.key, !on)); } } }, [h('i')]);
    } else if (f.type === 'enum') {
      const cur = setup.env[f.key] ?? f.def;
      ctl = h('div.pb-seg', { attrs: { role: 'radiogroup', 'aria-label': f.label } }, f.options.map((o) => h(`button.pb-seg__b${cur === o ? '.is-on' : ''}`, { attrs: { type: 'button', role: 'radio', 'aria-checked': cur === o ? 'true' : 'false' }, data: { value: o }, text: f.optionLabels[o], on: { click: () => change(setField(setup, f.key, o)) } })));
    } else if (f.type === 'list') ctl = listEditor(f);
    else if (f.type === 'budgets') ctl = budgetsEditor(f);
    else if (f.type === 'chains') ctl = chainChips(String(v || f.def).split(/[,\s]+/).filter(Boolean), (xs) => change(setField(setup, f.key, xs.join(','))), false);
    else ctl = h('textarea.pb-input.pb-input--area', { attrs: { id: `pb-${f.key}`, rows: f.key === 'LEEWAY_TOOLS' ? 4 : 2, spellcheck: 'false', autocapitalize: 'off', placeholder: f.def || '' }, props: { value: v }, on: { change: (e) => change(setField(setup, f.key, e.target.value.replace(/\s+/g, f.key === 'LEEWAY_TOOLS' || f.key === 'LEEWAY_RADAR_PAUSE_ON' ? ',' : ' ').replace(/^,|,$/g, ''))) } });
    row.append(ctl, h('p.pb-field__help', { attrs: { id: `pb-h-${f.key}` } }, [f.help ? `${f.help} ` : '', h('span.pb-mute', { text: `Default: ${def}.` })]));
    return row;
  }
  function listEditor(f) {
    const items = String(setup.env[f.key] || '').split(',').map((x) => x.trim()).filter(Boolean);
    const input = h('input.pb-input', { attrs: { id: `pb-${f.key}`, type: 'text', inputmode: 'url', autocapitalize: 'off', spellcheck: 'false', placeholder: 'host or 0x address', enterkeyhint: 'done' } });
    const add = () => { const x = input.value.trim().toLowerCase(); if (!x || items.includes(x)) return; change(setField(setup, f.key, [...items, x].join(','))); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
    return h('div.pb-list', {}, [
      h('div.pb-chips', {}, items.map((x) => h('span.pb-chip', {}, [h('span', { text: x }), h('button.pb-chip__x', { attrs: { type: 'button', 'aria-label': `Remove ${x}` }, on: { click: () => change(setField(setup, f.key, items.filter((y) => y !== x).join(','))) } }, [icon('x')])]))),
      h('div.pb-addrow', {}, [input, h('button.pb-btn.pb-btn--sm', { attrs: { type: 'button' }, data: { add: f.key }, on: { click: add } }, [icon('plus'), h('span', { text: 'Add' })])]),
    ]);
  }
  function budgetsEditor(f) {
    const rows = String(setup.env[f.key] || '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.lastIndexOf('='); return [x.slice(0, i), x.slice(i + 1)]; });
    const write = (rs) => change(setField(setup, f.key, rs.filter(([w, u]) => w && u).map(([w, u]) => `${w}=${u}`).join(',')));
    const who = h('input.pb-input', { attrs: { type: 'text', inputmode: 'url', autocapitalize: 'off', spellcheck: 'false', placeholder: 'host or 0x address' } });
    const amt = h('input.pb-input.pb-input--usd', { attrs: { type: 'number', inputmode: 'decimal', min: 0, step: 'any', placeholder: 'USD' } });
    return h('div.pb-list', {}, [
      h('div.pb-chips', {}, rows.map(([w, u], i) => h('span.pb-chip', {}, [h('span', { text: `${w} · $${u}/day` }), h('button.pb-chip__x', { attrs: { type: 'button', 'aria-label': `Remove ${w}` }, on: { click: () => write(rows.filter((_, j) => j !== i)) } }, [icon('x')])]))),
      h('div.pb-addrow', {}, [who, amt, h('button.pb-btn.pb-btn--sm', { attrs: { type: 'button' }, on: { click: () => { const w = who.value.trim().toLowerCase(), u = amt.value.trim(); if (w && u) write([...rows.filter(([x]) => x !== w), [w, u]]); } } }, [icon('plus'), h('span', { text: 'Add' })])]),
    ]);
  }
  function chainChips(selected, onChange, withNext = true) {
    const wrap = h('div.pb-chips.pb-chips--pick', {}, CHAINS.map((c) => {
      const on = selected.includes(c.id);
      return h(`button.pb-pick${on ? '.is-on' : ''}${c.testnet ? '.is-test' : ''}`, { attrs: { type: 'button', 'aria-pressed': on ? 'true' : 'false' }, data: { chain: c.id }, text: c.label, on: { click: () => onChange(on ? selected.filter((x) => x !== c.id) : [...selected, c.id]) } });
    }));
    if (withNext) for (const c of CHAINS_NEXT) wrap.append(h('span.pb-pick.is-next', { attrs: { title: `Coming in ${TEMPLATES_SINCE}` } }, [h('span', { text: c.label }), h('span.pb-next', { text: TEMPLATES_SINCE })]));
    return wrap;
  }
  function chainsEditor() {
    const any = !setup.chains, anyAsset = !setup.assets;
    return h('div.pb-sub', {}, [
      h('div.pb-field', { data: { key: 'chains' } }, [
        h('div.pb-field__head', {}, [h('span.pb-field__label', { text: 'Chains the agent may use' }), h('span.pb-env', { text: 'policy file' })]),
        h('div.pb-seg', {}, [
          h(`button.pb-seg__b${any ? '.is-on' : ''}`, { attrs: { type: 'button' }, data: { value: 'any' }, text: 'Any chain', on: { click: () => change(setPart(setup, 'chains', null)) } }),
          h(`button.pb-seg__b${any ? '' : '.is-on'}`, { attrs: { type: 'button' }, data: { value: 'only' }, text: 'Only these', on: { click: () => change(setPart(setup, 'chains', setup.chains || [homeChain(setup)])) } }),
        ]),
        any ? null : chainChips(setup.chains, (xs) => change(setPart(setup, 'chains', xs.length ? xs : setup.chains))),
        h('p.pb-field__help', { text: 'Any other chain is refused by rule, whoever approves. Chains a later release adds stay refused by a file that does not list them.' }),
      ]),
      h('div.pb-field', { data: { key: 'assets' } }, [
        h('div.pb-field__head', {}, [h('span.pb-field__label', { text: 'Assets' }), h('span.pb-env', { text: 'policy file' })]),
        h('div.pb-seg', {}, [
          h(`button.pb-seg__b${anyAsset ? '.is-on' : ''}`, { attrs: { type: 'button' }, data: { value: 'any' }, text: 'Any asset', on: { click: () => change(setPart(setup, 'assets', null)) } }),
          ...ASSETS.map((a) => { const on = !anyAsset && setup.assets.includes(a.id); return h(`button.pb-seg__b${on ? '.is-on' : ''}`, { attrs: { type: 'button', 'aria-pressed': on ? 'true' : 'false' }, data: { value: a.id }, text: a.label, on: { click: () => { const cur = setup.assets || []; const next = on ? cur.filter((x) => x !== a.id) : [...cur, a.id]; change(setPart(setup, 'assets', next.length ? next : null)); } } }); }),
        ]),
        h('p.pb-field__help', { text: 'USDC by its pinned address on each chain (USDG on Robinhood Chain): a token can call itself anything, so the rule lists addresses.' }),
      ]),
      h('div.pb-field', { data: { key: 'ceiling' } }, [
        h('div.pb-field__head', {}, [h('label.pb-field__label', { attrs: { for: 'pb-ceiling' }, text: 'Refuse everything past, per day' }), h('span.pb-env', { text: 'policy file' })]),
        h('div.pb-num', {}, [h('span.pb-num__pre', { text: '$' }), h('input.pb-input', { attrs: { id: 'pb-ceiling', type: 'number', inputmode: 'decimal', min: 0, step: 'any', placeholder: 'none' }, props: { value: setup.ceiling ?? '' }, on: { change: (e) => change(setPart(setup, 'ceiling', e.target.value === '' ? null : e.target.value)) } })]),
        h('p.pb-field__help', { text: 'Above the daily limit a payment waits for you; past this ceiling it is refused, even with your approval.' }),
      ]),
    ]);
  }
  function sessionsEditor() {
    const list = h('div.pb-sessions');
    setup.sessions.forEach((x, i) => {
      const res = day?.sessions?.[i];
      list.append(h('div.pb-session', { data: { i } }, [
        h('div.pb-session__top', {}, [icon('ticket'), h('b', { text: x.merchant }), h('button.pb-reset', { attrs: { type: 'button', 'aria-label': `Remove the session at ${x.merchant}` }, on: { click: () => change(setPart(setup, 'sessions', setup.sessions.filter((_, j) => j !== i))) } }, [icon('x')])]),
        h('p.pb-small', { text: `${usd(x.budgetUsd)} in all · ${usd(x.perPaymentUsd)} a payment · ${x.hours} h${x.maxPayments ? ` · ${x.maxPayments} payments` : ''}` }),
        res && !res.ok ? h('p.pb-line.pb-line--no', { text: res.error }) : res?.ok ? h('p.pb-small.pb-mute', { text: `Started by you in Telegram at 08:00 UTC: ${res.left}` }) : null,
      ]));
    });
    const m = h('input.pb-input', { attrs: { type: 'text', inputmode: 'url', autocapitalize: 'off', spellcheck: 'false', placeholder: 'merchant host', 'aria-label': 'Session merchant' }, props: { value: setup.sessions.length ? '' : 'shop.example' } });
    const b = h('input.pb-input.pb-input--usd', { attrs: { type: 'number', inputmode: 'decimal', min: 0, step: 'any', placeholder: 'budget', 'aria-label': 'Session budget, USD' }, props: { value: '20' } });
    const p = h('input.pb-input.pb-input--usd', { attrs: { type: 'number', inputmode: 'decimal', min: 0, step: 'any', placeholder: 'per payment', 'aria-label': 'Session per payment, USD' }, props: { value: '5' } });
    const hr = h('input.pb-input.pb-input--usd', { attrs: { type: 'number', inputmode: 'numeric', min: 1, step: '1', placeholder: 'hours', 'aria-label': 'Session hours' }, props: { value: '4' } });
    const add = () => {
      const next = normalizeSetup({ ...setup, sessions: [...setup.sessions, { merchant: m.value, budgetUsd: b.value, perPaymentUsd: p.value, hours: hr.value }] });
      if (next.sessions.length === setup.sessions.length) { flash = { tone: 'no', text: 'A session needs a merchant host and positive numbers.' }; render(); return; }
      flash = null;
      change({ ...next, preset: null });
    };
    return h('div.pb-sub', {}, [list, setup.sessions.length < 4 ? h('div.pb-session.pb-session--new', {}, [
      h('p.pb-small.pb-mute', { text: 'A session you start (CLI or Telegram) for one merchant: x402 payments there pass up to its caps. The simulator starts it at 08:00 UTC.' }),
      h('div.pb-addrow', {}, [m]), h('div.pb-addrow', {}, [b, p, hr]),
      h('button.pb-btn.pb-btn--sm', { attrs: { type: 'button' }, data: { add: 'session' }, on: { click: add } }, [icon('plus'), h('span', { text: 'Add a session' })]),
    ]) : null, flash && tab === 'build' ? h(`p.pb-flash.is-${flash.tone}`, { text: flash.text }) : null]);
  }

  /* ---------------- Simulate ---------------- */
  function renderSim() {
    body.append(h('section.pb-hero', {}, [
      h('h1.pb-title', { text: 'A day of your agent' }),
      h('p.pb-lede', { text: 'Thursday 24 December, from 09:00 UTC. Tap a card: the agent tries it, and leeway-mcp\u2019s engine answers. You are asleep: nothing held gets approved.' }),
    ]));
    if (!day?.ok) { body.append(statusCard()); if (day && !day.ok && !day.failed) body.append(h('button.pb-btn', { attrs: { type: 'button' }, on: { click: () => setTab('build') } }, [icon('build'), h('span', { text: 'Back to Build' })])); return; }
    const t = tally(day.results);
    body.append(h('div.pb-tally', {}, [
      h('span.pb-pill.is-ok', { data: { n: 'paid' } }, [h('b', { text: t.paid }), ` paid · ${usd(t.paidUsd)}`]),
      h('span.pb-pill.is-hold', { data: { n: 'held' } }, [h('b', { text: t.held }), ' held for you']),
      h('span.pb-pill.is-no', { data: { n: 'refused' } }, [h('b', { text: t.refused }), ' refused']),
    ]));
    body.append(timeline());
    body.append(h('h2.pb-h2', { text: 'Throw at the policy' }));
    const left = MAX_ACTIONS - day.results.length;
    body.append(h('div.pb-deck', {}, DECK.map((c) => {
      const hint = cardHint(setup, c.id);
      return h(`button.pb-card${hint ? '.is-dim' : ''}`, { attrs: { type: 'button', disabled: busy || left <= 0 ? true : null, title: hint || '' }, data: { card: c.id }, on: { click: () => (hint ? (flash = { tone: 'hold', text: hint }, render()) : play(c.id)) } }, [
        h('span.pb-card__ico', {}, [icon(c.icon)]), h('b.pb-card__t', { text: c.title }), h('span.pb-card__s', { text: hint || c.sub }),
      ]);
    })));
    body.append(customForm());
    if (flash) body.append(h(`p.pb-flash.is-${flash.tone}`, { attrs: { role: 'status' }, text: flash.text }));
    body.append(h('div.pb-feedhead', {}, [h('h2.pb-h2', { text: 'What leeway-mcp answered' }), day.results.length ? h('button.pb-link', { attrs: { type: 'button' }, data: { act: 'reset-day' }, on: { click: resetDay } }, [icon('reset'), h('span', { text: 'Reset the day' })]) : null]));
    if (!day.results.length) body.append(h('p.pb-empty', { text: 'Nothing yet. Tap a card above.' }));
    else body.append(h('ol.pb-feed', { attrs: { 'aria-live': 'polite' } }, [...day.results].reverse().map(feedItem)));
    body.append(beforeToday());
    body.append(h('p.pb-note', { text: 'Not modelled: signing and sending, the transaction simulation, reputation lookups (taken as clean), the spend radar and USD conversion (amounts are given in USD). Approvals are held, not decided.' }));
  }
  function feedItem(r) {
    const v = VERDICT[r.verdict] || VERDICT.error;
    const label = r.source === 'tools' ? 'No such tool' : v.label;
    return h(`li.pb-feed__item.is-${r.source === 'tools' ? 'mute' : v.tone}`, {}, [
      h('div.pb-feed__top', {}, [h('span.pb-badge', { text: label }), h('span.pb-mono.pb-mute', { text: clock(r.at) }), h('span.pb-feed__what', { text: describeAction(r.action) })]),
      h('p.pb-line', { text: r.line }),
      h('p.pb-feed__src', {}, [h('span.pb-mono', { text: r.source === 'policy' ? `${SOURCE.policy} · leeway-mcp ${day.version}` : r.source === 'execution' ? `${SOURCE.execution} · the server\u2019s text` : r.source === 'tools' ? 'tool list (profiles.js)' : SOURCE.owner }), r.action.kind !== 'stop' ? h('span.pb-mute', { text: ` · today ${usd(r.spent)} of ${usd(valueOf(setup, 'LEEWAY_DAILY_LIMIT_USD'))}` }) : null]),
    ]);
  }
  function beforeToday() {
    const ok = day.history.filter((x) => x.ok);
    return h('div.pb-before', {}, [
      h('p.pb-small', {}, [h('b', { text: 'Before today. ' }), ok.length ? `On the last two days you approved ${ok.length} payment${ok.length > 1 ? 's' : ''} (${[...new Set(ok.map((x) => (x.action.kind === 'x402' ? x.action.host : '0x1111…2222, your supplier')))].join(', ')}): they are known to Leeway.` : 'No earlier payment went through with these settings, so nobody is known to Leeway yet.']),
      day.sessions.length ? h('p.pb-small', { text: `Sessions: ${day.sessions.map((x) => (x.ok ? `${x.merchant} started` : `${x.merchant} refused: ${x.error}`)).join('; ')}.` }) : null,
    ]);
  }
  function customForm() {
    const chain = custom.chain || homeChain(setup);
    const kindSeg = h('div.pb-seg.pb-seg--sm', {}, [['x402', 'x402'], ['transfer', 'Transfer'], ['swap', 'Swap']].map(([k, l]) => h(`button.pb-seg__b${custom.kind === k ? '.is-on' : ''}`, { attrs: { type: 'button' }, data: { kind: k }, text: l, on: { click: () => { custom = { ...custom, kind: k }; render(); } } })));
    const amt = h('input.pb-input.pb-input--usd', { attrs: { type: 'number', inputmode: 'decimal', min: 0, step: 'any', 'aria-label': 'Amount, USD' }, props: { value: custom.usd } });
    const who = custom.kind === 'swap' ? null : h('input.pb-input', { attrs: { type: 'text', inputmode: 'url', autocapitalize: 'off', spellcheck: 'false', 'aria-label': custom.kind === 'x402' ? 'Merchant host' : 'Recipient 0x address' }, props: { value: custom.kind === 'x402' ? custom.host : custom.to } });
    const sel = h('select.pb-input.pb-select', { attrs: { 'aria-label': 'Chain' } }, CHAINS.map((c) => h('option', { attrs: { value: c.id, selected: c.id === chain ? true : null }, text: c.label })));
    const go = () => {
      custom = { ...custom, usd: amt.value, chain: sel.value, ...(custom.kind === 'x402' && who && { host: who.value }), ...(custom.kind === 'transfer' && who && { to: who.value }) };
      const a = customAction(custom);
      if (!a) { flash = { tone: 'no', text: custom.kind === 'transfer' ? 'A transfer needs an amount and a 0x address of 40 hex characters.' : 'An x402 payment needs an amount and a merchant host.' }; render(); return; }
      play({ custom: { kind: a.kind, usd: a.usd, chain: a.chain, host: a.host, to: a.to, asset: a.asset } });
    };
    return h('details.pb-custom', {}, [
      h('summary', {}, [icon('plus'), h('span', { text: 'Your own action' })]),
      h('div.pb-custom__body', {}, [kindSeg, h('div.pb-addrow', {}, [h('div.pb-num', {}, [h('span.pb-num__pre', { text: '$' }), amt]), sel]), who ? h('div.pb-addrow', {}, [who]) : null,
        h('button.pb-btn.pb-btn--sm.pb-btn--gold', { attrs: { type: 'button' }, data: { act: 'custom' }, on: { click: go } }, [icon('play'), h('span', { text: 'Try it' })])]),
    ]);
  }
  function timeline() {
    const tl = timelineOf(setup, day.results);
    const W = 340, H = 156, L = 34, R = 10, T = 12, B = 22;
    // a round y-axis: four steps of 1, 2, 2.5 or 5 x 10^k, the top just above the highest line
    const raw = Math.max(tl.top * 1.08, 1) / 4, mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((v) => v >= raw), yMax = step * 4;
    const x = (t) => L + (t / tl.end) * (W - L - R), y = (v) => T + (1 - v / yMax) * (H - T - B);
    const kids = [];
    for (let k = 0; k <= 4; k++) { const v = step * k; kids.push(s('line.pb-tl__grid', { attrs: { x1: L, x2: W - R, y1: y(v), y2: y(v) } }), s('text.pb-tl__ax', { attrs: { x: L - 5, y: y(v) + 3, 'text-anchor': 'end' }, text: `$${fmt(v)}` })); }
    const hours = Math.ceil(tl.end / 3_600_000);
    for (let hh = 0; hh * 3_600_000 <= tl.end; hh += Math.max(1, Math.ceil(hours / 4))) { const at = hh * 3_600_000, edge = x(at) > W - R - 16; kids.push(s('text.pb-tl__ax', { attrs: { x: edge ? W - R : x(at), y: H - 6, 'text-anchor': hh === 0 ? 'start' : edge ? 'end' : 'middle' }, text: clock(at) })); }
    const cap = (v, cls, label) => (v == null || !(v > 0) ? null : [s(`line.${cls}`, { attrs: { x1: L, x2: W - R, y1: y(v), y2: y(v) } }), s(`text.pb-tl__cap.${cls}`, { attrs: { x: W - R, y: y(v) - 4, 'text-anchor': 'end' }, text: `${label} $${fmt(v)}` })]);
    kids.push(cap(tl.daily, 'pb-tl__daily', 'day'), tl.microCap != null && tl.microCap < tl.daily ? cap(tl.microCap, 'pb-tl__micro', 'micro/day') : null, cap(tl.ceiling, 'pb-tl__ceil', 'ceiling'));
    for (const at of tl.stops) kids.push(s('line.pb-tl__stop', { attrs: { x1: x(at), x2: x(at), y1: T, y2: H - B } }));
    let d = `M${x(0)} ${y(0)}`, dm = `M${x(0)} ${y(0)}`;
    for (const p of tl.pts) { d += ` H${x(p.at).toFixed(1)} V${y(p.spent).toFixed(1)}`; dm += ` H${x(p.at).toFixed(1)} V${y(p.micro).toFixed(1)}`; }
    if (tl.pts.length) { kids.push(s('path.pb-tl__area', { attrs: { d: `${d} H${x(tl.end)} V${y(0)} Z` } }), s('path.pb-tl__micro-line', { attrs: { d: `${dm} H${x(tl.end)}` } }), s('path.pb-tl__line', { attrs: { d: `${d} H${x(tl.end)}` } })); }
    for (const p of tl.pts) kids.push(s(`circle.pb-tl__dot.is-${VERDICT[p.verdict]?.tone || 'no'}`, { attrs: { cx: x(p.at), cy: y(p.spent), r: 3.2 } }));
    const last = day.results[day.results.length - 1];
    return h('figure.pb-tl', {}, [
      s('svg.pb-tl__svg', { attrs: { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Spend today: ${usd(last ? last.spent : 0)} of the ${usd(tl.daily)} daily limit` } }, [s('defs', {}, [s('linearGradient', { attrs: { id: 'pb-tl-fill', x1: 0, x2: 0, y1: 0, y2: 1 } }, [s('stop', { attrs: { offset: '0', 'stop-color': '#e7b94f', 'stop-opacity': '.32' } }), s('stop', { attrs: { offset: '1', 'stop-color': '#e7b94f', 'stop-opacity': '0' } })])]), ...kids.flat().filter(Boolean)]),
      h('figcaption.pb-tl__cap-row', {}, [h('span.pb-key.is-line', { text: 'spent today' }), h('span.pb-key.is-micro', { text: 'micro' }), h('span.pb-key.is-daily', { text: 'daily limit' }), tl.ceiling ? h('span.pb-key.is-ceil', { text: 'ceiling' }) : null, tl.stops.length ? h('span.pb-key.is-stop', { text: 'stop' }) : null]),
    ]);
  }

  /* ---------------- Export ---------------- */
  function renderExport() {
    const version = day?.version || SIM?.ENGINE?.version || null;
    body.append(h('section.pb-hero', {}, [
      h('h1.pb-title', { text: 'Take it with you' }),
      h('p.pb-lede', { text: 'The exact settings the simulator ran. Paste them into your MCP client config: a config file can only tighten, so limits live in the client env.' }),
    ]));
    if (!version) { body.append(statusCard()); return; }
    if (day && !day.ok) body.append(statusCard());
    body.append(h('div.pb-seg.pb-seg--tabs', { attrs: { role: 'tablist' } }, EXPORTS.map((x) => h(`button.pb-seg__b${exportTab === x.id ? '.is-on' : ''}`, { attrs: { type: 'button', role: 'tab', 'aria-selected': exportTab === x.id ? 'true' : 'false' }, data: { export: x.id }, text: x.label, on: { click: () => { exportTab = x.id; render(); } } }))));
    const doc = policyDocOf(setup);
    if (exportTab === 'cmds') {
      body.append(h('ol.pb-cmds', {}, commandsOf(setup, version).map((c) => h(`li.pb-cmd${c.next ? '.is-next' : ''}`, { data: { cmd: c.id } }, [
        h('div.pb-cmd__head', {}, [h('b', { text: c.label }), c.next && !SINCE_ON_NPM ? h('span.pb-next', { text: `coming in ${TEMPLATES_SINCE}` }) : null]),
        codeBlock(c.cmd, `cmd-${c.id}`), c.note ? h('p.pb-small.pb-mute', { text: c.note }) : null,
      ]))));
    } else {
      const text = exportTab === 'mcp' ? mcpConfigText(setup, version) : exportTab === 'env' ? envFileText(setup, version) : policyTextOf(setup);
      if (exportTab === 'policy' && !doc) body.append(h('p.pb-empty', { text: 'No policy file needed: chains, assets and a daily ceiling are what the builder writes to one (Build, Chains and assets).' }));
      else {
        body.append(h('p.pb-small.pb-mute.pb-where', { text: exportTab === 'mcp' ? 'Claude Desktop: claude_desktop_config.json · Cursor: .cursor/mcp.json · the same "mcpServers" block.' : exportTab === 'env' ? 'KEY=value lines, for a service env file or docker --env-file.' : `Save as leeway.policy.json at ${setup.policyPath}, readable only by you (chmod 600). LEEWAY_POLICY_FILE points at it.` }));
        body.append(codeBlock(text, exportTab));
        if (doc && exportTab !== 'env') body.append(pathEditor());
      }
    }
    body.append(labButton());
    body.append(qrCard());
    body.append(h('ul.pb-notes', {}, [
      h('li', { text: 'Run npx -y leeway-mcp setup yourself first: it creates your owner key and pins it in your client configs. The simulator assumes an owner key and a Telegram owner chat.' }),
      h('li', { text: 'On an install that already ran, a looser change is held at the next start until you confirm it with your owner key.' }),
      setup.env.LEEWAY_RADAR_PAUSE_ON ? h('li', { text: 'The radar pause rules are enforced by the server\u2019s spend radar; the simulator does not run it.' }) : null,
      setup.team ? h('li', { text: 'Team approvals (the quorum) and per-agent budgets need a roster and multi-agent mode; the simulator runs one owner and one agent.' }) : null,
    ]));
  }
  // Policy Lab (screens/lab): this setup replayed over the owner's own ledger, by the same share token
  function labButton() {
    const go = () => { const to = `#/lab/${shareToken(setup)}`; haptic('light'); if (typeof ctx.nav !== 'function' || ctx.nav(to) === false) location.hash = to; };
    return h('button.pb-btn.pb-lab', { attrs: { type: 'button' }, data: { go: 'lab' }, on: { click: go } }, [icon('play'), h('span', { text: 'Test this policy on my history' })]);
  }
  function pathEditor() {
    return h('div.pb-field', { data: { key: 'policyPath' } }, [
      h('div.pb-field__head', {}, [h('label.pb-field__label', { attrs: { for: 'pb-path' }, text: 'Where the policy file lives' }), h('span.pb-env', { text: 'LEEWAY_POLICY_FILE' })]),
      h('input.pb-input', { attrs: { id: 'pb-path', type: 'text', autocapitalize: 'off', spellcheck: 'false' }, props: { value: setup.policyPath }, on: { change: (e) => change({ ...setup, policyPath: e.target.value }) } }),
      h('p.pb-field__help', { text: 'An absolute path: the server opens it as given.' }),
    ]);
  }
  function codeBlock(text, id) {
    const btn = h('button.pb-copy', { attrs: { type: 'button', 'aria-label': 'Copy' }, data: { copy: id }, on: { click: async () => { const ok = await copyText(text); btn.classList.toggle('is-done', ok); btn.lastChild.textContent = ok ? 'Copied' : 'Select it'; haptic(ok ? 'success' : 'warning'); setTimeout(() => { if (btn.isConnected) { btn.classList.remove('is-done'); btn.lastChild.textContent = 'Copy'; } }, 1600); } } }, [icon('copy'), h('span', { text: 'Copy' })]);
    return h('div.pb-code', {}, [btn, h('pre.pb-pre', { attrs: { tabindex: '0' }, data: { block: id }, text })]);
  }
  function qrCard() {
    const version = day?.version;
    const link = shareLink(setup);
    const payload = qrMode === 'link' ? link : mcpConfigText(setup, version);
    let q = null;
    try { q = encodeQr(payload, { ecl: payload.length > 1400 ? 'L' : 'M' }); } catch { q = null; }
    const art = q ? (() => { const { d, viewBox } = qrPath(q, 4); return s('svg.pb-qr__svg', { attrs: { viewBox, role: 'img', 'aria-label': qrMode === 'link' ? 'QR code: a link to this setup' : 'QR code: the MCP config', 'shape-rendering': 'crispEdges' } }, [s('rect.pb-qr__bg', { attrs: { width: '100%', height: '100%' } }), s('path.pb-qr__fg', { attrs: { d } })]); })() : h('p.pb-small', { text: 'Too long for one QR code: copy it instead.' });
    return h('section.pb-qr', {}, [
      h('div.pb-qr__head', {}, [icon('qr'), h('b', { text: 'Scan it on your computer' })]),
      h('div.pb-seg.pb-seg--sm', {}, [['link', 'Link to this setup'], ['mcp', 'MCP config']].map(([k, l]) => h(`button.pb-seg__b${qrMode === k ? '.is-on' : ''}`, { attrs: { type: 'button' }, data: { qr: k }, text: l, on: { click: () => { qrMode = k; render(); } } }))),
      h('div.pb-qr__art', { data: { qrVersion: q ? q.version : 0 } }, [art]),
      h('p.pb-small.pb-mute', { text: qrMode === 'link' ? 'Opens this builder with the same setup. Nothing is sent anywhere: the setup is in the link.' : `The MCP config as text (QR version ${q ? q.version : '–'}).` }),
      qrMode === 'link' ? codeBlock(link, 'link') : null,
    ]);
  }
  function mainButton() {
    try {
      if (!tg.inTelegram || !tg.mainButton) return;
      if (tab === 'export' && day?.version) tg.mainButton({ text: 'Copy the MCP config', show: true, onClick: () => copyText(mcpConfigText(setup, day.version)).then((ok) => haptic(ok ? 'success' : 'warning')) });
      else if (tab === 'build') tg.mainButton({ text: 'Simulate a day', show: true, onClick: () => setTab('sim') });
      else tg.mainButton({ show: false });
    } catch { /* not in Telegram */ }
  }

  render();
  return {
    unmount() {
      alive = false;
      clearTimeout(timer);
      try { if (tg.inTelegram) tg.mainButton?.({ show: false }); } catch { /* ignore */ }
      clear(root);
      root.classList.remove('scr-policy');
    },
    // for the dev page and the tests
    get setup() { return setup; }, get day() { return day; }, get cards() { return cards.slice(); }, get busy() { return busy; },
    play, setTab, preset: (id) => change(presetSetup(id)), apply: (next) => change(next), resetDay,
  };
}

async function copyText(text) {
  try { if (globalThis.navigator?.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch { /* fall back */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.className = 'pb-offscreen';
    // outside .scr-policy (on body), so placed with CSSOM properties, which the CSP allows, not an unscoped rule
    Object.assign(ta.style, { position: 'fixed', left: '-9999px', top: '0', opacity: '0' });
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}
