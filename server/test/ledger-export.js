// Ledger export (ledgerexport.js, `leeway-mcp ledger export`, MCP tool ledger_export): CSV, JSON and PDF from a
// fixture ledger, refused for a tampered ledger, ranges, agent and spend filters, paging of the size-capped MCP tool,
// "approved by" for every kind of approval (policy, grant, session, mandate, owner approval, team votes, inferred for
// entries written before approvedBy), CSV injection, and PDF structure (header, objects, xref offsets, trailer). Offline.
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
const LOG = path.join(dir, 'ledger.jsonl');
const ENV = {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: LOG, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
};
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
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
// 1-2: a pre-approvedBy spend (0.9.0 format) right after an approval was used: approved_by inferred
add({ at: at(10, 9), day: '2026-11-10', kind: 'approval_decided', approval: 'A1B2C3D4E5F60718', paramsHash: 'p1', decision: 'approve', by: 'telegram' });
add({ at: at(10, 9, 1), day: '2026-11-10', kind: 'approval_used', approval: 'A1B2C3D4E5F60718', paramsHash: 'p1' });
const legacyApproved = spend(at(10, 9, 2), { usd: 30, cp: R1, tx: TX(2), action: { type: 'transfer', chain: 'base-sepolia', assets: ['native', 'eth'] } });
const legacyPolicy = spend(at(10, 12), { usd: 0.5, cp: 'api.weather.example', memo: 'x402 api.weather.example paid', meta: { tool: 'x402', chain: 'base-sepolia', asset: 'USDC' } });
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
fs.writeFileSync(LOG, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
const HEAD = entries.at(-1).hash;

const P = await import('../src/policy.js');
const E = await import('../src/ledgerexport.js');
const NOW = Date.parse('2026-11-15T12:00:00Z');
check('fixture ledger verifies', P.verifyLedger().ok && P.verifyLedger().head === HEAD, JSON.stringify(P.verifyLedger()));

/* ---------------- CSV ---------------- */
const csv = E.exportLedger({ format: 'csv', now: NOW }).data;
const lines = csv.split('\r\n').filter(Boolean);
const meta = lines.filter((l) => l.startsWith('#'));
const table = lines.filter((l) => !l.startsWith('#'));
const SPEC = 'time_utc,seq,kind,agent,chain,action,counterparty,asset,amount,usd_value,tx_hash,approved_by,policy_rules,entry_hash';
check('CSV: the columns are the spec (time, seq, kind, agent, chain, action, counterparty, asset, amount, USD value, tx hash, approved by, rules, entry hash)', table[0] === SPEC, table[0]);
check('CSV: one row per ledger entry', table.length === entries.length + 1, `${table.length - 1} rows`);
check('CSV: the header names the verified ledger head entry and hash', meta.some((l) => l.includes(`head entry ${entries.length} hash ${HEAD}`) && l.includes('hash chain verified')), meta.join(' | '));
check('CSV: the header names the range and filter, and the privacy note', meta.some((l) => /^# range \(UTC\): start of the ledger \.\. 2026-11-15T23:59:59\.999Z|^# range \(UTC\): start of the ledger \.\. 2026-11-15T12:00:00\.000Z/.test(l)) && meta.some((l) => /^# filter: agent all/.test(l)) && meta.some((l) => /counterparties and amounts/.test(l)), meta.join(' | '));
check('CSV: the footer says how to re-verify (leeway-mcp ledger verify / verify_ledger, the head hash)', /^# verify: run `leeway-mcp ledger verify` \(or the MCP tool verify_ledger\)/.test(meta.at(-2)) && meta.at(-2).includes(HEAD) && meta.at(-1) === `# end of export: head ${HEAD}`, meta.slice(-2).join(' | '));
const rowOf = (seq) => { const x = table.find((l) => l.split(',')[1] === String(seq)); return x; };
const parse = (l) => { const out = []; let cur = '', q = false; for (let i = 0; i < l.length; i++) { const c = l[i]; if (q) { if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; };
const col = (seq, name) => parse(rowOf(seq))[SPEC.split(',').indexOf(name)];
check('CSV: a legacy spend after an approval_used gets that approval, marked inferred, with the owner decision', col(legacyApproved.seq, 'approved_by') === 'approval:A1B2C3D4E5F60718 (approved by telegram) (inferred)', col(legacyApproved.seq, 'approved_by'));
check('CSV: a legacy spend with no approval before it reads "policy (inferred)"', col(legacyPolicy.seq, 'approved_by') === 'policy (inferred)', col(legacyPolicy.seq, 'approved_by'));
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

/* ---------------- JSON ---------------- */
const j = JSON.parse(E.exportLedger({ format: 'json', now: NOW }).data);
check('JSON: header (format, verified head, range), columns, rows, totals and footer', j.header.format === 'leeway-ledger-export/v1' && j.header.ledger.verified === true && j.header.ledger.head_hash === HEAD && j.header.ledger.head_seq === entries.length && j.columns.join(',') === SPEC && j.rows.length === entries.length && j.footer.head_hash === HEAD && /leeway-mcp ledger verify/.test(j.footer.verify));
const spends = entries.filter((e) => typeof e.valueUsd === 'number');
check('JSON: totals count the spends only', j.totals.spends === spends.length && j.totals.usd === Math.round(spends.reduce((a, e) => a + e.valueUsd, 0) * 100) / 100, JSON.stringify(j.totals).slice(0, 200));
check('JSON: totals per day, per counterparty and per agent', j.totals.by_day.find((d) => d.key === '2026-11-12')?.usd === 47 && j.totals.by_counterparty.find((c) => c.key === R2)?.usd === 52.5 && j.totals.by_agent.find((a) => a.key === 'alpha')?.spends === 3 && j.totals.by_agent.find((a) => a.key === '(none)')?.spends === 2, JSON.stringify(j.totals.by_agent));

/* ---------------- ranges and filters ---------------- */
const rng = E.buildExport({ since: '2026-11-11', until: '2026-11-12', now: NOW });
check('range: --since 2026-11-11 --until 2026-11-12 keeps both whole UTC days only', rng.rows.length > 0 && rng.rows.every((r) => r.time_utc >= '2026-11-11' && r.time_utc < '2026-11-13') && rng.header.range.since === '2026-11-11T00:00:00.000Z' && rng.header.range.until === '2026-11-12T23:59:59.999Z', JSON.stringify(rng.header.range));
const rel = E.buildExport({ since: '2d', now: NOW });
check('range: --since 2d is relative to now', rel.rows.length === 1 && rel.rows[0].seq === plain.seq, rel.rows.map((r) => r.seq).join(','));
const iso = E.buildExport({ since: '2026-11-12T10:00:00Z', until: '2026-11-12T10:02:30Z', now: NOW });
check('range: ISO timestamps bound to the minute', iso.rows.map((r) => r.seq).join(',') === [teamSpend.seq - 3, teamSpend.seq - 2, teamSpend.seq - 1].join(','), iso.rows.map((r) => r.seq).join(','));
const alpha = E.buildExport({ agent: 'alpha', now: NOW });
check('agent filter: only that agent\'s entries', alpha.rows.length > 0 && alpha.rows.every((r) => r.agent === 'alpha') && alpha.header.filter.agent === 'alpha', alpha.rows.map((r) => r.seq).join(','));
const sp = E.buildExport({ spendsOnly: true, now: NOW });
check('--spends: spend entries only (spend and mandate_used)', sp.rows.length === spends.length && sp.rows.every((r) => ['spend', 'mandate_used'].includes(r.kind)));
const thrown = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
check('range: a malformed bound is refused', /not a range bound/.test(thrown(() => E.buildExport({ since: 'last tuesday', now: NOW })) ?? ''));
check('range: since after until is refused', /range is empty/.test(thrown(() => E.buildExport({ since: '2026-11-14', until: '2026-11-12', now: NOW })) ?? ''));

/* ---------------- the MCP tool (in process): size cap and paging ---------------- */
const t1 = E.ledgerExportTool({ format: 'csv', maxRows: 4, now: NOW });
check('ledger_export: capped at max_rows, truncated with next_from_seq', t1.ok && t1.rows === 4 && t1.truncated && t1.next_from_seq === 5 && t1.rows_in_range === entries.length && /from_seq 5/.test(t1.note), JSON.stringify({ ...t1, csv: undefined }));
const t2 = E.ledgerExportTool({ format: 'json', fromSeq: t1.next_from_seq, maxRows: 500, now: NOW });
check('ledger_export: from_seq continues where the last page stopped', t2.ok && !t2.truncated && t2.json.rows[0].seq === 5 && t2.json.rows.length === entries.length - 4);
const t3 = E.ledgerExportTool({ format: 'csv', maxBytes: 2500, now: NOW });
check('ledger_export: capped by size too', t3.ok && t3.truncated && Buffer.byteLength(t3.csv) <= 2500 && t3.rows > 0, `${t3.rows} rows, ${Buffer.byteLength(t3.csv)} bytes`);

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
const out = path.join(dir, 'export.pdf');
const r1 = cli(['ledger', 'export', '--format', 'pdf', '--out', out]);
check('CLI: ledger export --format pdf --out writes a PDF and names the head', r1.status === 0 && fs.readFileSync(out).subarray(0, 8).toString() === '%PDF-1.4' && r1.stderr.includes(HEAD), r1.stderr);
const r2 = cli(['ledger', 'export', '--format', 'csv', '--agent', 'beta', '--spends']);
check('CLI: ledger export --format csv --agent beta --spends to stdout', r2.status === 0 && r2.stdout.split('\r\n').filter((l) => l && !l.startsWith('#')).length === 3, r2.stderr || r2.stdout.slice(0, 200));
const r3 = cli(['ledger', 'verify']);
check('CLI: ledger verify reports the same head', r3.status === 0 && r3.stdout.includes(HEAD), r3.stdout + r3.stderr);
const r4 = cli(['ledger', 'export', '--format', 'xml']);
check('CLI: an unknown format is a usage error', r4.status === 1 && /csv\|json\|pdf/.test(r4.stderr));

/* ---------------- the MCP tool over stdio, read-only, in READ_TOOLS ---------------- */
const { READ_TOOLS, PROFILES } = await import('../src/profiles.js');
check('ledger_export is a read-only tool in every profile', READ_TOOLS.includes('ledger_export') && PROFILES.readonly.includes('ledger_export') && PROFILES.payments.includes('ledger_export') && PROFILES.full.includes('ledger_export'));
const client = new Client({ name: 'leeway-export-test', version: '0.0.1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER], env: { ...process.env, LEEWAY_PROFILE: 'readonly' } }));
const { tools } = await client.listTools();
const tool = tools.find((t) => t.name === 'ledger_export');
check('MCP: ledger_export is listed under the readonly profile with readOnlyHint', tool?.annotations?.readOnlyHint === true && tools.length === 25, String(tools.length));
const callTool = async (args) => JSON.parse((await client.callTool({ name: 'ledger_export', arguments: args })).content[0].text);
const m1 = await callTool({ format: 'json', max_rows: 3, since: '2026-11-01' });
check('MCP: ledger_export pages (max_rows 3) and returns the head', m1.ok && m1.rows === 3 && m1.truncated && m1.next_from_seq === 4 && m1.head.hash === HEAD && m1.json.rows.length === 3, JSON.stringify(m1).slice(0, 300));

/* ---------------- a tampered ledger is refused everywhere ---------------- */
const bad = entries.map((e) => ({ ...e }));
bad[5].valueUsd = 1.25; // edited after the fact: its hash no longer matches
fs.writeFileSync(LOG, bad.map((e) => JSON.stringify(e)).join('\n') + '\n');
check('tampered ledger: exportLedger refuses and names the first bad entry', /LEDGER FAILS VERIFICATION at entry 6 .*refusing to export/.test(thrown(() => E.exportLedger({ format: 'csv', now: NOW })) ?? ''));
const tp = E.ledgerExportTool({ format: 'csv', now: NOW });
check('tampered ledger: the tool answers ok: false with the reason', tp.ok === false && tp.firstBadSeq === 6 && /refusing to export/.test(tp.error));
const mt = await callTool({ format: 'csv' });
check('tampered ledger: the MCP tool refuses over stdio too', mt.ok === false && /LEDGER FAILS VERIFICATION/.test(mt.error), JSON.stringify(mt).slice(0, 200));
await client.close();
const out2 = path.join(dir, 'tampered.csv');
const r5 = cli(['ledger', 'export', '--format', 'csv', '--out', out2]);
check('tampered ledger: the CLI exits 1 and writes nothing', r5.status === 1 && /LEDGER FAILS VERIFICATION/.test(r5.stderr) && !fs.existsSync(out2), r5.stderr);
const r6 = cli(['ledger', 'verify']);
check('tampered ledger: ledger verify exits 1', r6.status === 1 && /entry 6/.test(r6.stderr));

console.log(failed ? `\n${failed} of ${passed + failed} ledger export checks FAILED` : `\nall ${passed} ledger export checks passed`);
process.exit(failed ? 1 : 0);
