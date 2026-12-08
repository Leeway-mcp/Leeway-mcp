// Policy playground (playground.html): the page. The engine is policy-browser.js (the server's policy-core.js, copied
// byte for byte); the form, the decision and the share link are policy-model.js. Everything here is DOM work: text is
// always set with textContent, and the highlighted copy of the editor is built from escaped text only.
import { engine, TEMPLATES, CHAIN_NAMES, ACTIONS, describeRule, canonicalJson, sha256Hex, parseStrictJson } from './policy-browser.js';
import { EMPTY_FORM, EMPTY_INDEX, hasField, decide, budgetRows, usd, formFromCase, encodeShare, decodeShare, parseTemplateLink, exampleOrder } from './policy-model.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const opt = (value, label) => { const o = document.createElement('option'); o.value = value; o.textContent = label; return o; };
const FILE = 'leeway.policy.json';
const DEFAULT_TEMPLATE = 'x402-api-consumer';

const ed = $('policy'), hl = $('hl');
let doc = null; // the validated policy, or null
let checked = false; // after the first Check, every change re-checks
let template = ''; // the template the editor was loaded from ('' when edited or shared)
let validateSeq = 0;

/* ---------------- editor ---------------- */
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const TOKEN = /("(?:[^"\\\n]|\\.)*"?)(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],])/g;
function highlight(text, errLine) {
  let html = '', last = 0;
  for (const m of text.matchAll(TOKEN)) {
    html += esc(text.slice(last, m.index));
    if (m[1] != null) html += m[2] != null ? `<span class="k">${esc(m[1])}</span>${esc(m[2])}` : `<span class="s">${esc(m[1])}</span>`;
    else if (m[3] != null) html += `<span class="n">${esc(m[3])}</span>`;
    else if (m[4] != null) html += `<span class="b">${m[4]}</span>`;
    else html += `<span class="p">${esc(m[5])}</span>`;
    last = m.index + m[0].length;
  }
  html += esc(text.slice(last));
  if (errLine) {
    const lines = html.split('\n');
    if (lines[errLine - 1] != null) lines[errLine - 1] = `<span class="err">${lines[errLine - 1] || ' '}</span>`;
    html = lines.join('\n');
  }
  hl.innerHTML = html + '\n'; // the trailing newline keeps the last line's height when the text ends with one
}
const syncScroll = () => { hl.scrollTop = ed.scrollTop; hl.scrollLeft = ed.scrollLeft; };
ed.addEventListener('scroll', syncScroll);
ed.addEventListener('keydown', (e) => { // Tab indents instead of leaving the editor (Esc then Tab leaves it)
  if (e.key !== 'Tab' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || ed.dataset.escaped === '1') { ed.dataset.escaped = '0'; return; }
  e.preventDefault();
  const { selectionStart: a, selectionEnd: b } = ed;
  ed.setRangeText('  ', a, b, 'end');
  onPolicyInput();
});
ed.addEventListener('keyup', (e) => { if (e.key === 'Escape') ed.dataset.escaped = '1'; });

function validate() {
  const text = ed.value;
  const seq = ++validateSeq;
  const p = engine.parsePolicy(text, FILE);
  const strip = (m) => m.replace(/^leeway\.policy\.json: /, '');
  const errLine = p.errors.length ? Number(/at line (\d+), column \d+$/.exec(p.errors[0])?.[1]) || null : null;
  highlight(text, errLine);
  syncScroll();
  doc = p.doc;
  const status = $('vstatus'), list = $('verrors'), rules = $('rules');
  list.replaceChildren();
  rules.replaceChildren();
  status.replaceChildren();
  if (!p.doc) {
    status.className = 'pp-valid pp-valid--bad';
    status.append(el('b', null, 'Invalid'), ` · ${p.errors.length} error${p.errors.length === 1 ? '' : 's'}: the server would refuse to start with this file (fail closed)`);
    for (const e of p.errors) list.append(el('li', null, strip(e)));
  } else {
    status.className = 'pp-valid pp-valid--ok';
    const sha = el('code', null, 'sha256 …');
    status.append(el('b', null, 'Valid'), ` · version ${p.doc.version} · ${p.doc.rules.length} rule${p.doc.rules.length === 1 ? '' : 's'} · `, sha);
    const { sha256: _ignored, ...pub } = p.doc;
    sha256Hex(canonicalJson(pub)).then((h) => { if (seq === validateSeq) { sha.textContent = `sha256 ${h.slice(0, 16)}…`; sha.title = `${h} (the hash leeway-mcp policy check prints)`; } }).catch(() => { sha.textContent = ''; });
    for (const r of p.doc.rules) rules.append(el('li', null, describeRule(r)));
  }
  for (const w of p.warnings) list.append(el('li', 'warn', strip(w)));
  $('rulesBox').hidden = !p.doc;
}

