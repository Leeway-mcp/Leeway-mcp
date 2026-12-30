// Follow-ups of the final 1.9.0 review (D:/leeway-review/release-190/FINAL-REVIEW.md E, F; PRE-FINAL P4-4, P4-5;
// release-head P4-5), each with a check that fails before its fix:
//   E1 exit codes: 0 done, 1 failed or refused, 2 a usage error, for every command (docs/EXIT_CODES.md)
//   E2 `<command> --help`: a usage block (what it does, options, exit codes, its docs page), not one line
//   E3 `setup` exits 1 when its own doctor finds a problem or the owner key is not pinned
//   E4 `init-wallet` next to a keystore key: refused, exit 1, nothing created
//   E5 `resume` with an owner key on probation refuses BEFORE it asks for the passphrase
//   F  Windows: `key export` gives the plain key file an owner-only ACL, in a folder whose ACL lets Authenticated Users
//      modify what is created in it
//   P4-5 an upstream added before the owner key existed (opt-out): doctor, `upstream adopt` and the gateway name the way
//      out (`upstream add --replace` with the key), not `upstream adopt`, which refuses it
// Offline: every process gets a scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP and TMP, every LEEWAY_* from this
// file, and fetch refused. On Windows the scratch is a leeway-tmp folder on the checkout's drive.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// FOLLOWUPS_SRV=<server folder> runs these checks against another tree (the base, to see them fail before the fixes)
const SRV = process.env.FOLLOWUPS_SRV ? path.resolve(process.env.FOLLOWUPS_SRV) : path.resolve(HERE, '..');
const SRC = path.join(SRV, 'src');
const REPO = path.resolve(SRV, '..');
const scratchRoot = process.platform === 'win32' ? path.join(path.parse(SRV).root, 'leeway-tmp') : os.tmpdir();
fs.mkdirSync(scratchRoot, { recursive: true });
const ROOT = fs.mkdtempSync(path.join(scratchRoot, 'cli-followups-'));
const OFF = path.join(ROOT, 'offline.mjs');
fs.writeFileSync(OFF, "import os from 'node:os'; const u = os.userInfo.bind(os); os.userInfo = (o) => ({ ...u(o), homedir: process.env.USERPROFILE || process.env.HOME }); globalThis.fetch = async (x) => { throw new TypeError('offline test: ' + String(x).slice(0, 40) + ' refused'); };\n");
const OFFURL = pathToFileURL(OFF).href;
const FAKE = path.join(HERE, 'fixtures', 'fake-upstream-mcp.mjs');
const FAKE_TTY = pathToFileURL(path.join(HERE, 'fixtures', 'fake-tty.mjs')).href;
const PASS = 'the owners own passphrase 4242';

let passed = 0, failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'FAKE_UPSTREAM_LOG'));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const env = { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', FAKE_UPSTREAM_LOG: path.join(h, 'calls.jsonl'), ...extra };
  for (const c of ['BASE', 'BASE_SEPOLIA', 'ETHEREUM']) env[`LEEWAY_RPC_${c}`] = 'http://127.0.0.1:9';
  return { h, d: path.join(h, '.leeway-mcp'), env };
}
const cli = (H, args, { input = '', tty = false } = {}) => {
  const r = spawnSync(process.execPath, ['--import', OFFURL, ...(tty ? ['--import', FAKE_TTY] : []), path.join(SRC, 'index.js'), ...args], { env: H.env, cwd: H.h, input, encoding: 'utf8', timeout: 120000 });
  return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '', all: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};
