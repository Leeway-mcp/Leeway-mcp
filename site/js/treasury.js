// Leeway · treasury transparency (treasury.html), no dependencies.
// 1. reads treasury/config.json: while `address` is null the page stays on "Treasury setup in progress"
//    and shows no number at all;
// 2. reads treasury/ledger.json (exported by community/treasury/export.mjs) and recomputes its hash chain
//    in the browser: verified or broken, never assumed;
// 3. reads the treasury's balances live from the public RPCs listed in the config, like burns.js.
import { verifyLedgerDoc } from './ledger-verify.js';

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const short = (h) => (h.length > 14 ? h.slice(0, 8) + '…' + h.slice(-4) : h);
const usd = (n) => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '—' : d.toISOString().slice(0, 16).replace('T', ' '); };
const units = (raw, decimals, dp = 4) => {
  const v = BigInt(raw), base = 10n ** BigInt(decimals), whole = v / base;
  const frac = (v % base).toString().padStart(decimals, '0').slice(0, dp).replace(/0+$/, '');
  return whole.toLocaleString('en-US') + (frac ? '.' + frac : '');
};

async function getJson(url) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}
async function rpc(url, method, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}

function setStatus(kind, text) {
  const b = $('#tStatus');
  b.className = 'tu-badge is-' + kind;
  b.querySelector('b').textContent = text;
}
function showError(msg) { const e = $('#tError'); e.textContent = msg; e.hidden = false; }
const card = (k, v, src = '', na = false) => `<article class="tu-card${na ? ' is-na' : ''}"><p class="tu-card__k">${esc(k)}</p><p class="tu-card__v">${v}</p>${src ? `<p class="tu-card__src">${src}</p>` : ''}</article>`;

/* ---------- balances ---------- */
async function balances(cfg) {
  const out = [];
  for (const c of cfg.chains || []) {
    const ex = c.explorer || '';
    try {
      const wei = await rpc(c.rpc, 'eth_getBalance', [cfg.address, 'latest']);
      out.push(card(`${c.native?.symbol || 'Native'} · ${c.name}`, `${esc(units(wei, c.native?.decimals ?? 18))}<small>${esc(c.native?.symbol || '')}</small>`, ex ? `<a href="${esc(ex)}/address/${esc(cfg.address)}" target="_blank" rel="noopener">${esc(c.name)} ↗</a>` : esc(c.name)));
    } catch { out.push(card(`${c.native?.symbol || 'Native'} · ${c.name}`, 'Could not read', 'RPC unavailable; try again later', true)); }
    for (const t of c.tokens || []) {
      try {
        const data = '0x70a08231' + cfg.address.slice(2).toLowerCase().padStart(64, '0');
        const raw = await rpc(c.rpc, 'eth_call', [{ to: t.address, data }, 'latest']);
        out.push(card(`${t.symbol} · ${c.name}`, `${esc(units(raw === '0x' ? '0x0' : raw, t.decimals ?? 18, 0))}<small>${esc(t.symbol)}</small>`, ex ? `<a href="${esc(ex)}/token/${esc(t.address)}?a=${esc(cfg.address)}" target="_blank" rel="noopener">token ${esc(short(t.address))} ↗</a>` : ''));
      } catch { out.push(card(`${t.symbol} · ${c.name}`, 'Could not read', 'RPC unavailable; try again later', true)); }
    }
  }
  $('#balances').innerHTML = out.join('');
  $('#balUpdated').textContent = 'live from public RPCs · ' + new Date().toISOString().slice(11, 16) + ' UTC';
}

/* ---------- ledger ---------- */
function memoHtml(m, explorers) {
  const t = esc(m || '');
  // "tx 0x… on robinhood" / "swap 0x… on base": link the hash when the chain's explorer is in the config
  const mm = /^(tx|swap) (0x[0-9a-fA-F]{64}) on ([a-z0-9-]+)$/.exec(m || '');
  if (mm && explorers[mm[3]]) return `${mm[1]} <a href="${esc(explorers[mm[3]])}/tx/${esc(mm[2])}" target="_blank" rel="noopener">${esc(short(mm[2]))} ↗</a> on ${esc(mm[3])}`;
  return t || '<span aria-hidden="true">—</span>';
}
function counterpartyHtml(cp, explorer) {
  if (ADDR.test(cp || '') && explorer) return `<a href="${esc(explorer)}/address/${esc(cp)}" target="_blank" rel="noopener"><code>${esc(short(cp))}</code></a>`;
  return cp ? `<code>${esc(cp)}</code>` : '—';
}

