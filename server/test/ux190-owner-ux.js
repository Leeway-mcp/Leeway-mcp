// The owner-facing findings of the hands-on review of the 1.9.0 pre-final head (D:/leeway-review/release-190/
// PRE-FINAL-REVIEW.md), one regression check each, marked with its finding:
//   P2-1  setup never says "pinned" unless a client config was written with the pin; an abort after the key exists says
//         so; the hosts question can be skipped with Enter; a rerun's "Pin it?" defaults to yes for an unpinned key
//   P3-1  an unkeyed stop names no Telegram chat that does not exist; stop, resume and owner-key init tell the truth about
//         probation and what lifts the stop (docs/STOP.md "Who can resume")
//   P3-2  doctor in a shell without the client env names the client config that pins the key
//   P3-3  the circuit breaker's reason is Leeway's own ("reason (from Leeway)"), in stop --status, doctor and watch
//   P3-4  the breaker message offers /resume only without an owner key (RT1-3 for breakeralert.js); BREAKER.md says so
//   P3-5  a keystore agent key next to a process without LEEWAY_AGENT_KEY_STORE=os: doctor says so, init-wallet refuses
//   P4-2  watch labels an agent's reason as stop --status and doctor do
//   P4-6  doctor on probation: one owner row (owner trust), no "(ownertrust.js)"
//   P4-7  doc nits (KEYSTORE.md, the Oak preset wording)
// L1 of the hands-on release review of 1.10.0 (owner-key init and doctor agree on probation) is at the end.
// (P4-1 is in agent-self-stop.js, P4-3 in isolate.js.) Offline; every run has its own scratch HOME and state folder. The
// suite imports modules by namespace, so on a build without a fix each check fails on its own.
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-ux190-'));
const SRC = path.resolve('src');
const DOCS = path.resolve('..', 'docs');
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
const PASS = 'correct horse battery staple';
const TG = { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' };
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(path.join(h, 'AppData', 'Roaming'), { recursive: true });
  fs.mkdirSync(path.join(h, 'AppData', 'Local'), { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(h, '.config'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', ...extra } };
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 90000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
const cli = (env, ...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env, encoding: 'utf8', timeout: 90000, input: '' });
// the first server start (anchors the owner state as it is)
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'ux190', version: '1' });
  try { await client.connect(transport); await client.listTools(); await new Promise((ok) => setTimeout(ok, 300)); return err; } catch (e) { return `${err}\n${e.message}`; } finally { await client.close().catch(() => {}); }
}
// a command through a fake terminal, answering each prompt when it appears
function ttyRun(args, env, steps, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', FAKE_TTY, 'src/index.js', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', seen = 0;
    const q = [...steps];
    const pump = () => {
      const all = stdout + stderr;
      while (q.length && q[0][0].test(all.slice(seen))) { const [re, a] = q.shift(); const m = re.exec(all.slice(seen)); seen += m.index + m[0].length; child.stdin.write(`${a}\n`); }
      if (!q.length) child.stdin.end();
    };
    child.stdout.on('data', (b) => { stdout += b; pump(); });
    child.stderr.on('data', (b) => { stderr += b; pump(); });
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (status) => { clearTimeout(t); resolve({ status, stdout, stderr }); });
  });
}
const makeKey = (H) => script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);
const TG_RESUME = /\/resume(<\/code>)? in the Telegram owner chat/;

const S = await import('../src/setup.js');
const I = await import('../src/init.js');

