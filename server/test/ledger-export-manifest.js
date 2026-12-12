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
import { fileURLToPath } from 'node:url';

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

/* ---------------- v2 columns ---------------- */
const x = E.buildExport({ now: NOW });
const row = (e) => x.rows.find((r) => r.seq === e.seq);
check('v2: the format is leeway-ledger-export/v2 and v1\'s 14 columns come first, unchanged', x.header.format === 'leeway-ledger-export/v2' && E.COLUMNS.slice(0, 14).join(',') === 'time_utc,seq,kind,agent,chain,action,counterparty,asset,amount,usd_value,tx_hash,approved_by,policy_rules,entry_hash' && E.COLUMNS.slice(14).join(',') === 'decision,approval_method,screening,chain_status');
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
check('CSV: dates are ISO 8601 UTC', table.slice(1).every((l) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(parse(l)[0])));

/* ---------------- NDJSON ---------------- */
const nd = E.exportLedger({ format: 'ndjson', now: NOW }).data.trimEnd().split('\n').map((l) => JSON.parse(l));
check('NDJSON: header (with columns), one row per entry (columns in order), totals, footer', nd[0].type === 'header' && nd[0].format === 'leeway-ledger-export/v2' && nd[0].columns.join(',') === E.COLUMNS.join(',') && nd.filter((o) => o.type === 'row').length === entries.length && nd.at(-2).type === 'totals' && nd.at(-1).type === 'footer' && nd.at(-1).head_hash === HEAD && JSON.stringify(Object.keys(nd[1])) === JSON.stringify(['type', ...E.COLUMNS]));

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
const v5 = await verify(signed, ex.data, {});
check('verify: no key pinned: a warning, not a pass', v5.ok && v5.verdict === 'valid-with-warnings' && v5.checks.find((c) => c.id === 'key').status === 'warn');
const unsigned = E.signManifest(E.buildManifest(ex.export, ex.data, { format: 'csv', now: NOW }), null);
const v6 = await verify(unsigned, ex.data, {});
check('verify: an unsigned manifest: the file check passes, the signature is a warning', v6.ok && v6.verdict === 'valid-with-warnings' && unsigned.signature === null && v6.checks.find((c) => c.id === 'signature').status === 'warn');
// the owner's key document lists the issuer key: accepted with the owner key pinned; revoked: refused
const { signKeyDocument } = await import('../src/verified.js');
const keyEntry = (k, role) => ({ alg: 'Ed25519', public_key: pubOf(k), fingerprint: fpOf(k), role, valid_from: '2026-01-01T00:00:00.000Z', valid_until: null });
const docPayload = (revoked = []) => ({ type: 'leeway.verified.keys', version: 1, id: 'lk_0123456789abcdef', issued_at: '2026-11-01T00:00:00.000Z', owner: { alg: 'Ed25519', public_key: pubOf(owner), fingerprint: fpOf(owner) }, keys: [keyEntry(owner, 'owner'), keyEntry(issuer, 'issuer')], revoked });
const keysDoc = signKeyDocument(docPayload(), owner);
const v7 = await verify(signed, ex.data, { key: fpOf(owner), keys: JSON.stringify(keysDoc), now: NOW });
check('verify: an issuer key listed in the owner\'s key document, the owner key pinned: pass', v7.ok && v7.verdict === 'valid' && v7.checks.find((c) => c.id === 'key').status === 'pass', JSON.stringify(v7.checks.find((c) => c.id === 'key')));
const revokedDoc = signKeyDocument(docPayload([{ fingerprint: fpOf(issuer), revoked_at: '2026-11-02T00:00:00.000Z' }]), owner);
const v8 = await verify(signed, ex.data, { key: fpOf(owner), keys: revokedDoc, now: NOW });
check('verify: an issuer key the owner revoked fails', !v8.ok && /revoked/.test(v8.checks.find((c) => c.id === 'key').detail));
const v9 = await verify(signed, ex.data, { key: fpOf(other), keys: keysDoc, now: NOW });
check('verify: a key document signed by another owner than the pinned one fails', !v9.ok && v9.checks.find((c) => c.id === 'key').status === 'fail');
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
check('CLI: without a key --out writes the export and an UNSIGNED manifest, and says so', c1.status === 0 && m1.signature === null && m1.payload.export.sha256 === createHash('sha256').update(fs.readFileSync(o1)).digest('hex') && /UNSIGNED/.test(c1.stderr), c1.stderr);
// an issuer key (the Leeway Verified issuer key file format): --sign auto uses it
fs.writeFileSync(process.env.LEEWAY_VERIFIED_ISSUER_KEY_FILE, JSON.stringify({ v: 1, alg: 'ed25519', role: 'issuer', publicKey: pubOf(issuer), fingerprint: fpOf(issuer), privateKey: issuer.export({ format: 'der', type: 'pkcs8' }).toString('base64'), createdAt: '2026-01-01T00:00:00.000Z' }));
const c2 = cli(['ledger', 'export', '--format', 'csv', '--out', o1]);
check('CLI: an existing manifest is refused without --force before anything is written', c2.status === 1 && /already exists/.test(c2.stderr));
const c3 = cli(['ledger', 'export', '--format', 'ndjson', '--from', '2026-11-11', '--to', '2026-11-12', '--out', o1, '--force']);
const m3 = JSON.parse(fs.readFileSync(`${o1}.manifest.json`, 'utf8'));
check('CLI: --force replaces both; --sign auto signs with the issuer key; --from / --to bound the range', c3.status === 0 && m3.payload.signer?.role === 'issuer' && m3.payload.signer.fingerprint === fpOf(issuer) && m3.payload.export.format === 'ndjson' && m3.payload.range.since === '2026-11-11T00:00:00.000Z' && m3.payload.range.until === '2026-11-12T23:59:59.999Z' && /signed with the issuer key/.test(c3.stderr), c3.stderr);
const c3b = cli(['ledger', 'export', '--format', 'ndjson', '--since', '2026-11-11', '--until', '2026-11-12']);
check('CLI: --from / --to give the same rows as --since / --until', c3b.status === 0 && c3b.stdout.split('\n').filter((l) => l.includes('"type":"row"')).join('\n') === fs.readFileSync(o1, 'utf8').split('\n').filter((l) => l.includes('"type":"row"')).join('\n'));
check('CLI: --since and --from together are refused', /same option/.test(cli(['ledger', 'export', '--since', '7d', '--from', '7d']).stderr));
const vOk = cli(['ledger', 'verify-export', o1, '--key', fpOf(issuer), '--ledger', LOG]);
check('CLI verify-export: VALID with the key pinned and the ledger copy (exit 0)', vOk.status === 0 && /^VALID:/.test(vOk.stdout) && /pass ledger/.test(vOk.stdout), vOk.stdout + vOk.stderr);
const vJson = JSON.parse(cli(['ledger', 'verify-export', o1, '--json']).stdout);
check('CLI verify-export --json: no key pinned is valid-with-warnings', vJson.ok && vJson.verdict === 'valid-with-warnings');
fs.appendFileSync(o1, '{"type":"row","counterparty":"added later"}\n');
const vBad = cli(['ledger', 'verify-export', o1, '--key', fpOf(issuer)]);
check('CLI verify-export: a row appended to the export fails (exit 1)', vBad.status === 1 && /^INVALID:/.test(vBad.stdout) && /fail file/.test(vBad.stdout), vBad.stdout);
const vNoCfg = cli(['ledger', 'verify-export', o1, '--key', fpOf(issuer)], { LEEWAY_SANCTIONS: 'maybe' });
check('CLI verify-export runs without a valid local configuration (an auditor\'s machine)', vNoCfg.status === 1 && /^INVALID:/.test(vNoCfg.stdout) && !/refusing to start/.test(vNoCfg.stderr), vNoCfg.stderr.slice(0, 200));
const cState = cli(['ledger', 'export', '--format', 'csv', '--manifest', path.join(dir, 'm.json')]);
check('CLI: --manifest is never written into the state directory', cState.status === 1 && /state directory/.test(cState.stderr) && !fs.existsSync(path.join(dir, 'm.json')), cState.stderr);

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
const bcsv = E.toCsv(bx);
const btable = bcsv.split('\r\n').filter((l) => l && !l.startsWith('#'));
const seq14 = btable.map(parse).find((c) => c[1] === '14');
check('--allow-broken CSV: "HASH CHAIN BROKEN" in the header; a formula in a broken seq never reaches a cell (the line number is used)', /^# ledger: HASH CHAIN BROKEN at entry 6/m.test(bcsv) && seq14 && !btable.some((l) => parse(l).some((c) => /^=/.test(c))) && /^BROKEN: expected seq 14, found =SUM\(1\)/.test(seq14[cols.indexOf('chain_status')]), seq14?.join(' | '));
const cb = cli(['ledger', 'export', '--format', 'csv']);
check('CLI: a broken ledger is refused, and the message names --allow-broken', cb.status === 1 && /LEDGER FAILS VERIFICATION at entry 6/.test(cb.stderr) && /--allow-broken/.test(cb.stderr), cb.stderr.slice(0, 300));
const o2 = path.join(outDir, 'broken.csv');
const cb2 = cli(['ledger', 'export', '--format', 'csv', '--allow-broken', '--out', o2]);
const mb = JSON.parse(fs.readFileSync(`${o2}.manifest.json`, 'utf8'));
check('CLI --allow-broken: written with a WARNING; the manifest says verified false and where the chain broke', cb2.status === 0 && /^WARNING: the hash chain is BROKEN at entry 6/m.test(cb2.stderr) && mb.payload.ledger.verified === false && mb.payload.ledger.broken.first_bad_seq === 6, cb2.stderr.slice(0, 300));
const vb = cli(['ledger', 'verify-export', o2, '--key', fpOf(issuer)]);
check('CLI verify-export: an export of a broken ledger fails (exit 1) even though the file matches its manifest', vb.status === 1 && /pass file/.test(vb.stdout) && /fail ledger-state/.test(vb.stdout), vb.stdout);
check('broken ledger: spending state is unchanged (verify still fails, nothing was rewritten)', !P.verifyLedger().ok && fs.readFileSync(LOG, 'utf8') === broken.join('\n') + '\n');

for (const d of [dir, outDir, keyDir]) fs.rmSync(d, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} ledger export manifest checks FAILED` : `\nall ${passed} ledger export manifest checks passed`);
process.exit(failed ? 1 : 0);
