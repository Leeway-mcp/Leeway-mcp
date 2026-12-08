// Leeway · try.html: replays a recorded `leeway-mcp try` run (site/try/transcript.json, written by
// server/scripts/try-transcript.mjs from two real runs, --yes and --no). This file writes none of Leeway's lines:
// every line in the terminal is a string of that JSON (a step title, an event's text, a line of a tool answer, the
// approval text) or is put together from its fields the way src/try.js prints them ("-> tool {args}", "1/7  Title",
// short "key: value" lines joined with " · ", "approve (--yes)"). test/try-page.js checks both.
//
// The two runs are the same up to the owner's decision except for ids, times and hashes. The page plays the approve
// run up to step 3; the visitor's answer picks a run, the lines already shown are swapped for that run's (so ids
// match all the way down) and the replay continues with it.
const $ = (s, r = document) => r.querySelector(s);
const RM = matchMedia('(prefers-reduced-motion: reduce)');
const reduced = () => RM.matches;

const term = $('#term'), out = $('#out'), screen = $('#screen'), rail = $('#rail'), now = $('#now');
const playBtn = $('#play'), startBox = $('#start'), startNote = $('#startNote');
const pauseBtn = $('#pause'), skipBtn = $('#skip'), restartBtn = $('#restart'), announce = $('#announce');

/* ---------------- the transcript as items to print ---------------- */
const WIDTH = 80 - 9; // src/try.js: 80 columns minus the tag
// src/try.js show(): short "key: value" lines share a printed line while they fit
function joinRows(lines) {
  const rows = [];
  const joinable = (s) => !s.endsWith(':') && !s.startsWith('- ') && s.length <= 40;
  for (const l of lines) {
    const last = rows.at(-1);
    const lastText = last?.join(' · ');
    if (last && joinable(l) && joinable(last.at(-1)) && lastText.length + 3 + l.length <= WIDTH) last.push(l);
    else rows.push([l]);
  }
  return rows;
}
// one list per run: headings, lines (role, segments), the approval card, the decision point
function itemsOf(run) {
  const items = [];
  run.steps.forEach((s, si) => {
    items.push({ kind: 'heading', si, n: s.n, title: s.title, text: s.n ? `${s.n}  ${s.title}` : s.title });
    for (const e of s.events) {
      if (e.role === 'script' && 'text' in e) items.push({ kind: 'line', si, role: 'script', segs: [e.text] });
      else if (e.role === 'script' && e.call) items.push({ kind: 'line', si, role: 'script', call: true, segs: [`-> ${e.call}${e.args ? ` ${JSON.stringify(e.args)}` : ''}`] });
      else if (e.role === 'demo') items.push({ kind: 'line', si, role: 'demo', segs: [e.text] });
      else if (e.role === 'leeway' && e.source) items.push({ kind: 'card', si, source: e.source, lines: e.lines });
      else if (e.role === 'leeway') for (const row of joinRows(e.lines)) items.push({ kind: 'line', si, role: 'leeway', tool: e.tool, segs: row });
      else if (e.role === 'you') { items.push({ kind: 'decide', si }); items.push({ kind: 'line', si, role: 'you', segs: [`${e.decision} (${e.via})`] }); }
    }
  });
  return items;
}

