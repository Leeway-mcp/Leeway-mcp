// Ledger export, 1.4.0 additions (ledgerexport.js, `leeway-mcp ledger export` / `ledger verify-export`): the v2 columns
// (decision, approval method: passphrase / passkey / telegram / session / team, screening, chain status), decimal USD
// values without float rounding or exponents and their exact totals, formula-injection guards on every text cell,
// NDJSON, --from / --to, --allow-broken (a ledger that fails verification exported with every row marked, the CLI only;
// the MCP tool still refuses), and the signed manifest: built, signed with the issuer or owner key, checked against the
// file, the pinned key, an owner key document and a copy of the ledger, and written next to --out by the CLI. Offline.
import { spawnSync } from 'node:child_process';
import crypto, { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-exportm-'));
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-exportm-out-'));
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-exportm-keys-'));
const LOG = path.join(dir, 'ledger.jsonl'), HEADF = path.join(dir, 'ledger.head.json');
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER') delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: LOG, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'), LEEWAY_VERIFIED_ISSUER_KEY_FILE: path.join(keyDir, 'issuer-key.json'),
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const thrown = (fn) => { try { fn(); return null; } catch (e) { return e; } };

/* ---------------- the fixture ledger, with the ledger's own hash chain ---------------- */
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const GENESIS = '0'.repeat(64);
const entries = [];
const add = (body) => {
  const e = { seq: entries.length + 1, ...body, prev: entries.at(-1)?.hash ?? GENESIS };
  const { hash, ...rest } = e;
  e.hash = createHash('sha256').update(canonical(rest)).digest('hex');
  entries.push(e);
  return e;
};
const at = (d, h, m = 0) => `2026-11-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;
const TX = (n) => '0x' + String(n).repeat(64).slice(0, 64);
const R1 = '0x1111111111111111111111111111111111111111', LISTED = '0x5aac0000000000000000000000000000000000a1';
const SCREENED = { on: true, lists: [{ list: 'OFAC SDN', date: '2026-12-02', digest: '6ec2fbc563843e93' }] };
const spend = (t, o) => add({ at: t, day: t.slice(0, 10), valueUsd: o.usd, counterparty: o.cp ?? R1, memo: `tx ${o.tx ?? TX(1)} on base`, ...(o.session && { session: o.session }), approvedBy: o.by ?? 'policy', ...(o.approval && { approval: o.approval }), chain: 'base', tool: 'tx', asset: 'USDC', amount: o.amount ?? String(o.usd), ...(o.agent && { agentId: o.agent }), ...(o.screened && { screened: o.screened }) });
add({ at: at(10, 8), day: '2026-11-10', kind: 'approval_requested', approval: 'A1B2C3D4E5F60718', usd: 30, counterparty: R1 });
add({ at: at(10, 8, 1), day: '2026-11-10', kind: 'approval_decided', approval: 'A1B2C3D4E5F60718', paramsHash: 'p1', decision: 'approve', by: 'cli', proof: { via: 'owner', sig: 'c2ln' } });
add({ at: at(10, 8, 2), day: '2026-11-10', kind: 'approval_used', approval: 'A1B2C3D4E5F60718', paramsHash: 'p1' });
const sPass = spend(at(10, 8, 3), { usd: 30, by: 'approval:A1B2C3D4E5F60718', approval: 'A1B2C3D4E5F60718', tx: TX(2), screened: SCREENED });
add({ at: at(10, 9), day: '2026-11-10', kind: 'approval_decided', approval: 'B1B2C3D4E5F60718', paramsHash: 'p2', decision: 'approve', by: 'decision-link', passkey: { cred: 'ab'.repeat(16), signCount: 3 } });
const sKey = spend(at(10, 9, 1), { usd: 4, by: 'approval:B1B2C3D4E5F60718', tx: TX(3) });
add({ at: at(10, 10), day: '2026-11-10', kind: 'approval_decided', approval: 'C1B2C3D4E5F60718', paramsHash: 'p3', decision: 'approve', by: 'telegram:42', proof: { via: 'telegram', sig: 'dGc=' } });
const sTg = spend(at(10, 10, 1), { usd: 2.5, by: 'approval:C1B2C3D4E5F60718', tx: TX(4) });
const sSess = spend(at(11, 9), { usd: 1, by: 'session:S00000000000000AA', session: 'S00000000000000AA', cp: 'api.data.example', tx: TX(5) });
const sTiny = spend(at(11, 10), { usd: 1e-7, cp: '=HYPERLINK("http://evil")', amount: '0.0000001', screened: SCREENED });
const sPlus = spend(at(11, 11), { usd: 0.1, cp: '+1-2', agent: '@evil' });
const sMinus = spend(at(11, 12), { usd: 0.2, cp: '-5' });
const denied = add({ at: at(12, 9), day: '2026-11-12', kind: 'policy_denied', usd: 5, counterparty: LISTED, reasons: ['sanctioned address (OFAC SDN, list dated 2026-12-02)'], sanctioned: [{ address: LISTED, list: 'OFAC SDN', list_date: '2026-12-02' }], tool: 'tx', chain: 'base' });
const ownerDeny = add({ at: at(12, 10), day: '2026-11-12', kind: 'approval_decided', approval: 'D1B2C3D4E5F60718', paramsHash: 'p4', decision: 'deny', by: 'telegram:42' });
const sOff = spend(at(12, 11), { usd: 0.7, screened: { on: false } });
const writeLedger = (lines) => fs.writeFileSync(LOG, lines.join('\n') + '\n');
writeLedger(entries.map((e) => JSON.stringify(e)));
fs.writeFileSync(HEADF, JSON.stringify({ seq: entries.length, hash: entries.at(-1).hash, at: entries.at(-1).at }));
const HEAD = entries.at(-1).hash;
const NOW = Date.parse('2026-11-15T12:00:00Z');

const P = await import('../src/policy.js');
const E = await import('../src/ledgerexport.js');
check('fixture ledger verifies', P.verifyLedger().ok && P.verifyLedger().head === HEAD, JSON.stringify(P.verifyLedger()));

/* ---------------- decimals ---------------- */
check('decimalString: plain decimals, never an exponent', E.decimalString(1e-7) === '0.0000001' && E.decimalString(1.5e21) === '1500000000000000000000' && E.decimalString(0.1) === '0.1' && E.decimalString(123) === '123' && E.decimalString(-0) === '0' && E.decimalString(2.5e-10) === '0.00000000025' && E.decimalString(-1e-7) === '-0.0000001' && E.decimalString(NaN) === '' && E.decimalString('1') === '');
check('sumDecimal: exact (0.1 + 0.2 is 0.3, not 0.30000000000000004)', E.sumDecimal([0.1, 0.2]) === '0.3' && E.sumDecimal(['1.25', '2.75', 1e-7]) === '4.0000001' && E.sumDecimal([]) === '0' && E.sumDecimal([0.3, -0.1]) === '0.2' && 0.1 + 0.2 !== 0.3);

// cents for the PDF and the rounded totals: half-up from the exact decimal, never a float step (RT-15 B-P3-2)
check('centsHalfUp: decimal half-up to cents (1.005 is 1.01 and 2.675 is 2.68, where float rounding gives 1.00 and 2.67)', E.centsHalfUp('1.005') === '1.01' && E.centsHalfUp('2.675') === '2.68' && E.centsHalfUp(1.005) === '1.01' && (1.005).toFixed(2) === '1.00' && (2.675).toFixed(2) === '2.67' && E.centsHalfUp('0.0049999') === '0.00' && E.centsHalfUp('0.005') === '0.01' && E.centsHalfUp('-0.005') === '-0.01' && E.centsHalfUp('-0.004') === '0.00' && E.centsHalfUp('38.5000001') === '38.50' && E.centsHalfUp('0') === '0.00' && E.centsHalfUp(1e-7) === '0.00' && E.centsHalfUp('12') === '12.00' && E.centsHalfUp('999999999999999999.995') === '1000000000000000000.00' && E.centsHalfUp('x') === '0.00');

/* ---------------- v2 columns ---------------- */
const x = E.buildExport({ now: NOW });
const row = (e) => x.rows.find((r) => r.seq === e.seq);
check('v3: the format is leeway-ledger-export/v3; v1\'s 14 columns come first, then v2\'s 4, unchanged, then http_method and body_sha256', x.header.format === 'leeway-ledger-export/v3' && E.COLUMNS.slice(0, 14).join(',') === 'time_utc,seq,kind,agent,chain,action,counterparty,asset,amount,usd_value,tx_hash,approved_by,policy_rules,entry_hash' && E.COLUMNS.slice(14, 18).join(',') === 'decision,approval_method,screening,chain_status' && E.COLUMNS.slice(18).join(',') === 'http_method,body_sha256' && E.COLUMNS_V2.join(',') === E.COLUMNS.slice(0, 18).join(','));
check('approval method: an owner approval signed with the owner key reads "passphrase"', row(sPass).approval_method === 'passphrase' && row(sPass).approved_by === 'approval:A1B2C3D4E5F60718 (approved by cli)', JSON.stringify(row(sPass)));
check('approval method: a passkey approval reads "passkey"; a Telegram one "telegram"', row(sKey).approval_method === 'passkey' && row(sTg).approval_method === 'telegram', `${row(sKey).approval_method} / ${row(sTg).approval_method}`);
check('approval method: a budget session spend reads "session", a spend within limits "policy"', row(sSess).approval_method === 'session' && row(sTiny).approval_method === 'policy');
check('approval method: the approval_decided rows carry it too; an owner denial names its channel', x.rows.find((r) => r.seq === 2).approval_method === 'passphrase' && row(ownerDeny).approval_method === 'telegram' && row(ownerDeny).decision === 'denied');
check('decision: allowed for spends, denied for policy denials, approved for owner approvals, needs approval for requests', row(sPass).decision === 'allowed' && row(denied).decision === 'denied' && x.rows.find((r) => r.seq === 2).decision === 'approved' && x.rows.find((r) => r.seq === 1).decision === 'needs approval');
check('screening: the lists a spend was screened against; the listed address of a refusal; "off"; empty when not recorded', row(sPass).screening === 'OFAC SDN 2026-12-02' && row(denied).screening === `LISTED ${LISTED} (OFAC SDN 2026-12-02)` && row(sOff).screening === 'off' && row(sKey).screening === '', JSON.stringify([row(sPass).screening, row(denied).screening, row(sOff).screening]));
check('chain status: "verified" on every row of a verified ledger', x.rows.every((r) => r.chain_status === 'verified'));
check('the tx hash, chain, asset and amount of each spend are in the row', row(sPass).tx_hash === TX(2) && row(sPass).chain === 'base' && row(sPass).asset === 'USDC' && row(sPass).amount === '30');

/* ---------------- CSV: decimals, totals, injection ---------------- */
const csv = E.exportLedger({ format: 'csv', now: NOW }).data;
const lines = csv.split('\r\n').filter(Boolean);
const table = lines.filter((l) => !l.startsWith('#'));
const parse = (l) => { const out = []; let cur = '', q = false; for (let i = 0; i < l.length; i++) { const c = l[i]; if (q) { if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; };
const cols = table[0].split(',');
const col = (e, name) => parse(table.find((l) => parse(l)[1] === String(e.seq)))[cols.indexOf(name)];
check('CSV: a tiny USD value is a plain decimal (0.0000001), not 1e-7', col(sTiny, 'usd_value') === '0.0000001' && col(sTiny, 'amount') === '0.0000001', col(sTiny, 'usd_value'));
const expected = '38.5000001'; // 30 + 4 + 2.5 + 1 + 0.0000001 + 0.1 + 0.2 + 0.7, exactly
check('CSV: the header total is the exact decimal sum of the USD cells', lines.some((l) => l.startsWith('# rows:') && l.includes(`total USD ${expected}`)) && x.totals.usd_exact === expected && E.sumDecimal(table.slice(1).filter((l) => ['spend', 'mandate_used'].includes(parse(l)[2])).map((l) => parse(l)[cols.indexOf('usd_value')])) === expected, lines.find((l) => l.startsWith('# rows:')));
check('CSV injection: text cells starting with = + - @ get a leading \'', col(sTiny, 'counterparty') === '\'=HYPERLINK("http://evil")' && col(sPlus, 'counterparty') === "'+1-2" && col(sMinus, 'counterparty') === "'-5" && col(sPlus, 'agent') === "'@evil", [col(sTiny, 'counterparty'), col(sPlus, 'counterparty'), col(sMinus, 'counterparty'), col(sPlus, 'agent')].join(' | '));
check('CSV injection: no raw cell of the file starts with = + - @ (numbers aside)', table.slice(1).every((l) => parse(l).every((c) => !/^[=+\-@]/.test(c) || /^-?\d+(\.\d+)?$/.test(c))));
// the formula guard looks past leading whitespace and knows the fullwidth = + - @ (RT-15 B-P3-1)
const guardCases = [' =1+1', '\u00a0=1+1', '\u3000+1', '\t=1', '  \u00a0 @x', '\ufeff=1', '\uff1d1+1', '\uff0b1', '\uff0d1', '\uff20x', ' \u3000\uff1d1', '\r=1'];
const xg = structuredClone(x);
guardCases.forEach((v, i) => { xg.rows[i].counterparty = v; xg.rows[i].asset = `${v}A`; });
const gTable = E.toCsv(xg).split('\r\n').filter((l) => l && !l.startsWith('#')).slice(1).map(parse);
check('CSV injection: whitespace (\\s, U+00A0, U+3000, BOM) before = + - @ and the fullwidth \uff1d \uff0b \uff0d \uff20 get the leading \'', guardCases.every((v, i) => gTable[i][cols.indexOf('counterparty')] === `'${v}` && gTable[i][cols.indexOf('asset')] === `'${v}A`), gTable.slice(0, guardCases.length).map((c) => JSON.stringify(c[cols.indexOf('counterparty')])).join(' '));
const plain = ['a=1', ' 1+1', '\u00a0x', 'x\uff1d1', '0x12', '1-2'];
const xp = structuredClone(x);
plain.forEach((v, i) => { xp.rows[i].counterparty = v; });
const pTable = E.toCsv(xp).split('\r\n').filter((l) => l && !l.startsWith('#')).slice(1).map(parse);
check('CSV injection: text that does not start a formula (after whitespace) is left as it is', plain.every((v, i) => pTable[i][cols.indexOf('counterparty')] === v), pTable.slice(0, plain.length).map((c) => JSON.stringify(c[cols.indexOf('counterparty')])).join(' '));
const mg = E.toCsv(E.buildExport({ agent: '\u3000\uff1d1', now: NOW })).split('\r\n').find((l) => l.startsWith('# filter:'));
check('CSV: a # line value gets the same guard (whitespace, then a fullwidth =)', mg === "# filter: agent '\u3000\uff1d1 | every entry kind", JSON.stringify(mg));
check('CSV: dates are ISO 8601 UTC', table.slice(1).every((l) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(parse(l)[0])));

/* ---------------- PDF amounts from the exact decimals (RT-15 B-P3-2) ---------------- */
check('totals: usd is usd_exact rounded half-up to cents, per day, counterparty and agent too', x.totals.usd === Number(E.centsHalfUp(x.totals.usd_exact)) && [...x.totals.by_day, ...x.totals.by_counterparty, ...x.totals.by_agent].every((g) => g.usd === Number(E.centsHalfUp(g.usd_exact))));
const pdfText = (buf) => Buffer.from(buf).toString('latin1');
const xc = structuredClone(x);
xc.totals.usd_exact = '1.005'; xc.totals.by_day[0].usd_exact = '2.675'; xc.totals.by_day[0].usd = 2.67; xc.rows[3].usd_value = 1.005;
const pc = pdfText(E.toPdf(xc, { now: NOW }));
check('PDF: the total, the per-day table and a row value come from the exact decimals, rounded half-up ($1.01, $2.68, 1.01)', /total \$1\.01/.test(pc) && /\$2\.68/.test(pc) && !/\$2\.67/.test(pc) && /\b1\.01\b/.test(pc) && !/total \$1\.00/.test(pc));

/* ---------------- parked requests: the recorded reason fills policy_rules (review 1.5.0 P3) ---------------- */
{
  const [withWhy, without] = E.exportRows([
    { seq: 1, at: at(13, 9), kind: 'approval_requested', approval: 'E1B2C3D4E5F60718', usd: 3, counterparty: R1, reasons: ['policy rule "park-new": needs_approval', 'above the per-tx limit'] },
    { seq: 2, at: at(13, 10), kind: 'approval_requested', approval: 'F1B2C3D4E5F60718', usd: 3, counterparty: R1 },
  ]).map((x) => x.row);
  check('export: a parked request\'s recorded reasons fill policy_rules; an entry written before 1.5.0 (no reasons) keeps it empty', withWhy.policy_rules === 'policy rule "park-new": needs_approval | above the per-tx limit' && withWhy.decision === 'needs approval' && without.policy_rules === '' && without.approved_by === 'requested F1B2C3D4E5F60718', JSON.stringify([withWhy.policy_rules, without.policy_rules]));
}

/* ---------------- NDJSON ---------------- */
const nd = E.exportLedger({ format: 'ndjson', now: NOW }).data.trimEnd().split('\n').map((l) => JSON.parse(l));
check('NDJSON: header (with columns), one row per entry (columns in order), totals, footer', nd[0].type === 'header' && nd[0].format === 'leeway-ledger-export/v3' && nd[0].columns.join(',') === E.COLUMNS.join(',') && nd.filter((o) => o.type === 'row').length === entries.length && nd.at(-2).type === 'totals' && nd.at(-1).type === 'footer' && nd.at(-1).head_hash === HEAD && JSON.stringify(Object.keys(nd[1])) === JSON.stringify(['type', ...E.COLUMNS]));

/* ---------------- the manifest, in process ---------------- */
const fpOf = (key) => { const der = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }); return createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g).join(':'); };
const pubOf = (key) => crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
const issuer = crypto.generateKeyPairSync('ed25519').privateKey, owner = crypto.generateKeyPairSync('ed25519').privateKey, other = crypto.generateKeyPairSync('ed25519').privateKey;
const ex = E.exportLedger({ format: 'csv', now: NOW });
const signed = E.signManifest(E.buildManifest(ex.export, ex.data, { format: 'csv', file: '/x/november.csv', now: NOW }), issuer, 'issuer');
check('manifest: file name, SHA-256 and size of the export, the ledger head, range, filter, rows and exact total; the signer inside the signed payload', signed.payload.type === 'leeway.ledger.export-manifest' && signed.payload.export.file === 'november.csv' && signed.payload.export.sha256 === createHash('sha256').update(ex.data).digest('hex') && signed.payload.export.bytes === Buffer.byteLength(ex.data) && signed.payload.ledger.head_hash === HEAD && signed.payload.ledger.head_seq === entries.length && signed.payload.ledger.verified === true && signed.payload.totals.usd === expected && signed.payload.signer.role === 'issuer' && signed.payload.signer.fingerprint === fpOf(issuer), JSON.stringify(signed.payload).slice(0, 300));
const verify = (env, data, o) => E.verifyExportManifest(env, data, o);
const v1 = await verify(signed, ex.data, { key: fpOf(issuer) });
check('verify: the export against its manifest, signer pinned: valid (file, signature and key pass; no ledger copy: skipped)', v1.ok && v1.verdict === 'valid' && v1.checks.find((c) => c.id === 'file').status === 'pass' && v1.checks.find((c) => c.id === 'signature').status === 'pass' && v1.checks.find((c) => c.id === 'key').status === 'pass' && v1.checks.find((c) => c.id === 'ledger').status === 'skip', JSON.stringify(v1.checks));
const v2 = await verify(signed, ex.data.replace('0.0000001', '0.0000002'), { key: fpOf(issuer) });
check('verify: one changed byte in the export fails the file check', !v2.ok && v2.checks.find((c) => c.id === 'file').status === 'fail');
const v3 = await verify({ ...signed, payload: { ...signed.payload, rows: signed.payload.rows - 1 } }, ex.data, { key: fpOf(issuer) });
check('verify: a manifest field changed after signing fails the signature', !v3.ok && v3.checks.find((c) => c.id === 'signature').status === 'fail');
const v4 = await verify(signed, ex.data, { key: fpOf(other) });
check('verify: signed by another key than the pinned one fails', !v4.ok && v4.checks.find((c) => c.id === 'key').status === 'fail');
const forged = E.signManifest({ ...signed.payload, signer: undefined }, other, 'issuer');
check('verify: a manifest re-signed by another key, the pinned key given, fails', !(await verify(forged, ex.data, { key: fpOf(issuer) })).ok);
check('verify: signed by the pinned key: anchored', v1.anchored === true);
const v5 = await verify(signed, ex.data, {});
check('verify: a self-signed manifest, no key pinned: invalid (nothing anchors the key), and the message names --allow-unpinned', !v5.ok && v5.verdict === 'invalid' && !v5.anchored && v5.checks.find((c) => c.id === 'key').status === 'fail' && /--allow-unpinned/.test(v5.checks.find((c) => c.id === 'key').detail));
const v5u = await verify(signed, ex.data, { allowUnpinned: true });
check('verify --allow-unpinned: no key pinned is a warning labelled UNPINNED, not a pass; anchored false', v5u.ok && v5u.verdict === 'valid-with-warnings' && v5u.anchored === false && v5u.checks.find((c) => c.id === 'key').status === 'warn' && /^UNPINNED/.test(v5u.checks.find((c) => c.id === 'key').detail));
const unsigned = E.signManifest(E.buildManifest(ex.export, ex.data, { format: 'csv', now: NOW }), null);
const v6 = await verify(unsigned, ex.data, {});
check('verify: an unsigned manifest is invalid, even with a key pinned', !v6.ok && unsigned.signature === null && v6.checks.find((c) => c.id === 'signature').status === 'fail' && !(await verify(unsigned, ex.data, { key: fpOf(issuer) })).ok);
check('verify: an unsigned manifest\'s remedy is a signed re-export (--sign owner), not pinning a key', /--sign owner/.test(v6.checks.find((c) => c.id === 'signature').detail) && !/Pin the owner's key/.test(v6.checks.find((c) => c.id === 'signature').detail), v6.checks.find((c) => c.id === 'signature').detail);
const v6u = await verify(unsigned, ex.data, { allowUnpinned: true });
check('verify --allow-unpinned: an unsigned manifest: the file check passes, the signature is an UNPINNED warning', v6u.ok && v6u.verdict === 'valid-with-warnings' && !v6u.anchored && v6u.checks.find((c) => c.id === 'signature').status === 'warn' && /^UNPINNED/.test(v6u.checks.find((c) => c.id === 'signature').detail));
// the owner's key document lists the issuer key: accepted with the owner key pinned; revoked: refused
const { signKeyDocument } = await import('../src/verified.js');
const keyEntry = (k, role) => ({ alg: 'Ed25519', public_key: pubOf(k), fingerprint: fpOf(k), role, valid_from: '2026-01-01T00:00:00.000Z', valid_until: null });
const docPayload = (revoked = []) => ({ type: 'leeway.verified.keys', version: 1, id: 'lk_0123456789abcdef', issued_at: '2026-11-01T00:00:00.000Z', owner: { alg: 'Ed25519', public_key: pubOf(owner), fingerprint: fpOf(owner) }, keys: [keyEntry(owner, 'owner'), keyEntry(issuer, 'issuer')], revoked });
const keysDoc = signKeyDocument(docPayload(), owner);
const v7 = await verify(signed, ex.data, { key: fpOf(owner), keys: JSON.stringify(keysDoc), now: NOW });
check('verify: an issuer key listed in the owner\'s key document, the owner key pinned: pass', v7.ok && v7.verdict === 'valid' && v7.checks.find((c) => c.id === 'key').status === 'pass', JSON.stringify(v7.checks.find((c) => c.id === 'key')));
check('verify: the key line reads "an issuer key" (not "a issuer")', / is an issuer key in force/.test(v7.checks.find((c) => c.id === 'key').detail) && !/ a issuer/.test(v7.checks.find((c) => c.id === 'key').detail), v7.checks.find((c) => c.id === 'key').detail);
const revokedDoc = signKeyDocument(docPayload([{ fingerprint: fpOf(issuer), revoked_at: '2026-11-02T00:00:00.000Z' }]), owner);
const v8 = await verify(signed, ex.data, { key: fpOf(owner), keys: revokedDoc, now: NOW });
check('verify: an issuer key the owner revoked fails', !v8.ok && /revoked/.test(v8.checks.find((c) => c.id === 'key').detail));
const v9 = await verify(signed, ex.data, { key: fpOf(other), keys: keysDoc, now: NOW });
check('verify: a key document signed by another owner than the pinned one fails', !v9.ok && v9.checks.find((c) => c.id === 'key').status === 'fail');
const v9b = await verify(signed, ex.data, { keys: keysDoc, now: NOW });
check('verify: a key document that lists the signer but no owner key pinned (--keys without --key): invalid', !v9b.ok && !v9b.anchored && v9b.checks.find((c) => c.id === 'key').status === 'fail');
const v9c = await verify(signed, ex.data, { keys: keysDoc, now: NOW, allowUnpinned: true });
check('verify --allow-unpinned: the same is an UNPINNED warning', v9c.ok && v9c.verdict === 'valid-with-warnings' && !v9c.anchored && /^UNPINNED/.test(v9c.checks.find((c) => c.id === 'key').detail));
check('verify: an issuer key in the key document of the pinned owner: anchored', v7.anchored === true);
const ownerSigned = E.signManifest(E.buildManifest(ex.export, ex.data, { format: 'csv', now: NOW }), owner, 'owner');
check('verify: a manifest signed with the owner key itself, owner key pinned: pass', (await verify(ownerSigned, ex.data, { key: pubOf(owner) })).verdict === 'valid');
// a copy of the ledger: it must hold the head the manifest names
const ledgerText = fs.readFileSync(LOG, 'utf8');
const v10 = await verify(signed, ex.data, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: the ledger copy verifies and holds the manifest\'s head', v10.ok && v10.checks.find((c) => c.id === 'ledger').status === 'pass', JSON.stringify(v10.checks.find((c) => c.id === 'ledger')));
const v11 = await verify(signed, ex.data, { key: fpOf(issuer), ledger: entries.slice(0, 5).map((e) => JSON.stringify(e)).join('\n') });
check('verify --ledger: a shorter ledger copy fails', !v11.ok && v11.checks.find((c) => c.id === 'ledger').status === 'fail');
const alt = entries.map((e) => ({ ...e })); alt[3].valueUsd = 31;
check('verify --ledger: an edited ledger copy fails', !(await verify(signed, ex.data, { key: fpOf(issuer), ledger: alt.map((e) => JSON.stringify(e)).join('\n') })).ok);

/* ---------------- --ledger: the export is rebuilt from the ledger copy and compared (RT-15 B-P1-1) ---------------- */
const st0 = (v, id) => v.checks.find((c) => c.id === id)?.status;
check('manifest v2: version 2 and rows_sha256 over the [seq, entry_hash] pairs of the rows, in order', signed.payload.version === 2 && signed.payload.rows_sha256 === createHash('sha256').update(JSON.stringify(ex.export.rows.map((r) => [r.seq, r.entry_hash]))).digest('hex') && signed.payload.rows_sha256 === E.rowsDigest(ex.export.rows));
check('verify --ledger: the rebuilt export is the file byte for byte; rows_sha256 and the totals match (all pass, valid)', v10.verdict === 'valid' && st0(v10, 'rows') === 'pass' && st0(v10, 'rows-digest') === 'pass' && st0(v10, 'totals') === 'pass', JSON.stringify(v10.checks.filter((c) => c.status !== 'pass')));
check('verify without --ledger: rows "skip", saying the numbers are only as trustworthy as the signing key', st0(v1, 'rows') === 'skip' && /only as trustworthy/.test(v1.checks.find((c) => c.id === 'rows').detail));
// a re-signed manifest over an edited file: the signer holds the issuer key, so file, signature and key pass
const resign = (data, xo = ex.export, format = 'csv', key = issuer) => E.signManifest(E.buildManifest(xo, data, { format, now: NOW }), key, 'issuer');
const lowered = ex.data.replace(`,30,${TX(2)}`, `,3,${TX(2)}`);
const vLow = await verify(resign(lowered), lowered, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a lowered USD value in a re-signed CSV fails "rows" and names usd_value (file, signature, key pass)', lowered !== ex.data && !vLow.ok && st0(vLow, 'file') === 'pass' && st0(vLow, 'key') === 'pass' && st0(vLow, 'rows') === 'fail' && /usd_value/.test(vLow.checks.find((c) => c.id === 'rows').detail), JSON.stringify(vLow.checks.find((c) => c.id === 'rows')));
const vLowNoLedger = await verify(resign(lowered), lowered, { key: fpOf(issuer) });
check('verify without --ledger: the same re-signed file passes (the documented limit: the key holder is trusted)', vLowNoLedger.ok && st0(vLowNoLedger, 'rows') === 'skip');
// the edited rows and totals rendered by the export code itself, and a manifest made for them
const doctor = (mut) => { const x2 = structuredClone(ex.export); mut(x2); const tot = E.sumDecimal(x2.rows.filter((r) => ['spend', 'mandate_used'].includes(r.kind)).map((r) => r.usd_value)); x2.totals.usd_exact = tot; return x2; };
for (const [name, mut, col] of [
  ['counterparty', (x2) => { x2.rows.find((r) => r.seq === sKey.seq).counterparty = R1.replace('1111', '2222'); }, 'counterparty'],
  ['amount', (x2) => { x2.rows.find((r) => r.seq === sPass.seq).amount = '3'; }, 'amount'],
  ['asset', (x2) => { x2.rows.find((r) => r.seq === sPass.seq).asset = 'DAI'; }, 'asset'],
  ['entry hash', (x2) => { x2.rows.find((r) => r.seq === sTg.seq).entry_hash = 'f'.repeat(64); }, 'entry_hash'],
  ['seq', (x2) => { x2.rows.find((r) => r.seq === sTg.seq).seq = 99; }, 'seq'],
]) {
  for (const format of ['csv', 'json', 'ndjson']) {
    const x2 = doctor(mut);
    const data = format === 'csv' ? E.toCsv(x2) : format === 'json' ? E.toJson(x2) : E.toNdjson(x2);
    const v = await verify(resign(data, x2, format), data, { key: fpOf(issuer), ledger: ledgerText });
    check(`verify --ledger: a changed ${name} in a re-signed ${format.toUpperCase()} export fails "rows"${col ? ` (names ${col})` : ''}`, !v.ok && st0(v, 'rows') === 'fail' && new RegExp(col).test(v.checks.find((c) => c.id === 'rows').detail), JSON.stringify(v.checks.find((c) => c.id === 'rows')));
  }
}
const xDrop = doctor((x2) => { x2.rows = x2.rows.filter((r) => r.seq !== sPass.seq); x2.header.rows = x2.rows.length; x2.totals.spends--; });
const dDrop = E.toCsv(xDrop), vDrop = await verify(resign(dDrop, xDrop), dDrop, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a row left out of a re-signed export fails rows, rows_sha256 and totals', !vDrop.ok && st0(vDrop, 'rows') === 'fail' && st0(vDrop, 'rows-digest') === 'fail' && st0(vDrop, 'totals') === 'fail', JSON.stringify(vDrop.checks.filter((c) => c.status === 'fail').map((c) => c.id)));
const mTot = resign(ex.data); mTot.payload.totals = { ...mTot.payload.totals, usd: '12' };
const vTot = await verify(E.signManifest({ ...mTot.payload, signer: undefined }, issuer, 'issuer'), ex.data, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: manifest totals that are not the ledger\'s fail "totals" (the file itself unchanged)', !vTot.ok && st0(vTot, 'totals') === 'fail' && st0(vTot, 'rows') === 'pass');
const mDig = resign(ex.data); mDig.payload.rows_sha256 = 'a'.repeat(64);
const vDig = await verify(E.signManifest({ ...mDig.payload, signer: undefined }, issuer, 'issuer'), ex.data, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a rows_sha256 that names other rows fails "rows-digest"', !vDig.ok && st0(vDig, 'rows-digest') === 'fail');
const mNoDig = resign(ex.data); delete mNoDig.payload.rows_sha256;
check('verify: a v2 manifest without rows_sha256 fails the format check', !(await verify(E.signManifest({ ...mNoDig.payload, signer: undefined }, issuer, 'issuer'), ex.data, { key: fpOf(issuer) })).ok);
// a ledger copy that kept growing after the export: the export is rebuilt from its first head_seq entries
const more = { seq: entries.length + 1, at: at(14, 9), day: '2026-11-14', valueUsd: 9, counterparty: R1, memo: 'tx on base', approvedBy: 'policy', chain: 'base', tool: 'tx', asset: 'USDC', amount: '9', prev: HEAD };
more.hash = createHash('sha256').update(canonical(more)).digest('hex');
const vGrown = await verify(signed, ex.data, { key: fpOf(issuer), ledger: ledgerText + JSON.stringify(more) + '\n' });
check('verify --ledger: a ledger copy with later entries still rebuilds the export as it was (pass)', vGrown.verdict === 'valid' && st0(vGrown, 'rows') === 'pass', JSON.stringify(vGrown.checks.filter((c) => c.status !== 'pass')));
// filters and ranges are rebuilt from the manifest
const exF = E.exportLedger({ format: 'ndjson', since: '2026-11-11', until: '2026-11-11', agent: '@evil', spendsOnly: true, now: NOW });
const vF = await verify(resign(exF.data, exF.export, 'ndjson'), exF.data, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: an export with a range, an agent and --spends rebuilds from the manifest\'s range and filter (pass)', exF.export.rows.length === 1 && vF.verdict === 'valid', JSON.stringify(vF.checks.filter((c) => c.status !== 'pass')));
const mWide = resign(exF.data, exF.export, 'ndjson'); mWide.payload.filter = { ...mWide.payload.filter, agent: null };
const vWide = await verify(E.signManifest({ ...mWide.payload, signer: undefined }, issuer, 'issuer'), exF.data, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a manifest whose filter does not match the file\'s rows fails', !vWide.ok && st0(vWide, 'rows') === 'fail');
// PDF: rendered again from the ledger copy (its creation date is the export's generated_at), and rows_sha256
const exP = E.exportLedger({ format: 'pdf', now: NOW });
const mP = resign(exP.data, exP.export, 'pdf');
const vP = await verify(mP, exP.data, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a PDF export is rendered again from the ledger copy and matches (valid)', vP.verdict === 'valid' && st0(vP, 'rows') === 'pass' && st0(vP, 'rows-digest') === 'pass', JSON.stringify(vP.checks.filter((c) => c.status !== 'pass')));
const xP2 = doctor((x2) => { x2.rows.find((r) => r.seq === sPass.seq).usd_value = 3; });
const dP2 = E.toPdf(xP2, { now: NOW }), vP2 = await verify(resign(dP2, xP2, 'pdf'), dP2, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a re-signed PDF with a changed value fails "rows"', !vP2.ok && st0(vP2, 'rows') === 'fail' && st0(vP2, 'file') === 'pass');
// v1 manifests (before rows_sha256): still read, reported as weaker, and still compared with a ledger copy
const v1Of = (data, xo = ex.export) => { const m = E.buildManifest(xo, data, { format: 'csv', now: NOW }); delete m.rows_sha256; return E.signManifest({ ...m, version: 1 }, issuer, 'issuer'); };
const vOld = await verify(v1Of(ex.data), ex.data, { key: fpOf(issuer), ledger: ledgerText });
check('verify: a v1 manifest still verifies (its own v1 signing context) but is a warning ("version"), and its rows are compared', vOld.ok && vOld.verdict === 'valid-with-warnings' && st0(vOld, 'version') === 'warn' && st0(vOld, 'rows') === 'pass' && st0(vOld, 'signature') === 'pass', JSON.stringify(vOld.checks.filter((c) => c.status !== 'pass')));
const vOldBad = await verify(v1Of(lowered), lowered, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a v1 manifest over an edited file fails "rows" too (no downgrade around the comparison)', !vOldBad.ok && st0(vOldBad, 'rows') === 'fail');
// a re-saved file (review 1.5.0 P2-1): CRLF turned into LF, JSON written again by another program. The manifest binds
// the bytes, so it still fails, but the rows are compared and the verdict says "same content, ask for the original"
const rowsDetail = (v) => v.checks.find((c) => c.id === 'rows')?.detail ?? '';
const lfCsv = ex.data.replace(/\r\n/g, '\n');
const vLf = await verify(signed, lfCsv, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a CSV re-saved with LF line endings fails (file) but "rows" says same content, re-saved, ask for the original bytes', lfCsv !== ex.data && !vLf.ok && vLf.verdict === 'invalid' && st0(vLf, 'file') === 'fail' && st0(vLf, 'rows') === 'fail' && rowsDetail(vLf) === E.SAME_CONTENT && /ask for the original bytes/.test(E.SAME_CONTENT), rowsDetail(vLf));
check('verify --ledger: a CSV re-saved with a byte-order mark and LF: same content too', rowsDetail(await verify(signed, '﻿' + lfCsv, { key: fpOf(issuer), ledger: ledgerText })) === E.SAME_CONTENT);
const lfLowered = lowered.replace(/\r\n/g, '\n');
const vLfLow = await verify(resign(lfLowered), lfLowered, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a re-signed CSV with LF line endings and a lowered value still gets the row diff (names usd_value, not "cannot be read")', !vLfLow.ok && st0(vLfLow, 'rows') === 'fail' && new RegExp(`^row \\d+ \\(ledger entry ${sPass.seq}\\): usd_value differs`).test(rowsDetail(vLfLow)), rowsDetail(vLfLow));
// a changed row after a quoted cell (the =HYPERLINK counterparty): the diff names that row, not the quoted one
const offLowered = ex.data.replace('USDC,0.7,0.7,', 'USDC,0.7,0.6,');
const vOffLow = await verify(resign(offLowered), offLowered, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a changed value after a quoted CSV cell is named in its own row (quoted cells compare as a reader sees them)', offLowered !== ex.data && new RegExp(`^row \\d+ \\(ledger entry ${sOff.seq}\\): usd_value differs`).test(rowsDetail(vOffLow)), rowsDetail(vOffLow));
const exJ = E.exportLedger({ format: 'json', now: NOW }), mJ = resign(exJ.data, exJ.export, 'json');
const reJson = JSON.stringify(JSON.parse(exJ.data));
const vReJ = await verify(mJ, reJson, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: a JSON export written again (compact) fails, and "rows" says same content, re-saved', reJson !== exJ.data && !vReJ.ok && st0(vReJ, 'file') === 'fail' && rowsDetail(vReJ) === E.SAME_CONTENT, rowsDetail(vReJ));
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const reJson2 = JSON.stringify(sortKeys(JSON.parse(exJ.data)), null, 4).replace(/\n/g, '\r\n');
check('verify --ledger: JSON with another key order, indentation and CRLF: same content', rowsDetail(await verify(mJ, reJson2, { key: fpOf(issuer), ledger: ledgerText })) === E.SAME_CONTENT);
const jParsed = JSON.parse(exJ.data);
const reJsonBad = JSON.stringify({ ...jParsed, totals: { ...jParsed.totals, usd_exact: '1' } });
const vReJBad = await verify(mJ, reJsonBad, { key: fpOf(issuer), ledger: ledgerText });
check('verify --ledger: re-serialized JSON with a changed total is not "same content"', !vReJBad.ok && rowsDetail(vReJBad) !== E.SAME_CONTENT && /header, the totals or the footer/.test(rowsDetail(vReJBad)), rowsDetail(vReJBad));
const exN = E.exportLedger({ format: 'ndjson', now: NOW }), mN = resign(exN.data, exN.export, 'ndjson');
check('verify --ledger: NDJSON re-saved with CRLF: same content', rowsDetail(await verify(mN, exN.data.replace(/\n/g, '\r\n'), { key: fpOf(issuer), ledger: ledgerText })) === E.SAME_CONTENT);
check('verify: an unknown manifest version is refused', !(await verify(E.signManifest({ ...resign(ex.data).payload, signer: undefined, version: 3 }, issuer, 'issuer'), ex.data, { key: fpOf(issuer) })).ok);
check('verify: a manifest of another type is refused', !(await verify({ payload: { ...signed.payload, type: 'leeway.verified.keys' }, signature: signed.signature }, ex.data, {})).ok);

/* ---------------- CLI: --out writes the manifest; verify-export ---------------- */
const BASE = { ...process.env };
const cli = (args, env = {}) => spawnSync(process.execPath, [SERVER, ...args], { env: { ...BASE, ...env }, encoding: 'utf8', timeout: 60000 });
const o1 = path.join(outDir, 'nov.csv');
const c0 = cli(['ledger', 'export', '--format', 'csv', '--out', o1, '--sign', 'issuer']);
check('CLI: --sign issuer without an issuer key is refused and writes nothing', c0.status === 1 && /no Leeway Verified issuer key/.test(c0.stderr) && !fs.existsSync(o1), c0.stderr);
const c0b = cli(['ledger', 'export', '--format', 'csv', '--out', o1, '--sign', 'owner']);
check('CLI: --sign owner without an owner key is refused and writes nothing', c0b.status === 1 && /no owner key/.test(c0b.stderr) && !fs.existsSync(o1), c0b.stderr);
const c1 = cli(['ledger', 'export', '--format', 'csv', '--out', o1]);
const m1 = JSON.parse(fs.readFileSync(`${o1}.manifest.json`, 'utf8'));
fs.copyFileSync(o1, path.join(outDir, 'nov-unsigned.csv')); fs.copyFileSync(`${o1}.manifest.json`, path.join(outDir, 'nov-unsigned.csv.manifest.json'));
check('CLI: without a key --out writes the export and an UNSIGNED manifest, and says so', c1.status === 0 && m1.signature === null && m1.payload.export.sha256 === createHash('sha256').update(fs.readFileSync(o1)).digest('hex') && /UNSIGNED/.test(c1.stderr), c1.stderr);
check('CLI: the summary line prints the exact total and the total rounded to cents', new RegExp(`total USD ${E.exportLedger({ format: 'csv' }).export.totals.usd_exact.replace('.', '\\.')} exact, \\$\\d+\\.\\d\\d rounded to cents`).test(c1.stderr), c1.stderr);
// an issuer key (the Leeway Verified issuer key file format): --sign auto uses it
fs.writeFileSync(process.env.LEEWAY_VERIFIED_ISSUER_KEY_FILE, JSON.stringify({ v: 1, alg: 'ed25519', role: 'issuer', publicKey: pubOf(issuer), fingerprint: fpOf(issuer), privateKey: issuer.export({ format: 'der', type: 'pkcs8' }).toString('base64'), createdAt: '2026-01-01T00:00:00.000Z' }));
const c2 = cli(['ledger', 'export', '--format', 'csv', '--out', o1]);
check('CLI: an existing --out is refused without --force before anything is written, and the message names the export, not its manifest', c2.status === 1 && c2.stderr.includes(`${o1} already exists: choose another --out name`) && !c2.stderr.includes('manifest.json already exists'), c2.stderr);
const o1m = path.join(outDir, 'only-manifest.csv');
fs.writeFileSync(`${o1m}.manifest.json`, '{}');
const c2m = cli(['ledger', 'export', '--format', 'csv', '--out', o1m]);
check('CLI: an existing manifest next to a new --out is refused, named as the manifest of that --out, and nothing is written', c2m.status === 1 && c2m.stderr.includes(`${o1m}.manifest.json already exists (the manifest of --out ${o1m})`) && !fs.existsSync(o1m) && fs.readFileSync(`${o1m}.manifest.json`, 'utf8') === '{}', c2m.stderr);
const noMf = path.join(outDir, 'pre-1.5.csv');
fs.writeFileSync(noMf, ex.data);
const cNoMf = cli(['ledger', 'verify-export', noMf, '--key', fpOf(issuer)]);
check('CLI verify-export without a manifest explains why (pre-1.5.0 exports and stdout have none) and exits 1', cNoMf.status === 1 && /there is no manifest at .*pre-1\.5\.csv\.manifest\.json/.test(cNoMf.stderr) && /1\.5\.0 or later with --out/.test(cNoMf.stderr) && /--manifest <file>/.test(cNoMf.stderr), cNoMf.stderr);
const c3 = cli(['ledger', 'export', '--format', 'ndjson', '--from', '2026-11-11', '--to', '2026-11-12', '--out', o1, '--force']);
const m3 = JSON.parse(fs.readFileSync(`${o1}.manifest.json`, 'utf8'));
check('CLI: --force replaces both; --sign auto signs with the issuer key; --from / --to bound the range', c3.status === 0 && m3.payload.signer?.role === 'issuer' && m3.payload.signer.fingerprint === fpOf(issuer) && m3.payload.export.format === 'ndjson' && m3.payload.range.since === '2026-11-11T00:00:00.000Z' && m3.payload.range.until === '2026-11-12T23:59:59.999Z' && /signed with the issuer key/.test(c3.stderr), c3.stderr);
const c3b = cli(['ledger', 'export', '--format', 'ndjson', '--since', '2026-11-11', '--until', '2026-11-12']);
check('CLI: --from / --to give the same rows as --since / --until', c3b.status === 0 && c3b.stdout.split('\n').filter((l) => l.includes('"type":"row"')).join('\n') === fs.readFileSync(o1, 'utf8').split('\n').filter((l) => l.includes('"type":"row"')).join('\n'));
check('CLI: --since and --from together are refused', /same option/.test(cli(['ledger', 'export', '--since', '7d', '--from', '7d']).stderr));
const vOk = cli(['ledger', 'verify-export', o1, '--key', fpOf(issuer), '--ledger', LOG]);
check('CLI verify-export: VALID with the key pinned and the ledger copy (exit 0), the rows compared', vOk.status === 0 && /^VALID:/.test(vOk.stdout) && /pass ledger/.test(vOk.stdout) && /pass rows:/.test(vOk.stdout), vOk.stdout + vOk.stderr);
const o1t = path.join(outDir, 'tampered.ndjson');
const tampered = fs.readFileSync(o1, 'utf8').replace('"usd_value":1,', '"usd_value":0.5,');
fs.writeFileSync(o1t, tampered);
const { signer: _signer, ...p3 } = m3.payload;
fs.writeFileSync(`${o1t}.manifest.json`, JSON.stringify(E.signManifest({ ...p3, export: { ...p3.export, sha256: createHash('sha256').update(tampered).digest('hex'), bytes: Buffer.byteLength(tampered) } }, issuer, 'issuer')));
const vT = cli(['ledger', 'verify-export', o1t, '--key', fpOf(issuer), '--ledger', LOG]);
check('CLI verify-export --ledger: a re-signed export with a changed value is INVALID (exit 1) and names the column', tampered !== fs.readFileSync(o1, 'utf8') && vT.status === 1 && /^INVALID:/.test(vT.stdout) && /pass file/.test(vT.stdout) && /fail rows: .*usd_value/.test(vT.stdout), vT.stdout);
const cJson = cli(['ledger', 'verify-export', o1, '--json']), vJson = JSON.parse(cJson.stdout);
check('CLI verify-export: no key pinned exits 1 (invalid, not anchored)', cJson.status === 1 && !vJson.ok && vJson.anchored === false && vJson.verdict === 'invalid');
const cUnp = cli(['ledger', 'verify-export', o1, '--allow-unpinned']);
check('CLI verify-export --allow-unpinned: exit 0, the verdict and a closing line say UNPINNED', cUnp.status === 0 && /^VALID-WITH-WARNINGS \(UNPINNED\):/.test(cUnp.stdout) && /^UNPINNED \(--allow-unpinned\): the signer was not checked/m.test(cUnp.stdout), cUnp.stdout);
const cUns = cli(['ledger', 'verify-export', path.join(outDir, 'nov-unsigned.csv'), '--key', fpOf(issuer)]);
check('CLI verify-export: an unsigned manifest exits 1 even with --key', cUns.status === 1 && /fail signature: unsigned/.test(cUns.stdout), cUns.stdout);
fs.appendFileSync(o1, '{"type":"row","counterparty":"added later"}\n');
const vBad = cli(['ledger', 'verify-export', o1, '--key', fpOf(issuer)]);
check('CLI verify-export: a row appended to the export fails (exit 1)', vBad.status === 1 && /^INVALID:/.test(vBad.stdout) && /fail file/.test(vBad.stdout), vBad.stdout);
const vNoCfg = cli(['ledger', 'verify-export', o1, '--key', fpOf(issuer)], { LEEWAY_SANCTIONS: 'maybe' });
check('CLI verify-export runs without a valid local configuration (an auditor\'s machine)', vNoCfg.status === 1 && /^INVALID:/.test(vNoCfg.stdout) && !/refusing to start/.test(vNoCfg.stderr), vNoCfg.stderr.slice(0, 200));
const cState = cli(['ledger', 'export', '--format', 'csv', '--manifest', path.join(dir, 'm.json')]);
check('CLI: --manifest is never written into the state directory', cState.status === 1 && /state directory/.test(cState.stderr) && !fs.existsSync(path.join(dir, 'm.json')), cState.stderr);

/* ---------------- --out / --manifest never replace keys, the policy, config.env, the lists (RT-15 B-P3-3) ---------------- */
const protDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-exportm-prot-'));
const prot = { owner: 'owner-key.json', policy: 'leeway.policy.json', config: 'config.env', sanctions: 'extra-list.json', index: 'x402-index.json' };
for (const k of Object.keys(prot)) { prot[k] = path.join(protDir, prot[k]); fs.writeFileSync(prot[k], `original ${k}\n`); }
const protEnv = { LEEWAY_OWNER_KEY_FILE: prot.owner, LEEWAY_POLICY_FILE: prot.policy, LEEWAY_CONFIG: prot.config, LEEWAY_SANCTIONS_FILE: prot.sanctions, LEEWAY_X402_INDEX: prot.index };
const withEnv = (vars, fn) => { const old = {}; for (const [k, v] of Object.entries(vars)) { old[k] = process.env[k]; process.env[k] = v; } try { return fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } } };
const issuerFile = process.env.LEEWAY_VERIFIED_ISSUER_KEY_FILE, issuerBytes = fs.readFileSync(issuerFile, 'utf8');
const refusedWrite = (target) => withEnv(protEnv, () => thrown(() => E.writeExportFile(target, 'replaced\n', { force: true })));
const viaLink = path.join(outDir, 'via-link');
fs.symlinkSync(protDir, viaLink, 'junction');
for (const [name, file] of [['the owner key file (LEEWAY_OWNER_KEY_FILE)', prot.owner], ['the policy file (LEEWAY_POLICY_FILE)', prot.policy], ['config.env (LEEWAY_CONFIG)', prot.config], ['the custom sanctions list (LEEWAY_SANCTIONS_FILE)', prot.sanctions], ['the local x402 index file (LEEWAY_X402_INDEX)', prot.index], ['the Leeway Verified issuer key file', issuerFile]]) {
  const before = fs.readFileSync(file, 'utf8');
  const e1 = refusedWrite(file), e3 = file.startsWith(protDir) ? refusedWrite(path.join(viaLink, path.basename(file))) : e1;
  const e4 = process.platform === 'win32' ? refusedWrite(file.toUpperCase()) : e1;
  check(`--out / --manifest: ${name} is refused with --force (as given, through a directory link${process.platform === 'win32' ? ', in other letter case' : ''}), and left unchanged`, [e1, e3, e4].every((e) => /refusing to overwrite/.test(e?.message ?? '')) && fs.readFileSync(file, 'utf8') === before, [e1, e3, e4].map((e) => e?.message).join(' | '));
}
const hard = path.join(outDir, 'hard-link.json');
fs.linkSync(prot.policy, hard);
check('--out: a hard link to the policy file is refused too (same file)', /refusing to overwrite the policy file/.test(refusedWrite(hard)?.message ?? '') && fs.readFileSync(prot.policy, 'utf8') === 'original policy\n');
const ixUrl = withEnv({ ...protEnv, LEEWAY_X402_INDEX: pathToFileURL(prot.index).href }, () => thrown(() => E.writeExportFile(prot.index, 'x', { force: true })));
check('--out: the x402 index file named as a file: URL is refused too', /x402 index file/.test(ixUrl?.message ?? ''), ixUrl?.message);
// the x402 index rollback record (x402-index-seen.json) sits next to LEEWAY_LEDGER, which can be outside every state
// directory (the hash-chained log is LEEWAY_LEDGER_LOG): it is refused by name, wherever it is
const seenEnv = { ...protEnv, LEEWAY_LEDGER: path.join(protDir, 'ledger.json') };
const seenRec = path.join(protDir, 'x402-index-seen.json');
const seenBytes = '{"v":1,"seen":{}}\n';
fs.writeFileSync(seenRec, seenBytes);
const seenWrite = (target) => withEnv(seenEnv, () => thrown(() => E.writeExportFile(target, 'replaced\n', { force: true })));
const s1 = seenWrite(seenRec), s2 = seenWrite(path.join(viaLink, 'x402-index-seen.json')), s3 = process.platform === 'win32' ? seenWrite(seenRec.toUpperCase()) : s1;
check(`--out / --manifest: the x402 index rollback record is refused with --force (as given, through a directory link${process.platform === 'win32' ? ', in other letter case' : ''}), and left unchanged`, [s1, s2, s3].every((e) => /refusing to overwrite the x402 index rollback record/.test(e?.message ?? '')) && fs.readFileSync(seenRec, 'utf8') === seenBytes, [s1, s2, s3].map((e) => e?.message).join(' | '));
const seenMissing = path.join(protDir, 'other', 'x402-index-seen.json');
fs.mkdirSync(path.dirname(seenMissing));
const s4 = withEnv({ ...seenEnv, LEEWAY_LEDGER: path.join(protDir, 'other', 'ledger.json') }, () => thrown(() => E.checkExportTarget(seenMissing)));
check('--out / --manifest: the rollback record is refused before it exists too', /x402 index rollback record/.test(s4?.message ?? '') && !fs.existsSync(seenMissing), s4?.message);
const cSeen = cli(['ledger', 'export', '--format', 'csv', '--out', path.join(outDir, 'seen-not-written.csv'), '--manifest', seenRec, '--force'], { LEEWAY_LEDGER: path.join(protDir, 'ledger.json') });
check('CLI: --manifest naming the x402 index rollback record is refused before the export is written', cSeen.status === 1 && /refusing to overwrite the x402 index rollback record/.test(cSeen.stderr) && !fs.existsSync(path.join(outDir, 'seen-not-written.csv')) && fs.readFileSync(seenRec, 'utf8') === seenBytes, cSeen.stderr);
check('--out: an ordinary file next to them is still written', withEnv(protEnv, () => E.writeExportFile(path.join(protDir, 'november.csv'), 'ok\n')) && fs.readFileSync(path.join(protDir, 'november.csv'), 'utf8') === 'ok\n');
const okOut = path.join(outDir, 'not-written.csv');
const cProt = cli(['ledger', 'export', '--format', 'csv', '--out', issuerFile, '--force']);
check('CLI: --out naming the issuer key file is refused (exit 1), the key unchanged', cProt.status === 1 && /refusing to overwrite the Leeway Verified issuer key file/.test(cProt.stderr) && fs.readFileSync(issuerFile, 'utf8') === issuerBytes, cProt.stderr);
const cProtM = cli(['ledger', 'export', '--format', 'csv', '--out', okOut, '--manifest', issuerFile, '--force']);
check('CLI: --manifest naming the issuer key file is refused before the export is written', cProtM.status === 1 && /refusing to overwrite the Leeway Verified issuer key file/.test(cProtM.stderr) && !fs.existsSync(okOut) && fs.readFileSync(issuerFile, 'utf8') === issuerBytes, cProtM.stderr);
fs.rmSync(viaLink, { recursive: false, force: true });
fs.rmSync(protDir, { recursive: true, force: true });

/* ---------------- --allow-broken: last, it rewrites the ledger ---------------- */
const broken = entries.map((e) => JSON.stringify(e));
broken[5] = JSON.stringify({ ...entries[5], valueUsd: 400 }); // entry 6 edited, its hash kept
broken[11] = 'not json at all';                                 // entry 12 unreadable
broken[13] = JSON.stringify({ ...entries[13], seq: '=SUM(1)' }); // entry 14: a formula where the seq was
writeLedger(broken); E._resetExportCache();
const refused = thrown(() => E.exportLedger({ format: 'csv', now: NOW }));
check('broken ledger: refused without allowBroken (LEDGER_UNVERIFIED)', refused?.code === 'LEDGER_UNVERIFIED' && refused.firstBadSeq === 6);
check('broken ledger: the MCP tool still refuses (it never exports a broken ledger)', E.ledgerExportTool({ format: 'csv', now: NOW, rateLimit: false }).ok === false);
const bx = E.buildExport({ allowBroken: true, now: NOW });
const st = (n) => bx.rows.find((r) => r.seq === n)?.chain_status;
check('--allow-broken: every line is a row', bx.rows.length === entries.length, String(bx.rows.length));
check('--allow-broken: rows before the first break are verified, the edited one BROKEN, later ones unanchored', st(5) === 'verified' && /^BROKEN: hash does not match/.test(st(6)) && st(7) === 'unanchored (after the break at entry 6)', [st(5), st(6), st(7)].join(' | '));
check('--allow-broken: an unreadable line is an "unreadable" row marked BROKEN, and the line after it (no prev to check) too', bx.rows.find((r) => r.seq === 12).kind === 'unreadable' && /^BROKEN: line is not valid JSON/.test(st(12)) && /^BROKEN: prev does not match/.test(st(13)), [st(12), st(13)].join(' | '));
check('--allow-broken: the header says the chain is broken, where, and what still verifies', bx.header.ledger.verified === false && bx.header.ledger.broken.first_bad_seq === 6 && bx.header.ledger.broken.verified_through_seq === 5 && bx.header.ledger.broken.verified_through_hash === entries[4].hash && bx.header.ledger.broken.bad_line_count === 4 && /NOT evidence/.test(bx.header.ledger.warning), JSON.stringify(bx.header.ledger.broken));
check('--allow-broken: the totals count the unverified spends on their own', bx.totals.unverified?.spends >= 1 && E.sumDecimal([bx.totals.usd_exact]) === bx.totals.usd_exact);
const bpdf = pdfText(E.toPdf(bx, { now: NOW }));
const bu = bx.totals.unverified;
check('--allow-broken PDF: the cover shows the NOT verified subtotal and the verified rest on their own', bpdf.includes('of them NOT verified') &&bpdf.includes(`${bu.spends} spends | $${E.centsHalfUp(bu.usd_exact)}`) && bpdf.includes(`verified: ${bx.totals.spends - bu.spends} spends | $${E.centsHalfUp(E.sumDecimal([bx.totals.usd_exact, `-${bu.usd_exact}`]))}`), bpdf.match(/of them NOT verified[^)]*\)[^)]*/)?.[0]);
check('PDF of a verified ledger: no NOT verified line', !/NOT verified/.test(pdfText(E.toPdf(x, { now: NOW }))));
const bcsv = E.toCsv(bx);
const btable = bcsv.split('\r\n').filter((l) => l && !l.startsWith('#'));
const seq14 = btable.map(parse).find((c) => c[1] === '14');
check('--allow-broken CSV: "HASH CHAIN BROKEN" in the header; a formula in a broken seq never reaches a cell (the line number is used)', /^# ledger: HASH CHAIN BROKEN at entry 6/m.test(bcsv) && seq14 && !btable.some((l) => parse(l).some((c) => /^=/.test(c))) && seq14[cols.indexOf('chain_status')] === 'BROKEN: expected seq 14, found a seq that is not an integer', seq14?.join(' | '));
const cb = cli(['ledger', 'export', '--format', 'csv']);
check('CLI: a broken ledger is refused, and the message names --allow-broken', cb.status === 1 && /LEDGER FAILS VERIFICATION at entry 6/.test(cb.stderr) && /--allow-broken/.test(cb.stderr), cb.stderr.slice(0, 300));
const o2 = path.join(outDir, 'broken.csv');
const cb2 = cli(['ledger', 'export', '--format', 'csv', '--allow-broken', '--out', o2]);
const mb = JSON.parse(fs.readFileSync(`${o2}.manifest.json`, 'utf8'));
check('CLI --allow-broken: written with a WARNING; the manifest says verified false and where the chain broke', cb2.status === 0 && /^WARNING: the hash chain is BROKEN at entry 6/m.test(cb2.stderr) && mb.payload.ledger.verified === false && mb.payload.ledger.broken.first_bad_seq === 6, cb2.stderr.slice(0, 300));
const vb = cli(['ledger', 'verify-export', o2, '--key', fpOf(issuer)]);
check('CLI verify-export: an export of a broken ledger fails (exit 1) even though the file matches its manifest', vb.status === 1 && /pass file/.test(vb.stdout) && /fail ledger-state/.test(vb.stdout), vb.stdout);
check('broken ledger: spending state is unchanged (verify still fails, nothing was rewritten)', !P.verifyLedger().ok && fs.readFileSync(LOG, 'utf8') === broken.join('\n') + '\n');


/* ---------------- --allow-broken: ledger text never reaches the CSV header and footer as cells (RT-15 B-P2-2) ---------------- */
// every # line must be one spreadsheet cell: no comma, semicolon, quote or control character, whatever the ledger holds
const metaSafe = (text) => text.split('\r\n').filter((l) => l.startsWith('#')).every((l) => !/[,;"\u0000-\u001f\u007f]/.test(l));
check('--allow-broken CSV: every # line is a single cell (no comma, semicolon, quote or control character)', metaSafe(bcsv), bcsv.split('\r\n').filter((l) => l.startsWith('#') && /[,;"]/.test(l)).join(' | '));
check('lineProblem: a seq that is not an integer is named by a fixed text, never echoed', P.ledgerAudit().items[13].problem === 'expected seq 14, found a seq that is not an integer' && !/SUM/.test(bx.header.ledger.warning + JSON.stringify(bx.header.ledger.broken) + bcsv.split('\r\n').filter((l) => !l.startsWith('#')).map((l) => parse(l)[cols.indexOf('chain_status')]).join('')));
// a last line whose hash field is text (with a comma, a semicolon and a leading =), and a seq that is an object holding text
const odd = entries.map((e) => JSON.stringify(e));
odd[2] = JSON.stringify({ ...entries[2], seq: { note: '=1+1,@x;y' } });
odd[odd.length - 1] = JSON.stringify({ ...entries.at(-1), hash: '=1+1,"x";-2@' });
writeLedger(odd); E._resetExportCache();
const ox = E.buildExport({ allowBroken: true, now: NOW });
const ocsv = E.toCsv(ox);
check('--allow-broken: a last line whose hash is not 64 hex characters gives head hash "invalid" (header, footer, CSV)', ox.header.ledger.head_hash === 'invalid' && ox.footer.head_hash === 'invalid' && /^# ledger: HASH CHAIN BROKEN at entry 3 .* last line claims hash invalid$/m.test(ocsv) && /^# end of export: head invalid$/m.test(ocsv), ocsv.split('\r\n').filter((l) => l.startsWith('#')).join(' | '));
check('--allow-broken: an object seq is named by a fixed text; nothing of it reaches the header, the warning or any # line', ox.header.ledger.broken.error === 'expected seq 3, found a seq that is not an integer' && !/1\+1/.test(ox.header.ledger.warning) && !ocsv.split('\r\n').filter((l) => l.startsWith('#')).some((l) => /1\+1|@x/.test(l)) && metaSafe(ocsv), ox.header.ledger.warning);
const om = E.buildManifest(ox, ocsv, { format: 'csv', now: NOW });
check('--allow-broken manifest: the head hash is "invalid", never the line\'s text', om.ledger.head_hash === 'invalid');
// a filter value with a comma, a semicolon, a quote and a leading = (the agent name): guarded, and still one cell (this
// process saw the edited lines, so the restored ledger counts as rewound here: --allow-rewound)
writeLedger(entries.map((e) => JSON.stringify(e))); E._resetExportCache();
const fcsv = E.toCsv(E.buildExport({ agent: '=1+1,"a";b', allowRewound: true, now: NOW }));
const fline = fcsv.split('\r\n').find((l) => l.startsWith('# filter:'));
check('CSV: a filter value gets the formula guard and its commas, semicolons and quotes are replaced (one cell)', fline === "# filter: agent '=1+1 / 'a' / b | every entry kind" && metaSafe(fcsv), fline);
check('CSV: the header and footer of a normal export are single cells too', metaSafe(csv) && metaSafe(E.exportLedger({ format: 'csv', allowRewound: true, now: NOW }).data));

for (const d of [dir, outDir, keyDir]) fs.rmSync(d, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} ledger export manifest checks FAILED` : `\nall ${passed} ledger export manifest checks passed`);
process.exit(failed ? 1 : 0);
