// Insights, the part without DOM (tested in Node: test/*.mjs). It turns what this phone holds into the figures a team
// lead asks for: what the agents spent, where, and what Leeway held or refused. Three inputs, one output shape
// (`Insights`, below), so the screen renders one thing whatever the source:
//
//   ledger.jsonl            the hash chain is checked here (the rules of server/src/policy.js verifyLedger: canonical
//                           JSON, SHA-256 over every field but `hash`, prev = the previous hash, the line exactly as
//                           JSON.stringify wrote it, no negative or non-finite valueUsd), then the entries are counted
//   ledger export (v2)      `leeway-mcp ledger export --format json|ndjson|csv` (server/src/ledgerexport.js): its rows
//                           are counted, its header says whether the ledger verified where it was made; the rows'
//                           sum is checked against the export's own totals
//   console state           the `insights` section a paired Leeway sends (STATE-PROPOSAL.md), already aggregated
//                           on the owner's machine and signed with it
//
// Nothing here fetches, stores or sends anything. Money is summed as exact decimals (the same rules as
// ledgerexport.js decimalString / sumDecimal / centsHalfUp), never by adding floats.

export const MAX_BYTES = 32 * 1024 * 1024;
export const GENESIS = '0'.repeat(64);
export const LINE_MAX = 1 << 20; // policy.js MAX_LINE: a longer line is never parsed
export const TOP = 6; // rows per breakdown before "Other"
export const BIGGEST = 5;
export const REASONS = 6;
export const SESSIONS = 8;
export const DAY = 86_400_000;
export const REFUSED_KINDS = Object.freeze(['policy_denied', 'x402_mcp_refused', 'x402_unsupported', 'outbound_refused']);
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const str = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').slice(0, max);

