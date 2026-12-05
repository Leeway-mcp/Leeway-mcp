// Ledger export for accounting and audit: CSV, JSON or PDF from the hash-chained spend ledger (policy.js), from a
// VERIFIED ledger only. The whole file is read once and its chain checked (ledgerSnapshot); a ledger that fails
// verification is refused, never exported in part.
//
//   leeway-mcp ledger export --format csv|json|pdf [--since 7d|YYYY-MM-DD|ISO] [--until …] [--agent <id>] [--spends] [--out file]
//   MCP tool ledger_export (read-only, CSV or JSON, size-capped, paged with from_seq)
//
// Columns: time (UTC), seq, kind, agent, chain, action, counterparty, asset, amount, USD value, tx hash, approved by
// (policy, grant, session, mandate, owner approval id, team votes), policy rules matched, entry hash. Every export carries
// a header (format, ledger head entry and hash, range, filter) and a footer saying how to re-verify it. The export holds
// counterparties and amounts: share it like a bank statement (docs/LEDGER_EXPORT.md).
import { ledgerSnapshot } from './policy.js';
import { CHAINS } from './data.js';
import { createPdf, textWidth } from './pdf.js';

export const EXPORT_FORMAT = 'leeway-ledger-export/v1';
export const COLUMNS = ['time_utc', 'seq', 'kind', 'agent', 'chain', 'action', 'counterparty', 'asset', 'amount', 'usd_value', 'tx_hash', 'approved_by', 'policy_rules', 'entry_hash'];
const LABELS = { time_utc: 'time (UTC)', seq: 'seq', kind: 'kind', agent: 'agent', chain: 'chain', action: 'action', counterparty: 'counterparty', asset: 'asset', amount: 'amount', usd_value: 'USD value', tx_hash: 'tx hash', approved_by: 'approved by', policy_rules: 'policy rules matched', entry_hash: 'entry hash' };
const DAY = 24 * 60 * 60 * 1000;
const INFER_MS = 15 * 60 * 1000;
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * A range bound: "7d" / "24h" (before `now`), "YYYY-MM-DD" (the start of that UTC day, or its end for `end`), or an ISO
 * timestamp with a time. Empty: null (open). Throws on anything else.
 */
export function parseWhen(v, { end = false, now = Date.now() } = {}) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const rel = /^(\d{1,5})([hd])$/.exec(s);
  if (rel) return new Date(now).getTime() - Number(rel[1]) * (rel[2] === 'd' ? DAY : DAY / 24);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const t = Date.parse(`${s}T00:00:00Z`);
    if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) throw new Error(`not a valid date: ${s}`);
    return end ? t + DAY - 1 : t;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    const t = Date.parse(s);
    if (Number.isFinite(t)) return t;
  }
  throw new Error(`"${s}" is not a range bound: use 7d, 24h, YYYY-MM-DD or an ISO timestamp (UTC)`);
}

const isSpend = (e) => typeof e.valueUsd === 'number' && (!e.kind || e.kind === 'mandate_used');
const kindOf = (e) => (e.kind ? String(e.kind) : typeof e.valueUsd === 'number' ? 'spend' : 'entry');
const chainOf = (e) => {
  if (typeof e.chain === 'string') return e.chain;
  if (typeof e.action?.chain === 'string') return e.action.chain;
  const m = / on ([a-z0-9-]+)/.exec(String(e.memo ?? ''));
  return m && CHAINS[m[1]] ? m[1] : '';
};
const actionOf = (e) => {
  if (typeof e.action?.type === 'string') return e.action.type;
  if (typeof e.tool === 'string') return e.tool;
  const m = /^(tx|swap|x402|firewall|safe tx|revokeAsSpender)\b/.exec(String(e.memo ?? ''));
  return m ? (m[1] === 'safe tx' ? 'safe' : m[1]) : '';
};
const assetOf = (e) => (typeof e.asset === 'string' ? e.asset : (e.action?.assets ?? []).find((a) => typeof a === 'string' && !a.startsWith('0x') && a !== 'native') ?? '');
const txHashOf = (e) => {
  if (typeof e.safeTx?.tx === 'string') return e.safeTx.tx;
  const m = /\b0x[0-9a-fA-F]{64}\b/.exec(String(e.memo ?? ''));
  return m ? m[0].toLowerCase() : '';
};
const clean = (s, max = 200) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);

/**
 * Rows for every ledger entry, in ledger order, with "approved by" derived from the whole ledger (an entry written
 * before approvedBy was recorded gets the owner approval its agent used just before it, marked "(inferred)").
 */
