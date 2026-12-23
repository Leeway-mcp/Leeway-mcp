// Upgrade QA (1.5.4): `doctor` and the reservations file. After an upgrade the owner runs `doctor`; it said
// "✓ pending spends none (every spend is in the ledger)" and exited 0 while (a) ledger.claims.json could not be read (a
// torn write an older version left: 1.5.4 stops every spend and approval on it) and (b) a payment authorization sent
// with no recorded outcome (a server that crashed mid-send, markSent) was held there and not in the ledger yet.
// Now (a) is a red `reservations file` row (exit 1) that names the file and the way out, (b) a yellow `sent payments` row,
// and "every spend is in the ledger" is said only when neither holds.
// Offline; HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP and every LEEWAY_* point into a scratch folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uqa-doctor-claims-'));
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${ok ? '' : ` (${String(detail).slice(0, 600)})`}`); if (!ok) failed++; };
function scratch(name) {
  const h = path.join(root, name);
  for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const d = path.join(h, '.leeway-mcp');
  return { d, claims: path.join(d, 'ledger.claims.json'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'), LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_EXECUTION: 'off' } };
}
const run = (env, code) => spawnSync(process.execPath, ['--input-type=module', '-e', code.replaceAll('POLICY', pathToFileURL(path.resolve('src/policy.js')).href)], { env, encoding: 'utf8', timeout: 60000 });
const doctor = (env) => spawnSync(process.execPath, ['src/index.js', 'doctor'], { env, encoding: 'utf8', timeout: 60000 });
const row = (out, label) => out.split('\n').find((l) => l.includes(label)) ?? '';

// (0) control: a spend in the ledger, nothing in flight
const A = scratch('clean');
let r = run(A.env, `const P = await import('POLICY'); P.record({ valueUsd: 0.5, counterparty: 'merchant.example', memo: 'paid' }); console.log('ok');`);
let d = doctor(A.env);
check('control: one recorded spend, no reservations file problem: "every spend is in the ledger"', r.stdout.includes('ok') && /every spend is in the ledger/.test(row(d.stdout, 'pending spends')) && !/reservations file|sent payments/.test(d.stdout), d.stdout + d.stderr);

// (a) a reservations file an older version left torn (1.5.3 wrote it in place)
const B = scratch('torn');
run(B.env, `const P = await import('POLICY'); P.record({ valueUsd: 0.5, counterparty: 'merchant.example', memo: 'paid' }); console.log('ok');`);
fs.writeFileSync(B.claims, '{"claims":[{"id":"Cdeadbeef0001","usd":0.9,"who":"merchant.example","at":1,"pid":1,"unt');
r = run(B.env, `const P = await import('POLICY'); const e = P.evaluate({ valueUsd: 0.5, merchant: 'merchant.example' }); console.log(JSON.stringify({ d: e.decision }));`);
d = doctor(B.env);
check('a torn reservations file stops spending (1.5.4) ...', /"d":"deny"/.test(r.stdout), r.stdout + r.stderr);
check('... and doctor says so in red, names the file and exits 1', /✗/.test(row(d.stdout, 'reservations file')) && row(d.stdout, 'reservations file').includes('ledger.claims.json') && /move .*ledger\.claims\.json out of the folder/.test(d.stdout) && d.status === 1, `${d.status} ${row(d.stdout, 'reservations file')}`);
check('... and no longer says "every spend is in the ledger"', !/every spend is in the ledger/.test(d.stdout), row(d.stdout, 'pending spends'));

// (b) a sent payment authorization whose outcome its process never recorded (it crashed after the send)
const C = scratch('sent');
r = run(C.env, `const P = await import('POLICY'); P.record({ valueUsd: 0.5, counterparty: 'merchant.example', memo: 'paid' }); const id = P.markSent({ valueUsd: 0.8, counterparty: 'crash.example', memo: 'authorization sent; its outcome was not recorded by the paying process' }); console.log(JSON.stringify({ id }));`);
d = doctor(C.env);
const sentRow = row(d.stdout, 'sent payments');
check('a sent reservation (markSent, no record) is a yellow "sent payments" row with its count and amount', /"id":"C[0-9a-f]{12}"/.test(r.stdout) && sentRow.startsWith('  !') && /1 payment authorization\(s\), \$0\.80/.test(sentRow) && sentRow.includes('ledger.claims.json'), `${r.stdout}${r.stderr} ${sentRow}`);
check('... and doctor no longer says "every spend is in the ledger" (the $0.80 is not in it yet)', !/every spend is in the ledger/.test(d.stdout), row(d.stdout, 'pending spends'));
check('... a warning, not a failure (exit 0: nothing for the owner to fix)', d.status === 0, `${d.status} ${d.stdout.split('\n').filter((l) => l.includes('✗')).join(' | ')}`);

fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nuqa-doctor-claims: doctor names a reservations file that stops spending and the sent payments it holds');
process.exit(failed ? 1 : 0);
