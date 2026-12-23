// Leeway · on-chain receipts (receipts.html), no dependencies.
// 1. reads receipts/runs.json: the transaction hashes of live Leeway payments and what each one is expected to be;
// 2. for every payment, reads the receipt from the chain's public RPC in this browser (Base, Robinhood Chain), after
//    checking that the RPC is on the right chain, and decodes the token Transfer event (receipts-core.js);
// 3. shows what the chain says, verified or not. Nothing is signed and no wallet is asked for anything.
import { checkRunsDoc, verifyPayment, formatUnits } from './receipts-core.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (h) => (h && h.length > 14 ? h.slice(0, 6) + '…' + h.slice(-4) : h || '');
const utc = (iso) => (iso ? iso.slice(0, 19).replace('T', ' ') : '—');
const ok = '<span class="rc-ok"><i aria-hidden="true"></i>Verified</span>';

function makeRpc(url) {
  let id = 0;
  return async function rpc(method, params) {
    for (let attempt = 0; ; attempt++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 12000);
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: ctl.signal, cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (j.error) throw new Error(j.error.message || 'RPC error');
        return j.result;
      } catch (e) {
        if (attempt >= 1) throw new Error(e?.name === 'AbortError' ? 'timed out' : e?.message || String(e));
        await new Promise((res) => setTimeout(res, 800));
      } finally { clearTimeout(timer); }
    }
  };
}

function setStatus(kind, text) {
  const b = $('#rStatus');
  b.className = 'rc-badge is-' + kind;
  b.querySelector('b').textContent = text;
}

const addrLink = (chain, a) => `<a href="${esc(chain.explorer)}/address/${esc(a)}" target="_blank" rel="noopener"><code>${esc(short(a))}</code></a>`;
const txLink = (chain, tx) => `<a href="${esc(chain.explorer)}/tx/${esc(tx)}" target="_blank" rel="noopener"><code>${esc(short(tx))}</code> <span aria-hidden="true">↗</span><span class="rc-sr"> on ${esc(chain.name === 'Base' ? 'Basescan' : 'Blockscout')}</span></a>`;

function fillFacts(run, chain, el) {
  const set = (k, html) => { const f = $(`[data-f="${k}"]`, el); if (f) f.innerHTML = html; };
  set('from', `${addrLink(chain, run.from)}`);
  set('to', `${addrLink(chain, run.to)}`);
  set('token', `<a href="${esc(chain.explorer)}/token/${esc(chain.token.address)}" target="_blank" rel="noopener">${esc(chain.token.symbol)} <code>${esc(short(chain.token.address))}</code> ↗</a>`);
  set('amount', `${esc(formatUnits(run.amountRaw, chain.token.decimals))} ${esc(chain.token.symbol)} <small>(${esc(run.amountRaw)} base units)</small>`);
}

function rowHtml(run, chain, p, i, res) {
  const approved = p.approval === 'owner' ? '<span class="rc-tag rc-tag--owner">Owner approval</span>' : '<span class="rc-tag">Session</span>';
  let result, fromTo, amount, block, time;
  if (!res) {
    result = '<span class="rc-wait"><i aria-hidden="true"></i>Checking…</span>';
    fromTo = amount = block = time = '<span class="rc-dim">…</span>';
  } else if (res.state === 'ok') {
    result = ok;
    fromTo = `${addrLink(chain, res.transfer.from)} <span class="rc-arrow" aria-label="to">→</span> ${addrLink(chain, res.transfer.to)}`;
    amount = `${esc(formatUnits(res.transfer.raw, chain.token.decimals))} <small>${esc(chain.token.symbol)}</small>`;
    block = `<a href="${esc(chain.explorer)}/block/${esc(res.block)}" target="_blank" rel="noopener">${esc(res.block.toLocaleString('en-US'))}</a>`;
    time = esc(utc(res.time));
  } else {
    const kind = res.state === 'unreachable' ? 'warn' : 'err';
    result = `<span class="rc-${kind}" title="${esc(res.reason)}"><i aria-hidden="true"></i>${res.state === 'unreachable' ? 'Not read' : 'Does not match'}</span><span class="rc-why">${esc(res.reason)}</span>`;
    fromTo = res.transfer ? `${addrLink(chain, res.transfer.from || '')} <span class="rc-arrow" aria-label="to">→</span> ${addrLink(chain, res.transfer.to || '')}` : '<span class="rc-dim">—</span>';
    amount = res.transfer?.raw ? `${esc(formatUnits(res.transfer.raw, chain.token.decimals))} <small>${esc(chain.token.symbol)}</small>` : '<span class="rc-dim">—</span>';
    block = res.block ? esc(res.block.toLocaleString('en-US')) : '<span class="rc-dim">—</span>';
    time = '<span class="rc-dim">—</span>';
  }
  return `<tr class="${res ? 'is-' + res.state : 'is-wait'}"><td class="num">${i + 1}</td><td><b>${esc(p.label)}</b></td><td>${approved}</td><td>${result}</td><td class="rc-ft">${fromTo}</td><td class="num">${amount}</td><td class="num">${block}</td><td class="num">${time}</td><td>${txLink(chain, p.tx)}</td></tr>`;
}

