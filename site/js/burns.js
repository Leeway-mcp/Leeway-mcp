// $LEEWAY burn ledger: renders site/token/burns.json, then refreshes it live from Robinhood Chain
// (Transfer logs to 0x…dEaD). Nothing is invented: every row links to its transaction.
// Used by the English homepage and the translated ones (/zh/, /ko/): the snapshot is read relative to this script, not the page.
import { t, LANG, LOCALE } from './i18n.js';
const RPC = 'https://rpc.mainnet.chain.robinhood.com';
const TOKEN = '0x5be29ba60b02e87e50c50b7a75b28cba204ab986';
const DEAD = '0x000000000000000000000000000000000000dEaD';
const DEPLOY = 129188988;
const SPAN = 5_000_000; // blocks per eth_getLogs query
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const EXPLORER = 'https://robinhoodchain.blockscout.com';
const root = document.getElementById('burns');

const tokens = (wei, dp = 4) => {
  const v = BigInt(wei), whole = v / 10n ** 18n, frac = (v % 10n ** 18n).toString().padStart(18, '0').slice(0, dp);
  return whole.toLocaleString('en-US') + (dp ? '.' + frac : '');
};
const date = (iso) => new Date(iso).toLocaleDateString(LOCALE, LANG !== 'en' ? { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' } : { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const short = (h) => h.slice(0, 8) + '…' + h.slice(-4);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function render(d, live) {
  if (!root || !d) return;
  const pct = (Number(BigInt(d.burned) * 1000000n / BigInt(d.totalSupply)) / 10000).toFixed(2);
  root.querySelector('#burnTotal').textContent = tokens(d.burned, 0);
  root.querySelector('#burnPct').textContent = pct + '%';
  const hb = document.getElementById('heroBurnPct'); if (hb) hb.textContent = pct + '%';
  root.querySelector('#burnCount').textContent = d.count;
  root.querySelector('.burns__bar span').style.setProperty('--p', Math.max(Number(pct), 0.6) + '%');
  root.querySelector('#burnUpdated').textContent = live ? t('live from Robinhood Chain', '实时读取自 Robinhood Chain', 'Robinhood Chain에서 실시간 조회') : t('snapshot ', '快照 ', '스냅샷 ') + date(d.updatedAt);
  // Each row: that burn's share of the total supply; the bar is scaled to the largest single burn.
  const share = (a) => Number(BigInt(a) * 1000000n / BigInt(d.totalSupply)) / 10000;
  const top = Math.max(...d.burns.map((b) => share(b.amount)), 0.0001);
  const rows = [...d.burns].reverse().map((b) => `
    <div class="burn" role="row">
      <span class="burn__id" role="cell"><b>${t('BURN', '销毁', '소각')}</b>#${b.n}</span>
      <span class="burn__amt" role="cell">${esc(tokens(b.amount))}<small>$LEEWAY</small></span>
      <span class="burn__date" role="cell">${esc(date(b.time))}</span>
      <span class="burn__bar" role="cell" aria-label="${t('', '占总供应量 ', '총 공급량의 ')}${share(b.amount).toFixed(2)}%${t(' of total supply', '', '')}"><i style="--w:${Math.max(share(b.amount) / top * 100, 3).toFixed(1)}%"></i><small>${t('', '占供应量 ', '공급량의 ')}${share(b.amount).toFixed(2)}%${t(' of supply', '', '')}</small></span>
      <span class="burn__st" role="cell"><i></i>${t('Burned forever', '永久销毁', '영구 소각')}</span>
      <a class="burn__tx" role="cell" href="${EXPLORER}/tx/${esc(b.tx)}" target="_blank" rel="noopener" aria-label="${t('Transaction', '交易', '트랜잭션')} ${esc(b.tx)}">${esc(short(b.tx))} ↗</a>
    </div>`).join('');
  root.querySelector('.burns__rows').innerHTML = rows;
}

async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}

async function live(snap) {
  const pad = '0x' + DEAD.slice(2).toLowerCase().padStart(64, '0');
  // The RPC refuses one eth_getLogs over more than 10,000,000 blocks, so read in windows (as community/burns/snapshot.mjs).
  const head = parseInt(await rpc('eth_blockNumber', []), 16);
  if (!Number.isSafeInteger(head)) throw new Error('eth_blockNumber: bad result');
  const logs = [];
  for (let from = DEPLOY; ; from += SPAN) {
    const to = Math.min(head, from + SPAN - 1);
    const got = await rpc('eth_getLogs', [{ address: TOKEN, fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16), topics: [TRANSFER, null, pad] }]);
    if (!Array.isArray(got)) throw new Error('eth_getLogs: bad result');
    logs.push(...got);
    if (to >= head) break;
  }
  logs.sort((a, b) => parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16) || parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16));
  const known = Object.fromEntries((snap?.burns || []).map((b) => [b.tx + ':' + b.block, b.time]));
  const supply = BigInt(await rpc('eth_call', [{ to: TOKEN, data: '0x18160ddd' }, 'latest']));
  let total = 0n; const burns = [];
  for (const [i, l] of logs.entries()) {
    const block = parseInt(l.blockNumber, 16);
    let time = known[l.transactionHash + ':' + block];
    if (!time) time = new Date(parseInt((await rpc('eth_getBlockByNumber', [l.blockNumber, false])).timestamp, 16) * 1000).toISOString();
    const v = BigInt(l.data); total += v;
    burns.push({ n: i + 1, block, time, amount: v.toString(), tx: l.transactionHash });
  }
  return { totalSupply: supply.toString(), burned: total.toString(), count: burns.length, updatedAt: new Date().toISOString(), burns };
}

if (root) {
  let snap = null;
  try { const r = await fetch(new URL('../token/burns.json', import.meta.url), { cache: 'no-cache' }); if (r.ok && /json/.test(r.headers.get('content-type') || '')) snap = await r.json(); } catch {}
  if (snap) render(snap, false);
  try { const d = await live(snap); if (d.count) render(d, true); } catch { /* keep the snapshot: the live read can fail on rate limits */ }
}