function renderLedger(doc, v, cfg) {
  const explorers = Object.fromEntries((cfg.chains || []).filter((c) => c.key && c.explorer).map((c) => [c.key, c.explorer]));
  const mainExplorer = cfg.chains?.[0]?.explorer || '';
  const spends = doc.entries.filter((e) => !e.redacted && typeof e.valueUsd === 'number');
  const total = spends.reduce((a, e) => a + e.valueUsd, 0);
  const approvals = doc.entries.filter((e) => e.kind === 'approval_used').length;
  $('#ledgerCards').innerHTML = [
    card('Chain check', v.ok ? 'Verified' : 'Broken', v.ok ? `${v.count} entries recomputed in your browser` : esc(`entry ${v.firstBadSeq ?? '?'}: ${v.error}`), false),
    card('Spends recorded', `${spends.length}`, `${usd(total)} total`),
    card('Owner approvals used', `${approvals}`, 'each one single-use'),
    card('Redacted entries', `${v.redacted}`, v.redacted ? 'hash only: link checked, content withheld' : 'every entry is published in full'),
    card('Chain head', `<code>${esc(short(v.head))}</code>`, 'hash of the last entry'),
  ].join('');
  const rows = [...doc.entries].reverse().map((e) => {
    if (e.redacted) return `<tr class="is-redacted"><td class="num">${esc(e.seq)}</td><td>—</td><td>Redacted</td><td class="num">—</td><td>—</td><td>Content withheld (hash only)</td><td><code title="${esc(e.hash)}">${esc(short(e.hash))}</code></td></tr>`;
    const isApproval = e.kind === 'approval_used';
    return `<tr><td class="num">${esc(e.seq)}</td><td class="num">${esc(when(e.at))}</td><td>${isApproval ? 'Owner approval used' : 'Spend'}</td><td class="num">${isApproval ? '—' : esc(usd(e.valueUsd))}</td><td>${isApproval ? `<code>${esc(e.approval)}</code>` : counterpartyHtml(e.counterparty, mainExplorer)}</td><td>${isApproval ? 'approval recorded before signing' : memoHtml(e.memo, explorers)}</td><td><code title="${esc(e.hash)}">${esc(short(e.hash))}</code></td></tr>`;
  });
  $('#ledgerRows').innerHTML = rows.join('') || '<tr class="tu-empty"><td colspan="7">No entries yet: the treasury has not spent anything through Leeway.</td></tr>';
}

async function main() {
  let cfg;
  try { cfg = await getJson('treasury/config.json'); } catch { setStatus('err', 'Config unavailable'); showError('The treasury config could not be loaded right now, so nothing is shown. Try again later.'); return; }
  if (!cfg || cfg.address == null) { setStatus('wait', 'Setup in progress'); return; } // no numbers until the owner publishes the address
  if (!ADDR.test(cfg.address)) { setStatus('err', 'Config invalid'); showError('The treasury address in the config is not a valid address, so nothing is shown.'); return; }

  $('#setup').hidden = true;
  $('#live').hidden = false;
  $('#tLabel').textContent = cfg.label || 'Treasury';
  $('#tAddr').textContent = cfg.address;
  const copy = $('#tCopy');
  copy.addEventListener('click', async () => { try { await navigator.clipboard.writeText(cfg.address); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1400); } catch { /* blocked */ } });
  const ex = cfg.chains?.[0]?.explorer;
  if (ex) $('#tAddrLink').href = `${ex}/address/${cfg.address}`; else $('#tAddrLink').hidden = true;

  balances(cfg).catch(() => { $('#balUpdated').textContent = 'live read failed'; });

  let doc;
  try { doc = await getJson('treasury/ledger.json'); } catch { setStatus('err', 'Ledger unavailable'); $('#tChain').textContent = 'could not be loaded'; return; }
  let v;
  try { v = await verifyLedgerDoc(doc); } catch (e) { v = { ok: false, count: 0, head: '', redacted: 0, error: 'this browser cannot compute SHA-256 here (' + e.message + ')' }; }
  $('#tExported').textContent = doc.exportedAt ? when(doc.exportedAt) + ' UTC' : 'not yet';
  if (v.ok) {
    setStatus('ok', 'Ledger verified');
    $('#tChain').textContent = `${v.count} entries · chain intact${v.redacted ? ` · ${v.redacted} redacted` : ''}`;
  } else {
    setStatus('err', 'Ledger broken');
    $('#tChain').textContent = 'hash chain does not verify';
    showError(`The published ledger does not verify: ${v.firstBadSeq ? `entry ${v.firstBadSeq}: ` : ''}${v.error}. Do not trust the entries below until it is fixed.`);
  }
  renderLedger(doc, v, cfg);
}

main();
