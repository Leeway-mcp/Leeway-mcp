// Sign or Don't? (site/sign-or-dont.html): a daily quiz on wallet requests. The visitor guesses, then Leeway Guard's own
// background.js (site/js/guard/, copied from extension/ by `npm run sync-site`) analyses the same request with the case's
// recorded network answers (sod-replay.js), and the page shows Guard's verdict and lines the way its overlay does.
// No verdict is written by hand: the score is judged against what Guard returns. The game makes no network requests; the streak is in
// localStorage (every access wrapped: the game works with storage blocked). Text is set with textContent only.
import { CASES, buildCase, dailyCases, dayKey, dayNumber, answerOf, ROUNDS, YOU } from './sod-cases.js';

const $ = (id) => document.getElementById(id);
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v; else if (k === 'text') el.textContent = v; else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || '?');
const lc = (s) => String(s ?? '').toLowerCase();

/* ---------- Guard, loaded once, in the background ---------- */
let guardP = null;
const guard = () => (guardP ||= import('./sod-replay.js').then((m) => m.bootGuard()));
const results = new Map(); // case id → Promise<Guard's result> for the request on screen
function analyse(c, built) {
  if (!results.has(c.id)) results.set(c.id, guard().then((g) => g.analyze(built)));
  return results.get(c.id);
}

/* ---------- storage (per browser, optional) ---------- */
const KEY = 'leeway-sod-v1';
const fresh = () => ({ v: 1, days: {}, streak: 0, best: 0, lastDone: null });
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (s && s.v === 1 && s.days && typeof s.days === 'object') return { ...fresh(), ...s };
  } catch { /* blocked or unreadable: play without memory */ }
  return fresh();
}
function save() { try { localStorage.setItem(KEY, JSON.stringify(store)); } catch { /* blocked: nothing kept */ } }
const store = load();

/* ---------- the day ---------- */
const today = dayKey();
const yesterday = dayKey(new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000));
const dayNo = dayNumber(today);
const daily = dailyCases(today);
const rec = (store.days[today] && Array.isArray(store.days[today].right)) ? store.days[today] : (store.days[today] = { right: [], picks: [] });
for (const k of Object.keys(store.days)) if (k < dayKey(new Date(Date.now() - 60 * 86_400_000))) delete store.days[k]; // keep two months
const shownStreak = () => (store.lastDone === today || store.lastDone === yesterday ? store.streak : 0);

/* ---------- labels the way Guard's overlay shows them (extension/content.js VERDICT) ---------- */
const VERDICT = {
  SAFE_TO_SIGN: ['good', 'Looks safe', 'Nothing unusual found in the simulation.'],
  REVIEW: ['warn', 'Review carefully', 'Something here deserves a second look.'],
  DO_NOT_SIGN: ['bad', 'Do not sign', 'This matches a known way to lose funds.'],
  WILL_REVERT: ['bad', 'Will fail', 'The transaction would revert and only burn gas.'],
  ERROR: ['neutral', 'Could not check', 'Leeway could not finish the check. Decide carefully.'],
};
const CALL_TONE = { SAFE_TO_SIGN: 'good', REVIEW: 'warn', WILL_REVERT: 'bad', DO_NOT_SIGN: 'bad' };

/* ---------- the wallet request, as a wallet would show it ---------- */
const NAMES = {
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': 'USDC',
  '0x4200000000000000000000000000000000000006': 'WETH',
  '0x000000000022d473030f116ddee9f6b43ac78ba3': 'Permit2',
  '0x6ff5693b99212da76ad316178a184ab56d299b43': 'Uniswap Universal Router',
  [YOU]: 'you',
};
const SELECTORS = { '0xa9059cbb': 'transfer(address,uint256)', '0x095ea7b3': 'approve(address,uint256)', '0x3593564c': 'execute(bytes,bytes[],uint256)' };
const addr = (a) => h('span', { class: 'wl__addr' }, h('code', { text: a }), NAMES[lc(a)] ? h('em', { text: NAMES[lc(a)] }) : null);
const kv = (k, ...v) => h('div', { class: 'wl__kv' }, h('span', { class: 'wl__k', text: k }), h('div', { class: 'wl__v' }, ...v));
const hexBlock = (label, data) => h('pre', { class: 'wl__hex', tabindex: '0', 'aria-label': label, text: data });
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

