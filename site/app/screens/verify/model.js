// Verify screen, the part without DOM (tested in Node: test/*.mjs). Every verdict here is leeway-mcp's own code run on
// this device: ledger-tools.js (generated from server/src by build.mjs) on top of the Mini App engine. This file only
// decides which file is which, hands each to the server function that checks it, and groups the verified rows for
// display. Nothing is sent anywhere: no fetch, no storage of the files.
//
//   ledger.jsonl (+ ledger.head.json)   policy.js verifyLedgerFull (= `leeway-mcp ledger verify`, MCP verify_ledger),
//                                        ledgerAudit (each line), ledgerexport.js buildExport (the export rows)
//   export + its .manifest.json         ledgerexport.js verifyExportManifest (= `leeway-mcp ledger verify-export`)
//   receipt (Verified attestation or    verified-core.js verifyDocument (= `leeway-mcp verified verify`, offline)
//   statement, + the owner key doc)

export const MAX_BYTES = 32 * 1024 * 1024;
export const KINDS = Object.freeze({
  ledger: 'Ledger (ledger.jsonl)',
  head: 'Head marker (ledger.head.json)',
  manifest: 'Export manifest',
  'export-csv': 'Ledger export (CSV)',
  'export-json': 'Ledger export (JSON)',
  'export-ndjson': 'Ledger export (NDJSON)',
  'export-pdf': 'Ledger export (PDF)',
  receipt: 'Receipt (Leeway Verified attestation)',
  statement: 'Leeway Verified statement',
  keys: 'Owner key document',
  unknown: 'Not a Leeway file',
});
const MANIFEST_TYPE = 'leeway.ledger.export-manifest';
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const utf8 = (bytes) => new TextDecoder('utf-8').decode(bytes);
export const toBytes = (x) => (x instanceof Uint8Array ? x : new TextEncoder().encode(String(x ?? '')));
const stripBom = (s) => s.replace(/^\ufeff/, '');
const tryJson = (s) => { try { return JSON.parse(s); } catch { return undefined; } };

/** What a file is, from its content (never from its name alone). `bytes`: Uint8Array or text. */
export function detect(input) {
  const bytes = toBytes(input);
  if (bytes.length >= 5 && utf8(bytes.subarray(0, 5)) === '%PDF-') return 'export-pdf';
  const text = stripBom(utf8(bytes)).trim();
  if (!text) return 'unknown';
  const whole = tryJson(text);
  if (isObj(whole)) {
    const t = whole.payload?.type;
    if (t === MANIFEST_TYPE) return 'manifest';
    if (t === 'leeway.verified.attestation') return 'receipt';
    if (t === 'leeway.verified.keys') return 'keys';
    if (t === 'leeway.verified.statement') return 'statement';
    if (isObj(whole.header) && Array.isArray(whole.rows) && Array.isArray(whole.columns)) return 'export-json';
    if (Number.isSafeInteger(whole.seq) && typeof whole.hash === 'string' && !('prev' in whole)) return 'head';
    if (Number.isSafeInteger(whole.seq) && 'prev' in whole && 'hash' in whole) return 'ledger';
  }
  if (text.startsWith('# Leeway ledger export')) return 'export-csv';
  const first = tryJson(text.split(/\r?\n/, 1)[0]);
  if (isObj(first)) {
    if (first.type === 'header' && Array.isArray(first.columns)) return 'export-ndjson';
    if ('seq' in first && 'prev' in first && 'hash' in first) return 'ledger';
  }
  // a ledger whose first line is broken is still a ledger: any later line that looks like an entry
  const lines = text.split(/\r?\n/).slice(0, 50);
  if (lines.some((l) => { const o = tryJson(l); return isObj(o) && 'seq' in o && 'prev' in o && 'hash' in o; })) return 'ledger';
  return 'unknown';
}