let timer = 0;
function onPolicyInput() {
  highlight(ed.value, null);
  syncScroll();
  if (template && TEMPLATES.find((t) => t.name === template)?.policy !== ed.value) setTemplateSelect('');
  clearTimeout(timer);
  timer = setTimeout(() => { validate(); if (checked) check(); }, 140);
}
ed.addEventListener('input', onPolicyInput);

let lastSet = null; // the policy text the page itself last put in the editor (a template, a link, the start)
/** True when the editor holds text the user typed: not empty, not what the page last put there, not a template. */
const hasEdits = () => Boolean(ed.value.trim()) && ed.value !== lastSet && !TEMPLATES.some((x) => x.policy === ed.value);
function setPolicy(text) {
  lastSet = text;
  ed.value = text;
  ed.scrollTop = 0; ed.scrollLeft = 0;
  validate();
}

/* ---------------- templates and examples ---------------- */
const tplSel = $('tpl'), exSel = $('example');
function setTemplateSelect(name) {
  template = name;
  const custom = tplSel.querySelector('option[value=""]');
  custom.hidden = Boolean(name);
  tplSel.value = name;
  fillExamples();
}
function casesOf(name) {
  const t = TEMPLATES.find((x) => x.name === name);
  if (!t?.cases) return [];
  const p = parseStrictJson(t.cases);
  if (p.error) return [];
  return Array.isArray(p.value) ? p.value : Array.isArray(p.value?.cases) ? p.value.cases : [p.value];
}
let exampleFor = null;
function fillExamples() {
  const name = template || exampleFor || '';
  exampleFor = name;
  exSel.replaceChildren(opt('', name ? `cases of ${name}…` : 'no template selected'));
  casesOf(name).forEach((c, i) => exSel.append(opt(String(i), `${c.name ?? `case ${i + 1}`} (${c.expect?.decision ?? '?'})`)));
  exSel.disabled = !name;
  renderCases(null);
}
/** The case a template opens with: its first `allow` case, else its first (-1: no cases). */
const openingCase = (name) => { const cs = casesOf(name); return cs.length ? Math.max(0, cs.findIndex((x) => x.expect?.decision === 'allow')) : -1; };
/** Fills the form with case `i` of template `name` and shows it in the example menu; null when there is no such case. */
function useCase(name, i) {
  const c = casesOf(name)[i];
  if (!c) { showFields(); return null; }
  setForm(formFromCase(c));
  exSel.value = String(i);
  return c;
}
const tryPos = new Map(); // template -> how many examples "Try an example" has shown
/** Loads a template into the editor (asking first when that would drop edits) and fills the form with case `i`. */
function loadTemplate(name, i = null) {
  const t = TEMPLATES.find((x) => x.name === name);
  if (!t) return false;
  const edited = !TEMPLATES.some((x) => x.policy === ed.value);
  if (edited && ed.value.trim() && !window.confirm('Replace the policy in the editor with this template? Your edits are not kept anywhere.')) { tplSel.value = template; return false; }
  exampleFor = t.name;
  setPolicy(t.policy);
  setTemplateSelect(t.name);
  tryPos.delete(t.name);
  useCase(t.name, i ?? openingCase(t.name));
  return true;
}
tplSel.addEventListener('change', () => {
  if (!loadTemplate(tplSel.value, 0)) return;
  if (checked) check();
});
exSel.addEventListener('change', () => {
  if (!useCase(exampleFor, Number(exSel.value))) return;
  checked = true;
  check();
});

/* "Try an example": the template's own cases.json, one of each decision first, then the rest */
$('tryExample').addEventListener('click', () => {
  if (!exampleFor && !loadTemplate(DEFAULT_TEMPLATE)) return;
  const cases = casesOf(exampleFor);
  const note = $('tryNote');
  if (!cases.length) { note.textContent = `${exampleFor} has no cases.json to take an example from.`; return; }
  const order = exampleOrder(cases);
  const pos = (tryPos.get(exampleFor) ?? 0) % order.length;
  tryPos.set(exampleFor, pos + 1);
  const c = useCase(exampleFor, order[pos]);
  checked = true;
  check();
  reveal();
  note.textContent = `Example ${pos + 1} of ${cases.length}, from ${exampleFor}/cases.json: "${c.name ?? `case ${order[pos] + 1}`}" (the template expects ${c.expect?.decision ?? 'no decision'}). Press again for the next one.`;
  $('tryExample').textContent = 'Try another example';
});