function tree(obj, depth = 0) {
  return h('dl', { class: `wl__tree d${depth}` }, Object.entries(obj).map(([k, v]) => [
    h('dt', { text: k }),
    h('dd', null, v && typeof v === 'object' ? tree(v, depth + 1) : typeof v === 'string' && ADDR_RE.test(v) ? addr(v) : h('code', { text: String(v) })),
  ]));
}
function fromHex(hx) {
  const s = String(hx || '');
  if (!/^0x([0-9a-fA-F]{2})*$/.test(s)) return { text: s };
  const bytes = new Uint8Array(s.slice(2).match(/../g)?.map((b) => parseInt(b, 16)) ?? []);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) return { text };
  } catch { /* binary */ }
  return { hex: s };
}
function callRows(t) {
  const data = t.data || t.input || '0x';
  const fn = SELECTORS[lc(data).slice(0, 10)];
  return [
    kv('To', addr(t.to)),
    kv('Value', h('code', { text: `${Number(BigInt(t.value || 0)) / 1e18} ETH` })),
    fn ? kv('Function', h('code', { text: fn })) : null,
    data !== '0x' ? kv('Data', hexBlock('Call data', data)) : null,
  ];
}
function renderWallet(c, built) {
  const { method, params } = built.request;
  let title, ask, body;
  if (method === 'eth_sendTransaction') {
    const t = params[0];
    const setCode = t.type === '0x4' || Array.isArray(t.authorizationList);
    title = setCode ? 'Account upgrade (EIP-7702)' : 'Transaction request';
    ask = setCode ? 'wants you to send a set-code transaction' : 'wants you to send a transaction';
    body = [
      ...callRows(t),
      setCode ? kv('Type', h('code', { text: `${t.type} (set code)` })) : null,
      setCode ? kv('Authorization', ...(t.authorizationList || []).map((a) => h('div', { class: 'wl__auth' }, h('span', null, 'delegate '), addr(a.address), h('span', null, ` · chain ${Number(BigInt(a.chainId))} · nonce ${Number(BigInt(a.nonce))}`)))) : null,
    ];
  } else if (method === 'wallet_sendCalls') {
    const req = params[0];
    title = `Batch of ${req.calls.length} calls`;
    ask = `wants you to send ${req.calls.length} calls together${req.atomicRequired ? ' (all or nothing)' : ''}`;
    body = req.calls.map((x, i) => h('div', { class: 'wl__call' }, h('p', { class: 'wl__callno', text: `Call ${i + 1}` }), ...callRows(x)));
  } else if (method === 'eth_signTypedData_v4') {
    const t = JSON.parse(params[1]);
    title = 'Signature request';
    ask = 'wants your signature (typed data)';
    body = [
      kv('Domain', h('code', { text: `${t.domain.name} · chain ${t.domain.chainId}` }), addr(t.domain.verifyingContract)),
      kv('Primary type', h('code', { text: t.primaryType })),
      h('div', { class: 'wl__msg' }, h('p', { class: 'wl__k', text: 'Message' }), tree(t.message)),
    ];
  } else if (method === 'personal_sign') {
    const m = fromHex(params[0]);
    title = 'Sign message';
    ask = 'wants you to sign a message';
    body = [m.text != null ? h('pre', { class: 'wl__text', text: m.text }) : kv('Message', hexBlock('Message bytes', m.hex))];
  } else if (method === 'eth_sign') {
    title = 'Sign hash';
    ask = 'wants you to sign a 32-byte hash (eth_sign)';
    body = [kv('Hash', hexBlock('Hash', params[1]))];
  }
  $('wlOrigin').textContent = built.origin;
  $('walletTitle').textContent = title;
  $('wlAsk').textContent = `${built.origin} ${ask}`;
  $('wlFrom').textContent = YOU;
  $('wlBody').replaceChildren(...body.filter(Boolean));
  $('wlRaw').textContent = JSON.stringify(built.request, null, 2);
  document.querySelector('.wl__raw').open = false;
  $('wallet').dataset.case = c.id;
}

