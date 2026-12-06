#!/usr/bin/env node
// The Docker smoke test (deploy/docker/smoke-test.sh) without Docker, so `npm test` catches an image regression on a
// machine that has no Docker. It cannot prove what only a container shows (uid 65532, EROFS, Docker's health status,
// the doctor's container line: unit-tested in test/console.js); everything else it checks the same way:
//   1. server/Dockerfile, statically: Node.js 24 base images pinned by digest, no package manager at run time, user
//      65532:65532, /data made mode 700 and owned by 65532 by RUN (not COPY), VOLUME /data, MIT label, HEALTHCHECK
//      `doctor --health`, no secret in ENV, ARG VERSION = package.json version.
//   2. the image's files: `npm pack`, then only what the Dockerfile COPYs from the build context; every runtime file
//      the package ships under src/ (the OFAC list, the public suffix list) is in it.
//   3. the server, run from that tree with the Dockerfile's ENV (HOME and every LEEWAY_* path in a temp /data), the
//      network off (every request goes to a dead proxy) and the tree read-only where the OS allows: init-wallet,
//      doctor (only RPC rows may fail offline), doctor --health, stdio initialize + tools/list, HTTP /health, /mcp
//      401 without the token and 200 with it, /dashboard 404 without an owner token, doctor --health against the
//      running HTTP server; nothing is written outside /data.
//   4. deploy/docker/docker-compose.yml: the hardening anchors, the image tag = package version, env-file examples.
// Usage: node scripts/container-smoke.mjs [--keep]   (exit 1 on any failure)
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(server, '..');
const keep = process.argv.includes('--keep');
const win = process.platform === 'win32';
let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${extra && !ok ? `  · ${extra}` : ''}`); if (!ok) failed++; return ok; };
const pkg = JSON.parse(fs.readFileSync(path.join(server, 'package.json'), 'utf8'));

/* ---------------- 1. the Dockerfile ---------------- */
const dockerfile = fs.readFileSync(path.join(server, 'Dockerfile'), 'utf8');
// logical lines: comments dropped, `\` continuations joined
const lines = dockerfile.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n').replace(/\\\n/g, ' ').split('\n').map((l) => l.trim()).filter(Boolean);
const instr = (name) => lines.filter((l) => l.toUpperCase().startsWith(`${name} `)).map((l) => l.slice(name.length + 1).trim());
const froms = instr('FROM');
check('Dockerfile: two stages, both Node.js 24 Alpine pinned by digest', froms.length === 2 && froms.every((f) => /\bnode:24\.\d+\.\d+-alpine[\d.]*@sha256:[0-9a-f]{64}\b/.test(f)),
  `${froms.join(' | ')} (the image is pinned to Node.js 24 LTS: a major bump changes this check, smoke-test.sh and docs/ISOLATION.md together)`);
const runtimeStart = lines.lastIndexOf(lines.filter((l) => /^FROM /i.test(l)).at(-1));
const runtime = lines.slice(runtimeStart);
const runs = runtime.filter((l) => /^RUN /i.test(l)).join(' ');
check('Dockerfile: npm, npx, yarn and corepack removed from the runtime stage', ['/usr/local/lib/node_modules/npm', '/usr/local/bin/npm', '/usr/local/bin/npx', '/usr/local/bin/corepack', '/usr/local/bin/yarn', '/usr/local/lib/node_modules/corepack'].every((p) => runs.includes(p)) && /\brm -rf\b/.test(runs));
check('Dockerfile: USER 65532:65532', instr('USER').at(-1) === '65532:65532', instr('USER').join(', '));
check('Dockerfile: /data made by RUN with mode 700 and owner 65532 (not COPY, which may leave it 755)',
  /\bmkdir -m 0?700 \/data\b/.test(runs) && /\bchown 65532:65532 \/data\b/.test(runs) && !runtime.some((l) => /^COPY\b.*\s\/data\/?$/i.test(l)));
check('Dockerfile: VOLUME ["/data"]', instr('VOLUME').some((v) => /"\/data"/.test(v)));
check('Dockerfile: MIT licence label', /org\.opencontainers\.image\.licenses="MIT"/.test(dockerfile));
check('Dockerfile: HEALTHCHECK runs doctor --health', instr('HEALTHCHECK').some((h) => /CMD \["node", "\/app\/src\/index\.js", "doctor", "--health"\]/.test(h)));
check('Dockerfile: ENTRYPOINT node /app/src/index.js, CMD []', instr('ENTRYPOINT').at(-1) === '["node", "/app/src/index.js"]' && instr('CMD').at(-1) === '[]');
check(`Dockerfile: ARG VERSION=${pkg.version} (package.json)`, instr('ARG').includes(`VERSION=${pkg.version}`), instr('ARG').join(', '));
// ENV of the runtime stage, as the server sees it
const imageEnv = {};
for (const e of runtime.filter((l) => /^ENV /i.test(l)).map((l) => l.slice(4))) for (const m of e.matchAll(/([A-Z_][A-Z0-9_]*)=("[^"]*"|\S+)/g)) imageEnv[m[1]] = m[2].replace(/^"|"$/g, '');
const SECRETS = /^LEEWAY_(HTTP_TOKEN|ADMIN_TOKEN|AGENT_KEY|TELEGRAM_BOT_TOKEN|OWNER_PUBKEY|SLACK_WEBHOOK_URL|SLACK_BOT_TOKEN|DISCORD_WEBHOOK_URL|SMTP_PASS|APPROVAL_WEBHOOK_SECRET|PROXY_UPSTREAM|PROXY_TOKEN|PROXY_CLIENT_TOKENS)$/;
check('Dockerfile: no secret in the image env', Object.keys(imageEnv).length > 0 && !Object.keys(imageEnv).some((k) => SECRETS.test(k)), Object.keys(imageEnv).filter((k) => SECRETS.test(k)).join(', '));
check('Dockerfile: HOME=/data and every LEEWAY_* state path in /data (the owner key outside it)', imageEnv.HOME === '/data'
  && Object.entries(imageEnv).filter(([k]) => /^LEEWAY_.*_(FILE|LOG)$|^LEEWAY_(APPROVALS|LEDGER|GRANTS|SESSIONS|INTENTS)$/.test(k) && k !== 'LEEWAY_OWNER_KEY_FILE').every(([, v]) => v.startsWith('/data/')));

/* ---------------- 2. the image's files, from the npm package ---------------- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-container-smoke-'));
const app = path.join(tmp, 'app'), data = path.join(tmp, 'data'), tmpDir = path.join(tmp, 'tmp');
const children = new Set();
const cleanup = () => {
  for (const c of children) try { c.kill(); } catch { /* gone */ }
  if (keep) { console.log(`kept ${tmp}`); return; }
  try { makeWritable(app); } catch { /* nothing to restore */ }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
};
process.on('exit', cleanup);
const walk = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => { const p = path.join(dir, d.name); return d.isDirectory() && !d.isSymbolicLink() ? walk(p, base) : [path.relative(base, p).split(path.sep).join('/')]; });
const setMode = (dir, fileMode, dirMode) => { for (const d of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, d.name); if (d.isSymbolicLink()) continue; if (d.isDirectory()) { setMode(p, fileMode, dirMode); if (!win) fs.chmodSync(p, dirMode); } else fs.chmodSync(p, fileMode); } };
const makeWritable = (dir) => { if (fs.existsSync(dir)) { setMode(dir, 0o644, 0o755); fs.chmodSync(dir, 0o755); } };

const packOpts = { cwd: server, encoding: 'utf8', timeout: 120_000, env: { ...process.env, npm_config_loglevel: 'error' } };
// npm.cmd needs a shell on Windows: one quoted command line, no argument array
const npm = win ? spawnSync(`npm pack --json --pack-destination "${tmp}"`, { ...packOpts, shell: true }) : spawnSync('npm', ['pack', '--json', '--pack-destination', tmp], packOpts);
const tgz = fs.readdirSync(tmp).find((f) => f.endsWith('.tgz'));
if (!check('npm pack builds the package', npm.status === 0 && Boolean(tgz), (npm.stderr || npm.error?.message || '').slice(-400))) process.exit(1);
// a relative archive name: GNU tar reads "C:..." as a remote host
const untar = spawnSync('tar', ['-xzf', tgz], { cwd: tmp, encoding: 'utf8', timeout: 60_000 });
if (!check('the package unpacks (tar)', untar.status === 0 && fs.existsSync(path.join(tmp, 'package', 'package.json')), untar.stderr || untar.error?.message)) process.exit(1);
const pkgDir = path.join(tmp, 'package');
const shipped = walk(pkgDir);
// what the build stage COPYs from the context (server/): the lockfile from the checkout, the rest from the package
const copied = lines.slice(0, runtimeStart).filter((l) => /^COPY /i.test(l) && !/--from=/.test(l)).flatMap((l) => l.slice(5).trim().split(/\s+/).slice(0, -1));
check('Dockerfile copies package.json, the lockfile and src/ from the build context', ['package.json', 'package-lock.json', 'src'].every((c) => copied.includes(c)), copied.join(' '));
fs.mkdirSync(app);
for (const c of copied) {
  const from = c === 'package-lock.json' ? path.join(server, c) : path.join(pkgDir, c);
  if (!check(`the image source ${c} exists in the package${c === 'package-lock.json' ? ' (lockfile: from the checkout)' : ''}`, fs.existsSync(from))) continue;
  fs.cpSync(from, path.join(app, c), { recursive: true });
}
const inImage = new Set(walk(app));
const runtimeMissing = shipped.filter((f) => (f.startsWith('src/') || f === 'package.json') && !inImage.has(f));
check(`every runtime file of the package is in the image (${shipped.filter((f) => f.startsWith('src/')).length} under src/)`, runtimeMissing.length === 0, runtimeMissing.join(', '));
check('the image has the bundled OFAC SDN list and the public suffix list', inImage.has('src/sanctions-ofac-sdn.json') && inImage.has('src/public_suffix_list.dat'));
const notInImage = shipped.filter((f) => !inImage.has(f));
console.log(`  (in the npm package but not the image, not needed at run time: ${[...new Set(notInImage.map((f) => f.split('/')[0]))].join(', ') || 'nothing'})`);
// production dependencies: the Dockerfile runs `npm ci --omit=dev`; the checkout's node_modules has the same packages
// (the package has no devDependencies), linked instead of installed so this runs offline
check('no devDependencies (the checkout\'s node_modules equals the image\'s `npm ci --omit=dev`)', !pkg.devDependencies || !Object.keys(pkg.devDependencies).length);
fs.symlinkSync(path.join(server, 'node_modules'), path.join(app, 'node_modules'), win ? 'junction' : 'dir');
// read-only "root": files read-only everywhere, directories too where the OS allows (not on Windows, not for root)
setMode(app, 0o444, 0o555);
if (!win) fs.chmodSync(app, 0o555);
const snapshot = () => walk(app).filter((f) => !f.startsWith('node_modules')).map((f) => { const st = fs.statSync(path.join(app, f)); return `${f} ${st.size} ${st.mtimeMs}`; }).join('\n');
const before = snapshot();

/* ---------------- 3. the server, as the image runs it ---------------- */
fs.mkdirSync(data, { mode: 0o700 }); fs.mkdirSync(tmpDir);
const toLocal = (v) => v.replace(/^\/data(?=\/|$)/, data.split(path.sep).join('/')).replace(/^\/run\/leeway-owner(?=\/|$)/, path.join(tmp, 'run', 'leeway-owner').split(path.sep).join('/'));
const baseEnv = {};
for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'COMSPEC', 'PATHEXT']) if (process.env[k]) baseEnv[k] = process.env[k];
const env = {
  ...baseEnv,
  ...Object.fromEntries(Object.entries(imageEnv).map(([k, v]) => [k, toLocal(v)])),
  USERPROFILE: data, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir,
  // no network: every outbound request goes to a closed port (Node 24 honours the proxy variables for fetch)
  NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
  // the image binds 0.0.0.0 inside its own network namespace; here loopback, so no host firewall prompt
  LEEWAY_HTTP_HOST: '127.0.0.1',
};
const entry = path.join(app, 'src', 'index.js');
const run = (args, extra = {}, input) => spawnSync(process.execPath, [entry, ...args], { cwd: app, env: { ...env, ...extra }, encoding: 'utf8', timeout: 90_000, input });

const iw = run(['init-wallet']);
check('init-wallet writes the key to /data', iw.status === 0 && /agent wallet/.test(iw.stdout) && fs.existsSync(path.join(data, 'agent-key.json')), `${iw.stdout}${iw.stderr}`.slice(0, 400));
if (!win) {
  const mode = (f) => (fs.statSync(f).mode & 0o777).toString(8);
  check('/data is 700, the key file is 600', `${mode(data)} ${mode(path.join(data, 'agent-key.json'))}` === '700 600', `${mode(data)} ${mode(path.join(data, 'agent-key.json'))}`);
}
const doc = run(['doctor']);
const problems = doc.stdout.split('\n').filter((l) => /^\s+✗ /.test(l));
check('doctor runs; offline, only the RPC rows may fail', /Leeway doctor · v/.test(doc.stdout) && problems.every((l) => /✗ rpc /.test(l)), problems.join(' | ') || doc.stderr.slice(0, 300));
const health = run(['doctor', '--health']);
check('doctor --health passes (stdio, offline)', health.status === 0, `${health.stdout}${health.stderr}`.slice(0, 400));

const stdin = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
].map((m) => JSON.stringify(m)).join('\n') + '\n';
const io = run([], {}, stdin);
check('stdio initialize', io.stdout.includes('"serverInfo":{"name":"leeway-mcp"'), (io.stdout || io.stderr).slice(0, 300));
const nTools = (io.stdout.match(/"name":"[a-z_0-9]*","title"/g) || []).length;
check(`stdio tools/list returned ${nTools} tools`, nTools >= 20);

const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });
const port = await freePort();
const token = `smoke-agent-token-${Date.now()}-0123456789`;
const httpEnv = { ...env, PORT: String(port), LEEWAY_HTTP_TOKEN: token };
const srv = spawn(process.execPath, [entry, 'http'], { cwd: app, env: httpEnv, stdio: ['ignore', 'pipe', 'pipe'] });
children.add(srv);
let log = '';
srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
const base = `http://127.0.0.1:${port}`;
const req = async (p, init = {}) => { try { const r = await fetch(base + p, { ...init, signal: AbortSignal.timeout(5000) }); return { status: r.status, text: await r.text() }; } catch (e) { return { status: 0, text: String(e.message) }; } };
let h = { status: 0 };
for (let i = 0; i < 60 && h.status !== 200; i++) { h = await req('/health'); if (h.status !== 200) await new Promise((r) => setTimeout(r, 500)); }
check('HTTP /health', h.status === 200 && /"ok":true/.test(h.text), `${h.status} ${h.text} ${log.slice(0, 400)}`);
const noAuth = await req('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
check('/mcp without the agent token is 401', noAuth.status === 401, String(noAuth.status));
const init = await req('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } }) });
check('/mcp initialize with the agent token is 200', init.status === 200, `${init.status} ${init.text.slice(0, 200)}`);
const dash = await req('/dashboard');
check('dashboard is off without an owner token', dash.status === 404, String(dash.status));
// the HEALTHCHECK, as Docker runs it inside the HTTP container (same env)
const hc = spawnSync(process.execPath, [entry, 'doctor', '--health'], { cwd: app, env: httpEnv, encoding: 'utf8', timeout: 60_000 });
check('HEALTHCHECK (doctor --health) passes against the running HTTP server', hc.status === 0, `${hc.stdout}${hc.stderr}`.slice(0, 400));
srv.kill(); children.delete(srv);
await new Promise((r) => { if (srv.exitCode != null) r(); else srv.once('exit', r); setTimeout(r, 3000); });

const after = snapshot();
check('nothing was written to the image tree (read-only root): state only in /data', before === after,
  after.split('\n').filter((l) => !before.split('\n').includes(l)).join(', '));

/* ---------------- 4. the compose file ---------------- */
const composeFile = path.join(root, 'deploy', 'docker', 'docker-compose.yml');
const compose = fs.readFileSync(composeFile, 'utf8').replace(/\r\n/g, '\n');
check('compose: no tabs (YAML)', !compose.includes('\t'));
const hard = compose.match(/^x-hardening: &hardening\n((?: {2}.*\n|\s*\n)+)/m)?.[1] ?? '';
check('compose: hardening anchor (read_only, cap_drop ALL, no-new-privileges, user 65532:65532, tmpfs /tmp noexec)',
  /read_only: true/.test(hard) && /cap_drop: \[ALL\]/.test(hard) && /no-new-privileges:true/.test(hard) && /user: "65532:65532"/.test(hard) && /\/tmp:rw,noexec,nosuid/.test(hard));
const services = [...compose.matchAll(/^ {2}([a-z][a-z0-9-]*):\n/gm)].map((m) => m[1]);
check('compose: services leeway, firewall, agent, owner', ['leeway', 'firewall', 'agent', 'owner'].every((s) => services.includes(s)), services.join(', '));
const tags = [...compose.matchAll(/image: ghcr\.io\/leeway-mcp\/leeway-mcp:\$\{LEEWAY_VERSION:-([^}]+)\}/g)].map((m) => m[1]);
check(`compose: the Leeway image tag defaults to the package version (${pkg.version}) in all three services`, tags.length === 3 && tags.every((t) => t === pkg.version), tags.join(', '));
check('compose: every Leeway service has the hardening and the build section', (compose.match(/<<: \[\*hardening, \*limits\]/g) || []).length === 2 && /build:\n {6}context: \.\.\/\.\.\/server/.test(compose));
check('compose: ports published on 127.0.0.1 only', [...compose.matchAll(/^\s+- "([^"]+:\d+:\d+)"/gm)].every((m) => m[1].startsWith('127.0.0.1:')));
const envFiles = [...compose.matchAll(/path: \.\/([\w-]+\.env)\b/g)].map((m) => m[1]);
check('compose: every env file has its .example', envFiles.length >= 3 && envFiles.every((f) => fs.existsSync(path.join(root, 'deploy', 'docker', `${f}.example`))), envFiles.join(', '));

console.log(failed ? `\n${failed} container smoke check(s) failed` : '\nall container smoke checks passed (without Docker)');
process.exitCode = failed ? 1 : 0;
