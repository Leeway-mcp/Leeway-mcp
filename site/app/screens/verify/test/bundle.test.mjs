// The verifier bundle (ledger-tools.js): it is what server/src builds to today, its two stubbed adapters are the
// server's lines character for character, the other stub keeps the server's path (never present in the in-memory
// files), and it carries no file reads of its own data and no network code.
// Run: node site/app/screens/verify/test/bundle.test.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS, createLedgerTools } from '../ledger-tools.js';
import { ENTRIES, STUBS } from '../build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', '..', '..');
const SRC = path.join(ROOT, 'server', 'src');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const lf = (s) => s.replace(/\r\n/g, '\n');

const r = spawnSync(process.execPath, [path.join(HERE, '..', 'build.mjs'), '--check'], { encoding: 'utf8' });
check('build.mjs --check: ledger-tools.js is what server/src builds to', r.status === 0, `${r.stdout}${r.stderr}`);
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'package.json'), 'utf8'));
check(`TOOLS.version is server/package.json's (${pkg.version})`, TOOLS.version === pkg.version);
check('the bundle holds ledgerexport.js and what it imports that the engine lacks', ['ledgerexport.js', 'x402index.js', 'merchant-core.js', 'x402-networks.js', 'pdf.js'].every((m) => TOOLS.modules.includes(m)) && ENTRIES.includes('ledgerexport.js'), TOOLS.modules.join());
check('only the two declared stubs are stubbed', JSON.stringify(Object.keys(TOOLS.stubs ?? {}).sort()) === JSON.stringify(Object.keys(STUBS).sort()), JSON.stringify(TOOLS.stubs));

// the stub adapters are the server's text
const server = lf(fs.readFileSync(path.join(SRC, 'verified-verify.js'), 'utf8'));
const stub = lf(fs.readFileSync(path.join(HERE, '..', STUBS['verified-verify.js']), 'utf8'));
const block = (src, name) => { const i = src.indexOf(`export const ${name} = `); if (i < 0) return null; const end = src.indexOf('\n};\n', i); const one = src.indexOf(';\n', i); return src.slice(i, (end >= 0 && end < src.indexOf('\nexport', i + 1) ? end + 3 : one + 1)); };
for (const n of ['nodeVerifyEd25519', 'nodeSha256Hex']) {
  const a = block(server, n), b = block(stub, n);
  check(`stubs/verified-verify.js ${n} is server/src's, character for character`, a && b && a === b, `${a}\n---\n${b}`);
}
const exportsOf = (src) => [...src.matchAll(/^export (?:const|function|async function) (\w+)/gm)].map((m) => m[1]);
const importedFrom = (file, from) => { const src = fs.readFileSync(path.join(SRC, file), 'utf8'); return [...src.matchAll(new RegExp(`import \\{([^}]+)\\} from '\\./${from.replace('.', '\\.')}'`, 'g'))].flatMap((m) => m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)); };
const usersOf = (from) => TOOLS.modules.filter((m) => !STUBS[m]).flatMap((m) => { try { return importedFrom(m, from); } catch { return []; } });
for (const [id, file] of Object.entries(STUBS)) {
  const have = exportsOf(lf(fs.readFileSync(path.join(HERE, '..', file), 'utf8')));
  const need = [...new Set(usersOf(id))];
  check(`stub ${id} exports everything the bundled modules import from it (${need.join(', ') || 'nothing'})`, need.every((n) => have.includes(n)), `need ${need} have ${have}`);
}
const vs = lf(fs.readFileSync(path.join(HERE, '..', STUBS['verified.js']), 'utf8'));
check('stubs/verified.js issuerKeyFile is the server\'s default path (~/.leeway-mcp/verified/issuer-key.json)', /path\.join\(os\.homedir\(\), '\.leeway-mcp', 'verified', 'issuer-key\.json'\)/.test(vs));
const T = createLedgerTools({});
check('  and that path does not exist in a fresh in-memory engine', !T.fs.existsSync(T.mod('verified.js').issuerKeyFile()));

// no network or process code in the bundle
const text = fs.readFileSync(path.join(HERE, '..', 'ledger-tools.js'), 'utf8');
check('the bundle has no fetch, XMLHttpRequest, WebSocket or child_process', !/\bfetch\(|XMLHttpRequest|WebSocket|child_process/.test(text));
check('createLedgerTools runs offline: execution, radar and config file off', T.engine.env.LEEWAY_EXECUTION === 'off' && T.engine.env.LEEWAY_RADAR === 'off' && T.engine.env.LEEWAY_CONFIG === 'none');

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