export function exportRows(entries) {
  const votes = new Map(), decided = new Map(), pendingUse = new Map();
  for (const e of entries) {
    if (e.kind === 'approval_vote' && e.decision === 'approve') { const k = `${e.subject}:${e.target}`; if (!votes.has(k)) votes.set(k, []); votes.get(k).push(String(e.approver)); }
    if (e.kind === 'approval_decided' && !decided.has(String(e.approval))) decided.set(String(e.approval), e);
  }
  const team = (subject, id) => { const v = votes.get(`${subject}:${id}`); return v?.length ? ` (team: ${[...new Set(v)].join(', ')})` : ''; };
  const owner = (id) => { const d = decided.get(String(id)); return d && d.decision === 'approve' && !votes.get(`approval:${id}`)?.length ? ` (approved by ${clean(d.by || 'owner', 40)})` : ''; };
  const approvedBy = (e) => {
    const agent = e.agentId ?? '';
    let base = null, inferred = false;
    if (typeof e.approvedBy === 'string') base = e.approvedBy;
    else if (e.grant) base = `grant:${e.grant}`;
    else if (e.session) base = `session:${e.session}`;
    else if (e.mandate) base = `mandate:${e.mandate}`;
    else if (e.safeTx?.hash) return `safe owners (proposal ${String(e.safeTx.hash).slice(0, 12)}...)`;
    else {
      const p = pendingUse.get(agent);
      if (p && Date.parse(e.at) - Date.parse(p.at) <= INFER_MS) { base = `approval:${p.approval}`; pendingUse.delete(agent); }
      else base = 'policy';
      inferred = true;
    }
    const [kind, id] = base.includes(':') ? [base.slice(0, base.indexOf(':')), base.slice(base.indexOf(':') + 1)] : [base, ''];
    if (kind === 'approval' && pendingUse.get(agent)?.approval === id) pendingUse.delete(agent);
    return `${base}${kind === 'approval' ? team('approval', id) + owner(id) : ['grant', 'session', 'mandate'].includes(kind) ? team(kind, id) : ''}${inferred ? ' (inferred)' : ''}`;
  };
  const describe = (e) => {
    switch (e.kind) {
      case 'policy_denied': return { approved_by: 'denied', policy_rules: (Array.isArray(e.reasons) ? e.reasons : []).map((r) => clean(r, 160)).join(' | ') };
      case 'approval_requested': return { approved_by: `requested ${e.approval ?? ''}`.trim() };
      case 'approval_decided': return { approved_by: `${e.decision === 'approve' ? 'approved' : 'denied'} ${e.approval} by ${clean(e.by || 'owner', 40)}` };
      case 'approval_used': return { approved_by: `used ${e.approval}` };
      case 'approval_vote': return { approved_by: `${e.decision} ${e.subject}:${e.target} by ${clean(e.approver, 40)} (${e.via === 'telegram' ? 'telegram' : 'key'})` };
      case 'grant_created': return { approved_by: `grant ${e.grant}` };
      case 'session_started': case 'session_ended': return { approved_by: `session ${e.session}` };
      case 'mandate_created': case 'mandate_ended': return { approved_by: `mandate ${e.mandate}` };
      case 'safe_proposed': return { approved_by: `safe proposal ${String(e.safeTxHash ?? '').slice(0, 12)}...` };
      default: return {};
    }
  };
  const rows = [];
  for (const e of entries) {
    if (e.kind === 'approval_used' && typeof e.approval === 'string') pendingUse.set(e.agentId ?? '', { approval: e.approval, at: e.at });
    const spend = isSpend(e);
    const row = {
      time_utc: typeof e.at === 'string' ? new Date(Date.parse(e.at)).toISOString() : '',
      seq: e.seq,
      kind: kindOf(e),
      agent: clean(e.agentId ?? '', 32),
      chain: chainOf(e),
      action: actionOf(e),
      counterparty: clean(e.counterparty ?? '', 120),
      asset: clean(assetOf(e), 32),
      amount: typeof e.amount === 'string' ? e.amount : '',
      usd_value: spend ? e.valueUsd : typeof e.usd === 'number' ? e.usd : '',
      tx_hash: spend ? txHashOf(e) : '',
      approved_by: spend ? approvedBy(e) : '',
      policy_rules: Array.isArray(e.rules?.matched) ? e.rules.matched.map((r) => clean(r, 64)).join(' ') : '',
      entry_hash: String(e.hash ?? ''),
      ...(spend ? {} : describe(e)),
    };
    rows.push({ row, spend, at: Date.parse(e.at) });
  }
  return rows;
}

