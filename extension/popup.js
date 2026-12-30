// Leeway Guard · popup: the on/off switch and status (lists, remembered addresses), "Check an address", per-site pause,
// counters, the last five checks, links to the Leeway bot, Mini App and docs, and the welcome page.
// Built with DOM APIs only (no innerHTML).
// Check an address: the hint under the box is computed here, offline (lib/address-check.js hint()). Nothing leaves the
// browser until Check is pressed; then the background runs the check (message 'check': lists and look-alike locally,
// code and GoPlus reputation over the network) and the popup draws the rows it returns.
// Survey card: a plain link to leeway.icu, shown until dismissed once (never again after that); the "What's new" line
// shows once per version. No network request, no ID: only the dismissed version is stored (storage.local).
import { hint } from './lib/check-hint.js';

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);
// the same verdict names as the overlay (content.js)
const LABEL = { SAFE_TO_SIGN: ['good', 'Looks safe'], REVIEW: ['warn', 'Review carefully'], DO_NOT_SIGN: ['bad', 'Do not sign'], WILL_REVERT: ['bad', 'Will fail'], ERROR: ['neutral', 'Could not check'] };
// "What's new" on the survey card, keyed by manifest version: a version without an entry shows no line
const WHATS_NEW = {
  '0.3.2': 'What’s new in 0.3.2: a network error or rate limit now shows "Could not check" instead of "Will fail", and is kept in Last checks.',
  '0.4.0': 'What’s new in 0.4.0: recipients, spenders and signature targets are screened against the OFAC sanctions list (the same list as Leeway MCP), and a page that links a leeway.icu/agent profile gets its "Guarded by Leeway" statement verified locally.',
  '0.4.1': 'What’s new in 0.4.1: Multicall3 and Safe transactions list their inner calls, each checked like a call of its own; a revoke the simulation confirms reads "Revoke: sets allowance to 0"; a link to a profile leeway.icu does not know shows "no profile found".',
  '0.4.2': 'What’s new in 0.4.2: Uniswap Universal Router transactions are shown step by step (swaps, Permit2 permits, transfers out), with every recipient and spender checked; Permit2 signatures are explained in plain words: token, amount, spender and until when; EIP-7702 delegations are named and stopped (Do not sign unless the delegate is a known implementation). Changed: a router transaction that sends your tokens on to another plain wallet, with nothing coming back to this account, is now Do not sign, even when you meant it (check the recipient and use Sign anyway).',
};
const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, String(v));
  for (const kid of kids.flat()) if (kid != null && kid !== '') el.append(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
  return el;
}
const send = (msg) => Promise.resolve(api.runtime.sendMessage(msg)).catch(() => null);

/** "OFAC SDN · 127 addresses · dated 2026-12-18" for each bundled list (listStatus(); `lists` once there are several). */
function listsLine(sl) {
  if (!sl) return 'not available';
  const lists = Array.isArray(sl.lists) && sl.lists.length ? sl.lists : sl.list ? [sl] : [];
  if (!lists.length) return 'not available';
  // a list that failed its integrity check on load holds no address (lib/lists.js): never show its count as if in use
  return lists.map((l) => (l.ok === false
    ? `${l.name ?? l.list} · failed its integrity check: not used · reinstall Guard`
    : `${l.name ?? l.list} · ${(l.count ?? 0).toLocaleString('en-US')} addresses · dated ${l.list_date}${l.stale ? ' · stale: update Guard' : ''}`)).join(' | ');
}

let host = null;
async function render() {
  const s = (await send({ type: 'state' })) || {};
  $('enabled').checked = s.enabled !== false;
  const paused = host && (s.paused || []).includes(host);
  $('pause').checked = Boolean(paused);
  $('pause').disabled = !host;
  $('site').textContent = host || 'not a web page';
  const off = s.enabled === false || Boolean(paused);
  $('status').classList.toggle('off', off);
  $('statusText').textContent = s.enabled === false ? 'Off: requests go straight to your wallet' : paused ? `Paused on ${host}` : 'Checking every site';
  for (const k of ['checked', 'warned', 'blocked']) $(k).textContent = (s.stats?.[k] ?? 0).toLocaleString('en-US');
  const failed = s.stats?.failed ?? 0;
  $('failed').hidden = !failed;
  $('failedText').textContent = `Could not check: ${failed.toLocaleString('en-US')} (network or RPC errors, not counted as checked)`;
  const items = (s.history || []).map((e) => {
    const [tone, label] = LABEL[e.verdict] || LABEL.REVIEW;
    return h('li', null, h('i', { class: tone, 'aria-hidden': 'true' }), h('span', null, h('b', null, label), h('small', null, `${e.site || ''} · ${e.method || ''}`)), h('time', null, ago(e.at)));
  });
  const mem = (await send({ type: 'recipients' })) || { count: 0 };
  $('memText').textContent = `Remembered addresses: ${(mem?.count ?? 0).toLocaleString('en-US')}`;
  $('memClear').disabled = !mem?.count;
  const sl = await send({ type: 'sanctions' });
  $('listsText').textContent = listsLine(sl);
  $('lists').classList.toggle('is-broken', Boolean(sl?.broken));
  $('history').replaceChildren(...(items.length ? items : [h('li', { class: 'empty' }, 'Nothing checked yet. Open a dApp and press Swap or Sign, or try the live demo below.')]));
  $('tools').hidden = !$('tools').children.length;
}