/* ---------------- rendering ---------------- */
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
// colour comes from the answer's own fields, never from matching Leeway's wording
const STATUS = { paid: 'ok', approved: 'ok', pending_approval: 'warn', blocked: 'bad', denied: 'bad' };
function toneOf(key, value) {
  if (key === 'status') return STATUS[value] || '';
  if (key === 'ok' || key === 'chain_ok') return value === 'true' ? 'ok' : 'bad';
  if (key === 'error' || key === 'reason') return 'bad';
  if (key === 'policy.decision') return value === 'allow' ? 'ok' : 'bad';
  return '';
}
function segNode(seg, role) {
  const span = el('span', 'sg');
  if (role !== 'leeway') { span.textContent = seg; return span; }
  let m = /^(#\d+) (\S+) (.*) ([0-9a-f]{16})$/.exec(seg); // a ledger row: #seq kind ... hash-prefix
  if (m) { span.append(el('span', 'k', m[1]), ' ', el('span', 'v v--kind', m[2]), ' ', el('span', 'v', m[3]), ' ', el('span', 'k', m[4])); return span; }
  if (seg.startsWith('- ')) { span.className = 'sg sg--item'; span.textContent = seg; return span; }
  m = /^([A-Za-z_.]+):(?: (.*))?$/s.exec(seg);
  if (m) {
    span.append(el('span', 'k', `${m[1]}:`));
    if (m[2] !== undefined) { const t = toneOf(m[1], m[2]); span.append(' ', el('span', `v${t ? ` v--${t}` : ''}`, m[2])); }
    return span;
  }
  span.textContent = seg;
  return span;
}
function fillLine(body, item) {
  body.replaceChildren();
  item.segs.forEach((s, i) => { if (i) body.append(el('span', 'sep', ' · ')); body.append(segNode(s, item.role)); });
}
function lineNode(item) {
  const row = el('div', `tl tl--${item.role}${item.call ? ' tl--call' : ''}`);
  row.append(el('span', 'tl__tag', item.role), el('span', 'tl__body'));
  fillLine(row.lastChild, item);
  return row;
}
function fillCard(card, item) {
  card.replaceChildren(el('span', 'tx-card__src', item.source));
  item.lines.forEach((l, i) => card.append(l === '' ? el('span', 'tx-card__gap') : el('span', i === 0 ? 'tx-card__l tx-card__l--head' : 'tx-card__l', l)));
}
function headingNode(item) {
  const h = el('div', 'th');
  if (item.n) h.append(el('span', 'th__n', item.n), el('span', 'th__gap', '  '), el('span', 'th__t', item.title));
  else h.append(el('span', 'th__t', item.title));
  return h;
}

/* ---------------- player ---------------- */
let doc = null, runs = null, gen = 0, paused = false, resume = null, skipTo = -1, rendered = [], current = -1, decided = null;
const sleep = (ms, g) => new Promise((res) => {
  const t0 = performance.now();
  const tick = () => {
    if (g !== gen) return res(false);
    if (skipTo >= current && current >= 0) return res(true);
    if (paused) { resume = tick; return; }
    if (performance.now() - t0 >= ms) return res(true);
    setTimeout(tick, Math.min(40, ms));
  };
  tick();
});
const fast = () => reduced() || (current >= 0 && skipTo >= current);
const nearBottom = () => screen.scrollHeight - screen.scrollTop - screen.clientHeight < 60;
function follow(force) { if (force || nearBottom()) screen.scrollTop = screen.scrollHeight; }

async function typeInto(body, item, g, perChar, cap) {
  const text = item.segs.join(' · ');
  if (fast()) { fillLine(body, item); return; }
  body.textContent = '';
  const caret = el('span', 'tx-caret');
  const txt = document.createTextNode('');
  body.append(txt, caret);
  const step = Math.max(1, Math.ceil(text.length / Math.max(1, cap / perChar)));
  for (let i = 0; i < text.length; i += step) {
    txt.data = text.slice(0, i + step);
    if (!(await sleep(perChar, g))) return;
    if (fast()) break;
  }
  fillLine(body, item);
}

function setStep(si, steps) {
  current = si;
  [...rail.children].forEach((li, i) => {
    const idx = Number(li.dataset.si);
    li.classList.toggle('is-done', idx < si);
    li.classList.toggle('is-on', idx === si);
    if (idx === si) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
  });
  const s = steps[si];
  now.textContent = s.n ? `${s.n}  ${s.title}` : s.title;
}
function say(text) { announce.textContent = ''; requestAnimationFrame(() => { announce.textContent = text; }); }
// what a screen reader hears when a step (or the part of step 3 before your answer) has been printed
function stepSummary(items, from, to, steps) {
  const s = steps[items[from].si];
  const parts = items.slice(from, to).filter((it) => it.kind !== 'heading' && it.kind !== 'decide').map((it) => (it.kind === 'card' ? it.lines.filter(Boolean).join('. ') : `${it.role}: ${it.segs.join(', ')}`));
  return `${s.n ? `Step ${s.n}` : 'Before the steps'}, ${s.title}. ${parts.join('. ')}`;
}

async function printItem(item, idx, g) {
  if (item.kind === 'heading') {
    // reduced motion: no typing and no fades, but each step still gets a moment before the next one starts
    if (!fast()) await sleep(idx ? 520 : 200, g);
    else if (reduced() && idx && skipTo < current) await sleep(1100, g);
    const h = headingNode(item);
    if (!reduced()) h.classList.add('in');
    out.append(h); rendered.push({ idx, node: h }); follow();
    if (!fast()) await sleep(320, g);
    return;
  }
  if (item.kind === 'card') {
    const card = el('div', 'tx-card');
    fillCard(card, item);
    out.append(card); rendered.push({ idx, node: card });
    if (!reduced()) { card.classList.add('in'); }
    follow(true);
    if (!fast()) await sleep(900, g);
    return;
  }
  const row = lineNode(item);
  out.append(row); rendered.push({ idx, node: row }); follow();
  const body = row.lastChild;
  if (item.role === 'script') {
    await typeInto(body, item, g, item.call ? 9 : 16, item.call ? 650 : 1200);
    if (!fast()) await sleep(item.call ? 260 : 340, g);
  } else if (item.role === 'leeway') {
    if (!reduced()) row.classList.add('in');
    if (!fast()) await sleep(150, g);
  } else if (item.role === 'demo') {
    if (!reduced()) row.classList.add('in');
    if (!fast()) await sleep(Math.min(1400, 300 + item.segs[0].length * 9), g);
  } else {
    if (!reduced()) row.classList.add('in');
  }
  follow();
}

// the decision: buttons in the terminal, Y / N on the keyboard; resolves with 'approve' or 'deny'
function askOwner(g) {
  return new Promise((res) => {
    const box = el('div', 'decide');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Your decision as the owner');
    const lbl = el('span', 'decide__lbl', 'Your call as the owner:');
    const yes = el('button', 'btn btn--gold btn--sm decide__btn');
    yes.type = 'button'; yes.append('Approve ', el('kbd', '', 'Y'));
    const no = el('button', 'btn btn--ghost btn--sm decide__btn');
    no.type = 'button'; no.append('Deny ', el('kbd', '', 'N'));
    const body = el('span', 'decide__body');
    body.append(lbl, yes, no);
    box.append(el('span', 'tl__tag', 'you'), body);
    out.append(box); follow(true);
    term.dataset.state = 'deciding';
    skipBtn.disabled = true; pauseBtn.disabled = true;
    const done = (d) => { removeEventListener('keydown', onKey); box.remove(); term.dataset.state = 'playing'; skipBtn.disabled = false; pauseBtn.disabled = false; res(d); };
    const onKey = (e) => {
      if (g !== gen) { removeEventListener('keydown', onKey); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'y') { e.preventDefault(); done('approve'); } else if (k === 'n') { e.preventDefault(); done('deny'); }
    };
    addEventListener('keydown', onKey);
    yes.addEventListener('click', () => done('approve'));
    no.addEventListener('click', () => done('deny'));
    yes.focus({ preventScroll: true });
  });
}

// lines already shown become the chosen run's lines (same structure, its own ids and times)
function swapTo(items) {
  for (const { idx, node } of rendered) {
    const it = items[idx];
    if (it.kind === 'heading') node.replaceChildren(...headingNode(it).childNodes);
    else if (it.kind === 'card') fillCard(node, it);
    else fillLine(node.lastChild, it);
  }
}

async function play() {
  const g = ++gen;
  paused = false; skipTo = -1; decided = null; rendered = []; current = -1;
  out.replaceChildren();
  term.dataset.state = 'playing';
  startBox.hidden = true;
  pauseBtn.disabled = false; skipBtn.disabled = false; restartBtn.disabled = false;
  pauseBtn.textContent = 'Pause'; pauseBtn.setAttribute('aria-pressed', 'false');
  const first = itemsOf(runs.approve);
  const steps = runs.approve.steps;
  // the visitor's prompt line: the command of the recording
  const prompt = { role: 'prompt', segs: [`$ ${doc.replay.of}`] };
  const cmd = el('div', 'tl tl--prompt');
  cmd.append(el('span', 'tl__tag'), el('span', 'tl__body'));
  out.append(cmd);
  await typeInto(cmd.lastChild, prompt, g, 40, 700);
  let items = first, lastStep = -1, from = 0;
  for (let i = 0; i < items.length; i++) {
    if (g !== gen) return;
    const it = items[i];
    if (it.si !== lastStep) {
      if (lastStep >= 0) say(stepSummary(items, from, i, steps));
      lastStep = it.si; from = i; skipTo = -1; setStep(it.si, steps);
    }
    if (it.kind === 'decide') {
      say(`${stepSummary(items, from, i, steps)}. Approve or deny the payment: press Y or N, or use the buttons.`);
      const d = await askOwner(g);
      if (g !== gen) return;
      decided = d;
      items = itemsOf(runs[d]);
      if (d !== 'approve') swapTo(items);
      from = i + 1;
      continue;
    }
    await printItem(it, i, g);
  }
  if (g !== gen) return;
  say(stepSummary(items, from, items.length, steps));
  finish();
}

function finish() {
  current = -1;
  [...rail.children].forEach((li) => { li.classList.add('is-done'); li.classList.remove('is-on'); li.removeAttribute('aria-current'); });
  now.textContent = '';
  term.dataset.state = 'done';
  pauseBtn.disabled = true; skipBtn.disabled = true;
  const end = el('div', 'tend');
  const other = decided === 'approve' ? 'deny' : 'approve';
  const again = el('button', 'btn btn--ghost btn--sm', `Replay and ${other} instead`);
  again.type = 'button';
  again.addEventListener('click', () => play());
  const run = el('a', 'btn btn--gold btn--sm', 'Run it yourself');
  run.href = '#runCard';
  end.append(el('span', 'tend__l', 'End of the replay.'), again, run);
  out.append(end); follow(true);
  const r = runs[decided];
  const facts = $('#runFacts');
  facts.textContent = `This recording: ${r.steps.filter((s) => s.n).length} steps in ${r.elapsed_ms} ms of engine time, ${r.ledger.rows.length} ledger entries, ${r.network.refused.length} outside requests refused.`;
  facts.hidden = false;
}

/* ---------------- controls ---------------- */
playBtn.addEventListener('click', () => { play(); screen.focus({ preventScroll: true }); });
pauseBtn.addEventListener('click', () => {
  paused = !paused;
  pauseBtn.textContent = paused ? 'Resume' : 'Pause';
  pauseBtn.setAttribute('aria-pressed', String(paused));
  term.dataset.state = paused ? 'paused' : 'playing';
  if (!paused && resume) { const r = resume; resume = null; r(); }
});
skipBtn.addEventListener('click', () => {
  skipTo = current;
  if (paused) pauseBtn.click();
});
restartBtn.addEventListener('click', () => { if (paused) { paused = false; resume = null; } play(); });

for (const b of document.querySelectorAll('[data-copy]')) {
  b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Copied'; b.classList.add('is-done'); }
    catch { b.textContent = 'Select and copy'; }
    setTimeout(() => { b.textContent = 'Copy'; b.classList.remove('is-done'); }, 1600);
  });
}

/* ---------------- load ---------------- */
try {
  const r = await fetch('try/transcript.json', { cache: 'no-cache', credentials: 'omit' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  doc = await r.json();
  runs = doc.runs;
  if (!runs?.approve || !runs?.deny) throw new Error('the transcript has no approve and deny runs');
  runs.approve.steps.forEach((s, si) => {
    if (!s.n) return;
    const li = el('li', 'rail__i');
    li.dataset.si = String(si);
    li.append(el('b', '', s.n.split('/')[0]), el('span', '', s.title));
    li.setAttribute('aria-label', `Step ${s.n}: ${s.title}`);
    rail.append(li);
  });
  playBtn.disabled = false;
  startNote.textContent = `${runs.approve.steps.filter((s) => s.n).length} steps, under a minute. At step 3 the call is yours.`;
  term.dataset.state = 'ready';
} catch (e) {
  startNote.textContent = `The recorded run could not be loaded (${e.message}). The command below runs the same demo in your terminal.`;
  term.dataset.state = 'error';
}