function totals(rows) {
  const by = (key) => {
    const m = new Map();
    for (const r of rows) {
      const k = key(r) || '(none)';
      const g = m.get(k) ?? { key: k, spends: 0, usd: 0 };
      g.spends++; g.usd += Number(r.usd_value) || 0;
      m.set(k, g);
    }
    return [...m.values()].map((g) => ({ ...g, usd: round2(g.usd) }));
  };
  const byDay = by((r) => r.time_utc.slice(0, 10)).sort((a, b) => a.key.localeCompare(b.key));
  const sorted = (xs) => xs.sort((a, b) => b.usd - a.usd || b.spends - a.spends || a.key.localeCompare(b.key));
  return { spends: rows.length, usd: round2(rows.reduce((a, r) => a + (Number(r.usd_value) || 0), 0)), by_day: byDay, by_counterparty: sorted(by((r) => r.counterparty)), by_agent: sorted(by((r) => r.agent)) };
}

/**
 * The export as data: header, rows (filtered), totals of the spends among them, footer. Refuses (throws) when the ledger
 * fails verification. `agent`: only that agent's entries; `spendsOnly`: spends only; `fromSeq`: entries from that seq on.
 */
export function buildExport({ since = null, until = null, agent = null, spendsOnly = false, fromSeq = null, now = Date.now(), snapshot = ledgerSnapshot() } = {}) {
  if (!snapshot.ok) {
    throw Object.assign(new Error(`LEDGER FAILS VERIFICATION at entry ${snapshot.firstBadSeq} (${snapshot.error}): refusing to export. Every export comes from a verified hash chain only. Restore the ledger from a backup (never edit it by hand), then run \`leeway-mcp ledger verify\``), { code: 'LEDGER_UNVERIFIED', firstBadSeq: snapshot.firstBadSeq });
  }
  const t = new Date(now).getTime();
  const from = parseWhen(since, { now: t }), to = parseWhen(until, { end: true, now: t }) ?? t;
  if (from != null && from > to) throw new Error('the range is empty: --since is after --until');
  const all = exportRows(snapshot.entries);
  const ag = agent == null || agent === '' ? null : String(agent);
  const picked = all.filter(({ row, spend, at }) => (from == null || at >= from) && at <= to && (ag == null || row.agent === ag) && (!spendsOnly || spend) && (fromSeq == null || row.seq >= fromSeq));
  const head = snapshot.count ? { seq: snapshot.count, hash: snapshot.head } : { seq: 0, hash: snapshot.head };
  const header = {
    format: EXPORT_FORMAT,
    generated_at: new Date(t).toISOString(),
    ledger: { verified: true, entries: snapshot.count, head_seq: head.seq, head_hash: head.hash, ...(snapshot.rewind?.rewound && { warning: `the ledger went backwards: ${snapshot.rewind.detail}` }) },
    range: { since: from == null ? null : new Date(from).toISOString(), until: new Date(to).toISOString(), timezone: 'UTC' },
    filter: { agent: ag, spends_only: Boolean(spendsOnly), ...(fromSeq != null && { from_seq: fromSeq }) },
    rows: picked.length,
    privacy: 'contains counterparties and amounts: share it like a bank statement',
  };
  const rows = picked.map((x) => x.row);
  const sums = totals(picked.filter((x) => x.spend).map((x) => x.row));
  const footer = {
    verify: `run \`leeway-mcp ledger verify\` (or the MCP tool verify_ledger) where the ledger lives: it must report ok with head ${head.hash} at entry ${head.seq}, or a later head whose chain still holds every entry hash listed here`,
    head_hash: head.hash,
  };
  return { header, columns: COLUMNS, rows, totals: sums, footer };
}

