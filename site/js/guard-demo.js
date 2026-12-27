// Leeway Guard live demo (site/guard/try/). The page is its own fake wallet: "Leeway demo wallet (no funds)", an
// EIP-1193 provider announced with EIP-6963 on this page only. Each test request goes to that provider, so an installed
// Leeway Guard checks it exactly as it checks a dApp's request to a real wallet, and its own card opens over the page.
//
// Rules this file keeps (server/test/guard-demo.js checks them):
//   - it never reads or writes window.ethereum, and never asks other wallets to announce themselves: a real wallet in
//     this browser is never involved;
//   - the fake wallet has no key and no network: it answers with the demo account, the Base chain id and made-up
//     hashes and signatures (random bytes), and nothing else;
//   - the page itself sends nothing anywhere (CSP connect-src 'self'; this file makes no request at all). An installed
//     Guard runs its own checks as it does on any dApp (PublicNode, GoPlus, price APIs);
//   - "is Guard installed?" is one 'leeway-guard:ping' event, which Guard builds after 0.4.5 answer on leeway.icu only.
//     That only means Guard does not announce itself by name: any page can still notice that its provider was wrapped
//     (this page does, to find older builds);
//   - without Guard, the page shows a replay: Guard's own code copied into site/js/guard/ (sod-replay.js), run with the
//     case's recorded network answers and labelled as a replay; the page offers the store links;
//   - a case's label never disagrees with the card: expectFor() picks it from the Guard build found, or from the
//     replay's own verdict.
// Text is set with textContent only.
import { CASES, DEMO_ACCOUNT, CHAIN_ID, buildCase, expectFor } from './guard-demo-cases.js';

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
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const randomHex = (n) => '0x' + hex(crypto.getRandomValues(new Uint8Array(n)));

/* ---------- the fake wallet ---------- */
const seen = []; // every method the demo wallet was asked, in order (the test reads it)
const provider = {
  isLeewayDemo: true,
  async request(args) {
    const method = typeof args?.method === 'string' ? args.method : '';
    seen.push(method);
    switch (method) {
      case 'eth_chainId': return CHAIN_ID;
      case 'net_version': return String(parseInt(CHAIN_ID, 16));
      case 'eth_accounts': case 'eth_requestAccounts': return [DEMO_ACCOUNT];
      case 'eth_sendTransaction': return randomHex(32); // a made-up transaction hash: nothing is broadcast
      case 'eth_signTypedData_v4': return randomHex(65); // made-up signature bytes: no key exists for the account
      default: throw Object.assign(new Error(`The Leeway demo wallet does not answer ${method || 'this request'}`), { code: 4200 });
    }
  },
  on() { return provider; },
  removeListener() { return provider; },
};
const ICON = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" rx="8" fill="#0b0b11"/><g fill="#e7b94f" transform="translate(0 -1.2)"><g transform="rotate(8 20 20)"><path d="M10 4V30.5H25Z"/><path d="M14.6 8.4 28.4 30.5H33Z"/></g><path d="M5 34.2h30l-2.6 3H7.6Z"/></g></svg>');
const INFO = Object.freeze({ uuid: '8d1f3b6e-5c2a-4e7f-9b0d-1a2c3e4f5a6b', name: 'Leeway demo wallet (no funds)', icon: ICON, rdns: 'icu.leeway.demo' });
// EIP-6963: the wallet side announces itself. Guard's page script wraps every announced provider in place, so this
// object is checked from here on. The provider is never frozen: Guard leaves a frozen provider untouched.
window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info: INFO, provider }) }));
const wrapped = () => Boolean(provider[Symbol.for('leeway.guard.wrapped')]);

/* ---------- is Guard here? ---------- */
// Guard answers 'leeway-guard:ping' on leeway.icu only, with { guard, version, active }. A Guard build from before the
// ping still wraps the provider above, which the page can see: then the demo runs live without a version, and cannot
// know whether that build is paused here. 1.5 s leaves time for a service worker that has to start first.
function detect(ms = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (done) return; done = true; window.removeEventListener('leeway-guard:pong', onPong); resolve(r); };
    const onPong = (e) => {
      let d = null;
      try { d = JSON.parse(typeof e.detail === 'string' ? e.detail : 'null'); } catch { return; }
      if (d?.guard !== true) return;
      finish({ installed: true, via: 'ping', version: typeof d.version === 'string' && /^[0-9][0-9a-z.+-]{0,30}$/i.test(d.version) ? d.version : null, active: d.active !== false });
    };
    window.addEventListener('leeway-guard:pong', onPong);
    window.dispatchEvent(new CustomEvent('leeway-guard:ping'));
    setTimeout(() => finish(wrapped() ? { installed: true, via: 'wrap', version: null, active: true } : { installed: false }), ms);
  });
}

/* ---------- Guard's own code, in this page (no extension) ---------- */
let guardP = null;
const guardCode = () => (guardP ||= import('./sod-replay.js').then((m) => m.bootGuard()));

