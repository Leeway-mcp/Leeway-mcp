// Allowance Guard: what the screen shows, made from the per-chain reports of /app-api/allowances/scan. Pure (no DOM),
// tested in node. Every figure comes from a report; nothing is estimated here except the sums of what reports say.
import { verifyRow, batchTxs, short } from './calldata.js';

export const VERDICTS = Object.freeze({
  revoke_now: { label: 'Revoke now', tone: 'no', rank: 0 },
  revoke: { label: 'Revoke', tone: 'no', rank: 1 },
  review: { label: 'Review', tone: 'hold', rank: 2 },
  ok: { label: 'OK', tone: 'ok', rank: 3 },
});
export const KIND_LABEL = Object.freeze({ erc20: 'Token', permit2: 'Permit2', nft: 'NFT' });
export const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const lc = (s) => String(s ?? '').toLowerCase();

/** A pasted string -> a lower-case 0x address, or null. Accepts surrounding spaces and an "ethereum:" prefix. */
export function parseAddress(s) {
  const t = String(s ?? '').trim().replace(/^ethereum:/i, '').replace(/@\d+$/, '');
  return ADDR_RE.test(t) ? lc(t) : null;
}

export function fmtUsd(n) {
  if (!Number.isFinite(n)) return '—';
  if (n >= 1e6) return `$${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e3) return `$${Math.round(n).toLocaleString('en-US')}`;
  return `$${n.toFixed(2)}`;
}
export function fmtAmount(a) {
  if (!a) return '—';
  if (a.unlimited) return a.human === 'all items' ? 'All items' : 'Unlimited';
  const s = String(a.human ?? '');
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return s.slice(0, 24);
  const int = BigInt(m[1]);
  const big = int >= 1_000_000_000n;
  return big ? `${(Number(int) / 1e9).toFixed(2)}B` : `${int.toLocaleString('en-US')}${m[2] && int < 1000n ? `.${m[2].slice(0, 4)}` : ''}`;
}
export function fmtAge(days) {
  if (days == null || !Number.isFinite(days)) return 'age unknown';
  if (days < 1) return 'today';
  if (days < 2) return 'yesterday';
  if (days < 45) return `${Math.floor(days)} days ago`;
  if (days < 540) return `${Math.round(days / 30)} months ago`;
  return `${(days / 365).toFixed(1)} years ago`;
}
export const spenderName = (s) => s?.label || (s?.lookalikeOf ? `Look-alike of ${s.lookalikeOf.label}` : s?.type === 'eoa' ? 'A plain wallet' : 'Unknown contract');

/**
 * chains: [{ key, name, id, state: 'idle'|'loading'|'done'|'error', report?, error? }] -> the screen model:
 *   summary  { headline, tone, title, open, revokeNow, revoke, review, ok, usdAtRisk, unlimited, nft, chainsDone,
 *              chainsTotal, partial: [names], failed: [names], loading }
 *   rows     every open approval over all chains, the riskiest first, each with { chain, chainId, chainName, verify }
 *   danger   rows a user should revoke (revoke_now, revoke) that have a checked revoke
 */
export function buildModel(chains) {
  const rows = [];
  let usd = 0, priced = false;
  const partial = [], failed = [];
  for (const c of chains) {
    if (c.state === 'error') failed.push(c.name);
    if (c.state !== 'done' || !c.report) continue;
    const r = c.report;
    if (r.coverage?.state === 'partial') partial.push(c.name);
    if (r.coverage?.state === 'failed') failed.push(c.name);
    if (Number.isFinite(r.summary?.usdAtRisk)) { usd += r.summary.usdAtRisk; priced = true; }
    for (const row of r.rows || []) rows.push({ ...row, chain: c.key, chainId: r.chainId, chainName: r.name, verify: verifyRow(row, r.chainId) });
  }
  rows.sort((a, b) => (VERDICTS[a.verdict]?.rank ?? 9) - (VERDICTS[b.verdict]?.rank ?? 9) || (b.atRisk?.usd ?? -1) - (a.atRisk?.usd ?? -1) || Number(b.amount?.unlimited) - Number(a.amount?.unlimited));
  const n = (v) => rows.filter((r) => r.verdict === v).length;
  const done = chains.filter((c) => c.state === 'done' || c.state === 'error').length;
  const loading = chains.some((c) => c.state === 'loading' || c.state === 'queued');
  const s = { open: rows.length, revokeNow: n('revoke_now'), revoke: n('revoke'), review: n('review'), ok: n('ok'), usdAtRisk: priced ? Math.round(usd * 100) / 100 : null, unlimited: rows.filter((r) => r.amount?.unlimited).length, nft: rows.filter((r) => r.kind === 'nft').length, chainsDone: done, chainsTotal: chains.length, partial, failed, loading };
  const headline = s.revokeNow ? 'danger' : s.revoke ? 'risky' : s.review ? 'review' : loading ? 'reading' : done && !failed.length ? 'clean' : done ? 'unclear' : 'idle';
  const HEAD = {
    danger: ['no', `${s.revokeNow} dangerous approval${s.revokeNow === 1 ? '' : 's'}`, 'Revoke these now: a flagged, look-alike or listed spender can take what it is allowed to.'],
    risky: ['no', `${s.revoke} approval${s.revoke === 1 ? '' : 's'} to revoke`, 'Unlimited or to a plain wallet. Keep only what you still use.'],
    review: ['hold', `${s.review} to review`, 'Nothing dangerous found. A few approvals are worth a look.'],
    reading: ['gold', 'Reading the chains…', 'Approvals appear as each chain answers.'],
    clean: ['ok', 'No open approvals found', partial.length ? 'On what could be read. Some chains were read in part: see coverage below.' : 'Every chain was read. Nothing can spend from this wallet.'],
    unclear: ['hold', 'Not every chain answered', 'What was read is below. Try the failed chains again.'],
    idle: ['mute', 'Scan a wallet', ''],
  }[headline];
  s.headline = headline; s.tone = HEAD[0]; s.title = HEAD[1]; s.lede = HEAD[2];
  const danger = rows.filter((r) => (r.verdict === 'revoke_now' || r.verdict === 'revoke') && r.verify.ok);
  return { summary: s, rows, danger };
}

/** Rows for a filter key: all | danger | review. */
export const filterRows = (rows, key) => (key === 'danger' ? rows.filter((r) => r.verdict === 'revoke_now' || r.verdict === 'revoke') : key === 'review' ? rows.filter((r) => r.verdict === 'review') : rows);

/** The transactions of "revoke all dangerous", per chain, in the order the wallet will ask. */
export function dangerBatch(danger) {
  const byChain = new Map();
  for (const r of danger) { if (!byChain.has(r.chainId)) byChain.set(r.chainId, []); byChain.get(r.chainId).push({ chainId: r.chainId, row: r }); }
  const out = [];
  for (const [chainId, items] of byChain) out.push({ chainId, chainName: items[0].row.chainName, txs: batchTxs(items), rows: items.map((i) => i.row) });
  return out;
}

/** One row's lines for the list: title, sub, value, verdict. */
export function rowLines(r) {
  const what = r.kind === 'nft' ? r.token.symbol : `${r.token.symbol}${r.kind === 'permit2' ? ' via Permit2' : ''}`;
  const risk = r.atRisk?.usd != null && r.verdict !== 'ok' ? `${fmtUsd(r.atRisk.usd)} at risk` : null;
  return {
    title: what,
    sub: `${spenderName(r.spender)} ${short(r.spender.address)} · ${r.chainName}`,
    amount: fmtAmount(r.amount),
    risk,
    age: fmtAge(r.ageDays),
    verdict: VERDICTS[r.verdict] ?? VERDICTS.review,
    kind: KIND_LABEL[r.kind] ?? r.kind,
  };
}

/** The coverage line of one chain. */
export function coverageLine(c) {
  if (c.state === 'queued') return { tone: 'mute', label: 'Waiting', text: 'In the queue' };
  if (c.state === 'loading') return { tone: 'gold', label: 'Reading', text: 'Reading approvals…' };
  if (c.state === 'error') return { tone: 'no', label: 'Failed', text: c.error?.message || 'Could not be read' };
  if (c.state !== 'done') return { tone: 'mute', label: '—', text: 'Not scanned' };
  const cv = c.report.coverage || {};
  const open = c.report.summary?.open ?? 0;
  const head = `${open} open${cv.window?.fromDate ? ` · history since ${cv.window.fromDate}` : ''}`;
  if (cv.state === 'full') return { tone: 'ok', label: 'Full', text: head, reasons: [] };
  if (cv.state === 'failed') return { tone: 'no', label: 'Failed', text: cv.reasons?.[0] || 'Could not be read', reasons: cv.reasons || [] };
  return { tone: 'hold', label: 'Partial', text: head, reasons: cv.reasons || [] };
}