/* ---------------- CSV ---------------- */
// RFC 4180 quoting; a text cell that starts with = + - @ (or a tab / CR) gets a leading ' so a spreadsheet never runs it
// as a formula (CSV injection). Numbers stay numbers.
const NUMERIC = new Set(['seq', 'usd_value']);
function cell(v, col) {
  if (v === '' || v == null) return '';
  let s = String(v);
  if (!NUMERIC.has(col) && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function toCsv(x) {
  const h = x.header;
  const meta = [
    `# Leeway ledger export (${h.format})`,
    `# generated_at: ${h.generated_at}`,
    `# ledger: hash chain verified, ${h.ledger.entries} entries, head entry ${h.ledger.head_seq} hash ${h.ledger.head_hash}`,
    ...(h.ledger.warning ? [`# warning: ${h.ledger.warning}`] : []),
    `# range (UTC): ${h.range.since ?? 'start of the ledger'} .. ${h.range.until}`,
    `# filter: agent ${h.filter.agent ?? 'all'}, ${h.filter.spends_only ? 'spends only' : 'every entry kind'}${h.filter.from_seq != null ? `, from seq ${h.filter.from_seq}` : ''}`,
    `# rows: ${h.rows} (${x.totals.spends} spends, total $${x.totals.usd.toFixed(2)})`,
    `# privacy: ${h.privacy}`,
  ];
  const lines = [...meta.map((l) => l.replace(/[\r\n]/g, ' ')), COLUMNS.join(','), ...x.rows.map((r) => COLUMNS.map((c) => cell(r[c], c)).join(','))];
  lines.push(`# verify: ${x.footer.verify}`, `# end of export: head ${x.footer.head_hash}`);
  return lines.join('\r\n') + '\r\n';
}

export const toJson = (x) => JSON.stringify(x, null, 2) + '\n';

/* ---------------- PDF ---------------- */
const fit = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1)}~` : t.padEnd(n); };
const money = (n) => `$${Number(n || 0).toFixed(2)}`;
export function toPdf(x, { now = Date.now() } = {}) {
  const W = 842, H = 595, M = 36;
  const doc = createPdf({ title: 'Leeway ledger export', width: W, height: H, now: new Date(now) });
  const h = x.header;
  let y;
  const page = () => { doc.addPage(); y = H - M; };
  const need = (dy, again) => { if (y - dy < M + 20) { page(); again?.(); } };
  const write = (s, opts = {}) => { const size = opts.size ?? 9; need(size + 4); doc.text(opts.x ?? M, y - size, s, opts); y -= size + (opts.gap ?? 4); };

  // cover: what this is, which ledger, which range, then the totals
  page();
  write('Leeway ledger export', { font: 'bold', size: 20, gap: 8 });
  write(`Generated ${h.generated_at} (UTC) | format ${h.format}`, { gray: 0.35 });
  write(`Ledger: hash chain verified | ${h.ledger.entries} entries | head entry ${h.ledger.head_seq}`, {});
  write(`Head hash: ${h.ledger.head_hash}`, { font: 'mono', size: 8 });
  if (h.ledger.warning) write(`Warning: ${h.ledger.warning}`, { font: 'bold' });
  write(`Range (UTC): ${h.range.since ?? 'start of the ledger'} to ${h.range.until}`);
  write(`Filter: agent ${h.filter.agent ?? 'all'} | ${h.filter.spends_only ? 'spends only' : 'every entry kind'} | ${h.rows} rows`);
  write(`Spends: ${x.totals.spends} | total ${money(x.totals.usd)}`, { font: 'bold', size: 11, gap: 6 });
  write(`Privacy: this export ${h.privacy}.`, { gray: 0.35, gap: 10 });

  const table = (title, rows, keyLabel) => {
    need(40);
    write(title, { font: 'bold', size: 12, gap: 6 });
    const head = () => { doc.text(M, y - 8, `${fit(keyLabel, 66)} ${'spends'.padStart(8)} ${'USD'.padStart(14)}`, { font: 'monobold', size: 8 }); y -= 12; doc.line(M, y + 2, M + 470, y + 2); };
    head();
    if (!rows.length) { write('(none)', { font: 'mono', size: 8 }); }
    for (const r of rows) { need(11, () => { write(`${title} (continued)`, { font: 'bold', size: 10 }); head(); }); doc.text(M, y - 8, `${fit(r.key, 66)} ${String(r.spends).padStart(8)} ${money(r.usd).padStart(14)}`, { font: 'mono', size: 8 }); y -= 11; }
    y -= 10;
  };
  table('Totals per day (UTC)', x.totals.by_day, 'day');
  table('Totals per counterparty', x.totals.by_counterparty, 'counterparty');
  table('Totals per agent', x.totals.by_agent, 'agent');

  // the entry table: two lines per entry (the long hashes on the second)
  const S = 6.4;
  const C1 = [['time_utc', 20], ['seq', 7], ['kind', 18], ['agent', 12], ['chain', 13], ['action', 13], ['asset', 10], ['amount', 18], ['usd_value', 12], ['approved_by', 34], ['policy_rules', 30]];
  const cellOf = (r, k) => (k === 'usd_value' && r[k] !== '' ? Number(r[k]).toFixed(2) : k === 'time_utc' ? String(r[k]).slice(0, 19).replace('T', ' ') : r[k]);
  const line1 = (r) => C1.map(([k, n]) => fit(cellOf(r, k), n)).join(' ');
  const line2 = (r) => `  cp ${fit(r.counterparty, 42)}  tx ${fit(r.tx_hash, 66)}  hash ${r.entry_hash}`;
  const tableHead = () => {
    doc.text(M, y - 9, 'Entries', { font: 'bold', size: 11 }); y -= 16;
    doc.text(M, y - S, C1.map(([k, n]) => fit(LABELS[k], n)).join(' '), { font: 'monobold', size: S }); y -= S + 2;
    doc.text(M, y - S, `  ${fit('counterparty', 45)}  ${fit('tx hash', 69)}  entry hash`, { font: 'monobold', size: S }); y -= S + 3;
    doc.line(M, y + 1, W - M, y + 1);
    y -= 3;
  };
  page(); tableHead();
  if (!x.rows.length) write('(no entries in this range)', { font: 'mono', size: 8 });
  for (const r of x.rows) {
    if (y - (2 * S + 6) < M + 20) { page(); tableHead(); }
    doc.text(M, y - S, line1(r), { font: 'mono', size: S }); y -= S + 1.5;
    doc.text(M, y - S, line2(r), { font: 'mono', size: S, gray: 0.4 }); y -= S + 4;
  }
  // last: how to re-verify
  need(40);
  y -= 6;
  doc.line(M, y, W - M, y); y -= 4;
  const verify = `Re-verify: ${x.footer.verify}.`;
  for (const part of wrap(verify, W - 2 * M, 8)) write(part, { size: 8 });
  return doc.toBuffer({ footer: (i, n) => `Leeway ledger export | page ${i} of ${n} | ledger head ${h.ledger.head_hash} (entry ${h.ledger.head_seq}) | re-verify with \`leeway-mcp ledger verify\`` });
}
function wrap(s, width, size) {
  const out = [];
  let cur = '';
  for (const w of String(s).split(' ')) {
    const next = cur ? `${cur} ${w}` : w;
    if (textWidth(next, 'regular', size) > width && cur) { out.push(cur); cur = w; } else cur = next;
  }
  if (cur) out.push(cur);
  return out;
}