/* ---------- Guard's card (the overlay's sections, extension/content.js) ---------- */
function guardCard(r, origin) {
  const [tone, title, sub] = VERDICT[r.verdict] || VERDICT.REVIEW;
  const rows = [];
  const tops = (r.calls || []).filter((x) => !x.inner && !x.step).length;
  for (const x of r.calls || []) {
    const t = CALL_TONE[x.verdict] || 'warn';
    const label = x.step ? `Step ${x.ref}: ${x.label}` : x.inner ? `Inner call ${x.ref}: ${x.label}` : `Call ${x.index} of ${tops}: ${x.label}`;
    rows.push(h('div', { class: `gc__row gc__call c-${t}${x.step || x.inner ? ` d${Math.min(Number(x.depth) || 1, 3)}` : ''}` }, h('i', { text: String(x.step || x.inner ? x.ref : x.index) }), h('b', { text: label }), x.note ? h('span', { text: x.note }) : null, h('em', { class: 'gc__v', text: (VERDICT[x.verdict] || VERDICT.REVIEW)[1] })));
  }
  for (const a of r.asset_changes || []) rows.push(h('div', { class: `gc__row gc__${a.direction}` }, h('i', { text: a.direction === 'out' ? '−' : '+' }), h('b', { text: `${a.amount} ${a.symbol}` })));
  for (const a of r.approvals || []) {
    const what = a.type === 'all_nfts' ? `All ${a.collection_name ? `${a.collection_name} ` : ''}NFTs` : `${a.amount === 'unlimited' ? 'Unlimited' : a.amount} ${a.symbol}`;
    rows.push(h('div', { class: 'gc__row gc__appr' }, h('i', { text: '!' }), h('b', { text: what }), h('span', null, 'approve → ', h('code', { text: short(a.spender || a.operator) }), a.spender_is_contract === false ? ' (wallet)' : '')));
  }
  for (const g of r.grants || []) {
    rows.push(h('div', { class: 'gc__row gc__appr' }, h('i', { text: '✎' }), h('b', { text: `${g.amount === 'unlimited' ? 'Unlimited' : g.amount} ${g.symbol}` }),
      h('span', null, g.text || `${g.standard} → ${short(g.spender)}${g.valid_until ? ` · until ${g.valid_until}` : ''}`, g.spender_is_contract === false ? ' (wallet)' : '')));
  }
  if (r.message) rows.push(h('div', { class: 'gc__row gc__msg' }, h('pre', { text: r.message })));
  for (const d of r.details || []) rows.push(h('div', { class: 'gc__row gc__det' }, h('code', { text: d })));
  // as in the extension's card: "no assets move" only after a complete, traced simulation
  if (!rows.length && r.kind === 'tx' && r.verdict !== 'ERROR') rows.push(h('div', { class: 'gc__row gc__det' }, h('span', { text: r.simulated === false || r.traced === false ? 'Asset changes unknown: Guard could not fully simulate this request' : 'No assets leave or enter your wallet' })));
  const warns = r.warnings || [];
  const card = $('guardCard');
  card.className = `gc t-${tone}`;
  card.dataset.verdict = r.verdict;
  card.replaceChildren(
    h('header', { class: 'gc__head' }, h('b', { text: 'Leeway Guard' }), h('span', { text: origin })),
    h('div', { class: 'gc__verdict' }, h('i', { class: 'gc__dot', 'aria-hidden': 'true' }), h('div', null, h('b', { class: 'gc__title', text: title }), h('span', { text: r.error || r.summary || sub }))),
    h('p', { class: 'gc__meta', text: [r.method, r.chain].filter(Boolean).join(' · ') }),
    rows.length ? h('div', { class: 'gc__rows' }, rows) : null,
    warns.length ? h('ul', { class: 'gc__warns' }, warns.map((w) => h('li', { class: w.severity === 'high' ? 'hi' : w.severity === 'info' ? 'ok' : 'md', text: w.message }))) : null,
    h('small', { class: 'gc__foot', text: `Leeway Guard ${GUARD_VERSION} · live in Chrome and Firefox · its own code, run in this page with recorded simulation answers` }),
  );
}
const GUARD_VERSION = '0.4.2';

/* ---------- the rounds ---------- */
let mode = 'daily';     // 'daily' | 'practice'
let current = null;     // { c, built, i }
let practiceNo = 0;
let lastPractice = null;
const roundsPlayed = () => rec.right.length;

function renderDots() {
  const ol = $('dots');
  ol.hidden = mode !== 'daily';
  ol.replaceChildren(...daily.map((c, i) => {
    const done = i < rec.right.length;
    const state = done ? (rec.right[i] ? 'right' : 'wrong') : i === rec.right.length ? 'now' : 'todo';
    const words = { right: 'right', wrong: 'missed', now: 'current round', todo: 'to play' }[state];
    return h('li', { class: `is-${state}` }, h('span', { class: 'sod-sr', text: `Round ${i + 1}: ${words}` }));
  }));
}
function renderStats() {
  $('statDay').textContent = String(dayNo);
  $('statStreak').textContent = String(shownStreak());
  $('statBest').textContent = String(store.best || 0);
}

function pickPractice() {
  const fromHash = /^#c=([a-z0-9-]+)$/.exec(location.hash)?.[1];
  if (fromHash && practiceNo === 0) { const c = CASES.find((x) => x.id === fromHash); if (c) return c; }
  const notToday = CASES.filter((c) => !daily.includes(c) && c !== lastPractice);
  const pool = notToday.length ? notToday : CASES.filter((c) => c !== lastPractice);
  return pool[Math.floor(Math.random() * pool.length)];
}

function startRound() {
  const c = mode === 'daily' ? daily[roundsPlayed()] : pickPractice();
  if (mode === 'practice') { practiceNo++; lastPractice = c; }
  const built = buildCase(c);
  current = { c, built };
  results.delete(c.id);
  analyse(c, built).catch(() => {}); // start Guard now, so the reveal is ready when the visitor answers
  $('roundTitle').textContent = mode === 'daily' ? `Round ${roundsPlayed() + 1} of ${ROUNDS}` : `Practice round ${practiceNo}`;
  $('caseTitle').textContent = `“${c.title}”`;
  renderWallet(c, built);
  renderDots();
  $('ask').hidden = false;
  $('reveal').hidden = true;
  $('game').hidden = false;
  $('done').hidden = true;
  for (const b of [$('btnSign'), $('btnDont')]) b.disabled = false;
}

