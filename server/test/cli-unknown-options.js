// Unknown options (1.10; hands-on review 1.9.1, F1): every command rejects an option it does not know with exit 2, a
// usage line and nothing done. Three parts: the option table (src/cliopts.js) against the options the code reads (so a
// new option cannot be forgotten in the table, which would make the command refuse it); unknownOption() itself; and every
// command run with an unknown option, in a scratch home (HOME, USERPROFILE, APPDATA, LOCALAPPDATA and every state path
// point into a temporary folder; no network). Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OPTIONS, specFor, unknownOption } from '../src/cliopts.js';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const INDEX = path.join(SRC, 'index.js');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const known = (cmd) => { const s = specFor(cmd); return s === 'self' ? null : new Set([...(s.value ?? []), ...(s.flag ?? []), ...(s.raw ?? []), ...(s.optional ?? [])]); };

/* ---------------- 1. the table against the code ---------------- */
{
  const lines = fs.readFileSync(INDEX, 'utf8').split('\n');
  // every option a `case '<command>':` region of the dispatch reads (opt, opts, argv.includes, a quoted '--name')
  const regions = {};
  let cur = [];
  for (const l of lines) {
    const m = [...l.matchAll(/^ {2}case '([a-z-]+)':/g)];
    if (m.length) { cur = m.map((x) => x[1]); for (const c of cur) regions[c] ??= new Set(); }
    else if (/^}/.test(l)) cur = [];
    if (!cur.length) continue;
    for (const x of l.matchAll(/\bopts?\('([a-z0-9-]+)'|argv\.includes\('--([a-z0-9-]+)'\)|'--([a-z0-9-]+)'/g)) for (const c of cur) regions[c].add(x[1] || x[2] || x[3]);
  }
  // `case 'sessions':` falls through to `case 'session':` (one region for both), and so on
  const merged = {};
  for (const [c, set] of Object.entries(regions)) merged[c] = set;
  for (const [a, b] of [['sessions', 'session'], ['intents', 'intent'], ['mandates', 'mandate'], ['approve', 'deny'], ['proxy', 'firewall']]) if (regions[a] && regions[b]) { for (const x of regions[b]) regions[a].add(x); for (const x of regions[a]) regions[b].add(x); }
  const IGNORE = new Set(['help', 'stdio']);
  let n = 0;
  for (const [c, set] of Object.entries(merged)) {
    if (IGNORE.has(c)) continue;
    const k = known(c);
    if (k === null) continue;
    const missing = [...set].filter((x) => !k.has(x) && x !== 'help');
    check(`table: every option the ${c} code reads is in cliopts.js`, missing.length === 0, `missing: ${missing.join(', ')}`);
    n++;
  }
  check('table: every command of the dispatch is in the table (or checks its own options)', Object.keys(merged).filter((c) => !IGNORE.has(c) && !specFor(c)).length === 0, Object.keys(merged).filter((c) => !IGNORE.has(c) && !specFor(c)).join(', '));
  check('table: more than 40 commands checked against their code', n > 40, String(n));
  // the helpers of index.js the commands share (approverSigners, teamServerArg, teamGrantCli): their options are in the
  // table of every command that calls them
  const src = lines.join('\n');
  const helperOpts = (name) => { const a = src.indexOf(`const ${name} = `) >= 0 ? src.indexOf(`const ${name} = `) : src.indexOf(`function ${name}(`); const b = src.indexOf('\n};\n', a) > 0 ? src.indexOf('\n};\n', a) : src.indexOf('\n}\n', a); return new Set([...src.slice(a, b).matchAll(/\bopts?\('([a-z0-9-]+)'|argv\.includes\('--([a-z0-9-]+)'\)|'--([a-z0-9-]+)'/g)].map((x) => x[1] || x[2] || x[3])); };
  const users = { approverSigners: ['approvals', 'approve', 'deny', 'grant', 'session', 'intent', 'team'], teamServerArg: ['approvals', 'approve', 'deny', 'grant', 'session', 'intent', 'team'], teamGrantCli: ['grant', 'session'] };
  for (const [h, cmds] of Object.entries(users)) {
    const o = helperOpts(h);
    check(`table: the helper ${h} reads options (${[...o].join(', ')})`, o.size > 0);
    for (const c of cmds) { const miss = [...o].filter((x) => !known(c).has(x)); check(`table: ${c} knows every option of ${h}`, miss.length === 0, miss.join(', ')); }
  }
  // the modules a command hands its words to, that do not check options themselves
  const modOpts = (file) => new Set([...fs.readFileSync(path.join(SRC, file), 'utf8').matchAll(/\b(?:opt|flag|all)\('([a-z0-9-]+)'|includes\('--([a-z0-9-]+)'\)|'--([a-z0-9-]+)'/g)].map((x) => x[1] || x[2] || x[3]));
  for (const [file, c] of [['keycli.js', 'key'], ['onchainLimitsCli.js', 'onchain-limits'], ['policycli.js', 'policy'], ['verified-verify.js', 'verified'], ['merchant.js', 'merchant']]) {
    const miss = [...modOpts(file)].filter((x) => !known(c).has(x) && x !== 'help');
    check(`table: ${c} knows every option ${file} reads`, miss.length === 0, miss.join(', '));
  }
  // every option the usage lines (`leeway-mcp --help`, the previews' lines included) name is in the table
  const usage = [...src.matchAll(/^const (?:USAGE_BASE|PASSKEY_USAGE|CONSOLE_USAGE|MANDATE_USAGE|MANDATE_VERIFY_USAGE) = '([^']*)'/gm), ...src.matchAll(/^ {2}(?:grant|session): '([^']*)'/gm)].map((m) => m[1]);
  check('table: the usage strings were found (base, passkey, console, mandate, team grants)', usage.length === 7, String(usage.length));
  const notInTable = new Set();
  for (const alt of usage.join(' | ').replace(/^usage: leeway-mcp \[/, '').split(' | ')) {
    const c = alt.split(/[ |]/)[0];
    const k = specFor(c) && specFor(c) !== 'self' && !specFor(c).delegate ? known(c) : null;
    if (k) for (const o of alt.matchAll(/--([a-z0-9][a-z0-9-]*)/g)) if (!k.has(o[1])) notInTable.add(`${c} --${o[1]}`);
  }
  check('table: every option a usage line names is in the table', notInTable.size === 0, [...notInTable].join(', '));
  const setupSrc = fs.readFileSync(path.join(SRC, 'setup.js'), 'utf8');
  const setupMain = setupSrc.slice(setupSrc.indexOf('export async function setupMain'), setupSrc.indexOf('export async function setupMain') + 600);
  check('table: setup knows the option setupMain reads (--project)', /argv\.indexOf\('--project'\)/.test(setupMain) && known('setup').has('project'));
}

/* ---------------- 2. unknownOption ---------------- */
{
  const u = unknownOption;
  check('unit: grant x 5 2 --pertx 0.5 -> unknown --pertx, did you mean --per-tx', /unknown option --pertx \(did you mean --per-tx\?\)/.test(u('grant', ['x', '5', '2', '--pertx', '0.5']) ?? ''));
  check('unit: grant x 5 2 --per-tx 0.5 --agent a -> known', u('grant', ['x', '5', '2', '--per-tx', '0.5', '--agent', 'a']) === null);
  check('unit: a value option does not swallow an option after it (--agent --pertx 0.5)', /--pertx/.test(u('grant', ['x', '5', '2', '--agent', '--pertx', '0.5']) ?? ''));
  check('unit: --per-tx=0.5 is unknown, with the hint to drop "="', /unknown option --per-tx=0\.5 \(write --per-tx <value>, without "="\)/.test(u('grant', ['x', '5', '2', '--per-tx=0.5']) ?? ''));
  check('unit: a single-dash option (-y) is unknown', /unknown option -y/.test(u('ledger', ['verify', '-y']) ?? ''));
  check('unit: a negative number and a lone "-" are words, not options', u('grant', ['x', '-5', '2']) === null && u('ledger', ['verify', '-']) === null);
  check('unit: a value that is not an option is skipped (--reason "-- careful" no; --reason x --bogus yes)', /--bogus/.test(u('stop', ['--reason', 'x', '--bogus']) ?? '') && u('stop', ['--reason', 'hack', '--for', '2h']) === null);
  check('unit: upstream --arg takes the next word whatever it is (--arg --port)', u('upstream', ['add', 'x', '--command', 'node', '--arg', '--port', '--preset', 'p']) === null);
  check('unit: an optional value (ledger anchor --tx) as a flag or with a value', u('ledger', ['anchor', '--tx']) === null && u('ledger', ['anchor', '--tx', '0xabc', '--json']) === null);
  check('unit: the alias tables (sessions, intents, mandates, firewall) are their command\'s', specFor('sessions') === OPTIONS.session && specFor('intents') === OPTIONS.intent && specFor('mandates') === OPTIONS.mandate && specFor('firewall') === OPTIONS.proxy);
  check('unit: a command that checks its own options is not checked twice', u('doctor', ['--bogus']) === null && u('watch', ['--bogus']) === null);
  check('unit: init --template hands its options to template apply (its prompts are not in the table)', u('init', ['--template', 'research-agent', '--merchants', 'a.com']) === null && /--bogus/.test(u('init', ['--bogus']) ?? ''));
  check('unit: the message is printable (control characters replaced) and short', !/[\u0000-\u001f]/.test(u('grant', ['--x\u001b[2J']) ?? '') && (u('grant', ['--' + 'a'.repeat(500)]) ?? '').length < 200);
}

/* ---------------- 3. every command, end to end ---------------- */
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-cli-unknown-'));
const home = path.join(scratch, 'home');
for (const d of ['', 'AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(home, d), { recursive: true });
const dir = path.join(scratch, 'state');
fs.mkdirSync(dir, { recursive: true });
const env = {};
for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('LEEWAY_')) env[k] = v;
Object.assign(env, {
  HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData/Roaming'), LOCALAPPDATA: path.join(home, 'AppData/Local'), XDG_CONFIG_HOME: path.join(home, '.config'),
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_AGENT_KEY_FILE: path.join(dir, 'agent-key.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
});
const run = (args) => new Promise((resolve) => {
  const p = spawn(process.execPath, [INDEX, ...args], { env, cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  const t = setTimeout(() => p.kill(), 60_000);
  p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
});
async function all(list, n = 6) { const res = new Array(list.length); let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < list.length) { const k = i++; res[k] = await run(list[k]); } })); return res; }

// one call per command (and alias) with an unknown option, in a place where the command would otherwise run
const BOGUS = '--bogus-option';
const calls = [
  ['init-wallet'], ['key', 'status'], ['approvals'], ['approve', 'X'], ['deny', 'X'], ['grants'], ['grant', 'api.example.com', '5', '2'], ['revoke-grant', 'G1'],
  ['session', 'list'], ['sessions'], ['radar'], ['digest', 'preview'], ['stop', '--status'], ['stop'], ['resume'], ['intent', 'list'], ['intents'], ['upstream', 'list'],
  ['gateway'], ['owner-state', 'reset'], ['owner-key', 'show'], ['agents', 'list'], ['ledger', 'verify'], ['ledger', 'export', '--format', 'csv'], ['sanctions', 'status'],
  ['mandate', 'verify', 'x.json'], ['mandates'], ['verified', 'show'], ['verified', 'verify', 'x.json'], ['passport', 'show'], ['approver-key', 'show', 'a'], ['approvers', 'list'],
  ['team', 'show'], ['setup'], ['init'], ['onchain-limits', 'status'], ['policy', 'check'], ['version'], ['decision-secret', 'show'], ['passkey', 'list'], ['console', 'status'],
  ['decisions'], ['safe-proposals'], ['http'], ['proxy', '--upstream', 'http://127.0.0.1:9'], ['firewall', '--upstream', 'http://127.0.0.1:9'], ['merchant', 'verify', 'x.json'],
  // the commands that check their own options
  ['doctor'], ['watch', '--no-follow'], ['isolate', '--dry-run'], ['allowances'], ['template', 'list'], ['template', 'show', 'read-only'], ['template', 'apply', 'read-only', '--dry-run'],
  ['init', '--template', 'read-only', '--dry-run'], ['try'], ['replay', '--list'], ['scan', '--no-project'], ['new'],
];
const covered = new Set(calls.map((c) => c[0]));
check('every command in the table is run with an unknown option below', Object.keys(OPTIONS).every((c) => covered.has(c)), Object.keys(OPTIONS).filter((c) => !covered.has(c)).join(', '));
const res = await all(calls.map((c) => [...c, BOGUS]));
for (const [i, c] of calls.entries()) {
  const r = res[i];
  const text = r.err + r.out;
  check(`${c.join(' ')} ${BOGUS}: exit 2, "unknown option", a usage line`, r.code === 2 && /unknown option/.test(text) && /usage: leeway-mcp/.test(text), `exit ${r.code}: ${text.slice(0, 200).replace(/\n/g, ' ')}`);
}
// nothing was done: no grant, no stop, no wallet, no state written by the refused commands
{
  const grants = fs.existsSync(env.LEEWAY_GRANTS) ? fs.readFileSync(env.LEEWAY_GRANTS, 'utf8') : '';
  check('refused: no grant was created by `grant ... --bogus-option`', !/api\.example\.com/.test(grants));
  check('refused: no agent wallet was created by `init-wallet --bogus-option`', !fs.existsSync(env.LEEWAY_AGENT_KEY_FILE));
  const st = await run(['stop', '--status', '--json']);
  check('refused: `stop --bogus-option` did not stop spending (stop --status: not stopped)', st.code === 0 && !/"stopped":\s*true/.test(st.out), `${st.code} ${st.out.slice(0, 120)}`);
}

// the hands-on review's own cases (1.9.1, F1)
{
  const [g, lv, ss, ap, ks] = await all([['grant', 'api.example.com', '5', '2', '--pertx', '0.5'], ['ledger', 'verify', '--bogus'], ['stop', '--status', '--bogus'], ['approvals', '--bogus'], ['key', 'status', '--bogus']]);
  check('F1: grant x 5 2 --pertx 0.5 -> exit 2, says "did you mean --per-tx?", no grant', g.code === 2 && /did you mean --per-tx\?/.test(g.err) && !(fs.existsSync(env.LEEWAY_GRANTS) && /api\.example\.com/.test(fs.readFileSync(env.LEEWAY_GRANTS, 'utf8'))), g.err.slice(0, 160));
  check('F1: ledger verify --bogus -> exit 2', lv.code === 2, String(lv.code));
  check('F1: stop --status --bogus -> exit 2', ss.code === 2, String(ss.code));
  check('F1: approvals --bogus -> exit 2', ap.code === 2, String(ap.code));
  check('F1: key status --bogus -> exit 2', ks.code === 2, String(ks.code));
}

// known options still work
{
  const [g, lv, ss, tl, it, ap] = await all([['grant', 'api.example.com', '5', '2', '--per-tx', '0.5'], ['ledger', 'verify', '--json'], ['stop', '--status', '--json'], ['template', 'list', '--json'], ['init', '--template', 'read-only', '--dry-run'], ['approvals']]);
  check('known: grant x 5 2 --per-tx 0.5 -> exit 0, the grant has its cap', g.code === 0 && /max \$0\.5\/tx/.test(g.out), `${g.code} ${g.out.slice(0, 160)} ${g.err.slice(0, 160)}`);
  check('known: ledger verify --json -> exit 0', lv.code === 0, `${lv.code} ${lv.err.slice(0, 160)}`);
  check('known: stop --status --json -> exit 0 (not stopped)', ss.code === 0, `${ss.code} ${ss.err.slice(0, 160)}`);
  check('known: template list --json -> exit 0', tl.code === 0, `${tl.code} ${tl.err.slice(0, 160)}`);
  check('known: init --template read-only --dry-run -> exit 0', it.code === 0, `${it.code} ${it.err.slice(0, 160)}`);
  check('known: approvals -> exit 0', ap.code === 0, `${ap.code} ${ap.err.slice(0, 160)}`);
  const h = await run(['grant', '--help']);
  check('known: grant --help still prints the help (exit 0)', h.code === 0 && /usage: leeway-mcp grant/.test(h.out), String(h.code));
}

try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* a scratch folder */ }
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
