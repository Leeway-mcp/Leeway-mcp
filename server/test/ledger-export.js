// Ledger export (ledgerexport.js, `leeway-mcp ledger export`, MCP tool ledger_export): CSV, JSON and PDF from a
// fixture ledger, refused for a tampered ledger, ranges, agent and spend filters, paging of the size-capped MCP tool,
// "approved by" for every kind of approval (policy, grant, session, mandate, owner approval, team votes, inferred for
// entries written before approvedBy, only for a matching request and not after a failure), CSV injection, PDF structure
// (header, objects, xref offsets, trailer), a truncated ledger refused everywhere unless --allow-rewound (and `ledger
// verify` / verify_ledger failing on it), canonical lines (duplicate keys fail, CRLF tolerated), UTC range bounds, the
// snapshot cache and rate limit of the MCP tool, and --out never landing in the state directory. Offline.
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-export-'));
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-export-out-')); // exports go outside the state directory
const LOG = path.join(dir, 'ledger.jsonl'), HEADF = path.join(dir, 'ledger.head.json');
const ENV = {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: LOG, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
};
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER') delete process.env[k];
Object.assign(process.env, ENV);

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };

/* ---------------- the fixture ledger: written by hand with the ledger's own hash chain ---------------- */
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const GENESIS = '0'.repeat(64);
const entries = [];
const add = (body) => {
  const prev = entries.at(-1)?.hash ?? GENESIS;
  const e = { seq: entries.length + 1, ...body, prev };
  const { hash, ...rest } = e;
  e.hash = createHash('sha256').update(canonical(rest)).digest('hex');
  entries.push(e);
  return e;
};
const at = (d, h, m = 0) => `2026-11-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;
const day = (s) => s.slice(0, 10);
const TX = (n) => '0x' + String(n).repeat(64).slice(0, 64);
const R1 = '0x1111111111111111111111111111111111111111', R2 = '0x2222222222222222222222222222222222222222';
const spend = (t, o) => add({ at: t, day: day(t), valueUsd: o.usd, counterparty: o.cp, memo: o.memo ?? `tx ${o.tx ?? TX(1)} on base-sepolia`, ...(o.grant && { grant: o.grant }), ...(o.session && { session: o.session }), ...(o.action && { action: o.action }), ...(o.rules && { rules: o.rules }), ...(o.approvedBy && { approvedBy: o.approvedBy }), ...(o.meta ?? {}), ...(o.agent && { agentId: o.agent }) });
// 1-3: a pre-approvedBy spend (0.9.0 format) right after an approval was used, for the counterparty and amount the
// request named: approved_by inferred
add({ at: at(10, 8, 59), day: '2026-11-10', kind: 'approval_requested', approval: 'A1B2C3D4E5F60718', usd: 30, counterparty: R1 });
add({ at: at(10, 9), day: '2026-11-10', kind: 'approval_decided', approval: 'A1B2C3D4E5F60718', paramsHash: 'p1', decision: 'approve', by: 'telegram' });
add({ at: at(10, 9, 1), day: '2026-11-10', kind: 'approval_used', approval: 'A1B2C3D4E5F60718', paramsHash: 'p1' });
const legacyApproved = spend(at(10, 9, 2), { usd: 30, cp: R1, tx: TX(2), action: { type: 'transfer', chain: 'base-sepolia', assets: ['native', 'eth'] } });
const legacyPolicy = spend(at(10, 12), { usd: 0.5, cp: 'api.weather.example', memo: 'x402 api.weather.example paid', meta: { tool: 'x402', chain: 'base-sepolia', asset: 'USDC' } });
// an approval used for R2 / $20, then a different legacy spend by the same agent within 15 minutes: not credited
add({ at: at(10, 13), day: '2026-11-10', kind: 'approval_requested', approval: 'C1B2C3D4E5F60718', usd: 20, counterparty: R2 });
add({ at: at(10, 13, 1), day: '2026-11-10', kind: 'approval_used', approval: 'C1B2C3D4E5F60718', paramsHash: 'p3' });
const legacyOther = spend(at(10, 13, 2), { usd: 3, cp: R1, tx: TX(7) });
// an approval used, then a denial of the same agent, then a matching legacy spend: the use was spent by the failure
add({ at: at(10, 14), day: '2026-11-10', kind: 'approval_requested', approval: 'D1B2C3D4E5F60718', usd: 9, counterparty: R2 });
add({ at: at(10, 14, 1), day: '2026-11-10', kind: 'approval_used', approval: 'D1B2C3D4E5F60718', paramsHash: 'p4' });
add({ at: at(10, 14, 2), day: '2026-11-10', kind: 'policy_denied', usd: 9, counterparty: R2, reasons: ['exceeds hard cap of $5'], tool: 'tx', chain: 'base-sepolia' });
const legacyAfterDenial = spend(at(10, 14, 3), { usd: 9, cp: R2, tx: TX(8) });
// a grant, a session, a mandate spend, recorded with approvedBy (0.9.x)
add({ at: at(11, 8), day: '2026-11-11', kind: 'grant_created', grant: 'G0123456789ABCDEF', counterparty: R2 });
const grantSpend = spend(at(11, 9), { usd: 12.5, cp: R2, tx: TX(3), grant: 'G0123456789ABCDEF', approvedBy: 'grant:G0123456789ABCDEF', meta: { tool: 'tx', chain: 'base-sepolia', asset: 'USDC', amount: '12.5' }, agent: 'alpha', rules: { sha256: 'abcdabcdabcdabcd', matched: ['vendors', '=HYPERLINK("http://evil")'] } });
const sessionSpend = spend(at(11, 10), { usd: 2, cp: 'api.data.example', memo: 'x402 api.data.example ok', session: 'S00000000000000AA', approvedBy: 'session:S00000000000000AA', meta: { tool: 'x402', chain: 'base', asset: 'USDC', amount: '2' }, agent: 'beta' });
const mandateSpend = add({ kind: 'mandate_used', mandate: 'M00000000000000AB', at: at(12, 9), day: '2026-11-12', valueUsd: 7, counterparty: R1, memo: `tx ${TX(4)} on base`, approvedBy: 'mandate:M00000000000000AB', chain: 'base', tool: 'tx', asset: 'ETH', amount: '0.002', agentId: 'alpha' });
// team approval: two votes, then the spend
add({ at: at(12, 10), day: '2026-11-12', kind: 'approval_vote', subject: 'approval', target: 'B1B2C3D4E5F60718', hash: 'h', approver: 'carol', decision: 'approve', via: 'key', sigHash: 's1' });
add({ at: at(12, 10, 1), day: '2026-11-12', kind: 'approval_vote', subject: 'approval', target: 'B1B2C3D4E5F60718', hash: 'h', approver: 'dave', decision: 'approve', via: 'telegram', sigHash: 's2' });
add({ at: at(12, 10, 2), day: '2026-11-12', kind: 'approval_used', approval: 'B1B2C3D4E5F60718', paramsHash: 'p2', agentId: 'alpha' });
const teamSpend = spend(at(12, 10, 3), { usd: 40, cp: R2, tx: TX(5), approvedBy: 'approval:B1B2C3D4E5F60718', meta: { tool: 'tx', chain: 'base-sepolia', asset: 'USDC', amount: '40' }, agent: 'alpha' });
// a policy deny and a plain policy spend
const denied = add({ at: at(13, 9), day: '2026-11-13', kind: 'policy_denied', usd: 5, counterparty: '0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a', reasons: ['sanctioned address (OFAC SDN, list dated 2026-11-01): 0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a is on the list; hard deny'], tool: 'tx', chain: 'base' });
const plain = spend(at(14, 9), { usd: 1, cp: R1, tx: TX(6), approvedBy: 'policy', meta: { tool: 'tx', chain: 'base-sepolia', asset: 'USDC', amount: '1' }, agent: 'beta' });
const writeLedger = (es, { crlf = false } = {}) => fs.writeFileSync(LOG, es.map((e) => JSON.stringify(e)).join(crlf ? '\r\n' : '\n') + (crlf ? '\r\n' : '\n'));
const writeHead = (e) => fs.writeFileSync(HEADF, JSON.stringify({ seq: e.seq, hash: e.hash, at: e.at }));
writeLedger(entries); writeHead(entries.at(-1));
const HEAD = entries.at(-1).hash;

const P = await import('../src/policy.js');
const E = await import('../src/ledgerexport.js');
const NOW = Date.parse('2026-11-15T12:00:00Z');
check('fixture ledger verifies', P.verifyLedger().ok && P.verifyLedger().head === HEAD, JSON.stringify(P.verifyLedger()));
check('verifyLedgerFull: chain and head marker ok', P.verifyLedgerFull().ok && P.verifyLedgerFull().chain_ok && !P.verifyLedgerFull().rewind.rewound);

/* ---------------- CSV ---------------- */
const csv = E.exportLedger({ format: 'csv', now: NOW }).data;
const lines = csv.split('\r\n').filter(Boolean);
const meta = lines.filter((l) => l.startsWith('#'));
const table = lines.filter((l) => !l.startsWith('#'));
const SPEC = 'time_utc,seq,kind,agent,chain,action,counterparty,asset,amount,usd_value,tx_hash,approved_by,policy_rules,entry_hash,decision,approval_method,screening,chain_status,http_method,body_sha256';
check('CSV: the columns are the spec (v1: time, seq, kind, agent, chain, action, counterparty, asset, amount, USD value, tx hash, approved by, rules, entry hash; v2 appends decision, approval method, screening, chain status)', table[0] === SPEC && SPEC.startsWith('time_utc,seq,kind,agent,chain,action,counterparty,asset,amount,usd_value,tx_hash,approved_by,policy_rules,entry_hash,'), table[0]);
check('CSV: one row per ledger entry', table.length === entries.length + 1, `${table.length - 1} rows`);
check('CSV: the header names the verified ledger head entry and hash', meta.some((l) => l.includes(`head entry ${entries.length} hash ${HEAD}`) && l.includes('hash chain verified')), meta.join(' | '));
check('CSV: the header names the range and filter, and the privacy note', meta.some((l) => /^# range \(UTC\): start of the ledger \.\. 2026-11-15T23:59:59\.999Z|^# range \(UTC\): start of the ledger \.\. 2026-11-15T12:00:00\.000Z/.test(l)) && meta.some((l) => /^# filter: agent all/.test(l)) && meta.some((l) => /counterparties and amounts/.test(l)), meta.join(' | '));
check('CSV: the footer says how to re-verify (leeway-mcp ledger verify / verify_ledger, the head hash)', /^# verify: run `leeway-mcp ledger verify` \(or the MCP tool verify_ledger\)/.test(meta.at(-2)) && meta.at(-2).includes(HEAD) && meta.at(-1) === `# end of export: head ${HEAD}`, meta.slice(-2).join(' | '));
const rowOf = (seq) => { const x = table.find((l) => l.split(',')[1] === String(seq)); return x; };
const parse = (l) => { const out = []; let cur = '', q = false; for (let i = 0; i < l.length; i++) { const c = l[i]; if (q) { if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; };
const col = (seq, name) => parse(rowOf(seq))[SPEC.split(',').indexOf(name)];
check('CSV: a legacy spend after an approval_used gets that approval, marked inferred, with the owner decision', col(legacyApproved.seq, 'approved_by') === 'approval:A1B2C3D4E5F60718 (approved by telegram) (inferred)', col(legacyApproved.seq, 'approved_by'));
check('CSV: a legacy spend with no approval before it reads "policy (inferred)"', col(legacyPolicy.seq, 'approved_by') === 'policy (inferred)', col(legacyPolicy.seq, 'approved_by'));
check('CSV: an approval used for another counterparty / amount is not credited to a legacy spend (policy (inferred))', col(legacyOther.seq, 'approved_by') === 'policy (inferred)', col(legacyOther.seq, 'approved_by'));
check('CSV: an approval used before a denial of the same agent is not credited to the legacy spend after it', col(legacyAfterDenial.seq, 'approved_by') === 'policy (inferred)', col(legacyAfterDenial.seq, 'approved_by'));
check('CSV: grant, session and mandate spends name their permission', col(grantSpend.seq, 'approved_by') === 'grant:G0123456789ABCDEF' && col(sessionSpend.seq, 'approved_by') === 'session:S00000000000000AA' && col(mandateSpend.seq, 'approved_by') === 'mandate:M00000000000000AB');
check('CSV: a team-approved spend lists the approvers who voted for it', col(teamSpend.seq, 'approved_by') === 'approval:B1B2C3D4E5F60718 (team: carol, dave)', col(teamSpend.seq, 'approved_by'));
check('CSV: a spend within the policy reads "policy"', col(plain.seq, 'approved_by') === 'policy');
check('CSV: tx hash, chain, action, asset, amount and USD value come from the entry', col(grantSpend.seq, 'tx_hash') === TX(3) && col(grantSpend.seq, 'chain') === 'base-sepolia' && col(grantSpend.seq, 'action') === 'tx' && col(grantSpend.seq, 'asset') === 'USDC' && col(grantSpend.seq, 'amount') === '12.5' && col(grantSpend.seq, 'usd_value') === '12.5' && col(grantSpend.seq, 'agent') === 'alpha', rowOf(grantSpend.seq));
check('CSV: a legacy entry takes its chain from the action context, its action type too', col(legacyApproved.seq, 'chain') === 'base-sepolia' && col(legacyApproved.seq, 'action') === 'transfer' && col(legacyApproved.seq, 'asset') === 'eth', rowOf(legacyApproved.seq));
check('CSV: a mandate spend is kind mandate_used; a plain one is kind spend', col(mandateSpend.seq, 'kind') === 'mandate_used' && col(plain.seq, 'kind') === 'spend');
check('CSV: the policy rules matched are listed in one cell (quoted, never a cell of its own that starts with "=")', col(grantSpend.seq, 'policy_rules') === 'vendors =HYPERLINK("http://evil")' && !/,=/.test(rowOf(grantSpend.seq)), rowOf(grantSpend.seq));
check('CSV: a policy deny shows "denied" and the reasons', col(denied.seq, 'approved_by') === 'denied' && col(denied.seq, 'policy_rules').startsWith('sanctioned address (OFAC SDN') && col(denied.seq, 'usd_value') === '5', rowOf(denied.seq));
check('CSV: every row carries its entry hash', entries.every((e) => col(e.seq, 'entry_hash') === e.hash));
const inj = E.exportRows([{ seq: 1, at: at(1, 1), day: '2026-11-01', valueUsd: 1, counterparty: R1, memo: 'tx', agentId: 'a', rules: { matched: ['=cmd|calc'] }, hash: 'h', prev: GENESIS }]);
check('CSV injection: a rule name "=cmd|calc" is written as \'=cmd|calc', E.toCsv({ header: { format: 'f', generated_at: 'g', ledger: { entries: 1, head_seq: 1, head_hash: 'h' }, range: { since: null, until: 'u' }, filter: { agent: null, spends_only: false }, rows: 1, privacy: 'p' }, rows: inj.map((x) => x.row), totals: { spends: 1, usd: 1 }, footer: { verify: 'v', head_hash: 'h' } }).includes(",'=cmd|calc,"));
// 1.6.0 with 1.5.2 (merge plan B7): the owner-state entries 1.5.2 writes (owner_state_anchored, owner_change_held, ...)
// export as rows of their own kind next to the 1.6.0 kinds, carry no USD value, and are never counted as spends
{
  const mix = [
    { seq: 1, at: at(1, 1), day: '2026-11-01', kind: 'owner_state_anchored', target: 'a'.repeat(64), reason: 'anchored: owner key AA:BB', hash: 'h1', prev: GENESIS },
    { seq: 2, at: at(1, 2), day: '2026-11-01', kind: 'owner_change_held', target: 'C0123456789ABCDEF', reason: 'LEEWAY_PER_TX_LIMIT_USD 25 -> 1000', hash: 'h2', prev: 'h1' },
    { seq: 3, at: at(1, 3), day: '2026-11-01', kind: 'reservation_opened', reservation: 'R0123456789abcdef', usd: 4, protocol: 'x402-upto', until: at(1, 4), counterparty: R1, hash: 'h3', prev: 'h2' },
    { seq: 4, at: at(1, 3, 30), day: '2026-11-01', valueUsd: 2, counterparty: R1, memo: 'tx', approvedBy: 'policy', hash: 'h4', prev: 'h3' },
  ];
  const rs = E.exportRows(mix);
  const byKind = Object.fromEntries(rs.map((x) => [x.row.kind, x]));
  check('B7: owner_* entries export as their own rows (kind, time, entry hash), not as spends and with no USD value', ['owner_state_anchored', 'owner_change_held'].every((k) => byKind[k] && !byKind[k].spend && byKind[k].row.usd_value === '' && byKind[k].row.entry_hash.length > 0) && rs.length === 4, JSON.stringify(rs.map((x) => [x.row.kind, x.spend, x.row.usd_value])));
  check('B7: ... next to the 1.6.0 kinds: the reservation is "reserved", and only the spend is a spend ($2)', byKind.reservation_opened?.row.decision === 'reserved' && !byKind.reservation_opened.spend && rs.filter((x) => x.spend).length === 1 && byKind.spend?.row.usd_value === 2, JSON.stringify(byKind.reservation_opened?.row ?? {}).slice(0, 200));
}

/* ---------------- JSON ---------------- */
const j = JSON.parse(E.exportLedger({ format: 'json', now: NOW }).data);
check('JSON: header (format, verified head, range), columns, rows, totals and footer', j.header.format === 'leeway-ledger-export/v3' && j.header.ledger.verified === true && j.header.ledger.head_hash === HEAD && j.header.ledger.head_seq === entries.length && j.columns.join(',') === SPEC && j.rows.length === entries.length && j.footer.head_hash === HEAD && /leeway-mcp ledger verify/.test(j.footer.verify));
const spends = entries.filter((e) => typeof e.valueUsd === 'number');
check('JSON: totals count the spends only', j.totals.spends === spends.length && j.totals.usd === Math.round(spends.reduce((a, e) => a + e.valueUsd, 0) * 100) / 100, JSON.stringify(j.totals).slice(0, 200));
check('JSON: totals per day, per counterparty and per agent', j.totals.by_day.find((d) => d.key === '2026-11-12')?.usd === 47 && j.totals.by_counterparty.find((c) => c.key === R2)?.usd === 61.5 && j.totals.by_agent.find((a) => a.key === 'alpha')?.spends === 3 && j.totals.by_agent.find((a) => a.key === '(none)')?.spends === 4, JSON.stringify(j.totals.by_agent));

/* ---------------- ranges and filters ---------------- */
const rng = E.buildExport({ since: '2026-11-11', until: '2026-11-12', now: NOW });
check('range: --since 2026-11-11 --until 2026-11-12 keeps both whole UTC days only', rng.rows.length > 0 && rng.rows.every((r) => r.time_utc >= '2026-11-11' && r.time_utc < '2026-11-13') && rng.header.range.since === '2026-11-11T00:00:00.000Z' && rng.header.range.until === '2026-11-12T23:59:59.999Z', JSON.stringify(rng.header.range));
const rel = E.buildExport({ since: '2d', now: NOW });
check('range: --since 2d is relative to now', rel.rows.length === 1 && rel.rows[0].seq === plain.seq, rel.rows.map((r) => r.seq).join(','));
const iso = E.buildExport({ since: '2026-11-12T10:00:00Z', until: '2026-11-12T10:02:30Z', now: NOW });
check('range: ISO timestamps bound to the minute', iso.rows.map((r) => r.seq).join(',') === [teamSpend.seq - 3, teamSpend.seq - 2, teamSpend.seq - 1].join(','), iso.rows.map((r) => r.seq).join(','));
const isoNoZ = E.buildExport({ since: '2026-11-12T10:00:00', until: '2026-11-12T10:02:30', now: NOW });
check('range: an ISO timestamp without an offset is UTC (never local time)', isoNoZ.rows.map((r) => r.seq).join(',') === iso.rows.map((r) => r.seq).join(',') && isoNoZ.header.range.since === '2026-11-12T10:00:00.000Z' && E.parseWhen('2026-11-12T10:00') === Date.parse('2026-11-12T10:00:00Z') && E.parseWhen('2026-11-12T10:00:00+02:00') === Date.parse('2026-11-12T08:00:00Z'), JSON.stringify(isoNoZ.header.range));
const alpha = E.buildExport({ agent: 'alpha', now: NOW });
check('agent filter: only that agent\'s entries', alpha.rows.length > 0 && alpha.rows.every((r) => r.agent === 'alpha') && alpha.header.filter.agent === 'alpha', alpha.rows.map((r) => r.seq).join(','));
const sp = E.buildExport({ spendsOnly: true, now: NOW });
check('--spends: spend entries only (spend and mandate_used)', sp.rows.length === spends.length && sp.rows.every((r) => ['spend', 'mandate_used'].includes(r.kind)));
const thrown = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
check('range: a malformed bound is refused', /not a range bound/.test(thrown(() => E.buildExport({ since: 'last tuesday', now: NOW })) ?? ''));
check('range: since after until is refused', /range is empty/.test(thrown(() => E.buildExport({ since: '2026-11-14', until: '2026-11-12', now: NOW })) ?? ''));

/* ---------------- the MCP tool (in process): size cap and paging ---------------- */
const t1 = E.ledgerExportTool({ format: 'csv', maxRows: 4, now: NOW, rateLimit: false });
check('ledger_export: capped at max_rows, truncated with next_from_seq', t1.ok && t1.rows === 4 && t1.truncated && t1.next_from_seq === 5 && t1.rows_in_range === entries.length && /from_seq 5/.test(t1.note), JSON.stringify({ ...t1, csv: undefined }));
const t2 = E.ledgerExportTool({ format: 'json', fromSeq: t1.next_from_seq, maxRows: 500, now: NOW, rateLimit: false });
check('ledger_export: from_seq continues where the last page stopped', t2.ok && !t2.truncated && t2.json.rows[0].seq === 5 && t2.json.rows.length === entries.length - 4);
const t3 = E.ledgerExportTool({ format: 'csv', maxBytes: 2500, now: NOW, rateLimit: false });
check('ledger_export: capped by size too', t3.ok && t3.truncated && Buffer.byteLength(t3.csv) <= 2500 && t3.rows > 0, `${t3.rows} rows, ${Buffer.byteLength(t3.csv)} bytes`);
// rate limit: RATE.max calls a minute per agent, the next one answers ok: false with retry_after_s; another agent is not affected
E._resetExportCache();
const burst = Array.from({ length: E.RATE.max + 1 }, (_, i) => E.ledgerExportTool({ format: 'csv', agent: 'alpha', now: NOW + i * 1000 }));
check(`ledger_export: the ${E.RATE.max + 1}th call within a minute for the same agent is rate limited, the next agent is not`, burst.slice(0, E.RATE.max).every((r) => r.ok) && burst.at(-1).ok === false && /rate limited/.test(burst.at(-1).error) && burst.at(-1).retry_after_s > 0 && E.ledgerExportTool({ format: 'csv', agent: 'beta', now: NOW }).ok && E.ledgerExportTool({ format: 'csv', agent: 'alpha', now: NOW + E.RATE.windowMs + 1000 }).ok, JSON.stringify({ ...burst.at(-1), csv: undefined }));

/* ---------------- PDF ---------------- */
const pdf = E.exportLedger({ format: 'pdf', now: NOW }).data;
const s = pdf.toString('latin1');
check('PDF: starts with %PDF-1.4 and a binary comment, ends with %%EOF', s.startsWith('%PDF-1.4\n%') && s.trimEnd().endsWith('%%EOF'));
const startxref = Number(/startxref\n(\d+)\n%%EOF\s*$/.exec(s)?.[1]);
check('PDF: startxref points at the xref table', s.slice(startxref, startxref + 4) === 'xref', String(startxref));
const xm = /^xref\n0 (\d+)\n((?:\d{10} \d{5} [fn] \n)+)/m.exec(s.slice(startxref));
const offsets = xm ? xm[2].trim().split('\n').map((l) => l.split(' ')) : [];
check('PDF: the xref lists every object, entry 0 free', xm && offsets.length === Number(xm[1]) && offsets[0][2] === 'f' && offsets.slice(1).every((o) => o[2] === 'n'), xm?.[1]);
const okOffsets = offsets.slice(1).every(([o], i) => s.slice(Number(o), Number(o) + `${i + 1} 0 obj`.length) === `${i + 1} 0 obj`);
check('PDF: every xref offset points at "N 0 obj" for the right N', okOffsets);
const trailer = /trailer\n<< \/Size (\d+) \/Root (\d+) 0 R \/Info (\d+) 0 R >>/.exec(s);
check('PDF: the trailer /Size matches the xref and /Root is the catalog', trailer && Number(trailer[1]) === offsets.length && new RegExp(`(^|\\n)${trailer[2]} 0 obj\\n<< /Type /Catalog`).test(s));
const pageObjs = (s.match(/\/Type \/Page /g) ?? []).length;
const count = Number(/\/Type \/Pages \/Kids \[[^\]]*\] \/Count (\d+)/.exec(s)?.[1]);
check('PDF: /Count equals the number of page objects', count === pageObjs && count >= 2, `${count} / ${pageObjs}`);
const lengthsOk = [...s.matchAll(/<< \/Length (\d+) >>\nstream\n/g)].every((m) => s.slice(m.index + m[0].length + Number(m[1]), m.index + m[0].length + Number(m[1]) + 10) === '\nendstream');
check('PDF: every content stream /Length is exact', lengthsOk);
check('PDF: the cover has the totals per day, per counterparty and per agent', ['Totals per day \\(UTC\\)', 'Totals per counterparty', 'Totals per agent', 'hash chain verified'].every((x) => s.includes(x)));
check('PDF: the entry table lists every entry hash and the re-verify line', entries.every((e) => s.includes(e.hash)) && s.includes('Re-verify: run `leeway-mcp ledger verify`'));
check('PDF: only standard fonts, no embedded font program', /\/BaseFont \/Helvetica /.test(s) && /\/BaseFont \/Courier /.test(s) && !/FontFile/.test(s));
const { createPdf, ascii } = await import('../src/pdf.js');
check('PDF writer: text outside WinAnsi becomes "?", parentheses and backslashes are escaped', ascii('a中b…') === 'a?b...' && createPdf().text(1, 1, 'x (y) \\ z').toBuffer().toString('latin1').includes('(x \\(y\\) \\\\ z) Tj'));

/* ---------------- CLI ---------------- */
const cli = (args) => spawnSync(process.execPath, [SERVER, ...args], { env: { ...process.env }, encoding: 'utf8', timeout: 60000 });
const out = path.join(outDir, 'export.pdf');
const r1 = cli(['ledger', 'export', '--format', 'pdf', '--out', out]);
check('CLI: ledger export --format pdf --out writes a PDF and names the head', r1.status === 0 && fs.readFileSync(out).subarray(0, 8).toString() === '%PDF-1.4' && r1.stderr.includes(HEAD), r1.stderr);
check('CLI: --out refuses to replace an existing file without --force, and leaves no temporary file', cli(['ledger', 'export', '--format', 'csv', '--out', out]).status === 1 && /already exists/.test(cli(['ledger', 'export', '--format', 'csv', '--out', out]).stderr) && fs.readFileSync(out).subarray(0, 4).toString() === '%PDF' && !fs.readdirSync(outDir).some((f) => f.endsWith('.tmp')));
const rf = cli(['ledger', 'export', '--format', 'csv', '--out', out, '--force']);
check('CLI: --out --force replaces it (written as a temporary file renamed into place)', rf.status === 0 && fs.readFileSync(out, 'utf8').startsWith('# Leeway ledger export') && !fs.readdirSync(outDir).some((f) => f.endsWith('.tmp')), rf.stderr);
const rLedger = cli(['ledger', 'export', '--format', 'csv', '--out', LOG, '--force']);
check('CLI: --out never writes onto the ledger itself, even with --force', rLedger.status === 1 && /refusing to (overwrite a Leeway state file|write the export into Leeway's state directory)/.test(rLedger.stderr) && P.verifyLedger().ok && P.verifyLedger().head === HEAD, rLedger.stderr);
const rState = cli(['ledger', 'export', '--format', 'csv', '--out', path.join(dir, 'sub', 'export.csv')]);
check('CLI: --out refuses any path inside the state directory', rState.status === 1 && /state directory/.test(rState.stderr) && !fs.existsSync(path.join(dir, 'sub')), rState.stderr);
let linkMade = false;
try { fs.symlinkSync(path.join(outDir, 'target.csv'), path.join(outDir, 'link.csv'), 'file'); linkMade = true; } catch { /* no symlink privilege on this machine */ }
if (linkMade) {
  const rLink = cli(['ledger', 'export', '--format', 'csv', '--out', path.join(outDir, 'link.csv'), '--force']);
  check('CLI: --out refuses to write through a symbolic link', rLink.status === 1 && /symbolic link/.test(rLink.stderr) && !fs.existsSync(path.join(outDir, 'target.csv')), rLink.stderr);
} else check('CLI: --out refuses to write through a symbolic link (skipped: symlinks need a privilege here; the lstat guard is exercised by the state-file check)', true);
const r2 = cli(['ledger', 'export', '--format', 'csv', '--agent', 'beta', '--spends']);
check('CLI: ledger export --format csv --agent beta --spends to stdout', r2.status === 0 && r2.stdout.split('\r\n').filter((l) => l && !l.startsWith('#')).length === 3, r2.stderr || r2.stdout.slice(0, 200));
const r3 = cli(['ledger', 'verify']);
check('CLI: ledger verify reports the same head and that the head marker matches', r3.status === 0 && r3.stdout.includes(HEAD) && /head marker matches/.test(r3.stdout), r3.stdout + r3.stderr);

const r4 = cli(['ledger', 'export', '--format', 'xml']);
check('CLI: an unknown format is a usage error (exit 2)', r4.status === 2 && /csv\|json\|ndjson\|pdf/.test(r4.stderr));

/* ---------------- the MCP tool over stdio, read-only, in READ_TOOLS ---------------- */
const { READ_TOOLS, PROFILES } = await import('../src/profiles.js');
check('ledger_export is a read-only tool in every profile', READ_TOOLS.includes('ledger_export') && PROFILES.readonly.includes('ledger_export') && PROFILES.payments.includes('ledger_export') && PROFILES.full.includes('ledger_export'));
const client = new Client({ name: 'leeway-export-test', version: '0.0.1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, LEEWAY_PROFILE: 'readonly' } }));
const { tools } = await client.listTools();
const tool = tools.find((t) => t.name === 'ledger_export');
check('MCP: ledger_export is listed under the readonly profile with readOnlyHint', tool?.annotations?.readOnlyHint === true && tools.length === 26, String(tools.length));
const callTool = async (args) => JSON.parse((await client.callTool({ name: 'ledger_export', arguments: args })).content[0].text);
// since 1.5.2 the server's first start on this used ledger anchors the owner state and records it (owner_state_anchored):
// the head the server reports is then that entry's, and nothing but owner-state entries was added to the fixture (1.9.0 also records owner_trust_seen and owner_limits_recorded at a start)
const liveEntries = fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const HEAD_NOW = liveEntries.at(-1).hash;
check('MCP: the server start added only owner-state entries to the fixture ledger (1.5.2 anchoring)', liveEntries.length > entries.length && liveEntries.slice(entries.length).every((e) => /^owner_state_|^owner_trust_seen$|^owner_limits_recorded$/.test(e.kind)) && liveEntries[entries.length - 1].hash === HEAD, liveEntries.slice(entries.length).map((e) => e.kind).join(', '));
const m1 = await callTool({ format: 'json', max_rows: 3, since: '2026-11-01' });
check('MCP: ledger_export pages (max_rows 3) and returns the head', m1.ok && m1.rows === 3 && m1.truncated && m1.next_from_seq === 4 && m1.head.hash === HEAD_NOW && m1.json.rows.length === 3, JSON.stringify(m1).slice(0, 300));
const v1 = JSON.parse((await client.callTool({ name: 'verify_ledger', arguments: {} })).content[0].text);
check('MCP: verify_ledger reports ok with the head marker', v1.ok === true && v1.chain_ok === true && v1.rewind.rewound === false && v1.head === HEAD_NOW, JSON.stringify(v1).slice(0, 200));
writeLedger(entries.slice(0, 8)); // truncated, marker intact
const v2 = JSON.parse((await client.callTool({ name: 'verify_ledger', arguments: {} })).content[0].text);
check('MCP: verify_ledger on a truncated ledger: ok false, chain_ok true, rewind reported', v2.ok === false && v2.chain_ok === true && v2.rewind.rewound === true && /went backwards/.test(v2.error), JSON.stringify(v2).slice(0, 300));
const m2 = await callTool({ format: 'csv' });
check('MCP: ledger_export on a truncated ledger refuses over stdio (ok false, no rows)', m2.ok === false && /WENT BACKWARDS/.test(m2.error) && !m2.csv, JSON.stringify(m2).slice(0, 200));
writeLedger(entries); writeHead(entries.at(-1)); // the fixture again with its own head marker (the owner-state entry the server added is dropped)

/* ---------------- a tampered ledger is refused everywhere ---------------- */
const bad = entries.map((e) => ({ ...e }));
bad[5].valueUsd = 1.25; // edited after the fact: its hash no longer matches
fs.writeFileSync(LOG, bad.map((e) => JSON.stringify(e)).join('\n') + '\n'); E._resetExportCache();
check('tampered ledger: exportLedger refuses and names the first bad entry', /LEDGER FAILS VERIFICATION at entry 6 .*refusing to export/.test(thrown(() => E.exportLedger({ format: 'csv', now: NOW })) ?? ''));
const tp = E.ledgerExportTool({ format: 'csv', now: NOW, rateLimit: false });
check('tampered ledger: the tool answers ok: false with the reason', tp.ok === false && tp.firstBadSeq === 6 && /refusing to export/.test(tp.error));
const mt = await callTool({ format: 'csv' });
check('tampered ledger: the MCP tool refuses over stdio too', mt.ok === false && /LEDGER FAILS VERIFICATION/.test(mt.error), JSON.stringify(mt).slice(0, 200));
await client.close();
const out2 = path.join(outDir, 'tampered.csv');
const r5 = cli(['ledger', 'export', '--format', 'csv', '--out', out2]);
check('tampered ledger: the CLI exits 1 and writes nothing', r5.status === 1 && /LEDGER FAILS VERIFICATION/.test(r5.stderr) && !fs.existsSync(out2), r5.stderr);
const r6 = cli(['ledger', 'verify']);
check('tampered ledger: ledger verify exits 1', r6.status === 1 && /entry 6/.test(r6.stderr));

// the tampered ledger restored: the checks below rewind the ledger, which this process remembers for good (policy.js rewoundHere),
// so they come last
writeLedger(entries); E._resetExportCache();

/* ---------------- canonical lines: duplicate keys fail, CRLF is tolerated ---------------- */
const dupLines = entries.map((e) => JSON.stringify(e));
dupLines[0] = dupLines[0].replace('{"seq":1,', '{"seq":1,"usd":999999,'); // a first-wins parser reads another amount; the hash still matches
fs.writeFileSync(LOG, dupLines.join('\n') + '\n'); E._resetExportCache();
check('a ledger line with a duplicate key fails verification (the line is not the canonical JSON of the entry)', P.verifyLedger().ok === false && P.verifyLedger().firstBadSeq === 1 && /canonical/.test(P.verifyLedger().error) && /LEDGER FAILS VERIFICATION at entry 1/.test(thrown(() => E.exportLedger({ format: 'csv', now: NOW })) ?? ''), P.verifyLedger().error);
writeLedger(entries, { crlf: true }); E._resetExportCache();
check('a ledger converted to CRLF still verifies and exports', P.verifyLedger().ok && P.verifyLedger().head === HEAD && E.exportLedger({ format: 'csv', now: NOW }).export.rows.length === entries.length);
writeLedger(entries); E._resetExportCache();

/* ---------------- a truncated ledger (the marker intact) is refused: export, tool, CLI, verify ---------------- */
writeLedger(entries.slice(0, 8)); // the last entries removed, ledger.head.json still names the real head
E._resetExportCache();
check('truncated ledger: the chain still verifies, verifyLedgerFull reports the rewind as a failure', P.verifyLedger().ok && P.verifyLedgerFull().ok === false && P.verifyLedgerFull().chain_ok && P.verifyLedgerFull().rewind.rewound && /went backwards/.test(P.verifyLedgerFull().error), JSON.stringify(P.verifyLedgerFull().rewind));
check('truncated ledger: buildExport refuses (LEDGER_WENT_BACKWARDS, code LEDGER_REWOUND)', /LEDGER WENT BACKWARDS .*refusing to export/.test(thrown(() => E.exportLedger({ format: 'csv', now: NOW })) ?? ''));
const tr = E.ledgerExportTool({ format: 'csv', now: NOW, rateLimit: false });
check('truncated ledger: the tool answers ok: false with the rewind and no rows', tr.ok === false && tr.rewind?.rewound && /WENT BACKWARDS/.test(tr.error) && !tr.csv, JSON.stringify(tr).slice(0, 300));
const ar = E.exportLedger({ format: 'csv', now: NOW, allowRewound: true });
check('truncated ledger: --allow-rewound exports it, with a warning in the header that says entries are missing', ar.export.rows.length === 8 && /NOT complete/.test(ar.export.header.ledger.warning) && /^# warning: the ledger went backwards/m.test(ar.data), ar.export.header.ledger.warning);
const rTrunc = cli(['ledger', 'export', '--format', 'csv']);
check('truncated ledger: the CLI exits 1 and names --allow-rewound', rTrunc.status === 1 && /WENT BACKWARDS/.test(rTrunc.stderr) && /--allow-rewound/.test(rTrunc.stderr) && !rTrunc.stdout, rTrunc.stderr.slice(0, 200));
const rAllow = cli(['ledger', 'export', '--format', 'csv', '--allow-rewound']);
check('truncated ledger: the CLI with --allow-rewound writes the export and a WARNING on stderr', rAllow.status === 0 && /^# warning: the ledger went backwards/m.test(rAllow.stdout) && /^WARNING: the ledger went backwards/m.test(rAllow.stderr), rAllow.stderr.slice(0, 200));
const rVerifyT = cli(['ledger', 'verify']);
check('truncated ledger: ledger verify exits 1 and says the ledger went backwards', rVerifyT.status === 1 && /LEDGER WENT BACKWARDS/.test(rVerifyT.stderr) && /copy of the head/.test(rVerifyT.stderr), rVerifyT.stderr.slice(0, 300));
const rVerifyJ = JSON.parse(cli(['ledger', 'verify', '--json']).stdout);
check('truncated ledger: ledger verify --json: ok false, chain_ok true, rewind.rewound true', rVerifyJ.ok === false && rVerifyJ.chain_ok === true && rVerifyJ.rewind.rewound === true);
writeLedger(entries); E._resetExportCache();


// the verified snapshot is cached while the file is unchanged (size, mtime, incremental head) and re-read after an append
E._resetExportCache();
const snap1 = E.verifiedSnapshot(), snap2 = E.verifiedSnapshot();
check('verifiedSnapshot: an unchanged ledger is parsed once (the cached entries are reused)', snap1.ok && snap1.entries === snap2.entries && snap2.count === entries.length);
const extra = add({ at: at(14, 10), day: '2026-11-14', kind: 'policy_denied', usd: 1, counterparty: R2, reasons: ['test append'], tool: 'tx', chain: 'base' });
writeLedger(entries); writeHead(extra);
const snap3 = E.verifiedSnapshot();
check('verifiedSnapshot: an appended entry is seen (the cache is keyed by size, mtime and head)', snap3.ok && snap3.count === entries.length && snap3.head === extra.hash && snap3.entries !== snap1.entries, `${snap3.count} ${snap3.head.slice(0, 8)}`);
entries.pop(); writeLedger(entries); writeHead(entries.at(-1)); E._resetExportCache();

console.log(failed ? `\n${failed} of ${passed + failed} ledger export checks FAILED` : `\nall ${passed} ledger export checks passed`);
process.exit(failed ? 1 : 0);
