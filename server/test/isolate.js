// `leeway-mcp isolate` (src/isolate.js, docs/ISOLATE.md): the dry-run plan for both modes, the client config rewrite with
// its backup and `--undo`, the generated token never printed in full, doctor's isolation row, and the clear refusals
// (Docker missing, daemon down, not Linux, Claude Desktop, a config with comments). Docker, systemctl, useradd and npm are
// NEVER run here: every command goes to an injected runner that records it. Every home, AppData and client config is a
// scratch folder; the one HTTP server is this test's own fake /health on 127.0.0.1. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..');
const ROOT = path.join(SERVER, '..');
let failed = 0, passed = 0;
// the extra detail is printed for a failed check only (it is often a whole plan)
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const I = await import('../src/isolate.js');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-isolate-'));
let n = 0;
const scratch = () => { const d = path.join(base, `h${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };

// a deterministic "random" so the test knows the exact token isolate generates
const BYTES = [Buffer.alloc(24, 0xab), Buffer.alloc(24, 0xcd)];
const TOKEN = BYTES[0].toString('hex'), ADMIN = BYTES[1].toString('hex');
const fakeRandom = () => { let i = 0; return () => BYTES[i++ % 2]; };

/** io for isolateMain: records commands and output, answers /health as told, never touches a real program. */
function makeIo(home, over = {}) {
  const calls = [], out = [];
  const bin = path.join(home, 'bin');
  const io = {
    home, platform: 'win32', env: { PATH: bin, PATHEXT: '.EXE' }, uid: null, execPath: 'C:\\Program Files\\nodejs\\node.exe',
    exists: (f) => f === path.join(bin, 'docker.exe') || fs.existsSync(f),
    run: (cmd, args, o) => { calls.push({ cmd, args, capture: !!o?.capture, input: o?.input ?? null }); return { status: 0, stdout: '', stderr: '' }; },
    // answers like Leeway: /health, and 401 to any token but the one isolate generates (it checks both before the rewrite)
    fetch: leewayFetch(TOKEN),
    ownerState: async () => null, writable: () => true,
    confirm: async () => { throw new Error('confirm must not be asked with --yes'); },
    sleep: async () => {}, healthTries: 3, random: fakeRandom(), now: () => new Date('2026-12-23T10:00:00Z'),
    out: (s) => out.push(String(s)), err: (s) => out.push(String(s)),
    ...over,
  };
  return { io, calls, out, text: () => out.join('\n') };
}
/** A fetch that answers like Leeway: /health, and /mcp with 401 for any token but `token`. */
const leewayFetch = (token) => async (url, o = {}) => {
  if (String(url).endsWith('/health')) return { ok: true, status: 200, json: async () => ({ ok: true, name: 'leeway-mcp', version: I.VERSION }) };
  const good = o.headers?.Authorization === `Bearer ${token}`;
  return { ok: good, status: good ? 200 : 401, json: async () => ({}) };
};
/** A runner that plays root's file system for --mode user: `tee` stores its input, `sha256sum` hashes it. */
const rootRunner = (calls, { tamper = null, failAt = null } = {}) => {
  const fsx = new Map();
  return (cmd, args, o) => {
    const all = [cmd, ...args];
    calls.push(all.join(' '));
    const a = cmd === 'sudo' ? args : all;
    if (failAt && all.join(' ').includes(failAt)) return { status: 1 };
    if (a[0] === 'id') return { status: 1 };
    if (a[0] === 'tee') { fsx.set(a[1], tamper && a[1] === tamper ? `${o.input}#tampered` : o.input); return { status: 0, stdout: o.input }; }
    if (a[0] === 'sha256sum') return { status: 0, stdout: `${fsx.has(a[1]) ? I.sha256(fsx.get(a[1])) : ''}  ${a[1]}\n` };
    return { status: 0, stdout: '' };
  };
};
const STDIO_ENTRY = { command: 'npx', args: ['-y', 'leeway-mcp'], env: { LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_OWNER_PUBKEY: 'MCowBQYDK2VwAyEA+abc/def=', LEEWAY_AGENT_KEY: '0x' + '1'.repeat(64), LEEWAY_LEDGER: 'C:\\x\\ledger.json', LEEWAY_TELEGRAM_CHAT_ID: '12345', LEEWAY_NOTE_BAD: 'has space' } };
const cursorConfig = (home, servers = { leeway: STDIO_ENTRY, other: { command: 'other-mcp' } }) => {
  const f = path.join(home, '.cursor', 'mcp.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const text = `${JSON.stringify({ mcpServers: servers, unrelated: { keep: true } }, null, 2)}\n`;
  fs.writeFileSync(f, text);
  return { f, text };
};
const leewayDir = (home) => path.join(home, '.leeway-mcp');

/* ---------------- small pieces ---------------- */
check('maskToken shows 4 characters and the length, never the token', I.maskToken(TOKEN) === `abab… (48 chars)` && !I.maskToken(TOKEN).includes(TOKEN.slice(0, 8)));
{
  const { carried, skipped } = I.carryEnv(STDIO_ENTRY.env);
  check('carryEnv: a limit below the default moves to leeway.env; the owner key pin and Telegram chat do not without an anchored owner state', carried.LEEWAY_DAILY_LIMIT_USD === '20' && !('LEEWAY_OWNER_PUBKEY' in carried) && !('LEEWAY_TELEGRAM_CHAT_ID' in carried)
    && skipped.some((x) => x.key === 'LEEWAY_OWNER_PUBKEY' && /no anchored owner state/.test(x.why)));
  check('carryEnv: the agent key, state paths and unsafe values are never carried', !('LEEWAY_AGENT_KEY' in carried) && !('LEEWAY_LEDGER' in carried) && !('LEEWAY_NOTE_BAD' in carried)
    && ['LEEWAY_AGENT_KEY', 'LEEWAY_LEDGER', 'LEEWAY_NOTE_BAD'].every((k) => skipped.some((s) => s.key === k)));
}
check('findOnPath: docker.exe through PATHEXT on Windows, nothing when absent', I.findOnPath('docker', { env: { PATH: 'C:\\b', PATHEXT: '.EXE' }, platform: 'win32', exists: (f) => f === path.join('C:\\b', 'docker.exe') }) === path.join('C:\\b', 'docker.exe')
  && I.findOnPath('docker', { env: { PATH: '/usr/bin' }, platform: 'linux', exists: () => false }) === null);
check('clientId: known names and aliases; unknown is null', I.clientId('Cursor') === 'cursor' && I.clientId('claude') === 'claude-code' && I.clientId('vs-code') === 'vscode' && I.clientId('nope') === null);

/* ---------------- generated files keep the deploy/ hardening (drift guard) ---------------- */
{
  const compose = I.composeText({ image: 'img:1', port: 4444 });
  const deploy = fs.readFileSync(path.join(ROOT, 'deploy', 'docker', 'docker-compose.yml'), 'utf8');
  const block = (name) => deploy.split(`x-${name}: &${name}\n`)[1].split('\n\n')[0].split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const missing = [...block('hardening'), ...block('limits')].map((l) => l.replace(/\s+#.*$/, '')).filter((l) => !compose.includes(l));
  check('compose: every hardening and limits line of deploy/docker/docker-compose.yml is in the generated file', missing.length === 0, missing.join(' | '));
  check('compose: MCP published on 127.0.0.1 only, the given port, state in a named volume, no Docker socket', compose.includes('"127.0.0.1:4444:3333"') && compose.includes('leeway-data:/data') && !/docker\.sock/.test(compose));
  const unit = I.serviceText({ node: '/usr/bin/node', port: 4444 });
  const svc = fs.readFileSync(path.join(ROOT, 'deploy', 'systemd', 'leeway.service'), 'utf8');
  const tail = svc.split('# --- hardening ---')[1].split('[Install]')[0].split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const envs = svc.split('\n').filter((l) => /^(Environment|EnvironmentFile|User|Group|StateDirectory|StateDirectoryMode|UMask|WorkingDirectory)=/.test(l));
  const miss2 = [...tail, ...envs].filter((l) => !unit.includes(l));
  check('unit: every hardening, resource, user and state line of deploy/systemd/leeway.service is in the generated unit', miss2.length === 0, miss2.join(' | '));
  check('unit: ExecStart runs the root-owned install on 127.0.0.1 and the given port', unit.includes(`ExecStart=/usr/bin/node ${I.ENTRY} http --host 127.0.0.1 --port 4444`));
  const owner = I.ownerScriptText({ node: '/usr/bin/node' });
  check('leeway-owner: runs as leeway via sudo with the same state paths', owner.includes('exec sudo -u leeway') && owner.includes('LEEWAY_LEDGER_LOG=/var/lib/leeway/ledger.jsonl') && owner.includes(`exec /usr/bin/node ${I.ENTRY}`));
}

/* ---------------- dry run (docker): the plan, and nothing changes ---------------- */
{
  const home = scratch();
  const { f, text: before } = cursorConfig(home);
  const t = makeIo(home, { run: () => { throw new Error('dry run ran a command'); } });
  const code = await I.isolateMain(['--dry-run', '--client', 'cursor'], t.io);
  const o = t.text();
  check('dry run (docker): exit 0', code === 0, o.slice(-300));
  check('dry run (docker): lists the compose file, leeway.env and agent.env', /docker-compose\.yml/.test(o) && /leeway\.env/.test(o) && /agent\.env/.test(o));
  check('dry run (docker): lists the docker commands in order', o.indexOf('docker version --format') > 0 && o.indexOf('docker compose version') > o.indexOf('docker version') && o.indexOf(' up -d') > o.indexOf('docker compose version'));
  check('dry run (docker): says which entry changes, from stdio to the HTTP URL, and the backup', o.includes('entry "leeway": stdio: "npx" "-y" "leeway-mcp"') && o.includes('http://127.0.0.1:3333/mcp') && /backed up first/.test(o));
  check('dry run: names what is not carried (agent key, path, unsafe value)', /LEEWAY_AGENT_KEY: a wallet key is never copied/.test(o) && /LEEWAY_LEDGER:/.test(o) && /LEEWAY_NOTE_BAD="has space": its value has spaces/.test(o));
  check('dry run: the token is never printed in full (first 4 chars only), nor the admin token', !o.includes(TOKEN) && !o.includes(ADMIN) && !o.includes(TOKEN.slice(0, 5)) && o.includes('abab… (48 chars)'));
  check('dry run: the agent key value from the old entry is never printed', !o.includes('1'.repeat(64)));
  check('dry run: says Docker is a boundary only if the agent cannot use it', /only if the agent cannot use Docker/.test(o));
  check('dry run: no file written, no record, client config unchanged byte for byte', !fs.existsSync(leewayDir(home)) && fs.readFileSync(f, 'utf8') === before);
  check('dry run: ends saying nothing changed', /Dry run: no file written, no command run, no client config changed/.test(o));
}

/* ---------------- dry run (user mode, Linux): the systemd plan ---------------- */
{
  const home = '/home/me';
  const lx = (over = {}) => makeIo(scratch(), {
    home, platform: 'linux', uid: 1000, env: { PATH: '/usr/bin:/bin' }, execPath: '/usr/bin/node',
    exists: (f) => ['/run/systemd/system', path.join('/usr/bin', 'sudo'), '/usr/bin/node', '/home/me/.nvm/versions/node/v24/bin/node'].includes(f), run: () => { throw new Error('dry run ran a command'); }, ...over,
  });
  let t = lx();
  t.io.home = path.join(base, 'lxhome'); // the record lookup needs a real (empty) folder; the node path is still /usr/bin
  let code = await I.isolateMain(['--dry-run', '--mode', 'user'], t.io);
  let o = t.text();
  check('dry run (user): exit 0', code === 0, o.slice(-400));
  check('dry run (user): useradd for leeway through sudo, skipped when the user exists', /sudo useradd --system --home-dir \/var\/lib\/leeway --shell \/usr\/sbin\/nologin leeway/.test(o) && /unless `id -u leeway` succeeds/.test(o));
  check(`dry run (user): installs leeway-mcp@${I.VERSION} into /opt/leeway-mcp without install scripts`, o.includes(`sudo npm install --prefix /opt/leeway-mcp --omit=dev --ignore-scripts --no-audit --no-fund leeway-mcp@${I.VERSION}`));
  check('dry run (user): settings to /etc/leeway (root:leeway 640, piped from memory, sha256 checked), the unit, daemon-reload, enable --now', /sudo install -m 640 -o root -g leeway \/dev\/null \/etc\/leeway\/leeway\.env/.test(o) && /sudo tee \/etc\/leeway\/leeway\.env {3}\(input from memory\)/.test(o) && /sudo sha256sum \/etc\/systemd\/system\/leeway\.service/.test(o) && /sudo systemctl daemon-reload/.test(o) && /sudo systemctl enable --now leeway/.test(o));
  check('dry run (user): says nothing root installs is written to the home folder', /none of them is written to your home folder/.test(o));
  t = lx({ uid: 0 });
  t.io.home = path.join(base, 'lxhome');
  await I.isolateMain(['--dry-run', '--mode', 'user'], t.io);
  check('dry run (user) as root: no sudo prefix', !/sudo useradd/.test(t.text()) && /useradd --system/.test(t.text()));
  t = lx({ execPath: '/home/me/.nvm/versions/node/v24/bin/node' });
  code = await I.isolateMain(['--dry-run', '--mode', 'user'], t.io);
  check('user mode: node inside the home folder (nvm) is refused with guidance', code === 1 && /--node \/usr\/bin\/node/.test(t.text()));
  t = lx({ exists: (f) => [path.join('/usr/bin', 'sudo'), '/usr/bin/node'].includes(f) });
  t.io.home = path.join(base, 'lxhome');
  code = await I.isolateMain(['--dry-run', '--mode', 'user'], t.io);
  check('user mode: no systemd is refused clearly', code === 1 && /needs systemd/.test(t.text()));
  t = lx({ exists: (f) => ['/run/systemd/system', path.join('/usr/bin', 'sudo'), '/usr/bin/node', '/etc/systemd/system/leeway.service'].includes(f) });
  t.io.home = path.join(base, 'lxhome');
  code = await I.isolateMain(['--dry-run', '--mode', 'user'], t.io);
  check('user mode: an existing leeway.service is not replaced without --force', code === 1 && /already exists/.test(t.text()));
  const w = makeIo(scratch());
  code = await I.isolateMain(['--dry-run', '--mode', 'user'], w.io);
  check('user mode on Windows: refused with guidance (Docker, launchd), nothing changed', code === 1 && /needs Linux with systemd/.test(w.text()) && /Nothing was changed/.test(w.text()) && !fs.existsSync(leewayDir(w.io.home)));
}

/* ---------------- Docker missing / daemon down / not confirmed ---------------- */
{
  const home = scratch();
  const { f, text: before } = cursorConfig(home);
  const t = makeIo(home, { exists: fs.existsSync, run: () => { throw new Error('ran a command without docker'); } });
  const code = await I.isolateMain(['--yes', '--client', 'cursor'], t.io);
  check('Docker missing (Windows): exit 1 (a failure here, not a usage error) with Docker Desktop guidance, no crash', code === 1 && /Docker was not found/.test(t.text()) && /Docker Desktop/.test(t.text()) && /Nothing was changed/.test(t.text()));
  check('Docker missing: nothing written, client config unchanged', !fs.existsSync(leewayDir(home)) && fs.readFileSync(f, 'utf8') === before);
  const lx = makeIo(scratch(), { platform: 'linux', env: { PATH: '/usr/bin' }, exists: () => false });
  await I.isolateMain(['--dry-run'], lx.io);
  check('Docker missing (Linux): points at Docker Engine or --mode user', /Docker Engine/.test(lx.text()) && /--mode user/.test(lx.text()));

  const d = makeIo(home, { run: (cmd, args) => (args[0] === 'version' ? { status: 1, stderr: 'Cannot connect to the Docker daemon\n' } : { status: 0 }) });
  const c2 = await I.isolateMain(['--yes', '--client', 'cursor'], d.io);
  check('Docker daemon down: exit 1, says to start Docker Desktop, nothing written', c2 === 1 && /start Docker Desktop/.test(d.text()) && !fs.existsSync(leewayDir(home)) && fs.readFileSync(f, 'utf8') === before);

  const nc = makeIo(home, { confirm: async () => null, run: () => { throw new Error('ran a command without confirmation'); } });
  const c3 = await I.isolateMain(['--client', 'cursor'], nc.io);
  check('no terminal and no --yes: exit 1, nothing changed', c3 === 1 && /rerun with --yes/.test(nc.text()) && !fs.existsSync(leewayDir(home)));
  const no = makeIo(home, { confirm: async () => false, run: () => { throw new Error('ran a command after "no"'); } });
  check('answered no: exit 1, nothing changed', (await I.isolateMain(['--client', 'cursor'], no.io)) === 1 && /not confirmed/.test(no.text()) && !fs.existsSync(leewayDir(home)));
}

/* ---------------- clients isolate refuses ---------------- */
{
  const home = scratch();
  let t = makeIo(home);
  check('Claude Desktop: refused (stdio-only config) with guidance', (await I.isolateMain(['--dry-run', '--client', 'claude-desktop'], t.io)) === 2 && /reads only stdio servers/.test(t.text()));
  t = makeIo(home);
  check('unknown client: a usage error (exit 2) naming the supported ones', (await I.isolateMain(['--dry-run', '--client', 'emacs'], t.io)) === 2 && /claude-code, cursor, vscode, windsurf/.test(t.text()));
  const f = path.join(home, '.cursor', 'mcp.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const jsonc = '{\n  // my servers\n  "mcpServers": { "leeway": { "command": "npx", "args": ["leeway-mcp"] } }\n}\n';
  fs.writeFileSync(f, jsonc);
  t = makeIo(home, { run: () => { throw new Error('ran'); } });
  check('a config with comments is refused, not rewritten', (await I.isolateMain(['--yes', '--client', 'cursor'], t.io)) === 1 && /not plain JSON/.test(t.text()) && fs.readFileSync(f, 'utf8') === jsonc);
  t = makeIo(home);
  check('unknown option: usage, exit 2', (await I.isolateMain(['--bogus'], t.io)) === 2 && /usage: leeway-mcp isolate/.test(t.text()));
}

/* ---------------- apply (docker) with a recording runner: files, record, client rewrite, backup ---------------- */
const applied = scratch();
{
  const home = applied;
  const { f, text: before } = cursorConfig(home);
  const t = makeIo(home);
  const code = await I.isolateMain(['--yes', '--client', 'cursor', '--image', 'leeway-mcp:test'], t.io);
  const o = t.text();
  const dir = path.join(leewayDir(home), 'isolate');
  const compose = path.join(dir, 'docker-compose.yml');
  check('apply (docker): exit 0', code === 0, o.slice(-500));
  check('apply (docker): exactly the planned commands, checks captured, nothing else',
    JSON.stringify(t.calls.map((c) => [c.cmd, ...c.args].join(' '))) === JSON.stringify(['docker version --format {{.Server.Version}}', 'docker compose version', 'docker compose -p leeway-isolate -f - up -d leeway']) && t.calls[0].capture && !t.calls[2].capture,
    t.calls.map((c) => [c.cmd, ...c.args].join(' ')).join(' ; '));
  check('apply (docker): the server starts from the compose file in memory (piped), with the settings inline, not from the folder', typeof t.calls[2].input === 'string' && t.calls[2].input.includes(`LEEWAY_HTTP_TOKEN: "${TOKEN}"`) && t.calls[2].input.includes('image: "leeway-mcp:test"') && !/env_file/.test(t.calls[2].input.split('owner:')[0]));
  check('apply (docker): --image is used and nothing is built', fs.readFileSync(compose, 'utf8').includes('image: "leeway-mcp:test"') && !/build:/.test(fs.readFileSync(compose, 'utf8')));
  const env = fs.readFileSync(path.join(dir, 'leeway.env'), 'utf8');
  check('apply: leeway.env holds both generated tokens and the carried limits, not the agent key', env.includes(`LEEWAY_HTTP_TOKEN=${TOKEN}`) && env.includes(`LEEWAY_ADMIN_TOKEN=${ADMIN}`) && env.includes('LEEWAY_DAILY_LIMIT_USD=20') && !env.includes('1'.repeat(64)));
  check('apply: agent.env holds the agent token and URL only (no admin token)', /LEEWAY_HTTP_TOKEN=/.test(fs.readFileSync(path.join(dir, 'agent.env'), 'utf8')) && !fs.readFileSync(path.join(dir, 'agent.env'), 'utf8').includes(ADMIN));
  const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
  check('apply: the cursor entry is now the HTTP URL with the bearer token', cfg.mcpServers.leeway.url === 'http://127.0.0.1:3333/mcp' && cfg.mcpServers.leeway.headers.Authorization === `Bearer ${TOKEN}` && !cfg.mcpServers.leeway.command && !cfg.mcpServers.leeway.env);
  check('apply: other entries and keys of the client config are kept', cfg.mcpServers.other.command === 'other-mcp' && cfg.unrelated.keep === true);
  const rec = JSON.parse(fs.readFileSync(path.join(leewayDir(home), 'isolate.json'), 'utf8'));
  check('apply: the record is active, names the client file and the backup, holds no token', rec.status === 'active' && rec.client.file === f && fs.existsSync(rec.client.backup) && !JSON.stringify(rec).includes(TOKEN));
  check('apply: the backup is the old client config byte for byte', fs.readFileSync(rec.client.backup, 'utf8') === before);
  check('apply: the token never appears in the output', !o.includes(TOKEN) && !o.includes(ADMIN));
  const again = makeIo(home);
  check('a second isolate is refused while one is active', (await I.isolateMain(['--dry-run'], again.io)) === 1 && /already isolated/.test(again.text()));

  /* doctor row, injected fetch */
  const dk = { env: { PATH: path.join(home, 'bin'), PATHEXT: '.EXE' }, platform: 'win32', exists: (f) => f === path.join(home, 'bin', 'docker.exe'), run: (cmd, args) => ({ status: 0, stdout: cmd === 'docker' && args[0] === 'ps' ? 'abc123\n' : '' }) };
  const ok = await I.isolateDoctorCheck({ home, fetchImpl: leewayFetch(TOKEN), ...dk });
  check('doctor check: green when the server answers, checks the agent token, runs as the container, and the entry points at it', ok?.ok === true && /Docker container running/.test(ok.detail) && /Cursor connects over HTTP/.test(ok.detail) && /signals, not proof/.test(ok.detail), JSON.stringify(ok));
  const down = await I.isolateDoctorCheck({ home, fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, ...dk });
  check('doctor check: a warning when nothing answers at the URL', down?.ok === false && /nothing answers/.test(down.detail) && /up -d leeway/.test(down.fix));
  const notLeeway = await I.isolateDoctorCheck({ home, fetchImpl: async () => ({ ok: true, json: async () => ({ name: 'something-else' }) }), ...dk });
  check('doctor check: something else answering does not count', notLeeway?.ok === false);
  const noCtr = await I.isolateDoctorCheck({ home, fetchImpl: leewayFetch(TOKEN), ...dk, run: () => ({ status: 0, stdout: '' }) });
  check('doctor check: no running container of the project: a warning', noCtr?.ok === false && /no running container/.test(noCtr.detail));
  check('doctor check: null without a record', (await I.isolateDoctorCheck({ home: scratch() })) === null);
}

/* ---------------- doctor end to end: the real command, a fake /health, scratch everything ---------------- */
const childEnv = (home, extra = {}) => {
  const e = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(LEEWAY_|PATH$|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$)/i.test(k)) e[k] = v;
  return { ...e, PATH: process.env.PATH ?? process.env.Path ?? '', HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', ...extra };
};
const runAsync = (args, env) => new Promise((ok) => {
  const c = spawn(process.execPath, ['src/index.js', ...args], { cwd: SERVER, env });
  let s = ''; c.stdout.on('data', (d) => { s += d; }); c.stderr.on('data', (d) => { s += d; });
  const t = setTimeout(() => c.kill(), 90000);
  c.on('close', (code) => { clearTimeout(t); ok({ code, out: s }); });
});
{
  // a stand-in that answers like Leeway (health, 401 for a wrong agent token); there is no container behind it
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/health') { res.writeHead(200); res.end(JSON.stringify({ ok: true, name: 'leeway-mcp', version: I.VERSION })); return; }
    if (req.url === '/mcp') { req.resume(); const good = req.headers.authorization === `Bearer ${TOKEN}`; res.writeHead(good ? 200 : 401); res.end('{}'); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const port = srv.address().port;
  const url = `http://127.0.0.1:${port}/mcp`;
  const plain = scratch();
  const before = await runAsync(['doctor'], childEnv(plain, { PATH: path.join(base, 'empty-bin') }));
  const isoLine = (out) => out.split('\n').find((l) => /^\s*[✓!✗]\s+isolation\b/.test(l)) ?? '';
  const inContainer = /container:/.test(isoLine(before.out));
  if (inContainer) console.log('  (this machine runs in a container: the outside-doctor rows are not checked here)');
  else check('doctor without an isolate record: the isolation row is the usual warning', /^\s*!\s+isolation/.test(isoLine(before.out)) && /no container or separate-user signal/.test(isoLine(before.out)), isoLine(before.out));

  const home = scratch();
  const cf = path.join(home, '.cursor', 'mcp.json');
  fs.mkdirSync(path.dirname(cf), { recursive: true });
  fs.writeFileSync(cf, JSON.stringify({ mcpServers: { leeway: { url, headers: { Authorization: `Bearer ${TOKEN}` } } } }));
  fs.mkdirSync(leewayDir(home), { recursive: true });
  fs.writeFileSync(path.join(leewayDir(home), 'isolate.json'), JSON.stringify({ v: 1, status: 'active', mode: 'docker', url, port, dir: path.join(leewayDir(home), 'isolate'), createdAt: new Date().toISOString(), tokenHint: I.maskToken(TOKEN), serverDoctor: 'docker compose -f x run --rm leeway doctor', compose: 'x', client: { id: 'cursor', label: 'Cursor', file: cf, key: 'mcpServers', name: 'leeway', existed: true, fileExisted: true, backup: null } }));
  // no docker on this PATH (doctor must never run a real docker here): the server checks out, the container cannot be seen
  const noDocker = { PATH: path.join(base, 'empty-bin') };
  const seen = await runAsync(['doctor'], childEnv(home, noDocker));
  if (!inContainer) check('doctor with an isolate record but no way to see the container: a warning, not a ✓', /^\s*!\s+isolation/.test(isoLine(seen.out)) && /leeway-mcp isolate \(Docker container\)/.test(isoLine(seen.out)) && /docker is not on this PATH/.test(isoLine(seen.out)), isoLine(seen.out));
  check('doctor output never holds the agent token', !seen.out.includes(TOKEN));
  fs.writeFileSync(cf, JSON.stringify({ mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp'] } } }));
  const back = await runAsync(['doctor'], childEnv(home, noDocker));
  if (!inContainer) check('doctor: the entry back on stdio turns the row into a warning that names it', /^\s*!\s+isolation/.test(isoLine(back.out)) && /stdio: "npx" "-y" "leeway-mcp"/.test(isoLine(back.out)), isoLine(back.out));
  srv.close();
}

/* ---------------- undo ---------------- */
{
  const home = applied;
  const f = path.join(home, '.cursor', 'mcp.json');
  const dry = makeIo(home, { run: () => { throw new Error('dry run ran a command'); } });
  const recBefore = fs.readFileSync(path.join(leewayDir(home), 'isolate.json'), 'utf8');
  check('undo --dry-run: exit 0, shows the restore and docker compose down, changes nothing',
    (await I.isolateMain(['--undo', '--dry-run'], dry.io)) === 0 && /entry "leeway": http .* -> {2}stdio: "npx" "-y" "leeway-mcp"/.test(dry.text()) && /docker compose -p leeway-isolate down/.test(dry.text())
    && fs.readFileSync(path.join(leewayDir(home), 'isolate.json'), 'utf8') === recBefore && JSON.parse(fs.readFileSync(f, 'utf8')).mcpServers.leeway.url);
  // the user changed the entry since: not restored without --force
  const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
  cfg.mcpServers.leeway.url = 'http://127.0.0.1:9999/mcp';
  fs.writeFileSync(f, JSON.stringify(cfg));
  const changed = makeIo(home);
  const cc = await I.isolateMain(['--undo', '--dry-run'], changed.io);
  check('undo: an entry changed since isolate is left alone without --force', cc === 0 && /left as it is: entry "leeway" no longer points at/.test(changed.text()));
  cfg.mcpServers.leeway.url = 'http://127.0.0.1:3333/mcp';
  fs.writeFileSync(f, JSON.stringify(cfg));
  const u = makeIo(home);
  const code = await I.isolateMain(['--undo', '--yes'], u.io);
  const restored = JSON.parse(fs.readFileSync(f, 'utf8'));
  check('undo: exit 0', code === 0, u.text().slice(-300));
  check('undo: the old stdio entry is back exactly, other entries kept', JSON.stringify(restored.mcpServers.leeway) === JSON.stringify(STDIO_ENTRY) && restored.mcpServers.other.command === 'other-mcp' && restored.unrelated.keep === true);
  check('undo: runs docker compose down only (the volume is kept: no -v)', u.calls.length === 1 && u.calls[0].cmd === 'docker' && u.calls[0].args.join(' ') === 'compose -p leeway-isolate down');
  check('undo: the record is renamed, doctor sees no setup', !fs.existsSync(path.join(leewayDir(home), 'isolate.json')) && fs.readdirSync(leewayDir(home)).some((x) => /^isolate\.undone-.*\.json$/.test(x)) && (await I.isolateDoctorCheck({ home })) === null);
  const twice = makeIo(home);
  check('undo twice: nothing to undo, exit 1', (await I.isolateMain(['--undo', '--yes'], twice.io)) === 1 && /nothing to undo/.test(twice.text()));
}

/* ---------------- isolate added the entry: undo removes it; health failure leaves the client alone ---------------- */
{
  const home = scratch();
  const f = path.join(home, '.claude.json');
  fs.writeFileSync(f, JSON.stringify({ numStartups: 3, mcpServers: {} }));
  const t = makeIo(home, { fetch: async () => { throw new Error('ECONNREFUSED'); } });
  const code = await I.isolateMain(['--yes', '--client', 'claude-code', '--port', '4545'], t.io);
  check('health never answers: exit 1, client config untouched, says how to look and undo', code === 1 && JSON.stringify(JSON.parse(fs.readFileSync(f, 'utf8')).mcpServers) === '{}' && /logs leeway/.test(t.text()) && /isolate --undo/.test(t.text()));
  check('health never answers: leeway.env (the admin token) is deleted, and it says so', !fs.existsSync(path.join(leewayDir(home), 'isolate', 'leeway.env')) && /\(the admin token\) was deleted/.test(t.text()));
  check('health never answers: the record stays "starting" and doctor does not go green', JSON.parse(fs.readFileSync(path.join(leewayDir(home), 'isolate.json'), 'utf8')).status === 'starting' && (await I.isolateDoctorCheck({ home }))?.ok === false);
  const u = makeIo(home);
  check('undo after a failed start: stops the container, exit 0', (await I.isolateMain(['--undo', '--yes'], u.io)) === 0 && u.calls.some((c) => c.args.includes('down')));
  const t2 = makeIo(home);
  const c2 = await I.isolateMain(['--yes', '--client', 'claude-code', '--port', '4545', '--build', '--i-know'], t2.io);
  const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
  check('claude-code: a new HTTP entry (type http, url, header) is added, other keys kept', c2 === 0 && cfg.mcpServers.leeway.type === 'http' && cfg.mcpServers.leeway.url === 'http://127.0.0.1:4545/mcp' && cfg.numStartups === 3);
  check('apply with --build --i-know from a checkout: the image is built from it', t2.calls.some((c) => c.args.includes('--build')) && /pull_policy: build/.test(fs.readFileSync(path.join(leewayDir(home), 'isolate', 'docker-compose.yml'), 'utf8')));
  const u2 = makeIo(home);
  await I.isolateMain(['--undo', '--yes'], u2.io);
  check('undo: an entry isolate added is removed again', !('leeway' in JSON.parse(fs.readFileSync(f, 'utf8')).mcpServers));
}

/* ---------------- apply (user mode) with a recording runner ---------------- */
{
  const home = scratch();
  const exists = (f) => ['/run/systemd/system', path.join('/usr/bin', 'sudo'), '/usr/bin/node'].includes(f) || fs.existsSync(f);
  const calls = [];
  const t = makeIo(home, { platform: 'linux', uid: 1000, env: { PATH: '/usr/bin' }, execPath: '/usr/bin/node', exists, run: rootRunner(calls) });
  const code = await I.isolateMain(['--yes', '--mode', 'user', '--package', 'leeway-mcp@1.2.3'], t.io);
  check('apply (user): exit 0', code === 0, t.text().slice(-300));
  check('apply (user): checks the user, then useradd, npm install, install, systemctl, in order', calls[0] === 'id -u leeway' && /^sudo useradd/.test(calls[1]) && calls.some((c) => c.endsWith('leeway-mcp@1.2.3')) && calls.at(-1) === 'sudo systemctl enable --now leeway', calls.join(' ; '));
  check('apply (user): each root file is created empty, piped from memory and checked by sha256', ['/etc/leeway/leeway.env', '/etc/systemd/system/leeway.service', '/usr/local/bin/leeway-owner'].every((d) => calls.some((c) => c.endsWith(`/dev/null ${d}`)) && calls.includes(`sudo tee ${d}`) && calls.includes(`sudo sha256sum ${d}`)));
  check('apply (user): no leeway.env, unit or owner script is ever written to the home folder', !['leeway.env', 'leeway.service', 'leeway-owner'].some((f) => fs.existsSync(path.join(leewayDir(home), 'isolate', f))));
  const u = makeIo(home, { platform: 'linux', uid: 1000, env: { PATH: '/usr/bin' } });
  await I.isolateMain(['--undo', '--yes'], u.io);
  check('undo (user): sudo systemctl disable --now leeway, nothing deleted', u.calls.length === 1 && [u.calls[0].cmd, ...u.calls[0].args].join(' ') === 'sudo systemctl disable --now leeway');
}

/* ---------------- the CLI: wiring, help, dry run through index.js ---------------- */
{
  const home = scratch();
  cursorConfig(home);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const f of ['docker', 'docker.exe']) fs.writeFileSync(path.join(bin, f), ''); // found on PATH, never run (dry run)
  const r = spawnSync(process.execPath, ['src/index.js', 'isolate', '--dry-run', '--client', 'cursor'], { cwd: SERVER, env: childEnv(home, { PATH: bin }), encoding: 'utf8', timeout: 60000 });
  const o = r.stdout + r.stderr;
  check('CLI: `isolate --dry-run --client cursor` exits 0 and prints the plan', r.status === 0 && /Commands it runs, in order/.test(o) && /docker compose -p leeway-isolate -f - up -d leeway/.test(o), o.slice(-400));
  check('CLI: the dry run created no .leeway-mcp folder in the home', !fs.existsSync(leewayDir(home)));
  const nod = spawnSync(process.execPath, ['src/index.js', 'isolate'], { cwd: SERVER, env: childEnv(scratch(), { PATH: path.join(base, 'empty-bin') }), encoding: 'utf8', timeout: 60000 });
  check('CLI: no docker on PATH: exit 1 with guidance, no stack trace', nod.status === 1 && /Docker was not found/.test(nod.stderr) && !/at .*\.js:\d+/.test(nod.stderr), nod.stderr.slice(0, 300));
  // P4-3 (hands-on review 1.9.0 pre-final): --dry-run prints the plan without Docker, says Docker is missing, changes nothing
  const ndHome = scratch();
  const ndr = spawnSync(process.execPath, ['src/index.js', 'isolate', '--dry-run', '--client', 'cursor'], { cwd: SERVER, env: childEnv(ndHome, { PATH: path.join(base, 'empty-bin') }), encoding: 'utf8', timeout: 60000 });
  const ndo = ndr.stdout + ndr.stderr;
  check('P4-3: no docker on PATH, `isolate --dry-run`: exit 0, the plan printed, with a note that Docker is missing and how to install it', ndr.status === 0 && /Commands it runs, in order/.test(ndo) && /docker compose -p leeway-isolate -f - up -d leeway/.test(ndo) && /Docker was not found on this PATH/.test(ndo) && /without --dry-run it refuses/.test(ndo) && /Install Docker/.test(ndo), ndo.slice(0, 400));
  check('P4-3: that dry run created nothing in the home', !fs.existsSync(leewayDir(ndHome)));
  const h = spawnSync(process.execPath, ['src/index.js', 'isolate', '--help'], { cwd: SERVER, env: childEnv(scratch()), encoding: 'utf8', timeout: 60000 });
  check('CLI: `isolate --help` prints its usage', h.status === 0 && /usage: leeway-mcp isolate \[--mode docker\|user\]/.test(h.stdout) && /isolate --undo/.test(h.stdout));
  // The top-level help (index.js) and isolate.js USAGE list the same flags: `--build [--i-know]` and `--carry-owner` were missing from the first.
  const flags = (t) => [...new Set(t.match(/--[a-z][a-z-]*/g) || [])].sort().join(' ');
  const isoLines = (t) => t.split(/\r?\n/).filter((l) => /leeway-mcp isolate /.test(l)).join(' ');
  const root = spawnSync(process.execPath, ['src/index.js', '--help'], { cwd: SERVER, env: childEnv(scratch()), encoding: 'utf8', timeout: 60000 });
  const rootIso = isoLines(root.stdout + root.stderr);
  check('CLI: `isolate --help` lists `--build`, `--i-know` and `--carry-owner`', /--image <ref>\|--build \[--i-know\]/.test(h.stdout) && /\[--carry-owner\]/.test(h.stdout), isoLines(h.stdout));
  check('CLI: `isolate --help` has the same flags as isolate.js USAGE', flags(isoLines(h.stdout)) === flags(I.USAGE), `${flags(isoLines(h.stdout))} · ${flags(I.USAGE)}`);
  check('CLI: the root `--help` isolate lines have the same flags as isolate.js USAGE', flags(rootIso) === flags(I.USAGE), `${flags(rootIso)} · ${flags(I.USAGE)}`);
}

fs.rmSync(base, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