function script(H, code) {
  const f = path.join(ROOT, `s${crypto.randomBytes(6).toString('hex')}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', `${pathToFileURL(SRC).href}/`));
  const r = spawnSync(process.execPath, ['--import', OFFURL, f], { env: H.env, encoding: 'utf8', timeout: 120000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-1200) }; }
}
// runs a command and answers each prompt when it appears, in order (as test/setup.js does)
function expectRun(args, env, steps, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, cwd: env.HOME, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', seen = 0;
    const q = [...steps];
    const pump = () => {
      const all = stdout + stderr;
      while (q.length && q[0][0].test(all.slice(seen))) { const [re, a] = q.shift(); const m = re.exec(all.slice(seen)); seen += m.index + m[0].length; child.stdin.write(`${a}\n`); }
      if (!q.length && /Lock or diary/.test(all)) child.stdin.end();
    };
    child.stdout.on('data', (b) => { stdout += b; pump(); });
    child.stderr.on('data', (b) => { stderr += b; pump(); });
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (status) => { clearTimeout(t); resolve({ status, stdout, stderr }); });
  });
}
// one stdio server start (the first one anchors the owner state), then closed
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', OFFURL, path.join(SRC, 'index.js')], env, stderr: 'pipe' });
  const c = new Client({ name: 'cli-followups', version: '1' });
  try { await c.connect(transport); await c.listTools(); } catch { /* the checks below say what is wrong */ } finally { await c.close().catch(() => {}); }
}

try {
  /* ============ E1: one exit-code rule ============ */
  {
    const H = scratch('e1', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    // usage errors: 2 (several were 1 before: the review's stop --for 2q and allowances --chain nope among them)
    const usage = [
      ['stop', '--status', '--bogus'], ['allowances', '--chain', 'nope'], ['allowances', '--days', '0'], ['allowances', '--bogus'],
      ['agents', 'bogus'], ['no-such-command'], ['key', 'bogus'], ['key', 'export'], ['isolate', '--bogus'], ['isolate', '--dry-run', '--client', 'emacs'],
      ['onchain-limits', 'bogus'], ['revoke-grant'], ['approve'], ['grant', 'shop.example'], ['sanctions', 'check', '0x12'], ['ledger', 'bogus'],
      ['upstream', 'bogus'], ['intent', 'bogus'], ['owner-key', 'bogus'], ['team', 'veto', 'maybe'], ['session', 'start', '--merchant', 'x.example'], ['watch', '--bogus'],
    ];
    const wrong = [];
    for (const a of usage) { const r = cli(H, a); if (r.status !== 2) wrong.push(`${a.join(' ')} -> ${r.status}`); }
    check('E1: every usage error exits 2 (unknown command, subcommand or option, a missing or malformed argument)', wrong.length === 0, wrong.join('; '));
    // `stop --for 2q` was a usage error here (exit 2, nothing stopped); since 1.10 the panic button fails closed (hands-on
    // review 1.10, F3): it stops without an end and prints the warning with the usage of the command, exit 0
    const s = cli(scratch('e1-stop', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }), ['stop', '--for', '2q']);
    check('E1: stop --for 2q stops anyway (exit 0) and prints the usage of the command', s.status === 0 && /STOPPED since/.test(s.out) && /usage: leeway-mcp stop/.test(s.err), `${s.status} ${s.err}`);
    // failures and refusals: 1
    const fail = [['revoke-grant', 'GFFFFFF'], ['approve', 'AFFFFFFFFFFFFFFF'], ['upstream', 'remove', 'nothing-here']];
    const wrong1 = [];
    for (const a of fail) { const r = cli(H, a); if (r.status !== 1) wrong1.push(`${a.join(' ')} -> ${r.status}: ${r.err.trim().split('\n')[0]}`); }
    check('E1: a failure or a refusal exits 1 (an unknown id, nothing to remove)', wrong1.length === 0, wrong1.join('; '));
    const al = cli(H, ['allowances', '--chain', 'base-sepolia']);
    check('E1: allowances without an agent wallet is a failure (1), without the usage line', al.status === 1 && /no agent wallet/.test(al.err) && !/usage: leeway-mcp allowances/.test(al.err), `${al.status} ${al.err}`);
    let doc = '';
    try { doc = fs.readFileSync(path.join(REPO, 'docs', 'EXIT_CODES.md'), 'utf8'); } catch { /* checked below */ }
    check('E1: docs/EXIT_CODES.md states the rule and the commands with codes of their own', /\*\*2\*\* \| A usage error/.test(doc) && /`stop --status`/.test(doc) && /`allowances`/.test(doc) && /`setup`/.test(doc));
  }

  /* ============ N4 (final review 1.9.0): doctor rejects an option it does not know ============ */
  {
    const H = scratch('n4');
    const wrong = [];
    for (const a of [['doctor', '--bogus'], ['doctor', '--heath'], ['doctor', 'extra'], ['doctor', '--probe'], ['doctor', '--health', '--port']]) {
      const r = cli(H, a);
      if (r.status !== 2 || !/usage: leeway-mcp doctor/.test(r.err) || /problems? · \d+ warnings?/.test(r.out)) wrong.push(`${a.join(' ')} -> ${r.status}: ${r.err.trim().split('\n')[0]}`);
    }
    check('N4: doctor with an unknown option, a stray word or a missing value exits 2 with its usage, and checks nothing', wrong.length === 0, wrong.join('; '));
    const h = cli(H, ['doctor', '--health']);
    const hp = cli(H, ['doctor', '--health', '--probe', 'http://127.0.0.1:9/health']);
    check('N4: doctor --health and --health --probe <url> still run (exit 0 or 1, not 2)', [0, 1].includes(h.status) && [0, 1].includes(hp.status) && /problems? · \d+ warnings?/.test(h.out), `${h.status} ${hp.status} ${h.err.slice(-300)}`);
  }

  /* ============ E2: help is a usage block ============ */
  {
    const H = scratch('e2');
    const cmds = ['setup', 'init', 'init-wallet', 'key', 'stop', 'resume', 'watch', 'doctor', 'isolate', 'allowances', 'approvals', 'approve', 'grant', 'session', 'agents', 'owner-key', 'owner-state', 'ledger', 'sanctions', 'upstream', 'gateway', 'team', 'policy', 'verified', 'http', 'proxy', 'radar',
      // the previews' own help, with their setting off (hands-on review 1.11, N3)
      'console', 'passkey'];
    const bad = [];
    for (const c of cmds) {
      const r = cli(H, [c, '--help']);
      const lines = r.out.trimEnd().split('\n');
      const docsLine = lines.find((l) => l.startsWith('docs: ')) ?? '';
      const page = /\/blob\/main\/(.+\.md)$/.exec(docsLine)?.[1];
      const why = r.status !== 0 ? `exit ${r.status}` : !new RegExp(`^usage: leeway-mcp ${c}\\b`, 'm').test(r.out) ? 'no usage line' : lines.length < 6 ? `${lines.length} lines` : !/^exit codes/m.test(r.out) ? 'no exit codes' : !page ? `no docs page (${docsLine})` : !fs.existsSync(path.join(REPO, page)) ? `docs page ${page} does not exist` : null;
      if (why) bad.push(`${c}: ${why}`);
    }
    check(`E2: \`<command> --help\` prints a usage block (usage, what it does, exit codes, an existing docs page) for ${cmds.length} commands`, bad.length === 0, bad.join('; '));
    const st = cli(H, ['stop', '--help']).out;
    check('E2: stop --help explains --for and --status, and lists the --status codes', /--for <N>m\|<N>h\|<N>d\s+the stop lifts itself/.test(st) && /3 stopped/.test(st) && /docs\/STOP\.md/.test(st), st);
    const se = cli(H, ['setup', '--help']).out;
    check('E2: setup --help says what setup does and writes, and when it exits 1', /writes its pin \(LEEWAY_OWNER_PUBKEY\)/.test(se) && /1 not done/.test(se), se);
    const top = cli(H, ['--help']).out;
    check('E2: the command list names the exit-code rule', /exit codes: 0 done · 1 failed or refused · 2 a usage error/.test(top));
    // hands-on review 1.11, N3: the preview commands and the firewall name are in the list with their settings off
    check('E2 (1.11 N3): --help names console and passkey as previews, and firewall as proxy', /^ {2}leeway-mcp console pair \| list \| revoke \| status \| run +\(preview, LEEWAY_CONSOLE=preview/m.test(top) && /^ {2}leeway-mcp passkey add \| list \| revoke +\(preview, LEEWAY_PASSKEY=preview/m.test(top) && /^ {2}leeway-mcp firewall \.\.\. +the same command as proxy/m.test(top), top.slice(-1500));
    const cs = cli(H, ['console', '--help']).out;
    check('E2 (1.11 N3): console --help is the console block (its pairing options, OWNER_CONSOLE.md), not the whole list', /^usage: leeway-mcp console pair /m.test(cs) && /--approve full\|deny-only/.test(cs) && /docs\/OWNER_CONSOLE\.md/.test(cs) && !/leeway-mcp grant /.test(cs), cs);
    // hands-on review 1.11, N1: doctor shows the local-test switches for merchants and paid MCP servers
    const dOn = cli(scratch('e2-n1', { LEEWAY_X402_ALLOW_LOOPBACK: 'on', LEEWAY_PAID_MCP_LOCAL: 'on' }), ['doctor']).out;
    const dOff = cli(H, ['doctor']).out;
    check('E2 (1.11 N1): doctor has a ! row for LEEWAY_X402_ALLOW_LOOPBACK and for LEEWAY_PAID_MCP_LOCAL, and none without them', /! x402 merchants +LEEWAY_X402_ALLOW_LOOPBACK is on/.test(dOn) && /! paid MCP servers +LEEWAY_PAID_MCP_LOCAL is on/.test(dOn) && !/x402 merchants|paid MCP servers/.test(dOff), dOn.slice(-2000));
  }

  /* ============ E3: setup's exit code ============ */
  {
    const { runSetup } = await import(pathToFileURL(path.join(SRC, 'setup.js')).href);
    const H = scratch('e3');
    const file = path.join(H.h, 'proj', '.mcp.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fresh = () => fs.writeFileSync(file, JSON.stringify({ mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp'] } } }, null, 2) + '\n');
    const targets = [{ client: 'Claude Code', scope: 'project', kind: 'mcpServers', path: file }];
    const PIN = 'MCowBQYDK2VwAyEAbV0lxkW9JzhVYzQUEw8pVt9i3JbVbq0f7yQnJ9vTjJ0=';
    const run = async (answers, doctorCode) => { fresh(); const q = [...answers], lines = []; const r = await runSetup({ ask: async () => (q.length ? q.shift() : ''), out: (l) => lines.push(l), targets, wizard: async () => ({ written: true, clientEnv: { LEEWAY_PROFILE: 'readonly', LEEWAY_OWNER_PUBKEY: PIN } }), doctor: async () => ({ code: doctorCode, text: doctorCode ? '✗ rpc base unreachable\n1 problem · 0 warnings' : '0 problems · 0 warnings' }), ownerState: () => null, isolation: () => ({}) }); return { r, text: lines.join('\n') }; };
    const ok = await run(['y'], 0);
    check('E3 (control): the pin written and doctor clean: no problem, so setup exits 0', Array.isArray(ok.r.problems) && ok.r.problems.length === 0, JSON.stringify(ok.r.problems));
    const bad = await run(['y'], 1);
    check('E3: doctor found a problem: setup names it and exits 1', bad.r.problems?.some((p) => /doctor found a problem/.test(p)) && /setup is not done: .*exits with 1/.test(bad.text), JSON.stringify(bad.r.problems));
    const unpinned = await run(['n'], 0);
    check('E3: the write declined, so the key is not pinned: setup exits 1', unpinned.r.problems?.some((p) => /not pinned/.test(p)), JSON.stringify(unpinned.r.problems));
    // the CLI end to end through a fake terminal: the exit code is the one runSetup's problems give
    const C = scratch('e3cli');
    const proj = path.join(C.h, 'p');
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp'] } } }, null, 2) + '\n');
    C.env.LEEWAY_CONFIG = path.join(C.d, 'config.env');
    const r = await expectRun(['--import', OFFURL, '--import', FAKE_TTY, path.join(SRC, 'index.js'), 'setup', '--project', proj], C.env, [
      [/Profile \[/, 'readonly'], [/Daily budget/, ''], [/Per-transaction limit/, ''], [/Hard cap/, ''],
      [/Create an owner key now\?/, 'y'], [/New owner passphrase/, 'pass phrase 123456'], [/Repeat it/, 'pass phrase 123456'],
      [/Write this change to .*\.mcp\.json/, 'n'],
    ]);
    // n, not Enter: since 1.9.0 (final review C) Enter writes the first client config with the pin
    check('E3: the CLI, the client config write declined (n): exit 1 and the reason, not a silent 0', r.status === 1 && /setup is not done: .*not pinned/.test(r.stdout), `${r.status} ${r.stdout.slice(-600)} ${r.stderr.slice(-300)}`);
  }

  /* ============ E4: init-wallet next to a keystore key ============ */
  {
    const H = scratch('e4');
    fs.mkdirSync(H.d, { recursive: true });
    fs.writeFileSync(path.join(H.d, 'agent-key.keystore.json'), JSON.stringify({ address: '0x1111111111111111111111111111111111111111', backend: 'dpapi' }));
    const r = cli(H, ['init-wallet']);
    check('E4: init-wallet next to a keystore key refuses with exit 1 and creates no plain key file', r.status === 1 && /Nothing was created/.test(r.err) && !fs.existsSync(path.join(H.d, 'agent-key.json')), `${r.status} ${r.err}`);
  }

  /* ============ E5: resume on probation refuses before the passphrase ============ */
  {
    const X = scratch('e5');
    await serve(X.env); // anchored without a key
    const k = script(X, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);
    X.env = { ...X.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
    await serve(X.env); // the key adopted after the first start: on probation
    const st = cli(X, ['stop', '--reason', 'e5']);
    const r = cli(X, ['resume'], { tty: true, input: `${PASS}\n` });
    check('E5 (setup): the stop is written and the key is on probation', st.status === 0 && /probation/.test(cli(X, ['doctor']).out), st.all.slice(-300));
    check('E5: resume with the key on probation refuses before it asks for the passphrase', r.status === 1 && /on probation/.test(r.err) && !/Owner passphrase/.test(r.err), `${r.status} ${r.err.slice(-500)}`);
    const piped = cli(X, ['resume']);
    check('E5: ... also without a terminal: the probation reason, not "read from a terminal only"', piped.status === 1 && /on probation/.test(piped.err) && !/terminal only/.test(piped.err), piped.err.slice(-400));
    check('E5: the stop is still in force', cli(X, ['stop', '--status']).status === 3);
  }

  /* ============ F: key export, owner-only ACL on Windows ============ */
  {
    const H = scratch('f');
    const K = await import(pathToFileURL(path.join(SRC, 'keystore.js')).href);
    const { runKeyCli } = await import(pathToFileURL(path.join(SRC, 'keycli.js')).href);
    // a stand-in keystore holding one throwaway key (the keystore suite covers the real DPAPI round trip)
    const key = K.newKeyBytes();
    const keyFile = path.join(H.d, 'agent-key.json');
    fs.mkdirSync(H.d, { recursive: true });
    const store = new Map();
    const ks = { backend: 'keychain', label: 'test keystore', available: () => ({ ok: true }), put: (k, meta) => { store.set(meta.account, Buffer.from(k)); return {}; }, get: (meta) => Buffer.from(store.get(meta.account) ?? Buffer.alloc(32)), remove: (meta) => store.delete(meta.account) };
    let stored = null;
    try { stored = K.storeKeystoreKey({ key: Buffer.from(key), keyFile, ks }); } catch (e) { stored = { error: e.message }; }
    const io = { out: () => {}, err: () => {} };
    // the injected ACL step: called on the new, still empty file, before the key is written
    let seen = null;
    const dst1 = path.join(H.h, 'exp1.json');
    const c1 = await runKeyCli(['export', '--to-file', dst1], { keyFile, keyStore: { mode: 'os' }, ks, confirm: async () => {}, platform: 'win32', acl: (f) => { seen = { f, size: fs.statSync(f).size }; return { ok: true }; }, ...io });
    check('F: on Windows the ACL is set on the new file while it is still empty, then the key is written', Boolean(stored?.address) && c1 === 0 && seen?.f === path.resolve(dst1) && seen.size === 0 && fs.statSync(dst1).size > 0, JSON.stringify({ stored, c1, seen }));
    const dst2 = path.join(H.h, 'exp2.json');
    const c2 = await runKeyCli(['export', '--to-file', dst2], { keyFile, keyStore: { mode: 'os' }, ks, confirm: async () => {}, platform: 'win32', acl: () => ({ ok: false, why: 'icacls failed (exit 5)' }), ...io });
    check('F: when the ACL cannot be set, no key is written and the empty file is removed (exit 1)', c2 === 1 && !fs.existsSync(dst2));
    if (process.platform === 'win32') {
      // a scratch folder whose ACL lets Authenticated Users modify what is created in it (as on a second drive)
      const dir = path.join(H.h, 'inherits-au');
      fs.mkdirSync(dir, { recursive: true });
      const g = spawnSync('icacls', [dir, '/grant', '*S-1-5-11:(OI)(CI)M'], { encoding: 'utf8' });
      const sddl = (f) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Acl -LiteralPath '${f.replace(/'/g, "''")}').Sddl`], { encoding: 'utf8' }).stdout.trim();
      const probe = path.join(dir, 'probe.txt');
      fs.writeFileSync(probe, 'x');
      check('F (setup): a file created in the scratch folder inherits Authenticated Users rights', g.status === 0 && /\(A;ID;[^;]*;;;AU\)/.test(sddl(probe)), sddl(probe));
      const dst = path.join(dir, 'exported.json');
      const c = await runKeyCli(['export', '--to-file', dst], { keyFile, keyStore: { mode: 'os' }, ks, confirm: async () => {}, ...io });
      const s = sddl(dst);
      const me = /^O:(S-1-5-[\d-]+)/.exec(s)?.[1];
      const aces = s.match(/\([^)]*\)/g) ?? [];
      check('F: the exported key file has an owner-only ACL: inheritance off, one entry, full control for this user', c === 0 && /D:PAI?\(/.test(s) && /D:P/.test(s) && aces.length === 1 && aces[0] === `(A;;FA;;;${me})`, s);
      check('F: ... no Authenticated Users, Users or Everyone entry', !/;;;(AU|BU|WD)\)/.test(s), s);
      check('F: the file holds the key (read back by this user)', JSON.parse(fs.readFileSync(dst, 'utf8')).address === stored.address);
    } else console.log('- F: the Windows ACL checks run on Windows only');
    key.fill(0);
  }

  /* ============ P4-5: an upstream added before the owner key existed ============ */
  {
    const H = scratch('p45', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    const add = (extra = [], opts = {}) => cli(H, ['upstream', 'add', 'wallet', '--command', process.execPath, '--arg', FAKE, '--env-from', 'FAKE_UPSTREAM_LOG', '--preset', 'example-wallet-mcp', ...extra], opts);
    const a0 = add();
    const k = script(H, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);
    delete H.env.LEEWAY_UNKEYED_OWNER;
    H.env.LEEWAY_OWNER_PUBKEY = k.publicKey;
    const d = cli(H, ['doctor']);
    const row = d.out.split('\n').findIndex((l) => /✗ mcp spend firewall\s+upstream wallet refused: no valid owner signature/.test(l));
    const fix = row >= 0 ? d.out.split('\n')[row + 1] ?? '' : '';
    check('P4-5 (setup): the entry added under the opt-out is refused once the owner key exists', a0.status === 0 && row >= 0, d.out.slice(-1500));
    check('P4-5: doctor\'s ✗ row has a fix: add it again with the owner key (--replace), adopt cannot confirm it, or remove it', /^\s+fix: .*`leeway-mcp upstream add wallet \.\.\. --replace`/.test(fix) && /`upstream adopt` cannot confirm/.test(fix) && /upstream remove wallet/.test(fix), fix);
    const ad = cli(H, ['upstream', 'adopt', 'wallet'], { tty: true, input: `${PASS}\n` });
    check('P4-5: `upstream adopt wallet` refuses it (exit 1) and says what to do instead', ad.status === 1 && /not confirmed/.test(ad.out) && /what to do: .*upstream add wallet \.\.\. --replace/.test(ad.out), ad.all.slice(-800));
    const g = spawnSync(process.execPath, ['--import', OFFURL, path.join(SRC, 'index.js'), 'gateway'], { env: H.env, cwd: H.h, input: '', encoding: 'utf8', timeout: 60000 });
    check('P4-5: the gateway\'s refusal to start names the same way out', g.status === 1 && /refusing to start: no usable upstream.*What to do: .*upstream add wallet \.\.\. --replace/.test(g.stderr), g.stderr.slice(-800));
    const re = add(['--replace'], { tty: true, input: `${PASS}\n` });
    const d2 = cli(H, ['doctor']);
    check('P4-5: and that way out works: after `upstream add --replace` with the key the entry is no longer refused', re.status === 0 && /signed with the owner key/.test(re.out) && !/upstream wallet refused/.test(d2.out), `${re.all.slice(-400)} ${d2.out.slice(-600)}`);
  }
} finally {
  console.log(`\n${passed} passed, ${failed} failed`);
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(failed ? 1 : 0);