/* ---------------- decimals (ledgerexport.js, same rules) ---------------- */
export function decimalString(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '';
  const s = String(n);
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int, frac = '', exp] = m;
  const digits = int + frac, point = int.length + Number(exp);
  let out = point <= 0 ? `0.${'0'.repeat(-point)}${digits}` : point >= digits.length ? digits + '0'.repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`;
  if (out.includes('.')) out = out.replace(/0+$/, '').replace(/\.$/, '');
  return sign + out;
}
export function sumDecimal(values) {
  const parts = [];
  let scale = 0;
  for (const v of values) {
    const s = typeof v === 'number' ? decimalString(v) : String(v ?? '');
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
    if (!m) continue;
    parts.push(m);
    scale = Math.max(scale, (m[3] ?? '').length);
  }
  let total = 0n;
  for (const [, sign, int, frac = ''] of parts) { const x = BigInt(int + frac.padEnd(scale, '0')); total += sign ? -x : x; }
  const neg = total < 0n;
  const d = (neg ? -total : total).toString().padStart(scale + 1, '0');
  let out = scale ? `${d.slice(0, d.length - scale)}.${d.slice(d.length - scale)}` : d;
  if (out.includes('.')) out = out.replace(/0+$/, '').replace(/\.$/, '');
  return (neg && out !== '0' ? '-' : '') + out;
}
export function centsHalfUp(v) {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(typeof v === 'number' ? decimalString(v) : String(v ?? ''));
  if (!m) return '0.00';
  const [, sign, int, frac = ''] = m;
  let cents = BigInt(int + frac.padEnd(2, '0').slice(0, 2));
  if (frac.length > 2 && frac[2] >= '5') cents += 1n;
  const d = cents.toString().padStart(3, '0');
  return `${sign && cents !== 0n ? '-' : ''}${d.slice(0, -2)}.${d.slice(-2)}`;
}
/** A decimal string from a number or a decimal string, '' for anything else (never NaN, never exponent form). */
export const dec = (v) => (typeof v === 'number' ? decimalString(v) : /^-?\d+(?:\.\d+)?$/.test(String(v ?? '').trim()) ? String(v).trim() : '');

/* ---------------- hashing and the chain ---------------- */
export const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hexOf = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
/** SHA-256 hex of a string with WebCrypto (the browser's, or node's globalThis.crypto in tests). */
export async function sha256Hex(text, subtle = globalThis.crypto?.subtle) {
  if (!subtle) throw new Error('this browser has no WebCrypto');
  return hexOf(await subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/**
 * Checks a ledger.jsonl text. -> { ok, entries (parsed, up to the first problem when not ok: all that verified),
 * count, head: {seq, hash}, firstBadSeq, error }. Blank lines are skipped and a trailing CR is tolerated, like
 * policy.js; a byte-order mark is a problem (the first line is no longer what was hashed).
 */
export async function verifyLedgerText(text, { sha = sha256Hex } = {}) {
  // the order of policy.js lineProblem, so the first bad entry is the one `leeway-mcp ledger verify` names
  const lines = String(text ?? '').split('\n').filter((l) => l.trim());
  const entries = [];
  let prev = GENESIS;
  const bad = (i, error) => ({ ok: false, entries, count: lines.length, verified: entries.length, head: { seq: entries.length, hash: prev }, firstBadSeq: i + 1, error });
  const badAmount = (e) => (typeof e.valueUsd === 'number' && !(Number.isFinite(e.valueUsd) && e.valueUsd >= 0)) || (typeof e.usd === 'number' && !Number.isFinite(e.usd));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > LINE_MAX) return bad(i, 'a line longer than Leeway writes');
    let e = null;
    try { e = JSON.parse(line); } catch { /* below */ }
    if (!e || typeof e !== 'object') return bad(i, 'line is not valid JSON');
    if (e.seq !== i + 1) return bad(i, `expected seq ${i + 1}`);
    if (e.prev !== prev) return bad(i, 'prev does not match the hash of the previous entry');
    const { hash, ...rest } = e;
    if (typeof hash !== 'string' || hash !== await sha(canonical(rest))) return bad(i, 'hash does not match the entry');
    if (badAmount(e)) return bad(i, 'an amount is negative or not a finite number (Leeway never writes one)');
    if (JSON.stringify(e) !== line.trim()) return bad(i, 'line is not the canonical JSON of the entry (duplicate keys or reformatted)');
    entries.push(e);
    prev = hash;
  }
  return { ok: true, entries, count: lines.length, verified: entries.length, head: { seq: entries.length, hash: prev }, firstBadSeq: null, error: null };
}

/* ---------------- what a file is ---------------- */
const tryJson = (s) => { try { return JSON.parse(s); } catch { return undefined; } };
/** 'ledger' | 'export-json' | 'export-ndjson' | 'export-csv' | 'head' | 'manifest' | 'unknown', from the content. */
export function detect(text) {
  const t = String(text ?? '').replace(/^\ufeff/, '').trim();
  if (!t) return 'unknown';
  if (t.startsWith('%PDF-')) return 'export-pdf';
  if (t.startsWith('# Leeway ledger export')) return 'export-csv';
  const whole = tryJson(t);
  if (isObj(whole)) {
    if (whole.payload?.type === 'leeway.ledger.export-manifest') return 'manifest';
    if (isObj(whole.header) && Array.isArray(whole.rows)) return 'export-json';
    if (Number.isSafeInteger(whole.seq) && 'prev' in whole && 'hash' in whole) return 'ledger';
    if (Number.isSafeInteger(whole.seq) && typeof whole.hash === 'string') return 'head';
  }
  const first = tryJson(t.split(/\r?\n/, 1)[0]);
  if (isObj(first) && first.type === 'header' && Array.isArray(first.columns)) return 'export-ndjson';
  if (t.split(/\r?\n/).slice(0, 50).some((l) => { const o = tryJson(l); return isObj(o) && 'seq' in o && 'prev' in o && 'hash' in o; })) return 'ledger';
  return 'unknown';
}

/* ---------------- ledger export v1 to v3 (v3: leeway-mcp 1.10, adds http_method and body_sha256) ---------------- */
export const EXPORT_FORMATS = Object.freeze(['leeway-ledger-export/v1', 'leeway-ledger-export/v2', 'leeway-ledger-export/v3']);
export const csvFields = (l) => { const out = []; let cur = '', q = false; for (let i = 0; i < l.length; i++) { const c = l[i]; if (q) { if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; };
/** CSV records (RFC 4180: a quoted cell may hold a line break). */
function csvRecords(text) {
  const recs = []; let cur = '', q = false;
  for (const line of String(text).split(/\r?\n/)) {
    cur = cur ? `${cur}\n${line}` : line;
    for (const c of line) if (c === '"') q = !q;
    if (!q) { recs.push(cur); cur = ''; }
  }
  if (cur) recs.push(cur);
  return recs;
}
const unguard = (s) => (/^'[\s\u00a0\u3000\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20\t\r]/.test(s) ? s.slice(1) : s);
/**
 * A ledger export as { format, header, rows, totals } (totals: the export's own, when it has them). Throws with a
 * plain message when the text is not a v1, v2 or v3 export.
 */
export function parseExport(text, kind = detect(text)) {
  const t = String(text ?? '').replace(/^\ufeff/, '');
  if (kind === 'export-json') {
    const x = JSON.parse(t);
    if (!EXPORT_FORMATS.includes(x?.header?.format)) throw new Error('not a Leeway ledger export (format)');
    return { format: x.header.format, header: x.header, rows: x.rows.filter(isObj), totals: isObj(x.totals) ? x.totals : null };
  }
  if (kind === 'export-ndjson') {
    let header = null, totals = null; const rows = [];
    for (const l of t.split(/\r?\n/)) {
      if (!l.trim()) continue;
      const o = tryJson(l);
      if (!isObj(o)) throw new Error('an NDJSON line is not JSON');
      if (o.type === 'header') header = o; else if (o.type === 'row') rows.push(o); else if (o.type === 'totals') totals = o;
    }
    if (!header || !EXPORT_FORMATS.includes(header.format)) throw new Error('not a Leeway ledger export (format)');
    return { format: header.format, header, rows, totals };
  }
  if (kind === 'export-csv') {
    const recs = csvRecords(t);
    const meta = recs.filter((r) => r.startsWith('#'));
    const body = recs.filter((r) => r && !r.startsWith('#'));
    const fmt = /\((leeway-ledger-export\/v\d)\)/.exec(meta[0] ?? '')?.[1];
    if (!EXPORT_FORMATS.includes(fmt)) throw new Error('not a Leeway ledger export (format)');
    const cols = csvFields(body[0] ?? '');
    if (!cols.includes('time_utc') || !cols.includes('usd_value')) throw new Error('the CSV has no column header');
    const rows = body.slice(1).map((r) => { const f = csvFields(r); const o = {}; cols.forEach((c, i) => { const v = unguard(f[i] ?? ''); o[c] = c === 'seq' && /^\d+$/.test(v) ? Number(v) : v; }); return o; });
    const verified = meta.some((m) => m.startsWith('# ledger: hash chain verified'));
    const broken = meta.some((m) => m.includes('HASH CHAIN BROKEN'));
    const head = /head entry (\d+) hash ([0-9a-f]{64})/.exec(meta.find((m) => m.startsWith('# ledger:')) ?? '');
    const gen = /^# generated_at: (\S+)/.exec(meta.find((m) => m.startsWith('# generated_at')) ?? '')?.[1] ?? null;
    const usdTotal = /total USD (-?\d+(?:\.\d+)?)/.exec(meta.find((m) => m.startsWith('# rows:')) ?? '')?.[1] ?? null;
    const spends = /\((\d+) spends/.exec(meta.find((m) => m.startsWith('# rows:')) ?? '')?.[1];
    const warning = meta.find((m) => m.startsWith('# warning:'));
    return {
      format: fmt,
      header: { format: fmt, generated_at: gen, ledger: { verified: verified && !broken, head_seq: head ? Number(head[1]) : null, head_hash: head?.[2] ?? null, ...(warning && { warning: warning.slice(11) }) }, rows: rows.length },
      rows,
      totals: usdTotal != null ? { spends: Number(spends), usd_exact: usdTotal } : null,
    };
  }
  throw new Error('not a ledger export');
}

/* ---------------- events: one normalized stream from entries or rows ---------------- */
const chainOfEntry = (e) => (typeof e.chain === 'string' ? e.chain : typeof e.action?.chain === 'string' ? e.action.chain : / on ([a-z0-9-]+)/.exec(String(e.memo ?? ''))?.[1] ?? '');
const assetOfEntry = (e) => (typeof e.asset === 'string' ? e.asset : (Array.isArray(e.action?.assets) ? e.action.assets : []).find((a) => typeof a === 'string' && !a.startsWith('0x') && a !== 'native') ?? '');
const cpOfEntry = (e) => (typeof e.counterpartyExact === 'string' && e.counterpartyExact.toLowerCase() === e.counterparty ? e.counterpartyExact : e.counterparty ?? '');
export const isSpendEntry = (e) => typeof e.valueUsd === 'number' && (!e.kind || e.kind === 'mandate_used');
const reasonsOf = (v) => (Array.isArray(v) ? v : []).filter((r) => typeof r === 'string' && r.trim()).map((r) => str(r, 160));
const tms = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };

/** Ledger entries -> events (only the kinds Insights counts). */
export function eventsFromEntries(entries) {
  const out = [];
  for (const e of entries) {
    if (!isObj(e)) continue;
    const t = tms(e.at);
    if (t == null) continue;
    const base = { t, seq: Number.isSafeInteger(e.seq) ? e.seq : null, agent: str(e.agentId ?? '', 32) };
    if (isSpendEntry(e)) out.push({ ...base, type: 'paid', usd: decimalString(e.valueUsd), counterparty: str(cpOfEntry(e), 120), chain: str(chainOfEntry(e), 32), asset: str(assetOfEntry(e), 32), amount: typeof e.amount === 'string' ? str(e.amount, 40) : '', session: typeof e.session === 'string' ? str(e.session, 40) : '', approval: typeof e.approval === 'string' ? str(e.approval, 40) : '' });
    else if (e.kind === 'approval_requested') out.push({ ...base, type: 'held', usd: e.unpriced ? '' : dec(e.usd), unpriced: Boolean(e.unpriced), counterparty: str(e.counterparty ?? '', 120), approval: str(e.approval ?? '', 40), reasons: reasonsOf(e.reasons), expires: tms(e.expiresAt) });
    else if (e.kind === 'approval_decided') out.push({ ...base, type: 'decided', approval: str(e.approval ?? '', 40), decision: e.decision === 'approve' ? 'approve' : 'deny', by: channelOf(e.by) });
    else if (REFUSED_KINDS.includes(e.kind)) out.push({ ...base, type: 'refused', kind: e.kind, usd: dec(e.usd), counterparty: str(e.counterparty ?? '', 120), chain: str(chainOfEntry(e), 32), reasons: reasonsOf(e.reasons).length ? reasonsOf(e.reasons) : [refusalLabel(e.kind)] });
    else if (e.kind === 'session_started') out.push({ ...base, type: 'session', session: str(e.session ?? '', 40), budget: dec(e.maxUsdTotal), merchants: (Array.isArray(e.merchants) ? e.merchants : []).slice(0, 8).map((m) => str(m, 80)), expires: tms(e.expiresAt), maxPayments: Number.isSafeInteger(e.maxPayments) ? e.maxPayments : null });
    else if (e.kind === 'session_ended') out.push({ ...base, type: 'session_end', session: str(e.session ?? '', 40) });
    else if (e.kind === 'spend_stop') out.push({ ...base, type: 'stop' });
  }
  return out;
}
const refusalLabel = (kind) => ({ x402_mcp_refused: 'paid MCP server answer refused', x402_unsupported: 'x402 option not supported', outbound_refused: 'outbound guard refused the host' }[kind] ?? 'refused by policy');
/** How an owner decision was given, from its `by` (verified-core.js channelOf, plus the Owner Console). */
export function channelOf(by) {
  const s = String(by ?? '');
  if (!s) return 'unrecorded';
  if (s === 'cli') return 'terminal';
  if (s.startsWith('cli:')) return 'approver key';
  if (s.startsWith('telegram')) return 'Telegram';
  if (s.startsWith('console')) return 'Owner Console';
  if (s === 'decision-link') return 'decision link';
  if (s === 'admin-http') return 'admin HTTP';
  return 'other';
}

/** Export rows (v1/v2 columns) -> events. Fewer facts than the ledger: no session budgets, no expiry times. */
export function eventsFromRows(rows) {
  const out = [];
  for (const r of rows) {
    if (!isObj(r)) continue;
    const t = tms(r.time_utc);
    if (t == null) continue;
    const kind = String(r.kind ?? '');
    const base = { t, seq: Number.isSafeInteger(r.seq) ? r.seq : null, agent: str(r.agent ?? '', 32) };
    const ab = String(r.approved_by ?? '');
    const rules = String(r.policy_rules ?? '').split(' | ').map((x) => str(x, 160)).filter((x) => x.trim());
    if ((kind === 'spend' || kind === 'mandate_used') && (r.decision === 'allowed' || r.decision == null || r.decision === '')) out.push({ ...base, type: 'paid', usd: dec(r.usd_value), counterparty: str(r.counterparty ?? '', 120), chain: str(r.chain ?? '', 32), asset: str(r.asset ?? '', 32), amount: str(r.amount ?? '', 40), session: /^session:(\S+)/.exec(ab)?.[1] ?? '', approval: /^approval:(\S+)/.exec(ab)?.[1] ?? '' });
    else if (kind === 'approval_requested') out.push({ ...base, type: 'held', usd: dec(r.usd_value), unpriced: false, counterparty: str(r.counterparty ?? '', 120), approval: /^requested (\S+)/.exec(ab)?.[1] ?? '', reasons: rules, expires: null });
    else if (kind === 'approval_decided') { const m = /^(approved|denied) (\S+) by (.*)$/.exec(ab); out.push({ ...base, type: 'decided', approval: m?.[2] ?? '', decision: (r.decision === 'approved' || m?.[1] === 'approved') ? 'approve' : 'deny', by: channelOf(m?.[3] ?? '') }); }
    else if (REFUSED_KINDS.includes(kind)) out.push({ ...base, type: 'refused', kind, usd: dec(r.usd_value), counterparty: str(r.counterparty ?? '', 120), chain: str(r.chain ?? '', 32), reasons: rules.length ? rules : [refusalLabel(kind)] });
    else if (kind === 'session_started') out.push({ ...base, type: 'session', session: /^session (\S+)/.exec(ab)?.[1] ?? '', budget: '', merchants: [], expires: null, maxPayments: null });
    else if (kind === 'session_ended') out.push({ ...base, type: 'session_end', session: /^session (\S+)/.exec(ab)?.[1] ?? '' });
    else if (kind === 'spend_stop') out.push({ ...base, type: 'stop' });
  }
  return out;
}

/* ---------------- aggregation ---------------- */
export const isAddress = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s)) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(s));
/** A reason with its figures and addresses replaced, so "$12.00 is above the per-payment limit of $10.00" groups. */
export const reasonKey = (s) => String(s).toLowerCase().replace(/0x[0-9a-f]{6,}/g, '0x…').replace(/[$€]?\d[\d,]*(?:\.\d+)?%?/g, '#').replace(/\s+/g, ' ').trim();
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
const money = (exact) => ({ usd_exact: exact, usd: Number(centsHalfUp(exact)) });
function topBy(items, key, n = TOP) {
  const m = new Map();
  for (const it of items) {
    const k = key(it) || '(none)';
    const g = m.get(k) ?? { key: k, count: 0, values: [] };
    g.count++; g.values.push(it.usd);
    m.set(k, g);
  }
  const all = [...m.values()].map(({ values, ...g }) => ({ ...g, ...money(sumDecimal(values)), address: isAddress(g.key) }))
    .sort((a, b) => b.usd - a.usd || b.count - a.count || a.key.localeCompare(b.key));
  if (all.length <= n) return all;
  const rest = all.slice(n - 1);
  return [...all.slice(0, n - 1), { key: 'Other', other: rest.length, count: rest.reduce((s, x) => s + x.count, 0), ...money(sumDecimal(rest.map((x) => x.usd_exact))), address: false }];
}

/**
 * The Insights of `events` between `from` and `to` (ms, inclusive; from null = everything). Days are UTC days, as
 * Leeway counts its daily limit (policy.js dayOf).
 */
export function aggregate(events, { from = null, to = Date.now(), now = to, cap = null, source = 'ledger', integrity = null } = {}) {
  const inR = (e) => (from == null || e.t >= from) && e.t <= to;
  const ev = events.filter(inR);
  const paid = ev.filter((e) => e.type === 'paid');
  const held = ev.filter((e) => e.type === 'held');
  const refused = ev.filter((e) => e.type === 'refused');
  // decisions are matched to requests over the whole stream (a request on the last day of the range decided after it)
  const decisions = new Map();
  for (const e of events) if (e.type === 'decided' && e.approval && !decisions.has(e.approval)) decisions.set(e.approval, e);
  const times = [];
  const channels = new Map();
  let approved = 0, denied = 0, open = 0, expired = 0;
  for (const h of held) {
    const d = decisions.get(h.approval);
    if (!d) { if (h.expires != null && h.expires < now) expired++; else open++; continue; }
    if (d.decision === 'approve') approved++; else denied++;
    if (d.t >= h.t) times.push(d.t - h.t);
    channels.set(d.by, (channels.get(d.by) ?? 0) + 1);
  }
  // days: every UTC day of the range (from its first day with data when it is open), empty ones too: a gap reads as a gap
  const dayMap = new Map();
  const touch = (t) => { const k = dayOf(t); if (!dayMap.has(k)) dayMap.set(k, { day: k, paid: 0, held: 0, refused: 0, values: [] }); return dayMap.get(k); };
  for (const e of paid) { const d = touch(e.t); d.paid++; d.values.push(e.usd); }
  for (const e of held) touch(e.t).held++;
  for (const e of refused) touch(e.t).refused++;
  const keys = [...dayMap.keys()].sort();
  const days = [];
  if (keys.length) {
    const first = Date.parse(`${from != null ? dayOf(from) : keys[0]}T00:00:00Z`);
    const lastKey = keys[keys.length - 1];
    const last = Date.parse(`${lastKey > dayOf(to) ? lastKey : dayOf(Math.min(to, now))}T00:00:00Z`);
    for (let t = first, i = 0; t <= last && i < 400; t += DAY, i++) {
      const k = dayOf(t), d = dayMap.get(k);
      days.push(d ? { day: k, paid: d.paid, held: d.held, refused: d.refused, ...money(sumDecimal(d.values)) } : { day: k, paid: 0, held: 0, refused: 0, usd_exact: '0', usd: 0 });
    }
  }
  // reasons: what made Leeway hold or refuse, grouped by their wording without the figures
  const rmap = new Map();
  for (const [list, as] of [[held, 'held'], [refused, 'refused']]) {
    for (const e of list) for (const r of new Set(e.reasons ?? [])) {
      const k = `${as}:${reasonKey(r)}`;
      const g = rmap.get(k) ?? { text: r, as, count: 0 };
      g.count++; g.text = r; // the latest wording, as the owner saw it last
      rmap.set(k, g);
    }
  }
  const reasons = [...rmap.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text)).slice(0, REASONS);
  // sessions started in the range: their budget and what was paid under them (over the whole stream)
  const used = new Map();
  for (const e of events) if (e.type === 'paid' && e.session) { const u = used.get(e.session) ?? { values: [], count: 0 }; u.values.push(e.usd); u.count++; used.set(e.session, u); }
  const ended = new Set(events.filter((e) => e.type === 'session_end').map((e) => e.session));
  const sessions = ev.filter((e) => e.type === 'session' && e.session).slice(-SESSIONS).reverse().map((s) => {
    const u = used.get(s.session);
    return { id: s.session, merchants: s.merchants, started: s.t, budget_exact: s.budget || null, budget: s.budget ? Number(centsHalfUp(s.budget)) : null, ...money(sumDecimal(u?.values ?? [])), payments: u?.count ?? 0, max_payments: s.maxPayments, status: ended.has(s.session) ? 'ended' : s.expires != null && s.expires < now ? 'expired' : s.expires != null ? 'open' : 'unknown' };
  });
  const biggest = [...paid].sort((a, b) => Number(centsHalfUp(b.usd)) - Number(centsHalfUp(a.usd)) || b.t - a.t).slice(0, BIGGEST)
    .map((e) => ({ t: e.t, counterparty: e.counterparty, address: isAddress(e.counterparty), chain: e.chain, asset: e.asset, amount: e.amount, agent: e.agent, ...money(e.usd || '0') }));
  const heldPriced = held.filter((e) => e.usd !== '');
  return {
    v: 1, source, generated_at: now,
    range: { from, to, tz: 'UTC' },
    integrity,
    totals: {
      paid: { count: paid.length, ...money(sumDecimal(paid.map((e) => e.usd))) },
      held: { count: held.length, ...money(sumDecimal(heldPriced.map((e) => e.usd))), unpriced: held.length - heldPriced.length, approved, denied, expired, open },
      refused: { count: refused.length, ...money(sumDecimal(refused.map((e) => e.usd))) },
      stops: ev.filter((e) => e.type === 'stop').length,
    },
    days,
    cap: cap && Number(cap.usd) > 0 ? { usd: Number(cap.usd), source: str(cap.source, 60) } : null,
    by: { merchant: topBy(paid, (e) => e.counterparty), chain: topBy(paid, (e) => e.chain), asset: topBy(paid, (e) => e.asset), agent: topBy(paid, (e) => e.agent || 'default') },
    reasons,
    approvals: { decided: approved + denied, approved, denied, expired, open, median_ms: median(times), by: [...channels].map(([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count) },
    sessions,
    biggest,
  };
}

/** The range of a preset ('7d' | '30d' | 'all') ending `now`. Days are whole UTC days. */
export function rangeOf(preset, now = Date.now()) {
  const start = Date.parse(`${dayOf(now)}T00:00:00Z`);
  if (preset === '7d') return { from: start - 6 * DAY, to: now };
  if (preset === '30d') return { from: start - 29 * DAY, to: now };
  return { from: null, to: now };
}

/* ---------------- the console state's insights section ---------------- */
const fin = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const int = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
const exact = (v, n) => dec(v) || (n != null ? decimalString(n) : '0');
const listOf = (v, max) => (Array.isArray(v) ? v.slice(0, max).filter(isObj) : []);
/**
 * The `insights` section of a verified console state (STATE-PROPOSAL.md) as Insights. Every field is checked and
 * capped again here: the section is signed by the owner's Leeway, but its text was written by agents and merchants.
 * -> Insights, or null when the state carries none (Leeway too old, or the owner did not turn it on).
 */
export function fromState(state) {
  const s = state?.insights;
  if (!isObj(s) || s.v !== 1) return null;
  const m = (o) => ({ usd_exact: exact(o?.usd_exact, fin(o?.usd)), usd: Number(centsHalfUp(exact(o?.usd_exact, fin(o?.usd)))) });
  const row = (x) => ({ key: str(x.key, 120) || '(none)', count: int(x.count), ...m(x), address: isAddress(x.key), ...(x.other && { other: int(x.other) }) });
  const T = isObj(s.totals) ? s.totals : {};
  const today = isObj(state.today) ? state.today : null;
  const gen = fin(state.generated_at) ?? Date.now();
  const days = listOf(s.days, 62).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d.day))).map((d) => ({ day: d.day, paid: int(d.paid), held: int(d.held), refused: int(d.refused), ...m(d) }));
  return {
    v: 1, source: 'console', generated_at: gen,
    range: { from: days.length ? Date.parse(`${days[0].day}T00:00:00Z`) : null, to: gen, tz: 'UTC' },
    integrity: { verified: Boolean(state.ledger?.ok), method: 'signed state', entries: Number.isSafeInteger(state.ledger?.entries) ? state.ledger.entries : null, detail: state.ledger?.ok ? 'your Leeway verified its ledger and signed this state' : str(state.ledger?.error || 'your Leeway reports its ledger does not verify', 160) },
    totals: {
      paid: { count: int(T.paid?.count), ...m(T.paid) },
      held: { count: int(T.held?.count), ...m(T.held), unpriced: int(T.held?.unpriced), approved: int(T.held?.approved), denied: int(T.held?.denied), expired: int(T.held?.expired), open: int(T.held?.open) },
      refused: { count: int(T.refused?.count), ...m(T.refused) },
      stops: int(T.stops),
    },
    days,
    cap: fin(today?.daily_limit_usd) ? { usd: today.daily_limit_usd, source: 'daily limit now (from your Leeway)' } : null,
    by: Object.fromEntries(['merchant', 'chain', 'asset', 'agent'].map((k) => [k, listOf(s.by?.[k], TOP).map(row)])),
    reasons: listOf(s.reasons, REASONS).map((r) => ({ text: str(r.text, 160), as: r.as === 'refused' ? 'refused' : 'held', count: int(r.count) })),
    approvals: { decided: int(s.approvals?.decided), approved: int(s.approvals?.approved), denied: int(s.approvals?.denied), expired: int(s.approvals?.expired), open: int(s.approvals?.open), median_ms: fin(s.approvals?.median_ms), by: listOf(s.approvals?.by, 8).map((x) => ({ key: str(x.key, 40), count: int(x.count) })) },
    sessions: listOf(s.sessions, SESSIONS).map((x) => ({ id: str(x.id, 40), merchants: (Array.isArray(x.merchants) ? x.merchants : []).slice(0, 8).map((y) => str(y, 80)), started: fin(x.started), budget_exact: dec(x.budget_exact) || (fin(x.budget) != null ? decimalString(x.budget) : null), budget: fin(x.budget), ...m(x), payments: int(x.payments), max_payments: Number.isSafeInteger(x.max_payments) ? x.max_payments : null, status: ['open', 'ended', 'expired'].includes(x.status) ? x.status : 'unknown' })),
    biggest: listOf(s.biggest, BIGGEST).map((x) => ({ t: fin(x.t), counterparty: str(x.counterparty, 120), address: isAddress(x.counterparty), chain: str(x.chain, 32), asset: str(x.asset, 32), amount: str(x.amount, 40), agent: str(x.agent, 32), ...m(x) })),
  };
}

/* ---------------- sources: text in, Insights out ---------------- */
/**
 * Reads a file the owner opened or pasted. -> { kind, events, integrity, note } (events for aggregate()), or throws
 * an Error with a message to show.
 */
export async function readSource(text, { sha = sha256Hex, verify = null, head = null } = {}) {
  if (String(text ?? '').length > MAX_BYTES) throw new Error('This file is larger than 32 MB.');
  const kind = detect(text);
  if (kind === 'ledger' && typeof verify === 'function') return fromServerCheck(text, await verify({ ledger: text, head }));
  if (kind === 'ledger') {
    const v = await verifyLedgerText(text, { sha });
    if (!v.ok) return { kind, events: [], integrity: { verified: false, method: 'hash chain', entries: v.count, head: v.head, firstBadSeq: v.firstBadSeq, detail: `The hash chain breaks at entry ${v.firstBadSeq}: ${v.error}. Nothing from this file is counted.` } };
    return { kind, events: eventsFromEntries(v.entries), integrity: { verified: true, method: 'hash chain', entries: v.count, head: v.head, detail: v.count ? `All ${v.count} entries chain to entry 1, checked on this phone.` : 'The ledger is empty.' } };
  }
  if (kind === 'export-json' || kind === 'export-ndjson' || kind === 'export-csv') {
    const x = parseExport(text, kind);
    const h = x.header ?? {};
    const events = eventsFromRows(x.rows);
    // the rows' spends must add up to the export's own total: a hand-edited row shows here
    const spendRows = x.rows.filter((r) => r.kind === 'spend' || r.kind === 'mandate_used');
    const sum = sumDecimal(spendRows.map((r) => dec(r.usd_value)));
    const totalsMatch = x.totals?.usd_exact == null ? null : sum === String(x.totals.usd_exact) && (x.totals.spends == null || Number(x.totals.spends) === spendRows.length);
    const broken = h.ledger?.verified === false;
    const integrity = {
      verified: !broken && totalsMatch !== false && Boolean(h.ledger?.verified),
      method: 'export header',
      entries: Number.isSafeInteger(h.ledger?.entries) ? h.ledger.entries : null,
      head: { seq: h.ledger?.head_seq ?? null, hash: h.ledger?.head_hash ?? null },
      detail: broken ? 'This export was made from a ledger that FAILS verification. Nothing from it is counted.'
        : totalsMatch === false ? 'The rows do not add up to the export\'s own total: the file was changed after it was made. Nothing from it is counted.'
          : `Made from a verified ledger (head entry ${h.ledger?.head_seq ?? '?'}). For proof that this file is that ledger's export, check it with its manifest in Verify, or \`leeway-mcp ledger verify-export\`.`,
      ...(h.ledger?.warning && { warning: str(h.ledger.warning, 300) }),
    };
    return { kind, events: integrity.verified ? events : [], integrity, range: h.range ?? null };
  }
  if (kind === 'export-pdf') throw new Error('A PDF export cannot be read here. Export as JSON or CSV: leeway-mcp ledger export --format json --out week.json');
  if (kind === 'manifest') throw new Error('This is an export manifest. Open the export file itself (JSON or CSV).');
  if (kind === 'head') throw new Error('This is the head marker (ledger.head.json). Open ledger.jsonl or an export.');
  throw new Error('This is not a Leeway ledger or ledger export.');
}