/* ---------------- the tools, one fresh set per check ---------------- */
let PATHS = null;
/** Where the engine keeps ledger.jsonl and ledger.head.json (its defaults, HOME /home/agent). */
export function ledgerPaths(createTools) {
  if (!PATHS) { const t = createTools({}); PATHS = { log: t.policy.ledgerLogFile(), head: t.policy.stateFiles.ledgerHead }; }
  return PATHS;
}
const latestAt = (lines) => {
  let max = 0;
  for (const l of lines) { const o = tryJson(l); const t = isObj(o) ? Date.parse(o.at) : NaN; if (Number.isFinite(t) && t > max) max = t; }
  return max;
};

/**
 * A ledger, verified with the server's own functions. `ledger`: text (or bytes) of ledger.jsonl; `head`: text of
 * ledger.head.json (optional: without it the rewind check has nothing to compare against, and says so).
 */
export function verifyLedger(createTools, { ledger, head = null, now = Date.now() }) {
  const text = typeof ledger === 'string' ? ledger : utf8(toBytes(ledger));
  const paths = ledgerPaths(createTools);
  const files = { [paths.log]: text, ...(head != null && { [paths.head]: typeof head === 'string' ? head : utf8(toBytes(head)) }) };
  const lines = text.split('\n');
  // rows are built up to "now": a ledger written on a machine whose clock is ahead of this phone keeps every entry
  const at = Math.max(now, latestAt(lines) + 1000);
  const T = createTools({ now: at, files });
  const P = T.policy, E = T.ledgerexport;
  const full = P.verifyLedgerFull();
  const audit = P.ledgerAudit();
  let x = null, spends = null, exportError = null;
  try {
    const snapshot = P.ledgerSnapshot({ readOnly: true });
    x = E.buildExport({ allowBroken: true, allowRewound: true, now: at, snapshot });
    spends = E.buildExport({ allowBroken: true, allowRewound: true, spendsOnly: true, now: at, snapshot });
  } catch (e) { exportError = String(e?.message ?? e); }
  const entries = (audit.items ?? []).map((it) => it.entry).filter(Boolean);
  return {
    kind: 'ledger',
    ok: full.ok,
    chainOk: full.chain_ok,
    entries: full.entries ?? 0,
    head: full.head,
    firstBad: full.chain_ok ? null : { seq: full.firstBadSeq, error: full.error, line: lineAt(text, full.firstBadSeq) },
    rewind: full.rewind ?? { rewound: false },
    headMarker: full.head_marker ?? null,
    headGiven: head != null,
    warning: full.warning ?? null,
    error: full.ok ? null : full.error ?? null,
    verifiedThrough: audit.verifiedThrough ?? null,
    badLines: (audit.items ?? []).filter((it) => it.problem).map((it) => ({ line: it.line, problem: it.problem })),
    view: x ? viewOf(x, spends, entries, E) : null,
    exportError,
    server: { verify: full, audit: { ok: audit.ok, count: audit.count, firstBadSeq: audit.firstBadSeq, error: audit.error, verifiedThrough: audit.verifiedThrough } },
  };
}
/**
 * The screen's verdict for a ledger: 'broken' (the chain fails: firstBad names the entry), 'rewound' (the chain
 * verifies, but the head marker given records an entry the ledger no longer has), 'nohead' (the chain verifies and no
 * head marker was given: the server's own check reports that as a failure too, because a cut tail cannot be seen
 * without it), 'ok' (both pass).
 */
export function verdictOf(r) {
  if (!r.chainOk) return 'broken';
  if (r.rewind?.rewound) return r.headGiven ? 'rewound' : 'nohead';
  return 'ok';
}
/** The text of ledger line `n` (1-based), cut to 600 characters, for showing the first broken entry. */
function lineAt(text, n) {
  if (!Number.isSafeInteger(n) || n < 1) return '';
  const l = text.split('\n').filter((s) => s.trim())[n - 1] ?? '';
  return l.replace(/\r$/, '').slice(0, 600);
}