/** CSV, JSON or PDF (a Buffer) for the options of buildExport. */
export function exportLedger({ format = 'csv', ...opts } = {}) {
  const x = buildExport(opts);
  if (format === 'csv') return { format, data: toCsv(x), export: x };
  if (format === 'json') return { format, data: toJson(x), export: x };
  if (format === 'pdf') return { format, data: toPdf(x, { now: opts.now }), export: x };
  throw new Error(`unknown format "${format}": expected csv, json or pdf`);
}

/**
 * The MCP tool: CSV or JSON for a range, at most `maxBytes` (and maxRows) of rows. When rows are left out, `truncated`
 * is true and `next_from_seq` is the seq to pass as from_seq for the next page; the header and totals then describe the
 * rows returned.
 */
export function ledgerExportTool({ format = 'csv', since, until, fromSeq, agent = null, spendsOnly = false, maxBytes = 200_000, maxRows = 500, now = Date.now(), snapshot } = {}) {
  let x;
  try { x = buildExport({ since, until, agent, spendsOnly, fromSeq, now, ...(snapshot && { snapshot }) }); } catch (e) {
    if (e.code === 'LEDGER_UNVERIFIED') return { ok: false, error: e.message, firstBadSeq: e.firstBadSeq };
    throw e;
  }
  const total = x.rows.length;
  const render = (n) => {
    const rows = x.rows.slice(0, n);
    const part = { ...x, header: { ...x.header, rows: rows.length }, rows, totals: totals(rows.filter((r) => ['spend', 'mandate_used'].includes(r.kind))) };
    return { part, text: format === 'json' ? toJson(part) : toCsv(part) };
  };
  let n = Math.min(total, maxRows), out = render(n);
  while (n > 0 && Buffer.byteLength(out.text) > maxBytes) { n = Math.max(0, Math.floor(n * Math.min(0.9, maxBytes / Buffer.byteLength(out.text)))); out = render(n); }
  const truncated = n < total;
  return {
    ok: true, format, rows: n, rows_in_range: total, truncated,
    ...(truncated && { next_from_seq: x.rows[n].seq, note: `only the first ${n} of ${total} rows fit (limit ${maxRows} rows / ${maxBytes} bytes): call again with from_seq ${x.rows[n].seq} and the same range for the next page` }),
    head: { seq: x.header.ledger.head_seq, hash: x.header.ledger.head_hash },
    privacy: x.header.privacy,
    [format]: format === 'json' ? out.part : out.text,
  };
}