async function answer(pick) {
  if (!current) return;
  for (const b of [$('btnSign'), $('btnDont')]) b.disabled = true;
  const { c, built } = current;
  const result = $('result');
  result.textContent = 'Guard is reading the request…';
  $('ask').hidden = true;
  $('reveal').hidden = false;
  $('guardCard').replaceChildren();
  let r;
  try { r = await analyse(c, built); } catch (e) { r = { verdict: 'ERROR', error: `Guard's code could not run in this browser: ${e?.message || e}` }; }
  if (r?.error && !r.verdict) r = { verdict: 'ERROR', error: r.error };
  const known = r.verdict !== 'ERROR';
  const right = known && answerOf(r.verdict) === pick;
  const said = (VERDICT[r.verdict] || VERDICT.ERROR)[1];
  result.textContent = !known ? 'Guard could not check this request here.' : right ? `Right. Guard says: ${said}.` : `Not this time. Guard says: ${said}.`;
  result.className = `sod-result ${known ? (right ? 'is-right' : 'is-wrong') : ''}`;
  guardCard(r, built.origin);
  $('why').textContent = c.why;
  $('tell').textContent = c.tell;
  $('pattern').textContent = c.pattern;
  $('source').textContent = c.source;
  if (mode === 'daily' && known) {
    rec.right.push(right);
    rec.picks.push(pick);
    if (rec.right.length >= ROUNDS) finishDay();
    save();
    renderDots();
  }
  $('btnNext').firstChild.textContent = mode === 'daily' && rec.right.length >= ROUNDS ? 'See your score ' : mode === 'daily' ? 'Next round ' : 'Next practice round ';
  $('announce').textContent = `${result.textContent} ${r.summary || ''}`.trim();
  result.focus();
}

function finishDay() {
  if (store.lastDone === today) return;
  store.streak = store.lastDone === yesterday ? (store.streak || 0) + 1 : 1;
  store.best = Math.max(store.best || 0, store.streak);
  store.lastDone = today;
  renderStats();
}

function shareText() {
  const score = rec.right.filter(Boolean).length;
  return `Sign or Don't? Day ${dayNo}: ${score}/${ROUNDS} ✅\n${rec.right.map((x) => (x ? '✅' : '❌')).join('')}\nleeway.icu/sign-or-dont.html`;
}
function showDone(focus = true) {
  const score = rec.right.filter(Boolean).length;
  $('doneTitle').textContent = `Day ${dayNo}: ${score}/${ROUNDS}`;
  $('doneMarks').textContent = rec.right.map((x) => (x ? '✅' : '❌')).join(' ');
  const s = shownStreak();
  $('doneLine').textContent = `${score === ROUNDS ? 'All five, like Guard.' : score >= 3 ? 'Good eye.' : 'Drainers count on a quick glance.'} Streak: ${s} day${s === 1 ? '' : 's'} (best ${store.best || 0}). A day counts when you finish its five rounds.`;
  $('shareText').value = shareText();
  $('copyStatus').textContent = '';
  $('game').hidden = true;
  $('done').hidden = false;
  if (focus) $('doneTitle').focus();
}

$('btnSign').addEventListener('click', () => answer('sign'));
$('btnDont').addEventListener('click', () => answer('dont'));
$('btnNext').addEventListener('click', () => {
  if (mode === 'daily' && rec.right.length >= ROUNDS) return showDone();
  startRound();
  $('roundTitle').focus();
});
$('btnMore').addEventListener('click', () => { mode = 'practice'; startRound(); $('roundTitle').focus(); });
$('btnCopy').addEventListener('click', async () => {
  const text = $('shareText').value;
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch { /* no clipboard permission: select it instead */ }
  if (!ok) { const ta = $('shareText'); ta.focus(); ta.select(); try { ok = document.execCommand('copy'); } catch { ok = false; } }
  $('copyStatus').textContent = ok ? 'Copied. Paste it anywhere: it is plain text, nothing in it tracks you.' : 'Select the text above and copy it.';
});

/* ---------- start ---------- */
renderStats();
if (/^#c=[a-z0-9-]+$/.test(location.hash) && CASES.some((x) => `#c=${x.id}` === location.hash)) mode = 'practice';
if (mode === 'daily' && rec.right.length >= ROUNDS) showDone(false); else startRound();
document.body.dataset.ready = '1';
// warm Guard up while the visitor reads the first request
guard().catch(() => {});