/* ---------------- grouping the verified rows (display only) ---------------- */
const groupSum = (rows, keyOf, E) => {
  const m = new Map();
  for (const r of rows) {
    const k = keyOf(r) || '(none)';
    const g = m.get(k) ?? { key: k, spends: 0, usd: [], amount: [] };
    g.spends++; g.usd.push(r.usd_value); if (r.amount !== '' && r.amount != null) g.amount.push(r.amount);
    m.set(k, g);
  }
  return [...m.values()].map((g) => ({ key: g.key, spends: g.spends, usd: E.sumDecimal(g.usd), amount: g.amount.length ? E.sumDecimal(g.amount) : '' }))
    .sort((a, b) => Number(b.usd) - Number(a.usd) || b.spends - a.spends || (a.key < b.key ? -1 : 1));
};
const pick = (r) => ({ seq: r.seq, time: r.time_utc, kind: r.kind, agent: r.agent, chain: r.chain, action: r.action, counterparty: r.counterparty, asset: r.asset, amount: r.amount, usd: r.usd_value, approvedBy: r.approved_by, decision: r.decision, method: r.approval_method, rules: r.policy_rules, status: r.chain_status, tx: r.tx_hash, hash: r.entry_hash });

/**
 * Totals by asset, chain, merchant and agent (spends only, the export's own rows and its exact decimal sums), a day by
 * day timeline, the approvals (request, decision, use) and the sessions, from the export rows buildExport made.
 */
export function viewOf(x, spends, entries, E) {
  const rows = x.rows, sp = spends?.rows ?? [];
  const kinds = {};
  for (const r of rows) kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
  const days = new Map();
  for (const r of rows) {
    const d = String(r.time_utc ?? '').slice(0, 10) || '(no date)';
    const g = days.get(d) ?? { day: d, entries: 0, spends: 0, usd: [], denied: 0, approvals: 0 };
    g.entries++;
    if (r.kind === 'spend' || r.kind === 'mandate_used') { /* counted from the spends export below */ }
    if (r.decision === 'denied' || r.decision === 'refused') g.denied++;
    if (/^approval_/.test(r.kind)) g.approvals++;
    days.set(d, g);
  }
  for (const r of sp) {
    const d = String(r.time_utc ?? '').slice(0, 10) || '(no date)';
    const g = days.get(d) ?? { day: d, entries: 0, spends: 0, usd: [], denied: 0, approvals: 0 };
    g.spends++; g.usd.push(r.usd_value);
    days.set(d, g);
  }
  const timeline = [...days.values()].map((g) => ({ ...g, usd: E.sumDecimal(g.usd) })).sort((a, b) => (a.day < b.day ? -1 : 1));

  // approvals: one card per approval id, from the entries (request, decision, use) and the spends that name it
  const ap = new Map();
  const apOf = (id) => { if (!ap.has(id)) ap.set(id, { id, requested: null, decided: null, used: null, spends: [], votes: 0 }); return ap.get(id); };
  const rowBySeq = new Map(rows.map((r) => [r.seq, r]));
  for (const e of entries) {
    if (typeof e.approval !== 'string' || !/^approval_/.test(String(e.kind ?? ''))) continue;
    const a = apOf(e.approval), r = rowBySeq.get(e.seq);
    if (e.kind === 'approval_requested' && !a.requested) a.requested = { seq: e.seq, at: e.at, usd: typeof e.usd === 'number' ? e.usd : null, counterparty: r?.counterparty ?? '', why: r?.policy_rules ?? '' };
    else if (e.kind === 'approval_decided' && !a.decided) a.decided = { seq: e.seq, at: e.at, decision: e.decision === 'approve' ? 'approved' : e.decision === 'deny' ? 'denied' : String(e.decision ?? ''), method: r?.approval_method ?? '' };
    else if (e.kind === 'approval_used' && !a.used) a.used = { seq: e.seq, at: e.at };
    else if (e.kind === 'approval_vote') a.votes++;
  }
  for (const r of sp) { const m = /approval:([A-Za-z0-9]+)/.exec(String(r.approved_by ?? '')); if (m && ap.has(m[1])) ap.get(m[1]).spends.push({ seq: r.seq, usd: r.usd_value, counterparty: r.counterparty }); }
  const approvals = [...ap.values()].sort((a, b) => (a.requested?.seq ?? a.decided?.seq ?? 0) - (b.requested?.seq ?? b.decided?.seq ?? 0));

  // sessions: started (merchants, caps, expiry), ended, and the spends charged to each
  const ss = new Map();
  for (const e of entries) {
    if (e.kind === 'session_started' && typeof e.session === 'string' && !ss.has(e.session)) ss.set(e.session, { id: e.session, seq: e.seq, at: e.at, merchants: Array.isArray(e.merchants) ? e.merchants.map(String).slice(0, 20) : [], maxUsdTotal: e.maxUsdTotal ?? null, maxUsdPerPayment: e.maxUsdPerPayment ?? null, maxPayments: e.maxPayments ?? null, expiresAt: e.expiresAt ?? null, ended: null, spends: [] });
    else if (e.kind === 'session_ended' && ss.has(e.session) && !ss.get(e.session).ended) ss.get(e.session).ended = { seq: e.seq, at: e.at, reason: String(e.reason ?? '') };
  }
  for (const r of sp) { const m = /session:([A-Za-z0-9]+)/.exec(String(r.approved_by ?? '')); if (m && ss.has(m[1])) ss.get(m[1]).spends.push({ seq: r.seq, usd: r.usd_value, counterparty: r.counterparty }); }
  const sessions = [...ss.values()].map((s) => ({ ...s, usd: E.sumDecimal(s.spends.map((x) => x.usd)) }));

  return {
    header: x.header,
    totals: x.totals,
    kinds,
    byAsset: groupSum(sp, (r) => r.asset, E),
    byChain: groupSum(sp, (r) => r.chain, E),
    byMerchant: groupSum(sp, (r) => r.counterparty, E),
    byAgent: groupSum(sp, (r) => r.agent, E),
    timeline,
    approvals,
    sessions,
    rows: rows.map(pick),
    spends: sp.map(pick),
    anchors: x.anchors ?? [],
  };
}

