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
import { OPTIONS, specFor, unknownOption, allOptions, REPEATABLE } from '../src/cliopts.js';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const INDEX = path.join(SRC, 'index.js');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
// every option of the command, in any of its subcommands (cliopts.js allOptions; a subcommand takes only its own: part 2)
const known = (cmd) => allOptions(cmd);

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
  const users = { approverSigners: ['approvals', 'approve', 'deny', 'grant', 'session', 'intent', 'team'], teamServerArg: ['approvals', 'approve', 'deny', 'grant', 'session', 'intent', 'team'] };
  for (const [h, cmds] of Object.entries(users)) {
    const o = helperOpts(h);
    check(`table: the helper ${h} reads options (${[...o].join(', ')})`, o.size > 0);
    for (const c of cmds) { const miss = [...o].filter((x) => !known(c).has(x)); check(`table: ${c} knows every option of ${h}`, miss.length === 0, miss.join(', ')); }
  }
  // teamGrantCli serves grant and session: each option it reads is one of grant's or of session's (a grant term on a
  // grant, a session term on a session: part 2 checks the subcommands)
  { const o = helperOpts('teamGrantCli'); const miss = [...o].filter((x) => !known('grant').has(x) && !known('session').has(x)); check(`table: grant or session knows every option of teamGrantCli (${[...o].join(', ')})`, o.size > 0 && miss.length === 0, miss.join(', ')); }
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
  check('unit: grant x 5 2 --pertx 0.5 -> unknown --pertx, did you mean --per-tx', /unknown option --pertx for grant <counterparty> <usd> <hours> \(did you mean --per-tx\?\)/.test(u('grant', ['x', '5', '2', '--pertx', '0.5']) ?? ''));
  check('unit: grant x 5 2 --per-tx 0.5 --agent a -> known', u('grant', ['x', '5', '2', '--per-tx', '0.5', '--agent', 'a']) === null);
  check('unit: a value option does not swallow an option after it (--agent --pertx 0.5: --agent needs a value, naming --pertx)', /--agent needs a value \(the next word, --pertx, is an option\)/.test(u('grant', ['x', '5', '2', '--agent', '--pertx', '0.5']) ?? ''));
  check('unit: --per-tx=0.5 is unknown, with the hint to drop "="', /unknown option --per-tx=0\.5 for grant <counterparty> <usd> <hours> \(write --per-tx <value>, without "="\)/.test(u('grant', ['x', '5', '2', '--per-tx=0.5']) ?? ''));
  check('unit: a single-dash option (-y) is unknown', /unknown option -y/.test(u('ledger', ['verify', '-y']) ?? ''));
  check('unit: a negative number and a lone "-" are words, not options', u('grant', ['x', '-5', '2']) === null && u('ledger', ['verify', '-']) === null);
  check('unit: a value that is not an option is skipped (--reason x --bogus: --bogus is unknown)', /--bogus/.test(u('stop', ['--reason', 'x', '--bogus']) ?? '') && u('stop', ['--reason', 'hack', '--for', '2h']) === null);
  check('unit: upstream --arg takes the next word whatever it is (--arg --port)', u('upstream', ['add', 'x', '--command', 'node', '--arg', '--port', '--preset', 'p']) === null);
  check('unit: an optional value (ledger anchor --tx) as a flag or with a value', u('ledger', ['anchor', '--tx']) === null && u('ledger', ['anchor', '--tx', '0xabc', '--json']) === null);
  check('unit: the alias tables (sessions, intents, mandates, firewall) are their command\'s', specFor('sessions') === OPTIONS.session && specFor('intents') === OPTIONS.intent && specFor('mandates') === OPTIONS.mandate && specFor('firewall') === OPTIONS.proxy);
  check('unit: a command that checks its own options is not checked twice', u('doctor', ['--bogus']) === null && u('watch', ['--bogus']) === null);
  check('unit: init --template hands its options to template apply (its prompts are not in the table)', u('init', ['--template', 'research-agent', '--merchants', 'a.com']) === null && /--bogus/.test(u('init', ['--bogus']) ?? ''));
  check('unit: the message is printable (control characters replaced) and short', !/[\u0000-\u001f]/.test(u('grant', ['--x\u001b[2J']) ?? '') && (u('grant', ['--' + 'a'.repeat(500)]) ?? '').length < 200);

  // hands-on review 1.10, F1: a subcommand takes only its own options; one of a sibling subcommand is unknown there, and
  // the message names the subcommand it belongs to (and the right spelling where one exists)
  const g = ['api.example.com', '5', '2'];
  check('F1 unit: grant <counterparty> --per-payment -> unknown, did you mean --per-tx? (a budget session option)', /unknown option --per-payment for grant <counterparty> <usd> <hours> \(did you mean --per-tx\? --per-payment is a budget session option/.test(u('grant', [...g, '--per-payment', '0.5']) ?? ''));
  check('F1 unit: grant <counterparty> --ttl -> unknown, an option of grant propose', /unknown option --ttl for grant <counterparty> <usd> <hours> \(it is an option of grant propose\)/.test(u('grant', [...g, '--ttl', '1h']) ?? ''));
  for (const o of ['budget', 'merchant', 'max-payments', 'template', 'hours', 'server', 'server-key']) check(`F1 unit: grant <counterparty> --${o} -> unknown`, /unknown option/.test(u('grant', [...g, `--${o}`, '1']) ?? ''));
  check('F1 unit: grant <counterparty> --local -> unknown (a team-vote flag)', /unknown option --local/.test(u('grant', [...g, '--local']) ?? ''));
  check('F1 unit: grant <counterparty> keeps --per-tx, --agent, --as, --key-file (team mode signs a grant)', u('grant', [...g, '--per-tx', '1', '--agent', 'a', '--as', 'alice', '--key-file', 'k.json']) === null);
  check('F1 unit: options before the counterparty are the grant\'s too', u('grant', ['--per-tx', '1', ...g]) === null && /--ttl/.test(u('grant', ['--ttl', '5', ...g]) ?? ''));
  check('F1 unit: grant propose takes --per-tx --agent --as --server --server-key --ttl --local, not --budget', u('grant', ['propose', ...g, '--per-tx', '1', '--agent', 'a', '--as', 'b', '--server', 'https://t', '--server-key', 'K', '--ttl', '30', '--local']) === null && /--budget for grant propose/.test(u('grant', ['propose', ...g, '--budget', '1']) ?? ''));
  check('F1 unit: grant approve takes --as --key-file --server --server-key --local, not --ttl or --per-tx', u('grant', ['approve', 'G1', '--as', 'b', '--key-file', 'k', '--server', 'https://t', '--server-key', 'K', '--local']) === null && /--ttl/.test(u('grant', ['approve', 'G1', '--ttl', '5']) ?? '') && /--per-tx/.test(u('grant', ['approve', 'G1', '--per-tx', '5']) ?? ''));
  const ss = ['start', '--budget', '5', '--per-payment', '1', '--merchant', 'h.example', '--hours', '1'];
  check('F1 unit: session start takes its own options', u('session', [...ss, '--max-payments', '3', '--agent', 'a', '--template', 'research', '--as', 'x', '--key-file', 'k']) === null);
  check('F1 unit: session start --ttl -> unknown, an option of session propose', /unknown option --ttl for session start \(it is an option of session propose\)/.test(u('session', [...ss, '--ttl', '5m']) ?? ''));
  check('F1 unit: session start --per-tx -> unknown, did you mean --per-payment? (a grant option)', /--per-tx for session start \(did you mean --per-payment\? --per-tx is a grant option/.test(u('session', [...ss, '--per-tx', '0.5']) ?? ''));
  check('F1 unit: session start --days / --json -> unknown (session suggest options)', /--days for session start/.test(u('session', [...ss, '--days', '3']) ?? '') && /--json for session start/.test(u('session', [...ss, '--json']) ?? ''));
  check('F1 unit: session suggest takes --days --hours --json, not --budget', u('session', ['suggest', '--days', '14', '--hours', '8', '--json']) === null && /--budget for session suggest/.test(u('session', ['suggest', '--budget', '5']) ?? ''));
  check('F1 unit: session list / sessions / session end take no option', /--json for session list/.test(u('session', ['list', '--json']) ?? '') && /--budget for session list/.test(u('sessions', ['--budget', '5']) ?? '') && /--hours for session end/.test(u('session', ['end', 'S1', '--hours', '2']) ?? ''));
  check('F1 unit: session propose takes the session terms and the team options', u('session', ['propose', '--budget', '5', '--per-payment', '1', '--merchant', 'h', '--hours', '1', '--max-payments', '2', '--agent', 'a', '--as', 'b', '--server', 'https://t', '--ttl', '30']) === null);
  check('F1 unit: agents rotate --daily -> unknown (an option of agents add); agents add --daily 5 known', /--daily for agents rotate \(it is an option of agents add\)/.test(u('agents', ['rotate', 'bot', '--daily', '5']) ?? '') && u('agents', ['add', 'bot', '--daily', '5', '--per-tx', '1']) === null);
  check('F1 unit: ledger verify --format -> unknown (an option of ledger export)', /--format for ledger verify \(it is an option of ledger export\)/.test(u('ledger', ['verify', '--format', 'csv']) ?? ''));
  check('F1 unit: ledger export / anchor / join / verify-export keep their options', u('ledger', ['export', '--format', 'csv', '--since', '7d', '--out', 'f', '--force', '--agent', 'a', '--spends', '--sign', 'none', '--manifest', 'm']) === null && u('ledger', ['anchor', '--seq', '3', '--chain', 'base-sepolia', '--tx', '--json']) === null && u('ledger', ['join', '--out', 'f', '--force', '--json']) === null && u('ledger', ['verify-export', 'f', '--key', 'K', '--keys', 'k', '--ledger', 'l', '--allow-unpinned', '--json']) === null);
  check('F1 unit: passport show --days -> unknown (an option of passport issue); issue --label alone is accepted', /--days for passport show/.test(u('passport', ['show', '--days', '3']) ?? '') && u('passport', ['issue', '--days', '3', '--label']) === null && /--days for passport show/.test(u('passport', ['--days', '3']) ?? ''));
  check('F1 unit: owner-key show --out -> unknown; init --rotate --out known', /--out for owner-key show/.test(u('owner-key', ['show', '--out', 'f']) ?? '') && u('owner-key', ['init', '--rotate', '--out', 'f']) === null);
  check('F1 unit: digest preview --force -> unknown (send-now); mandate list --budget -> unknown (issue)', /--force for digest preview/.test(u('digest', ['preview', '--force']) ?? '') && /--budget for mandate list/.test(u('mandates', ['--budget', '5']) ?? ''));
  check('F1 unit: intent approve --as known; intent list --as unknown', u('intent', ['approve', 'I1', '--as', 'a', '--server', 'https://t']) === null && /--as for intent list/.test(u('intents', ['--as', 'a']) ?? ''));
  check('F1 unit: an unknown subcommand is left to the command (its usage line), with every option of the command', u('session', ['strat', '--budget', '5']) === null && u('ledger', ['bogus', '--json']) === null);

  // hands-on review 1.10, F2: a value option needs its value
  check('F2 unit: grant x 5 2 --per-tx (nothing after) -> "--per-tx needs a value"', /grant: --per-tx needs a value; nothing was done/.test(u('grant', [...g, '--per-tx']) ?? ''));
  check('F2 unit: grant x 5 2 --per-tx --agent a -> --per-tx needs a value (the next word is an option)', /--per-tx needs a value \(the next word, --agent, is an option\)/.test(u('grant', [...g, '--per-tx', '--agent', 'a']) ?? ''));
  check('F2 unit: an empty value ("") is no value', /--per-tx needs a value \(it is empty\)/.test(u('grant', [...g, '--per-tx', '']) ?? '') && /needs a value/.test(u('grant', [...g, '--agent', '  ']) ?? ''));
  check('F2 unit: grant --agent, agents add --daily, session start --agent, ledger export --since: each needs a value', [u('grant', [...g, '--agent']), u('agents', ['add', 'bot2', '--daily']), u('session', [...ss, '--agent']), u('ledger', ['export', '--since']), u('merchant', ['sign', '--key'])].every((m) => /needs a value/.test(m ?? '')));
  check('F2 unit: a negative number is still a value (--per-tx -1: the command judges it)', u('grant', [...g, '--per-tx', '-1']) === null && u('agents', ['add', 'b', '--daily', '-5']) === null);
  check('F2 unit: an optional-value option still stands alone (ledger anchor --tx, passport issue --label, passkey revoke --resign)', u('ledger', ['anchor', '--tx']) === null && u('passport', ['issue', '--label']) === null && u('passkey', ['revoke', '--resign']) === null);
  check('F2 unit: a raw option still takes an option-looking word (upstream add --arg --port)', u('upstream', ['add', 'x', '--command', 'node', '--arg', '--port']) === null);
  // re-review 1.10, R1: a single-value option given twice is a usage error; the repeatable ones stay repeatable
  check('R1 unit: grant x 5 2 --per-tx 9 --per-tx 0.5 -> "--per-tx given twice (9 and 0.5)"', /grant: --per-tx given twice \(9 and 0\.5\): give it once; nothing was done/.test(u('grant', [...g, '--per-tx', '9', '--per-tx', '0.5']) ?? ''));
  check('R1 unit: the same value twice is refused too, and agents add --daily, session start --budget, grant --agent', /given twice \(9 both times\)/.test(u('grant', [...g, '--per-tx', '9', '--per-tx', '9']) ?? '') && [u('agents', ['add', 'b', '--daily', '5', '--daily', '6']), u('session', ['start', '--budget', '5', '--budget', '50', '--per-payment', '1', '--merchant', 'm', '--hours', '1']), u('grant', [...g, '--agent', 'a', '--agent', 'b'])].every((m) => /given twice/.test(m ?? '')));
  check('R1 unit: the documented repeatable options stay repeatable (--merchant, --as, mandate --payee/--rail/--chain, team --approver, upstream --agents/--env-from/--arg, merchant --revoke)', [u('session', ['start', '--merchant', 'a', '--merchant', 'b', '--budget', '5', '--per-payment', '1', '--hours', '1']), u('session', ['approve', 'id', '--as', 'alice', '--as', 'bob']), u('mandate', ['issue', '--payee', 'a', '--payee', 'b', '--rail', 'x', '--rail', 'y', '--chain', 'base', '--chain', 'polygon']), u('team', ['init', '--approver', 'a=k', '--approver', 'b=k']), u('upstream', ['add', 'x', '--agents', 'a', '--agents', 'b', '--env-from', 'A', '--env-from', 'B', '--arg', '1', '--arg', '2']), u('merchant', ['keys', '--revoke', 'a', '--revoke', 'b'])].every((m) => m === null));
  check('R1 unit: every option index.js reads with opts() is repeatable for some command (the list cannot fall behind)', (() => { const src = fs.readFileSync(INDEX, 'utf8'); const names = [...new Set([...src.matchAll(/\bopts\('([a-z-]+)'\)/g)].map((m) => m[1]))]; return names.length >= 8 && names.every((n) => Object.values(REPEATABLE).some((l) => l.includes(n))); })());
  // re-review 1.10, R9: no far-fetched "did you mean"; a known concept or a sibling's option instead
  check('R9 unit: grant x 5 2 --days 3 does not suggest --as; it says a grant runs for <hours>', (() => { const m = u('grant', [...g, '--days', '3']) ?? ''; return !/did you mean --as/.test(m) && /a grant runs for <hours>, its third word: 3 days is 72/.test(m); })());
  check('R9 unit: session start --days 3 -> did you mean --hours?', /did you mean --hours\?/.test(u('session', ['start', '--days', '3']) ?? ''));
  check('R9 unit: a 4-letter name 2 edits from an option gets no suggestion (ledger verify --sjno); near typos still do (--pertx, --staus, --resaon, -f, --dialy)', !/did you mean/.test(u('ledger', ['verify', '--sjno']) ?? 'x') && /did you mean --per-tx\?/.test(u('grant', [...g, '--pertx', '1']) ?? '') && /did you mean --status\?/.test(u('stop', ['--staus']) ?? '') && /did you mean --reason\?/.test(u('stop', ['--resaon', 'x']) ?? '') && /did you mean --for\?/.test(u('stop', ['-f']) ?? '') && /did you mean --daily\?/.test(u('agents', ['add', 'b', '--dialy', '5']) ?? ''));
  check('R1 unit: stop takes a repeat without refusing (index.js picks the safer value)', u('stop', ['--for', '5m', '--for', '30'], { repeats: false }) === null);
  check('F3 unit: stop words its message for the stop that goes ahead', /stop: unknown option -f \(did you mean --for\?\); it was ignored: the stop is recorded anyway/.test(u('stop', ['-f'], { tail: 'it was ignored: the stop is recorded anyway' }) ?? ''));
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
  ['session', 'list'], ['sessions'], ['radar'], ['digest', 'preview'], ['stop', '--status'], ['resume'], ['intent', 'list'], ['intents'], ['upstream', 'list'],
  ['gateway'], ['owner-state', 'reset'], ['lock', 'list'], ['owner-key', 'show'], ['agents', 'list'], ['ledger', 'verify'], ['ledger', 'export', '--format', 'csv'], ['sanctions', 'status'],
  ['mandate', 'verify', 'x.json'], ['mandates'], ['verified', 'show'], ['verified', 'verify', 'x.json'], ['passport', 'show'], ['approver-key', 'show', 'a'], ['approvers', 'list'],
  ['team', 'show'], ['setup'], ['init'], ['onchain-limits', 'status'], ['policy', 'check'], ['version'], ['decision-secret', 'show'], ['passkey', 'list'], ['console', 'status'],
  ['decisions'], ['safe-proposals'], ['http'], ['proxy', '--upstream', 'http://127.0.0.1:9'], ['signer-rpc', '--upstream', 'http://127.0.0.1:9'], ['firewall', '--upstream', 'http://127.0.0.1:9'], ['merchant', 'verify', 'x.json'],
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
  check('refused: `stop --status --bogus-option` is refused and nothing stopped spending (stop --status: not stopped)', st.code === 0 && !/"stopped":\s*true/.test(st.out), `${st.code} ${st.out.slice(0, 120)}`);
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

// hands-on review 1.10, F1 and F2: an option of a sibling subcommand, or a value option without its value, creates nothing
{
  const G = ['grant', 'f1.example', '5', '2'];
  const SS = ['session', 'start', '--budget', '5', '--per-payment', '1', '--merchant', 'f1s.example', '--hours', '1'];
  const cases = [
    [[...G, '--per-payment', '0.5'], /did you mean --per-tx\?/], [[...G, '--ttl', '1h'], /an option of grant propose/],
    [[...G, '--budget', '1', '--merchant', 'x', '--max-payments', '1', '--template', 'foo', '--hours', '99', '--local'], /unknown option --budget/],
    [[...SS, '--per-tx', '0.5'], /did you mean --per-payment\?/], [[...SS, '--ttl', '5m'], /an option of session propose/],
    [[...G, '--per-tx'], /--per-tx needs a value/], [[...G, '--agent'], /--agent needs a value/], [[...G, '--per-tx', '--agent', 'a'], /--per-tx needs a value/],
    [['agents', 'add', 'bot2', '--daily'], /--daily needs a value/], [[...SS, '--agent'], /--agent needs a value/], [['agents', 'rotate', 'bot2', '--daily', '5'], /an option of agents add/],
  ];
  const res = await all(cases.map((c) => c[0]));
  for (const [i, [args, re]] of cases.entries()) {
    const r = res[i];
    check(`F1/F2: ${args.join(' ')} -> exit 2, ${re.source}, a usage line`, r.code === 2 && re.test(r.err) && /usage: leeway-mcp/.test(r.err) && /nothing was done/.test(r.err), `exit ${r.code}: ${r.err.slice(0, 200)}`);
  }
  const grants = fs.existsSync(env.LEEWAY_GRANTS) ? fs.readFileSync(env.LEEWAY_GRANTS, 'utf8') : '';
  const sessions = fs.existsSync(env.LEEWAY_SESSIONS) ? fs.readFileSync(env.LEEWAY_SESSIONS, 'utf8') : '';
  // re-review 1.10, R1 through the CLI: a repeated single-value option creates nothing
  {
    const rr = await all([[...G, '--per-tx', '9', '--per-tx', '0.5'], ['agents', 'add', 'bot2', '--daily', '5', '--daily', '6'], ['template', 'apply', 'shopping-agent', '--dry-run', '--merchants', 'a.example', '--merchants', 'b.example']]);
    check('R1: grant f1.example 5 2 --per-tx 9 --per-tx 0.5 -> exit 2, "given twice", a usage line', rr[0].code === 2 && /--per-tx given twice \(9 and 0\.5\)/.test(rr[0].err) && /usage: leeway-mcp grant/.test(rr[0].err), `${rr[0].code} ${rr[0].err.slice(0, 200)}`);
    check('R1: agents add bot2 --daily 5 --daily 6 -> exit 2', rr[1].code === 2 && /--daily given twice/.test(rr[1].err), `${rr[1].code} ${rr[1].err.slice(0, 200)}`);
    check('R1: template apply shopping-agent --merchants a --merchants b -> exit 2 (template prompts too)', rr[2].code === 2 && /--merchants given twice \(a\.example and b\.example\)/.test(rr[2].err), `${rr[2].code} ${rr[2].err.slice(0, 200)}`);
  }
  check('F1/F2: no grant and no session was created by any of them', !/f1\.example/.test(grants) && !/f1s\.example/.test(sessions));
  check('F1/F2: no agent was added', !fs.existsSync(path.join(home, '.leeway-mcp', 'agents.json')) || !/bot2/.test(fs.readFileSync(path.join(home, '.leeway-mcp', 'agents.json'), 'utf8')));
  // the documented session start still runs, with every term it was given
  const ok = await run([...SS.slice(0, 2), '--budget', '5', '--per-payment', '1', '--merchant', 'f1ok.example', '--hours', '1', '--max-payments', '3']);
  check('F1: session start with its own options -> exit 0, started with its terms', ok.code === 0 && /f1ok\.example/.test(ok.out) && /max \$1 per payment/.test(ok.out) && /at most 3 payments/.test(ok.out), `${ok.code} ${ok.out.slice(0, 200)} ${ok.err.slice(0, 200)}`);
}

// hands-on review 1.10, F3: `stop` always stops. In a state folder of its own (the checks above need spending not stopped)
{
  const d3 = path.join(scratch, 'stop');
  const h3 = path.join(d3, 'home');
  for (const x of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h3, x), { recursive: true });
  const e3 = { ...env, HOME: h3, USERPROFILE: h3, APPDATA: path.join(h3, 'AppData/Roaming'), LOCALAPPDATA: path.join(h3, 'AppData/Local'), XDG_CONFIG_HOME: path.join(h3, '.config') };
  for (const k of Object.keys(e3)) if (/^LEEWAY_(LEDGER|LEDGER_LOG|GRANTS|SESSIONS|APPROVALS|AGENT_KEY_FILE|OWNER_KEY_FILE)$/.test(k)) e3[k] = path.join(d3, path.basename(env[k]));
  const run3 = (args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [INDEX, ...args], { env: e3, cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { err += x; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  const stops = () => (fs.existsSync(e3.LEEWAY_LEDGER_LOG) ? fs.readFileSync(e3.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.kind === 'spend_stop') : []);
  const cases = [
    [['-f'], /unknown option -f \(did you mean --for\?\); it was ignored: the stop is recorded anyway/],
    [['--resaon', 'agent loose'], /unknown option --resaon \(did you mean --reason\?\)/],
    [['--for', '30'], /--for 30 is not a duration .* until the owner resumes/],
    [['--for', '0m'], /--for must be more than 0/],
    [['--for'], /--for needs a value/],
    [[BOGUS, '--reason', 'kept'], /unknown option --bogus-option/],
  ];
  for (const [i, [args, re]] of cases.entries()) {
    const r = await run3(['stop', ...args]);
    const st = stops();
    check(`F3: stop ${args.join(' ')} -> stopped anyway (exit 0, STOPPED, ledger entry), a warning naming the problem and the usage`, r.code === 0 && /STOPPED since/.test(r.out) && st.length === i + 1 && re.test(r.err) && /\[leeway-mcp\] warning: /.test(r.err) && /usage: leeway-mcp stop/.test(r.err), `exit ${r.code}, ${st.length} stops: ${r.err.slice(0, 240)}`);
  }
  const st = stops();
  check('F3: a bad --for stops without an end (until the owner resumes)', !st[2].until && !st[3].until && !st[4].until);
  check('F3: the reason given next to a bad option is kept', st[5].reason === 'kept', JSON.stringify(st[5]));
  const s3 = await run3(['stop', '--status', '--json']);
  check('F3: stop --status says stopped (exit 3)', s3.code === 3 && /"stopped":\s*true/.test(s3.out), `${s3.code} ${s3.out.slice(0, 120)}`);
  const sb = await run3(['stop', '--status', '--bogus']);
  check('F3: stop --status (it only reads) still refuses an unknown option (exit 2)', sb.code === 2 && /unknown option --bogus/.test(sb.err), String(sb.code));
  const okStop = await run3(['stop', '--reason', 'drill', '--for', '2h']);
  check('F3: a well-formed stop prints no warning', okStop.code === 0 && !/warning: stop:/.test(okStop.err) && Boolean(stops().at(-1).until), okStop.err.slice(0, 200));
  // re-review 1.10, R1: a repeated --for still stops, with the safer value (the longest, or none that ends) and a warning
  const t0 = Date.now();
  const r1 = await run3(['stop', '--for', '5m', '--for', '2h']);
  const s1 = stops().at(-1);
  check('R1: stop --for 5m --for 2h -> stopped (exit 0) for the longer, 2h, with a warning', r1.code === 0 && /STOPPED since/.test(r1.out) && Date.parse(s1.until) - t0 > 100 * 60_000 && /--for given 2 times \(5m, 2h\): the longest, 2h, is used/.test(r1.err), `${r1.code} ${s1?.until} ${r1.err.slice(0, 200)}`);
  const r2 = await run3(['stop', '--for', '5m', '--for', '30']);
  check('R1: stop --for 5m --for 30 -> stopped without an end (one is not a duration), with a warning', r2.code === 0 && !stops().at(-1).until && /one is not a duration/.test(r2.err), `${r2.code} ${r2.err.slice(0, 200)}`);
  const r3 = await run3(['stop', '--reason', 'a', '--reason', 'b']);
  check('R1: stop --reason a --reason b -> stopped, both reasons recorded, a warning', r3.code === 0 && stops().at(-1).reason === 'a / b' && /--reason given 2 times/.test(r3.err), `${r3.code} ${JSON.stringify(stops().at(-1))}`);
}

// hands-on review 1.10.0, L2: a refused command changes nothing in the state folder. The one file a run can create is the
// ledger head marker, which every start (`--version` included) writes once on a state folder that has none: the CHANGELOG
// says so. Default state paths (no LEEWAY_LEDGER), as a new user has them
{
  const fresh = (name) => {
    const h = path.join(scratch, name);
    for (const x of ['.leeway-mcp', 'AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, x), { recursive: true });
    const e = { ...env, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData/Roaming'), LOCALAPPDATA: path.join(h, 'AppData/Local'), XDG_CONFIG_HOME: path.join(h, '.config') };
    for (const k of Object.keys(e)) if (/^LEEWAY_(LEDGER|LEDGER_LOG|GRANTS|SESSIONS|APPROVALS|AGENT_KEY_FILE|OWNER_KEY_FILE)$/.test(k)) delete e[k];
    return { h, e };
  };
  const runIn = (e, args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [INDEX, ...args], { env: e, cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { err += x; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  // every file under the home folder (the state folder and the head copies outside it), with its bytes
  const snap = (h) => { const m = {}; const walk = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, n.name); if (n.isDirectory()) walk(f); else m[path.relative(h, f).replace(/\\/g, '/')] = fs.readFileSync(f).toString('base64'); } }; walk(h); return m; };
  const REFUSED = [['grant', 'api.example.com', '5', '2', '--pertx', '0.5'], ['ledger', 'verify', '--bogus'], ['approvals', '--bogus'], ['session', 'start', '--budget', '5', '--per-payment', '1', '--merchant', 'l2.example', '--hours', '1', '--ttl', '5m']];
  // a state folder that has its marker already (one start before): every refused command leaves it exactly as it was
  const A = fresh('l2-used');
  const v = await runIn(A.e, ['--version']);
  const before = snap(A.h);
  const codes = [];
  for (const args of REFUSED) codes.push((await runIn(A.e, args)).code);
  const after = snap(A.h);
  check('L2: (setup) one start wrote the ledger head marker into the state folder', v.code === 0 && Object.keys(before).includes('.leeway-mcp/ledger.head.json'), Object.keys(before).join(', '));
  check('L2: refused commands (exit 2) on a state folder with its marker: no file created, changed or removed', codes.every((c) => c === 2) && JSON.stringify(after) === JSON.stringify(before), `${codes.join(',')} · ${Object.keys(after).filter((k) => after[k] !== before[k]).concat(Object.keys(before).filter((k) => !(k in after))).join(', ')}`);
  // a state folder with no marker: a refused command writes the marker and nothing else, as `--version` does
  const B = fresh('l2-new'), C = fresh('l2-version');
  const g = await runIn(B.e, REFUSED[0]);
  await runIn(C.e, ['--version']);
  const sb = snap(B.h), sc = snap(C.h);
  check('L2: on a state folder with no marker, a refused command creates only ledger.head.json, the same file `--version` creates', g.code === 2 && JSON.stringify(Object.keys(sb)) === JSON.stringify(['.leeway-mcp/ledger.head.json']) && JSON.stringify(Object.keys(sc)) === JSON.stringify(Object.keys(sb)), `${g.code} · ${Object.keys(sb).join(', ')} · --version: ${Object.keys(sc).join(', ')}`);
  // the repository's CHANGELOG, or the copy next to src/ in the installed package
  const cl = fs.readFileSync([path.join(SRC, '..', '..', 'CHANGELOG.md'), path.join(SRC, '..', 'CHANGELOG.md')].find((f) => fs.existsSync(f)), 'utf8');
  check('L2: the CHANGELOG no longer says "before anything is read or written" for unknown options, and names the head marker', !/usage of the command, before anything is read or written/.test(cl) && /the one file such a run can create is `ledger\.head\.json`/.test(cl));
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