let running = false;
async function verifyAll(doc) {
  if (running) return;
  running = true;
  const btn = $('#rRecheck');
  btn.disabled = true;
  const all = [];
  for (const run of doc.runs) for (const [i, p] of run.payments.entries()) all.push({ run, p, i, chain: doc.chains[run.chain], res: null });
  const total = all.length;
  const draw = (run) => {
    const body = $(`[data-run="${run.id}"] [data-rows]`);
    if (body) body.innerHTML = all.filter((x) => x.run === run).map((x) => rowHtml(x.run, x.chain, x.p, x.i, x.res)).join('');
  };
  const summary = () => {
    const done = all.filter((x) => x.res), good = done.filter((x) => x.res.state === 'ok').length;
    const bad = done.filter((x) => x.res.state === 'mismatch').length, unread = done.filter((x) => x.res.state === 'unreachable').length;
    $('#rCount').textContent = String(good);
    if (done.length < total) setStatus('wait', `Checking ${done.length + 1} of ${total}`);
    else if (bad) setStatus('err', `${bad} of ${total} do not match`);
    else if (unread) setStatus('warn', `${good} verified · ${unread} not read`);
    else setStatus('ok', `${total} of ${total} verified on-chain just now`);
    for (const run of doc.runs) {
      const rs = all.filter((x) => x.run === run), b = $(`[data-run="${run.id}"] [data-run-status]`);
      if (!b) continue;
      const g = rs.filter((x) => x.res?.state === 'ok').length;
      b.textContent = rs.every((x) => x.res) ? `${g} of ${rs.length} verified on-chain just now` : `checking ${rs.filter((x) => x.res).length + 1} of ${rs.length}…`;
      b.className = 'rc-run-status' + (rs.every((x) => x.res) ? (g === rs.length ? ' is-ok' : ' is-err') : '');
    }
  };
  for (const run of doc.runs) draw(run);
  summary();

  const byChain = new Map();
  for (const x of all) { if (!byChain.has(x.run.chain)) byChain.set(x.run.chain, []); byChain.get(x.run.chain).push(x); }
  await Promise.all([...byChain.entries()].map(async ([key, items]) => {
    const chain = doc.chains[key];
    const rpc = makeRpc(chain.rpc);
    let chainErr = null;
    try {
      const id = Number(BigInt(await rpc('eth_chainId', [])));
      if (id !== chain.chainId) chainErr = { state: 'mismatch', reason: `the RPC is on chain ${id}, not ${chain.name} (${chain.chainId})` };
    } catch (e) { chainErr = { state: 'unreachable', reason: `${chain.name} RPC unavailable (${e.message}); try again later` }; }
    const queue = [...items];
    const worker = async () => {
      for (let x = queue.shift(); x; x = queue.shift()) {
        x.res = chainErr || await verifyPayment(rpc, { tx: x.p.tx, block: x.p.block, token: chain.token.address, from: x.run.from, to: x.run.to, amountRaw: x.run.amountRaw });
        draw(x.run); summary();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  }));
  $('#rChecked').textContent = new Date().toISOString().slice(11, 19) + ' UTC';
  btn.disabled = false;
  running = false;
}

async function main() {
  let doc;
  try {
    const r = await fetch('receipts/runs.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    doc = await r.json();
  } catch {
    setStatus('err', 'List unavailable');
    const e = $('#rError'); e.textContent = 'The list of payments could not be loaded right now, so nothing is shown. Try again later.'; e.hidden = false;
    return;
  }
  const problems = checkRunsDoc(doc);
  if (problems.length) {
    setStatus('err', 'List invalid');
    const e = $('#rError'); e.textContent = `The list of payments is not valid (${problems.slice(0, 3).join('; ')}), so nothing is checked.`; e.hidden = false;
    return;
  }
  for (const run of doc.runs) {
    const el = $(`[data-run="${run.id}"]`);
    if (el) fillFacts(run, doc.chains[run.chain], el);
  }
  $('#rTotal').textContent = String(doc.runs.reduce((n, r) => n + r.payments.length, 0));
  $('#rRecheck').addEventListener('click', () => verifyAll(doc));
  verifyAll(doc);
}

if (typeof document !== 'undefined' && $('#rStatus')) main();