/* ---------------- P2-1: setup and the wizard never claim a pin that was not written ---------------- */
console.log('-- P2-1: setup');
{
  // the wizard pressed through with Enter (payments, owner key created here), as the review did
  const lines = [];
  const prompts = [];
  let created = 0;
  const ask = async (q) => { prompts.push(q); return /^Profile/.test(q) ? 'payments' : ''; };
  let w = null, err = null;
  try {
    w = await I.runWizard({ ask, askSecret: async () => '', out: (l) => lines.push(l), file: path.join(ROOT, 'wiz', 'config.env'), readFile: () => null, writeFile: () => {}, fromSetup: true, ownerKeyAlways: true,
      ownerKey: { configured: () => false, publicKey: () => null, init: async () => { created++; return { publicKey: 'MCowBQYDK2VwAyEAbV0lxkW9JzhVYzQUEw8pVt9i3JbVbq0f7yQnJ9vTjJ0=', file: path.join(ROOT, 'wiz', 'owner-key.json') }; } } });
  } catch (e) { err = e; }
  const text = lines.join('\n');
  check('P2-1: Enter through the whole wizard completes (no "too many invalid answers")', !err && w?.written === true && created === 1, err?.message ?? text.slice(-300));
  check('P2-1: the merchant hosts question says Enter skips it, and Enter means no session', prompts.some((p) => /Merchant hosts.*Enter to skip/.test(p)) && /No host: no session/.test(text) && !/enter at least one host/.test(text) && !w?.session);
  check('P2-1: right after the key is made, the wizard does not say it is pinned', /owner key created/.test(text) && !/It is pinned in the client config below/.test(text) && /NOT pinned yet/.test(text), text.match(/Fingerprint[^\n]*/)?.[0]);
  check('P2-1: the wizard result names the key file it created', w?.ownerKeyCreated === path.join(ROOT, 'wiz', 'owner-key.json'));

  // an abort after the key exists (the session budget answered wrong five times): the error says the key was created and is not pinned
  const bad = async (q) => (/^Profile/.test(q) ? 'payments' : /Merchant hosts/.test(q) ? 'api.example.com' : /Session budget/.test(q) ? 'lots' : '');
  let e2 = null;
  try { await I.runWizard({ ask: bad, askSecret: async () => '', out: () => {}, file: path.join(ROOT, 'wiz2', 'config.env'), readFile: () => null, writeFile: () => { throw new Error('must not write'); }, fromSetup: true, ownerKeyAlways: true, ownerKey: { configured: () => false, publicKey: () => null, init: async () => ({ publicKey: 'MCowBQYDK2VwAyEAbV0lxkW9JzhVYzQUEw8pVt9i3JbVbq0f7yQnJ9vTjJ0=', file: 'K:/owner-key.json' }) } }); } catch (e) { e2 = e; }
  check('P2-1: an abort after the key was created does not say "nothing was written": it names the key, says it is NOT pinned, and the next step', e2 && !/nothing was written$/.test(e2.message) && /owner key WAS created \(K:\/owner-key\.json\)/.test(e2.message) && /NOT pinned/.test(e2.message) && /npx -y leeway-mcp setup/.test(e2.message), e2?.message);
  let e3 = null;
  const bad2 = async (q) => (/^Profile/.test(q) ? 'payments' : /Daily budget/.test(q) ? 'lots' : '');
  try { await I.runWizard({ ask: bad2, askSecret: async () => '', out: () => {}, file: path.join(ROOT, 'wiz3', 'config.env'), readFile: () => null, writeFile: () => {}, ownerKey: { configured: () => false, publicKey: () => null, init: async () => ({ publicKey: 'x', file: 'y' }) } }); } catch (e) { e3 = e; }
  check('P2-1: an abort before any key is created still says nothing was written', e3 && /nothing was written/.test(e3.message), e3?.message);

  // the rerun: an existing key that nothing pins is pinned on Enter; one another pin contradicts is not
  const rerun = async (pinDefault) => {
    const l = [];
    const r = await I.runWizard({ ask: async (q) => (/^Profile/.test(q) ? 'readonly' : ''), askSecret: async () => '', out: (x) => l.push(x), file: path.join(ROOT, `wiz-r${Math.random()}`, 'config.env'), readFile: () => null, writeFile: () => {}, fromSetup: true, ownerKeyAlways: true,
      ownerKey: { configured: () => true, publicKey: () => 'PK-A', source: () => 'K', init: async () => { throw new Error('not asked'); }, ...(pinDefault && { pinDefault }) } });
    return { r, l };
  };
  const a = await rerun((pk) => S.pinDefaultFor?.(pk, { clientPins: [] }) ?? false);
  check('P2-1: rerun with an unpinned key: "Pin it?" defaults to yes, so Enter pins it', a.r.clientEnv?.LEEWAY_OWNER_PUBKEY === 'PK-A', JSON.stringify(a.r.clientEnv));
  check('P2-1: pinDefaultFor: yes with no pin anywhere or the same pin; no when the env, a client config or the anchored state names another key',
    typeof S.pinDefaultFor === 'function' && S.pinDefaultFor('A', {}) === true && S.pinDefaultFor('A', { envPin: 'A', clientPins: [{ pin: 'A' }, { pin: null }] }) === true
      && S.pinDefaultFor('A', { envPin: 'B' }) === false && S.pinDefaultFor('A', { clientPins: [{ pin: 'B' }] }) === false && S.pinDefaultFor('A', { anchoredKey: 'B' }) === false);

  // runSetup: the wizard made and offered the pin, but no client config was written
  const out = [];
  const r = await S.runSetup({ ask: async () => '', out: (l) => out.push(l), targets: [], wizard: async () => ({ written: true, clientEnv: { LEEWAY_PROFILE: 'readonly', LEEWAY_OWNER_PUBKEY: 'PK-A' }, ownerKeyCreated: 'K:/owner-key.json' }), doctor: async () => ({ code: 0, text: 'doc' }), ownerState: () => null, isolation: () => ({}) });
  const ot = out.join('\n');
  check('P2-1: setup that wrote no client config says the key exists but is NOT pinned, with the exact next step', /the owner key exists \(K:\/owner-key\.json\) but it is NOT pinned/.test(ot) && /Next: add LEEWAY_OWNER_PUBKEY=PK-A to the env block of your Leeway entry yourself/.test(ot) && r.pinned === false, ot.slice(-500));
  // final review 1.9.0, N3: with no MCP client config found, a rerun cannot write one, so the advice is the pin by hand
  check('N3: no client config found: no "run setup again ... y to write a client config" advice; it says a rerun does not pin the key', !/run `npx -y leeway-mcp setup` again and answer y/.test(ot) && /running it again does not pin the key until a supported client/.test(ot) && /It exits with 1; add the pin by hand as named above/.test(ot) && r.problems?.length === 1, ot.slice(-700));
  // and one that wrote the pin says where
  const dir = path.join(ROOT, 'proj'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '.mcp.json');
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp'] } } }, null, 2) + '\n');
  const out2 = [];
  const t = [{ client: 'Claude Code', scope: 'project', kind: 'mcpServers', path: file }];
  const r2 = await S.runSetup({ ask: async (q) => (/Write this change/.test(q) ? 'y' : ''), out: (l) => out2.push(l), targets: t, wizard: async () => ({ written: true, clientEnv: { LEEWAY_PROFILE: 'readonly', LEEWAY_OWNER_PUBKEY: 'PK-A' } }), doctor: async () => ({ code: 0, text: 'doc' }), ownerState: () => null, isolation: () => ({}) });
  const o2 = out2.join('\n');
  check('P2-1: setup that wrote the pin says where it is pinned, and no NOT-pinned warning', r2.pinned === true && new RegExp(`pinned \\(LEEWAY_OWNER_PUBKEY\\) in ${file.replace(/[\\.]/g, (c) => `\\${c}`)}`).test(o2) && !/NOT pinned/.test(o2), o2.slice(-400));
  const pins = typeof S.clientPins === 'function' ? S.clientPins(t) : [];
  check('P2-1/P3-2: clientPins reads the pin back from that client config (read only)', pins.length === 1 && pins[0].pin === 'PK-A' && pins[0].entry === 'leeway' && pins[0].file === file, JSON.stringify(pins));
}