/* ---------------- an export and its manifest ---------------- */
/**
 * `leeway-mcp ledger verify-export`: the export file's bytes against its manifest, the pinned key (fingerprint or
 * base64 key), the owner's key document and, when given, a copy of the ledger (then the export is rebuilt from it and
 * compared byte for byte). Also parses the file's own rows for display (claims until the checks pass).
 */
export async function verifyExport(createTools, { manifest, file, ledger = null, key = null, keys = null, allowUnpinned = false, now = Date.now() }) {
  const T = createTools({ now });
  const env = tryJson(stripBom(typeof manifest === 'string' ? manifest : utf8(toBytes(manifest))));
  const B = T.engine.runtime.Buffer;
  const bytes = B.from(toBytes(file));
  const ledgerText = ledger == null ? null : typeof ledger === 'string' ? ledger : utf8(toBytes(ledger));
  const keysText = keys == null ? null : typeof keys === 'string' ? keys : utf8(toBytes(keys));
  const r = await T.ledgerexport.verifyExportManifest(env ?? null, bytes, { key: key || null, keys: keysText, ledger: ledgerText, allowUnpinned, now });
  return { kind: 'export', ...r, manifest: isObj(env?.payload) ? env.payload : null, claimed: claimedRows(bytes) };
}
/** The rows and totals an export file states (not verified by themselves). */
export function claimedRows(input) {
  const bytes = toBytes(input);
  const kind = detect(bytes);
  const text = stripBom(utf8(bytes));
  try {
    if (kind === 'export-json') { const j = JSON.parse(text); return { kind, header: j.header ?? null, rows: Array.isArray(j.rows) ? j.rows : [], totals: j.totals ?? null }; }
    if (kind === 'export-ndjson') {
      const objs = text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
      return { kind, header: objs.find((o) => o.type === 'header') ?? null, rows: objs.filter((o) => o.type === 'row'), totals: objs.find((o) => o.type === 'totals') ?? null };
    }
    if (kind === 'export-csv') {
      const lines = text.split(/\r?\n/).filter((l) => l !== '');
      const at = lines.findIndex((l) => !l.startsWith('#'));
      if (at < 0) return { kind, header: null, rows: [], totals: null };
      const cols = csvFields(lines[at]);
      const rows = lines.slice(at + 1).filter((l) => !l.startsWith('#')).map((l) => Object.fromEntries(csvFields(l).map((v, i) => [cols[i] ?? `c${i}`, v])));
      return { kind, header: { lines: lines.slice(0, at).map((l) => l.replace(/^#\s?/, '')) }, rows, totals: null };
    }
  } catch { /* not readable as that format */ }
  return { kind, header: null, rows: [], totals: null };
}
// a CSV line split (quotes, no line breaks inside a cell), as ledgerexport.js reads one
export const csvFields = (l) => { const out = []; let cur = '', q = false; for (let i = 0; i < l.length; i++) { const c = l[i]; if (q) { if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; };

/* ---------------- a receipt: a Leeway Verified attestation (or statement) ---------------- */
/**
 * `leeway-mcp verified verify`, offline (no RPC: the on-chain check is skipped and says so): the signature, the issuer
 * key against the pinned owner key and the owner's key document, the validity window, and with a ledger copy the
 * entry and its hash.
 */
export async function verifyReceipt(createTools, { doc, ledger = null, key = null, keys = null, now = Date.now() }) {
  const T = createTools({ now });
  const env = tryJson(stripBom(typeof doc === 'string' ? doc : utf8(toBytes(doc))));
  const o = { now, verifyEd25519: T.verify.nodeVerifyEd25519, sha256Hex: T.verify.nodeSha256Hex };
  if (key) o.pinnedKey = key;
  if (keys != null) o.keys = typeof keys === 'string' ? keys : utf8(toBytes(keys));
  if (ledger != null) o.ledger = typeof ledger === 'string' ? ledger : utf8(toBytes(ledger));
  if (!isObj(env)) return { doc: 'receipt', ok: false, verdict: 'invalid', checks: [{ id: 'format', status: 'fail', detail: 'not JSON' }], payload: null, summary: null };
  const r = await T.verifiedCore.verifyDocument(env, o);
  // doc: what the screen calls it (kind is verifyDocument's own: attestation, statement, keys)
  return { doc: r.kind === 'attestation' ? 'receipt' : r.kind === 'statement' ? 'statement' : r.kind === 'keys' ? 'keys' : 'receipt', ...r };
}

/* ---------------- what the user gave: route each file ---------------- */
/**
 * Picks the check for a set of files (each {name, bytes}): a manifest with an export (and maybe a ledger, keys); a
 * receipt (and maybe a ledger, keys); a ledger (and maybe a head marker). Returns {plan, files: [{name, kind}], missing}.
 */
export function planOf(files) {
  const typed = files.map((f) => ({ ...f, kind: f.kind ?? detect(f.bytes) }));
  const one = (k) => typed.find((f) => f.kind === k) ?? null;
  const exportFile = typed.find((f) => /^export-/.test(f.kind)) ?? null;
  const manifest = one('manifest'), ledger = one('ledger'), head = one('head'), keys = one('keys');
  const receipt = one('receipt') ?? one('statement');
  if (manifest) return { plan: 'export', manifest, exportFile, ledger, keys, missing: exportFile ? [] : ['the export file the manifest describes'], files: typed };
  if (receipt) return { plan: 'receipt', receipt, ledger, keys, missing: [], files: typed };
  if (ledger) return { plan: 'ledger', ledger, head, missing: [], files: typed };
  if (exportFile) return { plan: 'export-only', exportFile, missing: ['its .manifest.json (written next to the export by leeway-mcp ledger export --out)'], files: typed };
  return { plan: 'none', missing: [], files: typed };
}
