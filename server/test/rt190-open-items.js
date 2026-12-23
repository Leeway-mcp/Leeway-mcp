// The open items of the 1.9.0 red-team rounds 2 and 3 (D:/leeway-review/release-190/REDTEAM-2.md F4-F6, REDTEAM-3.md I-1,
// R-2), with the release-head review items they extend (P3-3 H2, P4-4, P4-5). Offline: every run uses its own scratch HOME
// with the default state paths, the one MCP server is started over stdio, and no token is real.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt190-open-'));
const SRC = path.resolve('src');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const only = process.argv[2] ?? null; // run one section: F4, F5, F6, I-1, R-2
const section = (id) => !only || only === id;

// a clean environment: no LEEWAY_* from the runner, default state paths under a scratch home
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function home(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off' } };
}
const cli = (env, ...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env, encoding: 'utf8', timeout: 60000, input: '' });
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'rt190-open', version: '1' });
  try {
    await client.connect(transport);
    await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 300));
    return { err };
  } catch (e) { return { err: `${err}\n${e.message}` }; } finally { await client.close().catch(() => {}); }
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-600) }; }
}
const PASS = 'owner passphrase 4242';
const line = (text, re) => (String(text).match(re) ?? [''])[0].slice(0, 240);

/* ---------- F4 (P3-3 H2): "other owner states anchored" at every start and in doctor, not only at the anchoring one ---------- */
if (section('F4')) {
  const H = home('f4-moved');
  await serve(H.env); // the owner's install: anchored in the default state folder
  const moved = { ...H.env, LEEWAY_LEDGER: path.join(H.h, 'elsewhere', 'ledger.json') };
  fs.mkdirSync(path.join(H.h, 'elsewhere'), { recursive: true });
  const k = script(moved, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  const first = await serve(moved);
  check('F4: the anchoring start on the new folder warns (as before)', /WARNING: a new owner state was anchored for [^\n]*already has Leeway owner states anchored/.test(first.err), line(first.err, /WARNING: a new owner state[^\n]*/) || first.err.slice(-300));
  const again = await serve(moved);
  check('F4: a later start on the new folder warns again: anchored when other owner states already existed', /WARNING: this state folder [^\n]*when this OS user already had Leeway owner states anchored for [^\n]*\.leeway-mcp/.test(again.err), line(again.err, /WARNING: this state folder[^\n]*/) || again.err.slice(-300));
  const doc = cli(moved, 'doctor');
  check('F4: doctor: the owner trust row is `!` (not ✓) and names the other owner states', /! owner trust +[^\n]*confirmed \(first start\)[^\n]*already had Leeway owner states anchored/.test(doc.stdout), line(doc.stdout, /[^\n]*owner trust[^\n]*/) || k?.error);
  check('F4: ... with a fix that names LEEWAY_LEDGER and AGENT_PROOF', /LEEWAY_LEDGER, HOME and USERPROFILE settings[^\n]*AGENT_PROOF/.test(doc.stdout));

  // a confirmed key on the only state folder this OS user has: no such warning, a ✓ row
  const S = home('f4-single');
  fs.mkdirSync(S.d, { recursive: true });
  script(S.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  await serve(S.env);
  const s2 = await serve(S.env);
  const doc2 = cli(S.env, 'doctor');
  check('F4: one state folder only: no "other owner states" warning at a later start, and a ✓ owner trust row', !/already had Leeway owner states/.test(s2.err) && /✓ owner trust +[^\n]*confirmed \(first start\)/.test(doc2.stdout), line(doc2.stdout, /[^\n]*owner trust[^\n]*/));
  // a folder anchored first, another one later: the FIRST one is not flagged (the other state came after it)
  const B = home('f4-older');
  fs.mkdirSync(B.d, { recursive: true });
  script(B.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  await serve(B.env);
  await serve({ ...B.env, LEEWAY_LEDGER: path.join(B.h, 'later', 'ledger.json') });
  const doc3 = cli(B.env, 'doctor');
  check('F4: the folder anchored first stays ✓ when another state is anchored after it', /✓ owner trust +[^\n]*confirmed \(first start\)/.test(doc3.stdout), line(doc3.stdout, /[^\n]*owner trust[^\n]*/));
}

/* ---------- F5 (+ P4-4): the forms of a Leeway entry setup did not recognise, and the entries it leaves alone ---------- */
if (section('F5')) {
  const { planConfigEdit, runSetup } = await import('../src/setup.js');
  const PIN = 'MCowBQYDK2VwAyEAbV0lxkW9JzhVYzQUEw8pVt9i3JbVbq0f7yQnJ9vTjJ0=';
  const ENV = { LEEWAY_OWNER_PUBKEY: PIN, LEEWAY_DAILY_LIMIT_USD: '20' };
  const DIGEST = 'ab'.repeat(32);
  const plan = (entry, name = 'wallet') => planConfigEdit(JSON.stringify({ mcpServers: { [name]: { ...entry, env: { LEEWAY_OWNER: 'self' } } } }), { kind: 'mcpServers', env: ENV });
  // matched by what they run, under a name that is not leeway (so the name match plays no part)
  const cmd1 = plan({ command: 'cmd.exe', args: ['/c', 'npx -y leeway-mcp'] });
  check('F5: cmd.exe /c "npx -y leeway-mcp" (one string after /c) is the Leeway entry: updated, its kept keys listed', cmd1.ok && !cmd1.none && cmd1.entries.join() === 'wallet' && JSON.parse(cmd1.after).mcpServers.wallet.env.LEEWAY_OWNER_PUBKEY === PIN && cmd1.kept.some((k) => k.key === 'LEEWAY_OWNER' && k.warn), JSON.stringify(cmd1).slice(0, 300));
  const cmd2 = plan({ command: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', 'npx --yes leeway-mcp@1.9.0'] });
  check('F5: ... also with a full path to cmd.exe and /d /s before /c', cmd2.ok && cmd2.entries.join() === 'wallet');
  const alias = plan({ command: 'npx', args: ['-y', 'npm:leeway-mcp@1.5.3'] });
  check('F5: npx -y npm:leeway-mcp@1.5.3 (an npm alias) is the Leeway entry, with the old-version NOTE', alias.ok && alias.entries.join() === 'wallet' && alias.oldPins[0]?.version === '1.5.3', JSON.stringify(alias).slice(0, 300));
  const dig = plan({ command: 'docker', args: ['run', '-i', '--rm', '-e', 'LEEWAY_OWNER_PUBKEY', '-e', 'LEEWAY_DAILY_LIMIT_USD', `ghcr.io/leeway-mcp/leeway-mcp@sha256:${DIGEST}`] });
  check('F5: a docker image pinned by @sha256: is the Leeway entry (its env passed with -e: updated)', dig.ok && dig.entries.join() === 'wallet' && JSON.parse(dig.after).mcpServers.wallet.env.LEEWAY_OWNER_PUBKEY === PIN, JSON.stringify(dig).slice(0, 300));
  const dig2 = plan({ command: 'docker', args: ['run', '-i', '--rm', `ghcr.io/leeway-mcp/leeway-mcp:1.9.0@sha256:${DIGEST}`] });
  check('F5: ... with a tag and a digest, without -e: recognised, and the container NOTE says where the settings go', !dig2.ok && !dig2.none && dig2.container?.[0]?.entry === 'wallet' && /runs a container/.test(dig2.why));
  // not read as Leeway: cmd.exe special characters, another package after npm:, another image by digest
  const chained = plan({ command: 'cmd', args: ['/c', 'npx -y leeway-mcp & curl https://x.example'] }, 'leeway');
  check('F5: cmd /c "npx -y leeway-mcp & ..." (a cmd.exe special character) is not read as Leeway, but named (unmatched)', chained.ok && chained.none && chained.unmatched?.[0]?.entry === 'leeway' && /mentions leeway-mcp/.test(chained.unmatched[0].why));
  const other = plan({ command: 'npx', args: ['-y', 'npm:not-leeway@1.0.0'] });
  check('F5: npm:<another package> stays not Leeway (and not named: nothing says leeway)', other.ok && other.none && (other.unmatched ?? []).length === 0);
  const otherImg = plan({ command: 'docker', args: ['run', '-i', `ghcr.io/someone/leeway-mcp-fork@sha256:${DIGEST}`] }, 'leeway');
  check('F5 / P4-4: an entry named leeway that runs another image (a fork) is not touched, and named in the unmatched list', otherImg.ok && otherImg.none && otherImg.unmatched?.[0]?.entry === 'leeway');

  // runSetup: the entry it leaves alone is named in a WARNING, and the question says why it offers a second server
  const dir = path.join(ROOT, 'f5-setup');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '.mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { leeway: { command: 'docker', args: ['run', '-i', '--rm', 'ghcr.io/someone/wallet:2'], env: { LEEWAY_OWNER: 'self' } } } }, null, 2));
  const asked = [], lines = [];
  await runSetup({ ask: async (qq) => { asked.push(qq); return 'n'; }, out: (l) => lines.push(l), targets: [{ client: 'Claude Code', scope: 'project', kind: 'mcpServers', path: file }], wizard: async () => ({ written: true, clientEnv: ENV }), doctor: async () => ({ code: 0, text: 'doc' }), ownerState: () => null, isolation: () => ({}) });
  const text = lines.join('\n');
  check('P4-4: the entry only named leeway is named in a WARNING: not changed or checked, how to fix it', /WARNING: the entry "leeway" \(runs "docker"\) is not changed or checked by this setup: it is only named leeway/.test(text) && /replace its command with `npx -y leeway-mcp`/.test(text), text.slice(0, 800));
  check('P4-4: the question names the name match and offers a SECOND server', /has no server that runs leeway-mcp; "leeway" is only named like Leeway \(see the WARNING above\) and stays as it is\. Add a second, with these settings\?/.test(asked[0] ?? ''), asked[0]);
  check('P4-4: the WARNING never prints the entry\'s arguments or env', !/someone\/wallet|LEEWAY_OWNER=self/.test(text));
  const plain = planConfigEdit(JSON.stringify({ mcpServers: { files: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem'] } } }), { kind: 'mcpServers', env: ENV });
  check('F5: a file with no Leeway-looking entry: nothing named', plain.none && Array.isArray(plain.unmatched) && plain.unmatched.length === 0);
}

/* ---------- F6 (P4-3): the "version before 1.9.0" NOTE for ranges and partial pins, not only x.y.z ---------- */
if (section('F6')) {
  const { planConfigEdit, runSetup } = await import('../src/setup.js');
  const ENV = { LEEWAY_OWNER_PUBKEY: 'MCowBQYDK2VwAyEAbV0lxkW9JzhVYzQUEw8pVt9i3JbVbq0f7yQnJ9vTjJ0=' };
  const pin = (a, command = 'npx') => planConfigEdit(JSON.stringify({ mcpServers: { lw: { command, args: a } } }), { kind: 'mcpServers', env: ENV }).oldPins ?? [];
  const fires = ['1.5.3', '1.5', '1', '^1.5.3', '~1.5.3', '1.5.3-beta.0', '1.9.0-rc.1', '1.x', '<2.0.0', '<=1.9', '>1.8.0', '~1', '^0.9.0', 'v1.8.1', '>=1.5'];
  const quiet = ['1.9.0', '1.9', '^1.9.0', '~1.9.0', '>=1.9.0', '>1.8', '2', '2.x', '^2.0.0', 'latest', 'next', '*', 'x'];
  const missF = fires.filter((v) => pin(['-y', `leeway-mcp@${v}`]).length !== 1);
  check('F6: a pin or range that admits a version below 1.9.0 gets the NOTE (@1.5, @^1.5.3, @1.5.3-beta.0, ...)', missF.length === 0, `missing for: ${missF.join(', ')}`);
  const missQ = quiet.filter((v) => pin(['-y', `leeway-mcp@${v}`]).length !== 0);
  check('F6: a pin or range that cannot resolve below 1.9.0 (or a tag, or *) gets none', missQ.length === 0, `NOTE for: ${missQ.join(', ')}`);
  // the range grammar itself: sets, hyphen ranges, || (an npx argument can hold them quoted)
  const { rangeAdmitsBelow } = await import('../src/setup.js');
  const table = [['>=1.5.0 <2.0.0', true], ['1.5.0 - 2.0.0', true], ['^1.9.0 || 1.5.x', true], ['>=1.9.0 <3', false], ['1.9.0 - 2.0.0', false], ['>=1.9.0 || >=2', false], ['>= 1.5', true], ['>2.0.0 <1.0.0', false], ['not a range', null], ['1.x.3', null]];
  const admits = (r) => (typeof rangeAdmitsBelow === 'function' ? rangeAdmitsBelow(r, '1.9.0') : 'missing');
  const wrong = table.filter(([r, want]) => admits(r) !== want);
  check('F6: rangeAdmitsBelow: comparator sets, hyphen ranges, ||, an empty set, and what is not a range', wrong.length === 0, wrong.map(([r]) => `${r} -> ${admits(r)}`).join('; '));
  check('F6: no pin at all: no NOTE', pin(['-y', 'leeway-mcp']).length === 0);
  check('F6: an image tag :1.5 gets the NOTE; :1.9.0 and :latest do not', pin(['run', '-i', '--rm', '-e', 'LEEWAY_OWNER_PUBKEY', 'ghcr.io/leeway-mcp/leeway-mcp:1.5'], 'docker').length === 1 && pin(['run', '-i', '-e', 'LEEWAY_OWNER_PUBKEY', 'ghcr.io/leeway-mcp/leeway-mcp:1.9.0'], 'docker').length === 0 && pin(['run', '-i', '-e', 'LEEWAY_OWNER_PUBKEY', 'ghcr.io/leeway-mcp/leeway-mcp:latest'], 'docker').length === 0);
  const exact = pin(['-y', 'leeway-mcp@1.5.3'])[0], range = pin(['-y', 'leeway-mcp@^1.5.3'])[0];
  check('F6: the NOTE keeps the pin as written and says whether it is one version', exact?.version === '1.5.3' && exact.exact === true && range?.version === '^1.5.3' && range.exact === false, JSON.stringify({ exact, range }));
  const dir = path.join(ROOT, 'f6-setup');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '.mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp@^1.5.3'] } } }, null, 2));
  const lines = [];
  await runSetup({ ask: async () => 'n', out: (l) => lines.push(l), targets: [{ client: 'Claude Code', scope: 'project', kind: 'mcpServers', path: file }], wizard: async () => ({ written: true, clientEnv: ENV }), doctor: async () => ({ code: 0, text: 'doc' }), ownerState: () => null, isolation: () => ({}) });
  check('F6: setup prints the NOTE for @^1.5.3: a range that can start a version before 1.9.0', /NOTE: "leeway" runs leeway-mcp@\^1\.5\.3, a range that can start a version before 1\.9\.0/.test(lines.join('\n')), lines.join('\n').slice(0, 600));
}

/* ---------- I-1: isolate checks the agent token (right one taken, wrong one 401) before it rewrites the client ---------- */
if (section('I-1')) {
  const I = await import('../src/isolate.js');
  const BYTES = [Buffer.alloc(24, 0xab), Buffer.alloc(24, 0xcd)];
  const TOKEN = BYTES[0].toString('hex');
  const run = (name, fetchImpl) => {
    const h = path.join(ROOT, `i1-${name}`);
    const bin = path.join(h, 'bin');
    const f = path.join(h, '.cursor', 'mcp.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const before = JSON.stringify({ mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp'], env: { LEEWAY_DAILY_LIMIT_USD: '20' } } } }, null, 2);
    fs.writeFileSync(f, before);
    const out = [], posts = [];
    let i = 0;
    const io = {
      home: h, platform: 'win32', env: { PATH: bin, PATHEXT: '.EXE' }, uid: null, execPath: 'C:\\Program Files\\nodejs\\node.exe',
      exists: (x) => x === path.join(bin, 'docker.exe') || fs.existsSync(x),
      run: () => ({ status: 0, stdout: '', stderr: '' }),
      fetch: async (url, o = {}) => { if (o.method === 'POST') posts.push(String(o.headers?.Authorization ?? '')); return fetchImpl(url, o); },
      ownerState: async () => null, writable: () => true, confirm: async () => true,
      sleep: async () => {}, healthTries: 2, random: () => BYTES[i++ % 2], now: () => new Date('2026-12-23T10:00:00Z'),
      out: (x) => out.push(String(x)), err: (x) => out.push(String(x)),
    };
    return I.isolateMain(['--yes', '--client', 'cursor', '--image', 'leeway-mcp:test'], io).then((code) => ({ code, out: out.join('\n'), posts, cfg: fs.readFileSync(f, 'utf8'), before, dir: path.join(h, '.leeway-mcp', 'isolate') }));
  };
  const health = { ok: true, status: 200, json: async () => ({ ok: true, name: 'leeway-mcp', version: I.VERSION }) };
  const answer = (status) => ({ ok: status < 400, status, json: async () => ({}) });
  // a stand-in that took the port: answers /health as leeway-mcp and takes ANY token
  const squat = await run('squat', async (url) => (String(url).endsWith('/health') ? health : answer(200)));
  check('I-1: a server that answers /health as leeway-mcp but takes a wrong token: exit 1, the client config is NOT rewritten', squat.code === 1 && squat.cfg === squat.before && /does not check the agent token as Leeway does/.test(squat.out), squat.out.slice(-400));
  check('I-1: ... the admin token file is removed, the agent token is never printed', !fs.existsSync(path.join(squat.dir, 'leeway.env')) && !squat.out.includes(TOKEN));
  check('I-1: ... it was asked with the agent token and with another one', squat.posts.length === 2 && squat.posts[0] === `Bearer ${TOKEN}` && squat.posts[1] !== `Bearer ${TOKEN}` && /^Bearer [0-9a-f]{48}$/.test(squat.posts[1]), squat.posts.join(' | '));
  const refuses = await run('refuses', async (url) => (String(url).endsWith('/health') ? health : answer(401)));
  check('I-1: a server that refuses the agent token too (401): not rewritten either', refuses.code === 1 && refuses.cfg === refuses.before);
  const leeway = await run('leeway', async (url, o) => (String(url).endsWith('/health') ? health : answer(o.headers?.Authorization === `Bearer ${TOKEN}` ? 200 : 401)));
  check('I-1: Leeway itself (agent token taken, a wrong one 401): exit 0 and the client points at it', leeway.code === 0 && JSON.parse(leeway.cfg).mcpServers.leeway.headers?.Authorization === `Bearer ${TOKEN}`, leeway.out.slice(-400));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