/* ---------------- payment form ---------------- */
const FORM_IDS = ['amount', 'action', 'counterparty', 'agent', 'chain', 'at', 'asset', 'contract', 'method', 'slippage', 'protocol', 'spentToday', 'base', 'parties', 'history'];
const IX = ['listed', 'pay_to_matches', 'uptime_7d', 'returned_402_7d', 'age_days', 'price_changes_30d', 'payers_24h', 'flags'];
function getForm() {
  const f = { ...EMPTY_FORM, index: { ...EMPTY_INDEX } };
  for (const k of FORM_IDS) f[k] = $(`f-${k}`).value;
  f.index.known = $('ix-known').checked;
  for (const k of IX) f.index[k] = $(`ix-${k}`).value;
  return f;
}
function setForm(f) {
  for (const k of FORM_IDS) {
    const node = $(`f-${k}`);
    const v = f[k] ?? '';
    if (node.tagName === 'SELECT' && v && ![...node.options].some((o) => o.value === v)) node.append(opt(v, `${v} (unknown to the engine)`));
    node.value = v;
  }
  $('ix-known').checked = Boolean(f.index?.known);
  for (const k of IX) $(`ix-${k}`).value = f.index?.[k] ?? '';
  if (f.history || (f.spentToday && Number(f.spentToday) > 0) || (f.base && f.base !== 'allow') || f.parties) document.querySelector('.pp-more').open = true;
  showFields();
}
function showFields() {
  const a = $('f-action').value;
  for (const node of document.querySelectorAll('[data-field]')) node.hidden = !hasField(node.dataset.field, a);
  const known = $('ix-known').checked;
  $('ixGrid').dataset.off = String(!known);
  for (const node of $('ixGrid').querySelectorAll('input, select')) node.disabled = !known;
}
$('f-action').addEventListener('change', showFields);
$('ix-known').addEventListener('change', showFields);
$('now').addEventListener('click', () => { $('f-at').value = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'); if (checked) check(); });
$('pay').addEventListener('submit', (e) => { e.preventDefault(); checked = true; check(); });
$('pay').addEventListener('input', () => { if (checked) { clearTimeout(timer); timer = setTimeout(check, 140); } });
$('pay').addEventListener('change', () => { if (checked) check(); });

/* ---------------- decision ---------------- */
const SAYS = {
  allow: 'The policy file lets this payment through.',
  needs_approval: 'Leeway would park it until the owner (or the team quorum) approves.',
  deny: 'Leeway would refuse it, whoever approves.',
};
let said = '';
/** The live region screen readers hear: one short sentence per new decision, not the whole panel. */
function say(text) { if (text !== said) { said = text; $('announce').textContent = text; } }
const reduceMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
/** After an explicit Check: bring the decision into view (its top when it is taller than the window) and flash it. */
function reveal() {
  const r = $('result');
  r.classList.remove('is-fresh');
  void r.offsetWidth; // restarts the animation
  r.classList.add('is-fresh');
  const box = r.getBoundingClientRect(), top = 92, vh = window.innerHeight;
  if (box.top >= top && box.bottom <= vh) return;
  const y = box.height > vh - top || box.top < top ? box.top - top : box.bottom - vh + 12;
  window.scrollBy({ top: y, behavior: reduceMotion() ? 'auto' : 'smooth' });
}
function check() {
  const body = $('resBody'), empty = $('resEmpty'), result = $('result');
  empty.hidden = true;
  body.hidden = false;
  const badge = $('badge'), text = $('verdictText'), reasons = $('reasons'), budgets = $('budgets'), trace = $('trace');
  reasons.replaceChildren(); budgets.replaceChildren(); trace.replaceChildren();
  $('budgetBox').hidden = true;
  $('inputJson').textContent = '';
  if (!doc) {
    badge.className = 'pp-badge pp-badge--error'; badge.textContent = 'no decision';
    text.textContent = 'The policy file is invalid: fix the errors under the editor first.';
    result.dataset.decision = 'error';
    say(`No decision. ${text.textContent}`);
    return;
  }
  const form = getForm();
  let out;
  try { out = decide(engine, doc, form); } catch (e) {
    badge.className = 'pp-badge pp-badge--error'; badge.textContent = 'invalid payment';
    text.textContent = String(e.message).replace(/^payment: /, '');
    result.dataset.decision = 'error';
    say(`Invalid payment. ${text.textContent}`);
    return;
  }
  const { res, input, history } = out;
  badge.className = `pp-badge pp-badge--${res.decision}`;
  badge.textContent = res.decision;
  result.dataset.decision = res.decision;
  const base = ['allow', 'needs_approval', 'deny'].includes(form.base) ? form.base : 'allow';
  const restricting = res.matched.filter((m) => m.effect !== 'allow');
  text.textContent = restricting.length || base === 'allow' ? SAYS[res.decision] : `Unchanged: the environment's decision (${base}, an input here) stands, and no rule makes it stricter.`;
  for (const r of res.reasons) reasons.append(el('li', null, r));
  if (!res.reasons.length) reasons.append(el('li', null, base === 'allow' ? 'No rule restricts this payment. On the server the environment limits, screening and simulation still apply first.' : 'No rule restricts this payment further.'));
  if (base !== 'allow') reasons.append(el('li', null, `Environment decision before the file: ${base} (an input here; the file can only make it stricter).`));
  say(`Decision: ${res.decision}. ${text.textContent} ${reasons.firstChild?.textContent ?? ''}`.trim());
  const rows = budgetRows(res, input.valueUsd);
  if (rows.length) {
    $('budgetBox').hidden = false;
    for (const r of rows) {
      const tr = document.createElement('tr');
      tr.append(el('td', null, r.rule), el('td', null, r.kind), el('td', null, usd(r.limit)), el('td', null, r.spent == null ? '-' : usd(r.spent)), el('td', null, usd(r.value)));
      tr.append(el('td', r.left < 0 ? 'pp-left--over' : 'pp-left--ok', r.left < 0 ? `over by ${usd(-r.left)}` : usd(r.left)));
      budgets.append(tr);
    }
  }
  for (const t of res.trace) {
    if (t.matched) trace.append(el('li', 'hit', `matched ${t.rule} → ${t.effect}${t.note ? `  (${t.note})` : ''}`));
    else trace.append(el('li', null, `skipped ${t.rule}: ${t.failed} did not match`));
  }
  if (!res.trace.length) trace.append(el('li', null, 'the file has no rules'));
  const shown = { ...input, ...(input.at != null && { at: `${new Date(input.at).toISOString()} (${input.at})` }) };
  $('inputJson').textContent = `${JSON.stringify(shown, null, 2)}\n\nhistory: ${history.length} earlier payment${history.length === 1 ? '' : 's'}${history.length ? ` · ${usd(history.reduce((s, h) => s + h.valueUsd, 0))} in total` : ''}`;
}

/* ---------------- template cases ---------------- */
const CASES_NOTE = $('casesNote').textContent;
function renderCases(results) {
  const list = $('cases'), note = $('casesNote');
  list.replaceChildren();
  if (!results) { $('runCases').disabled = !exampleFor; note.className = 'pp-note'; note.textContent = CASES_NOTE; return; }
  const pass = results.filter((r) => r.ok).length;
  note.textContent = `${exampleFor}: ${pass} of ${results.length} cases pass against the policy in the editor${pass === results.length ? '' : ' (the others now decide differently from what the template expects)'}.`;
  note.className = pass === results.length ? 'pp-note' : 'pp-note pp-note--bad';
  results.forEach((r, i) => {
    const li = el('li');
    li.append(el('span', r.ok ? 'ok' : 'bad', r.ok ? '✓ ' : '✕ '));
    const b = el('button', null, r.name);
    b.type = 'button';
    b.title = 'Load this case into the payment form';
    b.addEventListener('click', () => { useCase(exampleFor, i); checked = true; check(); reveal(); });
    li.append(b, ` · ${r.detail}`);
    list.append(li);
  });
}
$('runCases').addEventListener('click', () => {
  if (!doc) { $('casesNote').textContent = 'The policy file is invalid: fix it first.'; $('casesNote').className = 'pp-note pp-note--bad'; return; }
  const results = casesOf(exampleFor).map((c, i) => {
    const name = c?.name ?? `case ${i + 1}`;
    try {
      const r = engine.checkCase(doc, c, name);
      return { name, ok: r.ok, detail: r.ok ? r.res.decision : `expected ${c.expect.decision}${r.wantRules ? ` (${r.wantRules.join(', ') || 'no rule'})` : ''}, got ${r.res.decision} (${r.got.join(', ') || 'no rule'})` };
    } catch (e) { return { name, ok: false, detail: e.message }; }
  });
  renderCases(results);
});

/* ---------------- share link ---------------- */
$('share').addEventListener('click', async () => {
  const note = $('shareNote');
  try {
    const frag = await encodeShare(ed.value, getForm());
    history.replaceState(null, '', `#${frag}`);
    const url = location.href;
    let copied = false;
    try { await navigator.clipboard.writeText(url); copied = true; } catch { copied = false; }
    note.className = 'pp-note';
    note.textContent = `${copied ? 'Link copied' : 'Link ready in the address bar'} (${url.length} characters). The policy and the payment are in the part after "#", which browsers do not send to any server; anyone you give the link to can read them.`;
  } catch (e) { note.className = 'pp-note pp-note--bad'; note.textContent = `Could not make a link: ${e.message}`; }
});
// A link opened while the page is open (a hashchange: a click on a link to this page, a pasted address) asks before it
// replaces text the user typed in the editor; nothing is kept anywhere else.
const keepEdits = (ask) => {
  if (!ask || !hasEdits() || window.confirm('Open the policy from this link? It replaces the policy in the editor, and your edits are not kept anywhere.')) return false;
  $('shareNote').className = 'pp-note';
  $('shareNote').textContent = 'The link was not opened: your edits are still in the editor.';
  return true;
};
async function loadShared({ ask = false } = {}) {
  if (!location.hash) return false;
  const link = parseTemplateLink(location.hash); // #t=<template>[&c=<case>]: the links in docs/POLICY.md and the templates README
  if (link) {
    const t = TEMPLATES.find((x) => x.name === link.template);
    const note = $('shareNote');
    if (!t) { note.className = 'pp-note pp-note--bad'; note.textContent = `The link names a template this page does not have ("${link.template}"); pick one from the menu.`; return false; }
    if (keepEdits(ask)) return false;
    const hasCase = link.case != null && Boolean(casesOf(t.name)[link.case]);
    note.className = link.case != null && !hasCase ? 'pp-note pp-note--bad' : 'pp-note';
    note.textContent = link.case != null && !hasCase ? `${t.name} has no case ${link.case}; it opened with its first case instead.` : `Opened the ${t.name} template from a link.`;
    exampleFor = t.name;
    setPolicy(t.policy);
    setTemplateSelect(t.name);
    useCase(t.name, hasCase ? link.case : openingCase(t.name));
    checked = true;
    check();
    return true;
  }
  try {
    const s = await decodeShare(location.hash); // size limits (1 MB inflated, a 64 KB policy) are checked in here
    if (!s) return false;
    if (keepEdits(ask)) return false;
    exampleFor = TEMPLATES.find((t) => t.policy === s.policy)?.name ?? exampleFor;
    setPolicy(s.policy);
    setTemplateSelect(TEMPLATES.find((t) => t.policy === s.policy)?.name ?? '');
    setForm(s.form);
    checked = true;
    check();
    $('shareNote').className = 'pp-note';
    $('shareNote').textContent = 'Loaded from a shared link.';
    return true;
  } catch (e) {
    $('shareNote').className = 'pp-note pp-note--bad';
    $('shareNote').textContent = `Could not open the shared link: ${e.message}`;
    return false;
  }
}
window.addEventListener('hashchange', () => loadShared({ ask: true }));

/* ---------------- start ---------------- */
tplSel.append(opt('', 'Custom (edited)'));
for (const t of TEMPLATES) tplSel.append(opt(t.name, t.name));
$('f-action').append(opt('', 'unknown'), ...ACTIONS.map((a) => opt(a, a)));
$('f-chain').append(opt('', 'unknown'), ...CHAIN_NAMES.map((c) => opt(c, c)));
if (!(await loadShared())) {
  const t = TEMPLATES.find((x) => x.name === DEFAULT_TEMPLATE) ?? TEMPLATES[0];
  exampleFor = t.name;
  setPolicy(t.policy);
  setTemplateSelect(t.name);
  useCase(t.name, openingCase(t.name));
}
document.body.dataset.ready = '1';