/**
 * A ledger checked by Verify's tools (screens/verify/model.js verifyLedger: leeway-mcp's own verifyLedgerFull and
 * ledgerAudit, bundled from server/src), which also compare the head marker when the owner opened ledger.head.json
 * with it. -> the same shape as readSource. Without a head marker the chain is checked and a cut tail cannot be seen:
 * the note says so and points to Verify.
 */
export function fromServerCheck(text, r) {
  const count = Number.isSafeInteger(r?.entries) ? r.entries : 0;
  const head = { seq: r?.head?.seq ?? count, hash: r?.head?.hash ?? null };
  if (!r || !r.chainOk) {
    const at = r?.firstBad?.seq ?? null;
    return { kind: 'ledger', events: [], integrity: { verified: false, method: 'leeway-mcp ledger check', entries: count, head, firstBadSeq: at, detail: `The hash chain breaks${at ? ` at entry ${at}` : ''}: ${str(r?.firstBad?.error || r?.error || 'it does not verify', 200)}. Nothing from this file is counted.` } };
  }
  if (r.headGiven && r.rewind?.rewound) {
    return { kind: 'ledger', events: [], integrity: { verified: false, method: 'leeway-mcp ledger check', entries: count, head, headChecked: true, detail: 'The chain holds, but the head marker records entries this ledger no longer has: its end was cut. Nothing from this file is counted.' } };
  }
  const entries = [];
  for (const l of String(text).split('\n')) { if (!l.trim()) continue; try { entries.push(JSON.parse(l)); } catch { /* the check above passed: not reached */ } }
  const tail = r.headGiven ? 'and match the head marker' : 'checked on this phone. Open ledger.head.json with it (or use Verify) to also catch a cut end';
  return {
    kind: 'ledger', events: eventsFromEntries(entries),
    integrity: { verified: true, method: 'leeway-mcp ledger check', entries: count, head, headChecked: Boolean(r.headGiven), detail: count ? `All ${count} entries chain to entry 1, ${tail}.` : 'The ledger is empty.' },
  };
}