/* ---------- Check an address ---------- */
const DEFAULT_HINT = 'Lists and look-alikes are checked on this device. Code and reputation are read only when you press Check.';
function showHint() {
  const v = $('checkInput').value;
  $('checkResult').hidden = true; // a result belongs to the text that was checked, not to what is typed now
  const x = v.trim() ? hint(v) : { tone: 'neutral', text: DEFAULT_HINT };
  $('checkHint').textContent = x.text;
  $('checkHint').className = `check__hint t-${x.tone}`;
}
function drawResult(r) {
  const box = $('checkResult');
  box.hidden = false;
  if (!r || r.error || r.ok === false) {
    box.className = 'result t-warn';
    box.replaceChildren(h('p', { class: 'result__err' }, r?.error || 'Could not check this address.'));
    return;
  }
  box.className = `result t-${r.tone}`;
  box.replaceChildren(
    h('div', { class: 'result__head' }, h('i', { class: 'dot', 'aria-hidden': 'true' }), h('div', null, h('b', null, r.title), h('span', null, r.summary))),
    h('p', { class: 'result__addr' }, h('code', null, r.input.address)),
    h('ul', { class: 'result__rows' }, r.rows.map((row) => h('li', { class: `t-${row.tone}`, 'data-key': row.key }, h('span', { class: 'k' }, row.label), h('span', null, row.text)))),
  );
}
async function runCheck(e) {
  e?.preventDefault?.();
  const text = $('checkInput').value.trim();
  if (!text) { showHint(); $('checkInput').focus(); return; }
  const go = $('checkGo');
  go.disabled = true;
  go.textContent = 'Checking…';
  $('checkResult').setAttribute('aria-busy', 'true');
  try { drawResult(await send({ type: 'check', text })); } finally {
    go.disabled = false;
    go.textContent = 'Check';
    $('checkResult').removeAttribute('aria-busy');
  }
}

/* ---------- survey and what's new ---------- */
const SURVEY_KEY = 'surveyDismissedVersion'; // set once the card is dismissed: the survey link never comes back after that
const NEWS_KEY = 'newsSeenVersion';
async function survey() {
  const card = $('survey');
  const version = api.runtime.getManifest().version;
  const news = WHATS_NEW[version];
  const got = (await Promise.resolve(api.storage.local.get([SURVEY_KEY, NEWS_KEY])).catch(() => ({}))) || {};
  const askSurvey = !got[SURVEY_KEY];
  const showNews = Boolean(news) && got[NEWS_KEY] !== version && got[SURVEY_KEY] !== version;
  $('surveyNew').hidden = !showNews;
  $('surveyNew').textContent = showNews ? news : '';
  $('surveyTitle').hidden = !askSurvey;
  $('surveyLink').hidden = !askSurvey;
  card.hidden = !askSurvey && !showNews;
  $('surveyClose').addEventListener('click', async () => {
    card.hidden = true;
    await Promise.resolve(api.storage.local.set({ [SURVEY_KEY]: version, [NEWS_KEY]: version })).catch(() => {});
  });
}

export const ready = (async () => {
  $('version').textContent = `v${api.runtime.getManifest().version} · local · no account`;
  const surveyDone = survey();
  try { const [tab] = await api.tabs.query({ active: true, currentWindow: true }); const u = new URL(tab?.url || ''); if (/^https?:$/.test(u.protocol)) host = u.host; } catch { /* no tab url */ }
  $('check').addEventListener('submit', runCheck);
  $('checkInput').addEventListener('input', showHint);
  await render();
  $('enabled').addEventListener('change', async (e) => { await send({ type: 'set', values: { enabled: e.target.checked } }); render(); });
  $('memClear').addEventListener('click', async () => { await send({ type: 'forget-recipients' }); render(); });
  $('pause').addEventListener('change', async (e) => {
    const s = (await send({ type: 'state' })) || {};
    const set = new Set(s.paused || []);
    if (e.target.checked) set.add(host); else set.delete(host);
    await send({ type: 'set', values: { paused: [...set] } });
    render();
  });
  await surveyDone;
})();