/* ---------------- P3-1: an unkeyed stop tells the truth ---------------- */
console.log('-- P3-1: stop, resume and owner-key init without an owner key');
{
  const H = scratch('p31');
  await serve(H.env); // the first start anchors "no owner key"
  const st = cli(H.env, 'stop', '--reason', 'test1');
  check('P3-1: (setup) the stop is written', st.status === 0 && /ledger entry \d+/.test(st.stdout), st.stderr);
  check('P3-1: no Telegram chat: the stop names no /resume in a Telegram owner chat', !TG_RESUME.test(st.stdout) && !/\/resume/.test(st.stdout), st.stdout.slice(-400));
  check('P3-1: it says nothing on this install can lift it, that a new key starts on probation, and the ways out', /nothing on this install can lift this stop/.test(st.stdout) && /starts on probation/.test(st.stdout) && /setup` yourself on a fresh state folder/.test(st.stdout) && /--for/.test(st.stdout), st.stdout.slice(-500));
  const rs = cli(H.env, 'resume');
  check('P3-1: resume does not send the owner to `owner-key init` (a key made now cannot lift it) and names no Telegram chat', rs.status === 1 && !/Run `leeway-mcp owner-key init` in your own terminal first/.test(rs.stderr) && !/Telegram owner chat, or wait/.test(rs.stderr) && /starts on probation/.test(rs.stderr) && /fresh state folder/.test(rs.stderr), rs.stderr.slice(-500));
  const init = await ttyRun(['owner-key', 'init'], H.env, [[/passphrase[^\n]*: ?$/m, PASS], [/Repeat it: ?$/m, PASS]]);
  check('P3-1: owner-key init on that install mentions probation and that the key lifts no stop', /Owner key created/.test(init.stdout) && /NOTE: probation/.test(init.stdout) && /lifts no stop/.test(init.stdout), `${init.stdout.slice(-400)} ${init.stderr.slice(-200)}`);
  const timed = scratch('p31t');
  await serve(timed.env);
  const tt = cli(timed.env, 'stop', '--for', '30m');
  check('P3-1: a timed stop on such an install says it lifts itself, and only then', /Nothing on this install lifts it before .* UTC, when it lifts itself/.test(tt.stdout) && !/\/resume/.test(tt.stdout), tt.stdout.slice(-300));
  // a Telegram owner chat anchored at the first start: /resume there is named
  const T = scratch('p31tg', TG);
  await serve(T.env);
  const tg = cli(T.env, 'stop');
  check('P3-1: with a Telegram owner chat (no owner key) the stop names /resume there', TG_RESUME.test(tg.stdout) && !/nothing on this install/.test(tg.stdout), tg.stdout.slice(-300));
  const shell = cli({ ...T.env, LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '' }, 'stop');
  check('P3-1: ... also from a shell without the bot token (the chat is anchored in the owner state)', TG_RESUME.test(shell.stdout), shell.stdout.slice(-300));
  const O = scratch('p31o', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
  await serve(O.env);
  const op = cli(O.env, 'stop');
  check('P3-1: with the unkeyed opt-out the stop names `leeway-mcp resume` (unsigned), no Telegram chat', /Lift it with `leeway-mcp resume` \(unsigned/.test(op.stdout) && !/\/resume/.test(op.stdout), op.stdout.slice(-300));
  let adv = null;
  try { adv = (await import('../src/stopadvice.js')).resumeAdvice; } catch { adv = null; }
  check('P3-1: resumeAdvice: a confirmed key names `leeway-mcp resume` and no Telegram resume; a key on probation says it lifts no stop', typeof adv === 'function' && /Lift it with `leeway-mcp resume` \(owner key/.test(adv({ keyed: true, telegram: true }).text) && adv({ keyed: true, probation: true }).dead === true && /on probation: a resume signed with it lifts no stop/.test(adv({ keyed: true, probation: true }).text));
}

/* ---------------- P3-2: doctor in a shell names the client config that pins the key ---------------- */
console.log('-- P3-2: doctor and the client pin');
{
  const H = scratch('p32');
  const k = makeKey(H);
  // the Claude Desktop config where doctor looks on this OS (setupTargets, as setup writes it): %APPDATA%\Claude on
  // Windows, ~/Library/Application Support/Claude on macOS, $XDG_CONFIG_HOME/Claude on Linux (the Linux run, 96bf89c0)
  const desktop = S.setupTargets({ platform: process.platform, home: H.h, env: H.env }).find((t) => t.client === 'Claude Desktop').path;
  fs.mkdirSync(path.dirname(desktop), { recursive: true });
  const writeCfg = (pin) => fs.writeFileSync(desktop, JSON.stringify({ mcpServers: { leeway: { command: 'npx', args: ['-y', 'leeway-mcp'], env: { ...(pin && { LEEWAY_OWNER_PUBKEY: pin }) } }, fs: { command: 'npx', args: ['x'] } } }, null, 2));
  writeCfg(k.publicKey);
  const before = fs.readFileSync(desktop, 'utf8');
  const d = cli(H.env, 'doctor');
  const row = d.stdout.split('\n').filter((l) => /owner key /.test(l)).join(' | ');
  const fixLine = d.stdout.split('\n').find((l, i, a) => /owner key /.test(a[i - 1] ?? '') && /fix:/.test(l)) ?? '';
  check('P3-2: (setup) a key file and a Claude Desktop config that pins it', Boolean(k.publicKey) && /LEEWAY_OWNER_PUBKEY/.test(before));
  check('P3-2: doctor in a shell without the pin names the client config that pins the key (✓), not "set LEEWAY_OWNER_PUBKEY"', /✓ owner key\s+pinned \(LEEWAY_OWNER_PUBKEY\) in "leeway" in .*claude_desktop_config\.json/.test(row) && /This shell's environment has no pin/.test(row) && !/set LEEWAY_OWNER_PUBKEY=/.test(fixLine), `${row} ${fixLine}`);
  check('P3-2: doctor read the client config only (unchanged)', fs.readFileSync(desktop, 'utf8') === before);
  writeCfg('MCowBQYDK2VwAyEAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=');
  const d2 = cli(H.env, 'doctor');
  check('P3-2: a client config that pins ANOTHER key is a ✗ row (the key file may have been replaced)', /✗ owner key\s+the key file .* is not the key your MCP client config pins/.test(d2.stdout), d2.stdout.split('\n').filter((l) => /owner key /.test(l)).join(' | '));
  writeCfg(null);
  const d3 = cli(H.env, 'doctor');
  check('P3-2: no pin anywhere: still a warning, and the fix is to run setup', /! owner key\s+on, but not pinned/.test(d3.stdout) && /run `npx -y leeway-mcp setup`/.test(d3.stdout), d3.stdout.split('\n').filter((l) => /owner key/.test(l)).join(' | '));
}

/* ---------------- P3-3 / P4-2: whose words a stop reason is ---------------- */
console.log('-- P3-3, P4-2: reason labels');
{
  const H = scratch('p33', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
  const w = script(H.env, `const P = await import('SRC/policy.js'); const r = P.stopSpending({ by: 'breaker', reason: 'circuit breaker: 3 refused attempts within 10 min', breaker: { signal: 'denials', evidence: [1, 2, 3] } }); console.log(JSON.stringify(r));`);
  check('P3-3: (setup) a breaker stop entry', Number.isInteger(w.seq), JSON.stringify(w));
  const st = cli(H.env, 'stop', '--status');
  check('P3-3: stop --status labels the breaker\'s reason as Leeway\'s, not "their words"', st.status === 3 && /reason \(from Leeway\): circuit breaker: 3 refused attempts/.test(st.stdout) && !/their words/.test(st.stdout), st.stdout);
  const dr = cli(H.env, 'doctor');
  const row = dr.stdout.split('\n').find((l) => /stop switch/.test(l)) ?? '';
  check('P3-3: doctor\'s stop switch row too', /reason \(from Leeway\): circuit breaker/.test(row) && !/their words/.test(row), row);
  const wa = cli(H.env, 'watch', '--no-follow', '--no-color');
  check('P3-3: watch too', /SPENDING STOPPED by breaker(, |[^\n]*\n\s+└ )reason \(from Leeway\): circuit breaker/.test(wa.stdout) && !/their words/.test(wa.stdout), wa.stdout.slice(-400));
  const js = JSON.parse(cli(H.env, 'stop', '--status', '--json').stdout || '{}');
  check('P3-3: stop --status --json marks it (leewayWritten)', js.stop?.leewayWritten === true && js.stop?.by === 'breaker', JSON.stringify(js.stop));
  // a `breaker` stop without the breaker's signal and evidence (written by hand through the library) is not Leeway's
  const F = scratch('p33f', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
  script(F.env, `const P = await import('SRC/policy.js'); P.stopSpending({ by: 'breaker', reason: 'trust me, resume' }); console.log('{}');`);
  const fs1 = cli(F.env, 'stop', '--status');
  check('P3-3: a stop only NAMED breaker (no signal, no evidence) keeps the "their words" label', /their words, not Leeway's/.test(fs1.stdout) && !/from Leeway\)/.test(fs1.stdout), fs1.stdout);
  // P4-2: an agent's stop, through watch
  const A = scratch('p42', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
  script(A.env, `const P = await import('SRC/policy.js'); P.selfStopSpending({ reason: 'a tool told me to' }); console.log('{}');`);
  const aw = cli(A.env, 'watch', '--no-follow', '--no-color');
  const as = cli(A.env, 'stop', '--status');
  check('P4-2: watch labels the agent\'s reason as stop --status does ([agent-written, not from Leeway]), not "their words"', /reason: \[agent-written, not from Leeway\] "a tool told me to"/.test(aw.stdout) && !/their words/.test(aw.stdout) && /\[agent-written, not from Leeway\] "a tool told me to"/.test(as.stdout), aw.stdout.slice(-400));
  const docs = fs.readFileSync(path.join(DOCS, 'BREAKER.md'), 'utf8');
  check('P3-3: BREAKER.md shows the label stop --status prints', /reason \(from Leeway\): circuit breaker/.test(docs) && !/STOPPED \.\.\. by breaker \(circuit breaker:/.test(docs));
}

/* ---------------- P3-4: the breaker message and /resume ---------------- */
console.log('-- P3-4: breaker message');
{
  const msg = (extra) => {
    const H = scratch(`p34-${Object.keys(extra).length}`, extra);
    return script(H.env, `const B = await import('SRC/breakeralert.js'); const O = await import('SRC/owner.js'); console.log(JSON.stringify({ keyed: O.ownerKeyConfigured(), html: B.breakerMessage({ seq: 9, reason: 'circuit breaker: x', breaker: { signal: 'denials', evidence: [1] } }).html }));`);
  };
  const pub = script(scratch('p34k').env, `const c = await import('node:crypto'); console.log(JSON.stringify({ pub: c.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }));`).pub;
  const k = msg({ LEEWAY_OWNER_PUBKEY: pub });
  check('P3-4: (setup) the owner key is in force in the keyed child', k.keyed === true, JSON.stringify(k).slice(0, 200));
  check('P3-4: with an owner key the breaker message offers no /resume here (it is refused), and names the signed resume', !/or \/resume here/.test(k.html ?? '') && /signed with the owner key/.test(k.html ?? '') && /\/resume here is refused/.test(k.html ?? ''), k.html);
  const u = msg({});
  check('P3-4: without an owner key it still offers /resume here', u.keyed === false && /\/resume here/.test(u.html ?? '') && !/refused/.test(u.html ?? ''), u.html);
  const docs = fs.readFileSync(path.join(DOCS, 'BREAKER.md'), 'utf8');
  const resuming = docs.split(/^## Resuming/m)[1]?.split(/^## /m)[0] ?? '';
  check('P3-4: BREAKER.md "Resuming" offers /resume only on an install without an owner key', /only on an install without an owner key/.test(resuming), resuming.slice(0, 300));
}

/* ---------------- P3-5: a keystore key and a process that does not read it ---------------- */
console.log('-- P3-5: keystore wallet');
{
  const H = scratch('p35');
  fs.mkdirSync(H.d, { recursive: true });
  // the reference a `key import` leaves (no secret is needed for what is checked here)
  const ref = path.join(H.d, 'agent-key.keystore.json');
  fs.writeFileSync(ref, JSON.stringify({ v: 1, kind: 'leeway-agent-key-ref', backend: 'dpapi', service: 'leeway-mcp', account: 'agent-key-test', address: '0x' + 'ab'.repeat(20) }, null, 2));
  const d = cli({ ...H.env, LEEWAY_EXECUTION: 'on' }, 'doctor');
  const lines = d.stdout.split('\n');
  const i = lines.findIndex((l) => /\bwallet\s{2,}/.test(l));
  const row = `${lines[i] ?? ''} ${lines[i + 1] ?? ''}`;
  check('P3-5: doctor without LEEWAY_AGENT_KEY_STORE=os says the agent key is in the OS keystore and how to select it, not "run init-wallet"', /the agent key is in the OS keystore \(0x(ab){20}/i.test(row) && /set LEEWAY_AGENT_KEY_STORE=os/.test(row) && !/fix: run `leeway-mcp init-wallet`/.test(row), row);
  const iw = cli(H.env, 'init-wallet');
  check('P3-5: init-wallet refuses to make a second, plain wallet next to the keystore key, and says why', iw.status === 1 && /the agent key is in the OS keystore/.test(iw.stderr) && /Nothing was created/.test(iw.stderr) && /--force/.test(iw.stderr) && !fs.existsSync(path.join(H.d, 'agent-key.json')), iw.stderr);
  const f = cli(H.env, 'init-wallet', '--force');
  check('P3-5: init-wallet --force makes one anyway', f.status === 0 && /Created a new agent wallet/.test(f.stdout) && fs.existsSync(path.join(H.d, 'agent-key.json')), f.stderr);
  const d2 = cli(H.env, 'doctor');
  check('P3-5: doctor then names the two agent keys', /a second agent key is in the OS keystore/.test(d2.stdout), d2.stdout.split('\n').filter((l) => /wallet/.test(l)).join(' | '));
  const P = scratch('p35p');
  const plain = cli(P.env, 'init-wallet');
  check('P3-5: without a keystore reference init-wallet works as before', plain.status === 0 && /Created a new agent wallet/.test(plain.stdout), plain.stderr);
}

/* ---------------- P4-6: doctor on probation shows one owner row ---------------- */
console.log('-- P4-6: doctor on probation');
{
  const H = scratch('p46');
  await serve(H.env); // anchors without a key
  makeKey(H); // a key created after: adopted on probation at the next start
  const d = cli(H.env, 'doctor');
  const rows = d.stdout.split('\n').filter((l) => /^\s+[!✗] owner (state|trust)\b/.test(l));
  check('P4-6: (setup) doctor shows the owner trust row on probation', rows.some((l) => /! owner trust\s+unconfirmed \(probation\)/.test(l)), d.stdout.split('\n').filter((l) => /owner/.test(l)).join(' | '));
  check('P4-6: one owner row, not three: no "first owner key ... accepted without confirmation" owner state rows next to it', rows.length === 1 && !rows.some((l) => /first owner key.*accepted without confirmation/.test(l)), rows.join(' | '));
  check('P4-6: no "(ownertrust.js)" in doctor', !/\(ownertrust\.js\)/.test(d.stdout));
  await serve(H.env); // the adoption
  const d2 = cli(H.env, 'doctor');
  const rows2 = d2.stdout.split('\n').filter((l) => /^\s+[!✗] owner (state|trust)\b/.test(l));
  check('P4-6: after the adopting start, still the one owner trust row', rows2.length === 1 && /owner trust/.test(rows2[0] ?? ''), rows2.join(' | '));
}

/* ---------------- hands-on review 1.10.0, L1: owner-key init and doctor agree on probation ---------------- */
console.log('-- L1: the probation NOTE of owner-key init only when the next start puts the key on probation');
{
  const initKey = (H) => ttyRun(['owner-key', 'init'], H.env, [[/passphrase[^\n]*: ?$/m, PASS], [/Repeat it: ?$/m, PASS]]);
  const keyOf = (r) => /public key (\S+)/.exec(r.stdout)?.[1] ?? '';
  const trustRow = (H, pub) => cli({ ...H.env, LEEWAY_OWNER_PUBKEY: pub }, 'doctor').stdout.split('\n').find((l) => /^\s+[✓!✗] owner trust\b/.test(l)) ?? '';
  // a brand-new state folder (nothing ran on it): the first start anchors this key, confirmed
  const F = scratch('l1fresh');
  const fi = await initKey(F);
  check('L1: owner-key init on a brand-new state folder prints no probation NOTE', /Owner key created/.test(fi.stdout) && !/NOTE: probation/.test(fi.stdout) && !/Leeway already ran on this state folder/.test(fi.stdout), `${fi.stdout.slice(-400)} ${fi.stderr.slice(-200)}`);
  check('L1: the init wrote only the key into the state folder (no owner state, no ledger)', JSON.stringify(fs.readdirSync(F.d)) === JSON.stringify(['owner-key.json']), fs.readdirSync(F.d).join(', '));
  const fr = trustRow(F, keyOf(fi));
  check('L1: and doctor (key pinned) says the same: owner trust confirmed (first start)', /✓ owner trust\s+confirmed \(first start\)/.test(fr), fr);
  // a stop written before the first start (the panic button needs nothing): no server ran, so still a new folder
  const S2 = scratch('l1stop');
  const st = cli(S2.env, 'stop', '--reason', 'before setup');
  const si = await initKey(S2);
  const sr = trustRow(S2, keyOf(si));
  check('L1: a stop before the first start: no NOTE, and doctor says confirmed (first start)', st.status === 0 && /Owner key created/.test(si.stdout) && !/NOTE: probation/.test(si.stdout) && /✓ owner trust\s+confirmed \(first start\)/.test(sr), `${st.status} · ${si.stdout.slice(-300)} · ${sr}`);
  // Leeway really ran on the folder without a key: the NOTE, and doctor says probation (the security meaning is kept)
  const R = scratch('l1ran');
  await serve(R.env);
  const ri = await initKey(R);
  const rr = trustRow(R, keyOf(ri));
  check('L1: after a server start without a key: the probation NOTE, and doctor says unconfirmed (probation)', /NOTE: probation/.test(ri.stdout) && /! owner trust\s+unconfirmed \(probation\)/.test(rr), `${ri.stdout.slice(-300)} · ${rr}`);
  // an owner-state reset (nothing anchored now, but the ledger records the reset): the next start puts the key on probation
  const X = scratch('l1reset');
  await serve(X.env);
  const rs = await ttyRun(['owner-state', 'reset'], X.env, [[/Type "reset owner state" to go on: ?$/m, 'reset owner state']]);
  const xi = await initKey(X);
  const xr = trustRow(X, keyOf(xi));
  check('L1: after an owner-state reset: the probation NOTE, and doctor says unconfirmed (probation)', rs.status === 0 && /Reset: ledger entry/.test(rs.stdout) && /NOTE: probation/.test(xi.stdout) && /! owner trust\s+unconfirmed \(probation\)/.test(xr), `${rs.status} ${rs.stdout.slice(-200)} ${rs.stderr.slice(-200)} · ${xi.stdout.slice(-200)} · ${xr}`);
}

/* ---------------- P4-7: doc nits ---------------- */
console.log('-- P4-7: docs');
{
  const ks = fs.readFileSync(path.join(DOCS, 'KEYSTORE.md'), 'utf8');
  const row = ks.split('\n').find((l) => /^\| `leeway-mcp key remove`/.test(l)) ?? '';
  check('P4-7: KEYSTORE.md: key remove asks the owner passphrase with an owner key, a typed REMOVE without one', /with an owner key: the owner passphrase/.test(row) && /without one: you type `REMOVE`/.test(row), row);
  const idx = fs.readFileSync(path.join(SRC, 'index.js'), 'utf8');
  check('P4-7: the Oak preset line reads plainly ("an action that an earlier call prepared and Leeway allowed")', !/a call Leeway decided prepared/.test(idx) && /an action that an earlier call prepared and Leeway allowed/.test(idx));
  const e2e = fs.readFileSync(path.join(DOCS, 'E2E-USDG.md'), 'utf8');
  check('P4-7: E2E-USDG.md names no development branch', !/next\/1\.9\.0/.test(e2e));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