/* ---------- Guard's card, the way the extension's overlay shows it (extension/content.js VERDICT) ---------- */
const VERDICT = {
  SAFE_TO_SIGN: ['good', 'Looks safe', 'Nothing unusual found in the simulation.'],
  REVIEW: ['warn', 'Review carefully', 'Something here deserves a second look.'],
  DO_NOT_SIGN: ['bad', 'Do not sign', 'This matches a known way to lose funds.'],
  WILL_REVERT: ['bad', 'Will fail', 'The transaction would revert and only burn gas.'],
  ERROR: ['neutral', 'Could not check', 'Leeway could not finish the check. Decide carefully.'],
};
const label = (v) => (VERDICT[v] || VERDICT.REVIEW)[1];
const CALL_TONE = { SAFE_TO_SIGN: 'good', REVIEW: 'warn', WILL_REVERT: 'bad', DO_NOT_SIGN: 'bad' };
function guardCard(r, origin) {
  const [tone, title, sub] = VERDICT[r.verdict] || VERDICT.REVIEW;
  const rows = [];
  const tops = (r.calls || []).filter((x) => !x.inner && !x.step).length;
  for (const x of r.calls || []) {
    const t = CALL_TONE[x.verdict] || 'warn';
    const text = x.step ? `Step ${x.ref}: ${x.label}` : x.inner ? `Inner call ${x.ref}: ${x.label}` : `Call ${x.index} of ${tops}: ${x.label}`;
    rows.push(h('div', { class: `gc__row gc__call c-${t}` }, h('i', { text: String(x.step || x.inner ? x.ref : x.index) }), h('b', { text }), x.note ? h('span', { text: x.note }) : null, h('em', { class: 'gc__v', text: label(x.verdict) })));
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
  const warns = r.warnings || [];
  return h('div', { class: `gc t-${tone}`, 'data-verdict': r.verdict, role: 'group', 'aria-label': `Leeway Guard's verdict: ${title}` },
    h('header', { class: 'gc__head' }, h('b', { text: 'Leeway Guard' }), h('em', { class: 'gc__tag', text: 'Replay' }), h('span', { text: origin })),
    h('div', { class: 'gc__verdict' }, h('i', { class: 'gc__dot', 'aria-hidden': 'true' }), h('div', null, h('b', { class: 'gc__title', text: title }), h('span', { text: r.error || r.summary || sub }))),
    h('p', { class: 'gc__meta', text: [r.method, r.chain].filter(Boolean).join(' · ') }),
    rows.length ? h('div', { class: 'gc__rows' }, rows) : null,
    warns.length ? h('ul', { class: 'gc__warns' }, warns.map((w) => h('li', { class: w.severity === 'high' ? 'hi' : w.severity === 'info' ? 'ok' : 'md', text: w.message }))) : null,
    h('small', { class: 'gc__foot', text: 'Replay: Guard\'s own code (site/js/guard/), run in this page on recorded network answers. Not a live check of the chain. With the extension installed, Guard checks live and its own card opens before your wallet does.' }),
  );
}

/* ---------- the cases ---------- */
let mode = 'checking'; // 'checking' | 'live' | 'page'
const continued = new Set(); // cases continued in this visit (an installed Guard then remembers their recipient)
const cards = new Map();

function renderCases() {
  $('cases').replaceChildren(...CASES.map((c, i) => {
    const out = h('div', { class: 'gp-case__out', id: `out-${c.id}`, role: 'status', 'aria-live': 'polite' });
    const btn = h('button', { type: 'button', class: 'btn btn--gold btn--sm gp-run', id: `run-${c.id}`, 'data-case': c.id, disabled: true }, 'Send to the demo wallet');
    // filled in by showExpect() once the page knows which Guard will check the request
    const chip = h('span', { class: 'gp-chip', id: `expect-${c.id}`, text: '…' });
    const shows = h('p', { id: `shows-${c.id}` });
    const older = h('p', { class: 'gp-case__older', id: `older-${c.id}`, hidden: true });
    const tag = h('p', { class: 'gp-case__mode', id: `mode-${c.id}` });
    const card = h('article', { class: 'gp-case', id: `case-${c.id}`, 'data-case': c.id, 'aria-labelledby': `t-${c.id}` },
      h('p', { class: 'gp-case__no', text: `${String(i + 1).padStart(2, '0')} · ${c.short}` }),
      h('h3', { id: `t-${c.id}`, text: c.title }),
      h('p', { class: 'gp-case__ask', text: c.ask }),
      h('div', { class: 'gp-case__expect' }, tag, chip, shows),
      older,
      c.after ? h('p', { class: 'gp-case__after', id: `after-${c.id}`, text: c.after }) : null,
      btn, out);
    btn.addEventListener('click', () => run(c));
    cards.set(c.id, { card, btn, out, chip, shows, older, tag });
    return card;
  }));
}

/** The label, its text and the live/replay tag, once the page knows which Guard will check the request. */
function showExpect(c, e) {
  const { card, chip, shows, older, tag } = cards.get(c.id);
  card.dataset.expect = e.verdict;
  chip.className = `gp-chip v-${(VERDICT[e.verdict] || VERDICT.REVIEW)[0]}`;
  chip.textContent = label(e.verdict);
  shows.textContent = e.shows;
  older.textContent = e.older || '';
  older.hidden = !e.older;
  tag.textContent = mode === 'live' ? 'Live · Guard\'s card opens over the page' : 'Replay · recorded network answers';
}

function setOutcome(c, state, nodes) {
  const { out, card } = cards.get(c.id);
  card.dataset.outcome = state;
  out.replaceChildren(...[nodes].flat().filter(Boolean));
}

async function run(c) {
  const { btn } = cards.get(c.id);
  btn.disabled = true;
  try { await (mode === 'live' ? runLive(c) : runPage(c)); } finally { btn.disabled = false; }
}

async function runLive(c) {
  if (c.needs && !continued.has(c.needs)) {
    const first = CASES.find((x) => x.id === c.needs);
    setOutcome(c, 'waiting', h('p', { class: 'gp-note', text: `Tip: run "${first.title}" first and press Continue there, so Guard remembers that address. Without it, Guard has nothing to compare with.` }));
  } else setOutcome(c, 'waiting', h('p', { class: 'gp-note', text: 'Guard is checking the request. Its card opens over this page: read it, then choose.' }));
  const built = buildCase(c);
  try {
    const answer = await provider.request(built.request);
    continued.add(c.id);
    const what = built.request.method === 'eth_sendTransaction' ? 'transaction hash' : 'signature';
    setOutcome(c, 'continued', h('p', null, h('b', { text: 'Continued. ' }), `The demo wallet got the request and answered with a made-up ${what}, `, h('code', { text: short(answer) }), '. Nothing was signed or sent to any chain: no key exists for the demo account.'));
  } catch (e) {
    if (e?.code === 4001) setOutcome(c, 'rejected', h('p', null, h('b', { text: 'Rejected. ' }), 'The page got error 4001 (user rejected), the answer a dApp gets, and the demo wallet never saw the request.'));
    else setOutcome(c, 'error', h('p', { text: `The request ended with an error: ${String(e?.message || e).slice(0, 160)}` }));
  }
}

async function replay(c) {
  let r;
  try { r = await (await guardCode()).analyze(buildCase(c)); } catch (e) { r = { verdict: 'ERROR', error: `Guard's code could not run in this browser: ${e?.message || e}` }; }
  if (r?.error && !r.verdict) r = { verdict: 'ERROR', error: r.error };
  return r;
}

async function runPage(c) {
  setOutcome(c, 'waiting', h('p', { class: 'gp-note', text: 'Replaying Guard\'s code in this page…' }));
  const r = await replay(c);
  setOutcome(c, 'shown', [
    h('p', { class: 'gp-note', text: `Replay: Guard's code says ${label(r.verdict)} on recorded network answers. The page draws this card from Guard's verdict; with the extension installed, Guard's own card opens over the page before your wallet does.` }),
    guardCard(r, 'leeway.icu'),
  ]);
}

/* ---------- the status line ---------- */
function status(state, title, text) {
  const s = $('status');
  s.dataset.state = state;
  $('statusTitle').textContent = title;
  $('statusText').textContent = text;
}
async function start() {
  renderCases();
  $('demoAccount').textContent = DEMO_ACCOUNT;
  const g = await detect();
  if (g.installed && g.active) {
    mode = 'live';
    const how = 'Each button sends a request to the demo wallet. Guard\'s own card opens over the page before the wallet answers. Reject or Continue: either way, nothing reaches a chain.';
    if (g.via === 'ping') status('live', g.version ? `Leeway Guard ${g.version} is on in this browser` : 'Leeway Guard is on in this browser', how);
    else status('live', 'An older Leeway Guard build is in this browser', `${how} This build cannot tell the page whether it is paused on leeway.icu: if no card opens, check Guard's popup.`);
    for (const c of CASES) showExpect(c, expectFor(c, { via: g.via }));
  } else {
    mode = 'page';
    if (g.installed) status('paused', 'Replay: Leeway Guard is switched off or paused on leeway.icu', 'No card will open while it is off: turn it on in Guard\'s popup and reload this page. Until then each button shows a replay: Guard\'s own code, run in this page on recorded network answers, not a live check of the chain.');
    else status('missing', 'Replay: Leeway Guard is not installed in this browser', 'Each button shows a replay: Guard\'s own code, run in this page on recorded network answers, not a live check of the chain. Install the extension to see its own card open over the page, before your wallet does.');
    $('install').hidden = false;
    // a label that depends on the Guard build (x402) comes from this page's own replay of the case
    for (const c of CASES) showExpect(c, expectFor(c, { replay: c.expectWithoutX402 ? (await replay(c)).verdict : null }));
  }
  document.body.dataset.mode = mode;
  for (const { btn } of cards.values()) btn.disabled = false;
  document.body.dataset.ready = '1';
}
// for the browser test: what the demo wallet was asked (it never holds anything else)
window.__leewayDemo = Object.freeze({ seen: () => [...seen], mode: () => mode, wrapped });
start();