/* ---------------- what leaves the phone: the card and the files ---------------- */
export const shortAddress = (s) => (String(s).length > 12 ? `${String(s).slice(0, 6)}…${String(s).slice(-4)}` : String(s));
/** What a merchant is called where addresses are hidden: hosts stay, addresses become "a wallet address". */
export const shownParty = (key, { addresses = false } = {}) => (isAddress(key) ? (addresses ? shortAddress(key) : 'a wallet address') : key);
export const usdText = (n) => `$${(Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export function durationText(ms) {
  if (ms == null || !Number.isFinite(ms)) return '–';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  if (h < 48) return r ? `${h} h ${r} min` : `${h} h`;
  return `${Math.round(h / 24)} days`;
}
const dShort = (t) => new Date(t).toISOString().slice(0, 10);
/**
 * The weekly card: only totals, counts, the median decision time and the top merchants (hosts; an address only when the
 * owner opts in). No agent ids, no session ids, no transaction hashes, no reasons (they can quote addresses).
 */
export function cardModel(x, { addresses = false } = {}) {
  const from = x.range?.from ?? (x.days[0] ? Date.parse(`${x.days[0].day}T00:00:00Z`) : null);
  const to = x.range?.to ?? x.generated_at;
  const span = from != null ? Math.max(1, Math.round((Date.parse(`${dShort(to)}T00:00:00Z`) - Date.parse(`${dShort(from)}T00:00:00Z`)) / DAY) + 1) : null;
  return {
    title: span != null && span <= 7 ? 'Leeway week' : 'Leeway summary',
    span,
    period: from != null ? `${dShort(from)} to ${dShort(x.range?.to ?? x.generated_at)} (UTC)` : `to ${dShort(x.range?.to ?? x.generated_at)} (UTC)`,
    paid: { count: x.totals.paid.count, usd: x.totals.paid.usd },
    held: { count: x.totals.held.count, usd: x.totals.held.usd, approved: x.totals.held.approved, denied: x.totals.held.denied },
    refused: { count: x.totals.refused.count, usd: x.totals.refused.usd },
    median: x.approvals.median_ms,
    top: x.by.merchant.filter((r) => r.key !== '(none)').slice(0, 3).map((r) => ({ name: r.key === 'Other' ? `${r.other} others` : shownParty(r.key, { addresses }), usd: r.usd })),
    verified: Boolean(x.integrity?.verified),
    source: x.source,
  };
}
export function cardText(c) {
  return [
    `${c.title}, ${c.period}`,
    `Paid: ${c.paid.count} payments, ${usdText(c.paid.usd)}`,
    `Held for you: ${c.held.count} (${usdText(c.held.usd)}), ${c.held.approved} approved, ${c.held.denied} denied`,
    `Refused by policy: ${c.refused.count} (${usdText(c.refused.usd)})`,
    ...(c.median != null ? [`Median time to decide: ${durationText(c.median)}`] : []),
    ...(c.top.length ? [`Top: ${c.top.map((t) => `${t.name} ${usdText(t.usd)}`).join(', ')}`] : []),
    c.verified ? 'From a verified Leeway ledger.' : 'Not verified.',
  ].join('\n');
}

// CSV cells: RFC 4180 quoting and the same formula guard as ledgerexport.js (a cell that starts with = + - @ gets a ')
const formulaLike = (s) => /^[\t\r]/.test(s) || /^[\s\u00a0\u3000\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20]/.test(s);
export function csvCell(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = String(v);
  if (formulaLike(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/** Insights as CSV: one section per table, `section` in the first column. */
export function toCsv(x) {
  const L = [['section', 'key', 'count', 'usd', 'detail']];
  const T = x.totals;
  L.push(['total', 'paid', T.paid.count, T.paid.usd_exact, ''], ['total', 'held for you', T.held.count, T.held.usd_exact, `approved ${T.held.approved}; denied ${T.held.denied}; expired ${T.held.expired}; open ${T.held.open}; unpriced ${T.held.unpriced}`], ['total', 'refused by policy', T.refused.count, T.refused.usd_exact, ''], ['total', 'stops', T.stops, '', '']);
  for (const d of x.days) L.push(['day', d.day, d.paid, d.usd_exact, `held ${d.held}; refused ${d.refused}`]);
  for (const k of ['merchant', 'chain', 'asset', 'agent']) for (const r of x.by[k]) L.push([k, r.key, r.count, r.usd_exact, r.other ? `${r.other} grouped` : '']);
  for (const r of x.reasons) L.push(['reason', r.text, r.count, '', r.as]);
  L.push(['approvals', 'median ms', x.approvals.median_ms ?? '', '', `approved ${x.approvals.approved}; denied ${x.approvals.denied}`]);
  for (const s of x.sessions) L.push(['session', s.id, s.payments, s.usd_exact, `budget ${s.budget_exact ?? 'unknown'}; ${s.status}`]);
  for (const b of x.biggest) L.push(['payment', b.counterparty, 1, b.usd_exact, `${new Date(b.t).toISOString()} ${b.chain} ${b.asset} ${b.amount}`.trim()]);
  return L.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
export const toJson = (x) => JSON.stringify({ type: 'leeway-insights', ...x }, null, 2) + '\n';
