// The setup wizard's truth rule: every list, question, answer and snippet of screens/setup/model.js against the real
// leeway-mcp code in server/src (main). The real `setup` (setup.js runSetup over init.js runWizard) is run with the
// model's answers for each combination of choices, its prompts checked against the model's, and what it writes into each
// client config compared byte for byte with the model's snippet. Offline; no file outside a scratch folder is touched.
// Run: node site/app/screens/setup/test/model.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// isolate before any server module loads (they read HOME and LEEWAY_* at import)
const scratch = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_SCRATCH || os.tmpdir(), 'lw-setup-model-'));
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
for (const k of ['HOME', 'USERPROFILE']) process.env[k] = path.join(scratch, 'home');
process.env.APPDATA = path.join(scratch, 'home', 'AppData', 'Roaming');
process.env.LOCALAPPDATA = path.join(scratch, 'home', 'AppData', 'Local');
fs.mkdirSync(process.env.APPDATA, { recursive: true });

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../../..');
const src = (f) => pathToFileURL(path.join(root, 'server', 'src', f)).href;
const S = await import(src('setup.js'));
const I = await import(src('init.js'));
const { PROFILES } = await import(src('profiles.js'));
const { CHAINS, CHAIN_NAMES } = await import(src('data.js'));
const { policy } = await import(src('policy.js'));
const { isOwnerPubkey } = await import(src('scan-core.js'));
const { DEFAULT_CONFIG_FILE } = await import(src('configfile.js'));
const { normSessionMerchant } = await import(src('hosts.js'));
const M = await import(pathToFileURL(path.join(here, '..', 'model.js')).href);

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else { failed++; console.log(`✕ ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const norm = (p) => String(p).replace(/\\/g, '/');

// ---------- lists ----------
check('clients: exactly setup.js SETUP_CLIENTS, in order', same(M.CLIENTS.map((c) => c.name), S.SETUP_CLIENTS), M.CLIENTS.map((c) => c.name).join(', '));
for (const [platform] of M.PLATFORMS) {
  const H = platform === 'win32' ? 'C:\\Users\\you' : '/home/you', P = platform === 'win32' ? 'C:\\proj' : '/proj';
  const t = S.setupTargets({ platform, home: H, env: {}, project: P });
  const sub = (s) => norm(s).replace('%APPDATA%', `${norm(H)}/AppData/Roaming`).replace('%USERPROFILE%', norm(H)).replace(/^~/, norm(H)).replace('<project>', norm(P));
  for (const c of M.CLIENTS) {
    const user = t.find((x) => x.client === c.name && x.scope === 'user');
    const proj = t.find((x) => x.client === c.name && x.scope === 'project');
    check(`paths ${platform} ${c.name}: user file`, (c.user ? sub(c.user[platform]) : null) === (user ? norm(user.path) : null), `${user?.path} vs ${c.user?.[platform]}`);
    check(`paths ${platform} ${c.name}: project file`, (c.project ? sub(`<project>/${c.project}`) : null) === (proj ? norm(proj.path) : null), `${proj?.path} vs ${c.project}`);
    for (const x of t.filter((y) => y.client === c.name)) check(`kind ${c.name}`, x.kind === c.kind, x.kind);
  }
  check(`paths ${platform}: setup writes no other client`, t.every((x) => M.CLIENTS.some((c) => c.name === x.client)));
}
check('profiles: the ids of profiles.js PROFILES, in order', same(M.PROFILES.map((p) => p.id), Object.keys(PROFILES)));
for (const p of M.PROFILES) check(`profiles: ${p.id} has ${PROFILES[p.id]?.length} tools`, p.tools === PROFILES[p.id]?.length, String(p.tools));
check('mainnets: data.js chains that are not testnets, in order', same(M.MAINNETS, CHAIN_NAMES.filter((c) => !CHAINS[c].testnet)), M.MAINNETS.join(','));
check('testnet: base-sepolia is a data.js testnet', CHAINS[M.TESTNET]?.testnet === true);
check('defaults: policy.js daily / per-tx / hard cap', policy.dailyLimitUsd === M.DEFAULT_LIMITS.daily && policy.perTxLimitUsd === M.DEFAULT_LIMITS.perTx && policy.hardCapUsd === M.DEFAULT_LIMITS.hard, `${policy.dailyLimitUsd}/${policy.perTxLimitUsd}/${policy.hardCapUsd}`);
check('session defaults: init.js SESSION_DEFAULTS', same(M.SESSION_DEFAULTS, I.SESSION_DEFAULTS));
check('session shell limits: policy.js session max hours and min(grant max, hard cap)', policy.sessionMaxHours === 24 && Math.min(policy.grantMaxUsd, policy.hardCapUsd) === 50, `${policy.sessionMaxHours} · ${policy.grantMaxUsd}`);
check('token placeholder: init.js TOKEN_PLACEHOLDER', M.TOKEN_PLACEHOLDER === I.TOKEN_PLACEHOLDER);
check('never written: the bot token is in setup.js NEVER_WRITTEN', S.NEVER_WRITTEN.includes('LEEWAY_TELEGRAM_BOT_TOKEN'));
check('commands: npx -y leeway-mcp setup is what setup.js tells people to run', S.NO_TTY_TEXT.join(' ').includes(M.SETUP_CMD));
check('owner key why: setup.js says whoever creates the owner key first is the owner', /whoever creates the owner key first is the owner/i.test(fs.readFileSync(path.join(root, 'server', 'src', 'setup.js'), 'utf8')) && /^Whoever creates the owner key first is the owner/.test(M.OWNER_KEY_WHY));

// the agent templates (built as 1.10, first on npm in 1.14.0): the limits of server/src/agent-templates in this tree
{
  let n = 0;
  for (const t of M.TEMPLATES_110) {
    const file = path.join(root, 'server', 'src', 'agent-templates', `${t.id}.json`);
    check(`agent template ${t.id}: server/src/agent-templates has it`, fs.existsSync(file));
    if (!fs.existsSync(file)) continue;
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    n++;
    const s = doc.settings;
    check(`agent template ${t.id}: daily / per-tx / hard cap`, Number(s.LEEWAY_DAILY_LIMIT_USD?.value) === t.daily && Number(s.LEEWAY_PER_TX_LIMIT_USD?.value) === t.perTx && Number(s.LEEWAY_HARD_CAP_USD?.value) === t.hard, JSON.stringify([s.LEEWAY_DAILY_LIMIT_USD?.value, s.LEEWAY_PER_TX_LIMIT_USD?.value, s.LEEWAY_HARD_CAP_USD?.value]));
    const comp = (doc.companions ?? []).find((x) => x.kind === 'policy-template')?.name ?? null;
    check(`agent template ${t.id}: companion policy template`, comp === t.companion, String(comp));
    if (t.companion) check(`agent template ${t.id}: its companion is a policy template in this tree`, fs.existsSync(path.join(root, 'examples', 'policies', 'templates', t.companion, 'leeway.policy.json')));
  }
  check(`the agent templates were compared with server/src (${n} of ${M.TEMPLATES_110.length})`, n === M.TEMPLATES_110.length);
}

// owner keys and hosts
const keyB64 = () => crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
for (let i = 0; i < 20; i++) { const k = keyB64(); check('pubkey: an Ed25519 SPKI key passes PUBKEY_RE and isOwnerPubkey', M.PUBKEY_RE.test(k) && isOwnerPubkey(k), k); }
const rsa = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
check('pubkey: a P-256 key is refused', !M.PUBKEY_RE.test(rsa) && !isOwnerPubkey(rsa));
for (const h of ['api.example.com', 'data.example.org', 'x402.weather-api.example.io', 'a.b.c.example.dev']) {
  const r = M.parseHosts(h);
  check(`hosts: ${h} is taken as it is`, r.hosts[0] === h && !r.bad.length);
  check(`hosts: ${h} normalises to itself (hosts.js) and is public (init.js localHostKind)`, normSessionMerchant(h) === h && I.localHostKind(h) === null);
}
for (const h of ['localhost', 'printer.local', '10.0.0.1', '*.example.com', 'example.com:8443', 'https://api.example.com', 'api.example.com/x', 'intranet', 'büro.example']) check(`hosts: ${h} is left to the terminal`, M.parseHosts(h).bad.length === 1, JSON.stringify(M.parseHosts(h)));

// ---------- the real setup, answered with the model's answers ----------
const iso = (c) => () => (c.isolated ? { container: 'docker (/.dockerenv)', separateUser: null, uid: 1000 } : { container: null, separateUser: null, uid: 1000 });
async function realSetup(c, key) {
  const items = M.answers(c);
  const plain = items.filter((x) => !x.secret), secret = items.filter((x) => x.secret);
  const log = [];
  let wizardDone = false;
  const home = path.join(scratch, 'h'), project = path.join(scratch, 'p');
  const targets = S.setupTargets({ platform: 'linux', home, env: {}, project });
  const client = M.clientById(c.client);
  const mine = targets.find((t) => t.client === client.name && t.scope === (client.user ? 'user' : 'project'));
  const written = {};
  const ask = async (q) => {
    if (!wizardDone) {
      const want = plain.shift();
      if (!want || !q.startsWith(want.q)) { log.push(`unexpected question: ${q.trim()} (model: ${want?.q ?? 'none'})`); return ''; }
      return want.a;
    }
    // setup's own questions, after the wizard: yes for the chosen client's file, no for every other
    if (/Start this session now\?/.test(q)) { const want = plain.shift(); if (!want || !q.startsWith(want.q)) log.push(`unexpected: ${q}`); return want?.a ?? 'n'; }
    return mine && q.includes(mine.path) ? 'y' : 'n';
  };
  const wizard = async () => {
    const w = await I.runWizard({
      ask, out: () => {}, file: DEFAULT_CONFIG_FILE, readFile: () => null, writeFile: () => {},
      askSecret: async (q) => { const want = secret.shift(); if (!want || !q.startsWith(want.q)) log.push(`unexpected secret question: ${q}`); return '123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'; },
      sendTelegram: async () => {}, isolation: iso(c), interactive: true, ownerProofRequired: () => true,
      startSession: async () => ({ id: 'S1', left: '', expiresAt: new Date().toISOString() }),
      limits: { sessionMaxHours: policy.sessionMaxHours, maxUsd: Math.min(policy.grantMaxUsd, policy.hardCapUsd), grantMaxUsdSetting: null },
      ownerKey: {
        configured: () => c.hasKey, publicKey: () => key, source: () => 'the owner key file', pinDefault: () => true,
        init: async () => { const want = secret.shift(); if (!want || want.q !== 'New owner passphrase (10+ chars):') log.push('owner key created without the passphrase item'); return { publicKey: key, file: path.join(home, '.leeway-mcp', 'owner-key.json') }; },
      },
      ownerKeyAlways: true, fromSetup: true,
    });
    wizardDone = true;
    return w;
  };
  const r = await S.runSetup({
    ask, out: () => {}, targets, wizard, ownerState: () => null, isolation: iso(c),
    // the chosen client's project file exists (empty), so setup offers to add Leeway; user files do not exist yet
    readFile: (f) => (client.user ? null : f === mine.path ? '{"mcpServers": {}}\n' : null),
    writeFile: (f, t) => { written[f] = t; return null; }, canCreate: () => true,
  });
  if (plain.length) log.push(`questions the model expects that setup did not ask: ${plain.map((x) => x.q).join(' | ')}`);
  if (secret.length) log.push(`secret questions not asked: ${secret.map((x) => x.q).join(' | ')}`);
  return { r, log, written, mine };
}

const presets = [...M.LIMIT_PRESETS, { id: 'custom-high', daily: 80, perTx: 30, hard: 650 }, { id: 'custom-cents', daily: 4.5, perTx: 0.25, hard: 1.5 }];
const combos = [];
for (const profile of ['readonly', 'payments', 'full']) for (const p of presets) for (const tg of [false, true]) for (const net of ['testnet', 'mainnet-own-user', 'mainnet-isolated']) for (const session of [false, true]) for (const hasKey of [false, true]) {
  if (profile === 'readonly' && (tg || net !== 'testnet' || session)) continue;
  combos.push({ profile, p, tg, net, session, hasKey });
}
let runs = 0, idx = 0;
for (const x of combos) {
  const c = { ...M.defaults(), client: M.CLIENTS[idx++ % M.CLIENTS.length].id, profile: x.profile, daily: x.p.daily, perTx: x.p.perTx, hard: x.p.hard, preset: x.p.id,
    telegram: x.tg, chatId: x.tg ? '-1001234567' : '', network: x.net === 'testnet' ? 'testnet' : 'mainnet', chains: idx % 2 ? ['base'] : ['arbitrum', 'base'], isolated: x.net === 'mainnet-isolated',
    session: x.session, merchants: 'api.example.com, data.example.org', hasKey: x.hasKey };
  if (Object.keys(M.problems(c)).length) continue; // e.g. a session with a $0 daily budget: the screen refuses those choices
  const key = keyB64();
  const name = `${c.client}/${c.profile}/${x.p.id}/tg:${x.tg}/${x.net}/session:${x.session}/key:${x.hasKey}`;
  const { r, log, written, mine } = await realSetup(c, key);
  runs++;
  check(`${name}: setup asked exactly the model's questions, in order`, !log.length, log.join(' ; '));
  const w = r.wizard;
  const withPin = { ...c, pubkey: key };
  check(`${name}: clientEnv (with the pasted pin) is runWizard's, key for key and in order`, same(M.clientEnv(withPin), w.clientEnv), `${JSON.stringify(M.clientEnv(withPin))} vs ${JSON.stringify(w.clientEnv)}`);
  const { LEEWAY_OWNER_PUBKEY: _, ...noPin } = w.clientEnv;
  check(`${name}: clientEnv without a pasted pin is runWizard's minus the pin`, same(M.clientEnv(c), noPin));
  check(`${name}: config.env values are runWizard's`, same(M.configEnvFile(c), w.values), `${JSON.stringify(M.configEnvFile(c))} vs ${JSON.stringify(w.values)}`);
  check(`${name}: setup wrote the chosen client's file`, Boolean(mine && written[mine.path]), Object.keys(written).join(', '));
  if (mine && written[mine.path]) check(`${name}: the snippet is byte for byte what setup wrote to ${path.basename(mine.path)}`, M.configFile(mine.kind, M.clientEnv(withPin)) === written[mine.path], `\n${M.configFile(mine.kind, M.clientEnv(withPin))}\nvs\n${written[mine.path]}`);
  check(`${name}: setup wrote no other file`, Object.keys(written).length === 1, Object.keys(written).join(', '));
  check(`${name}: claude mcp add is init.js clientSnippets' line`, M.claudeAdd(M.clientEnv(withPin)) === w.snippets['Claude Code'].text, `${M.claudeAdd(M.clientEnv(withPin))} vs ${w.snippets['Claude Code'].text}`);
  for (const cl of M.CLIENTS) {
    const plan = S.planConfigEdit(null, { kind: cl.kind, env: w.clientEnv, create: true });
    check(`${name}: ${cl.name} snippet is planConfigEdit's new file`, plan.ok && plan.after === M.configFile(cl, M.clientEnv(withPin)));
    check(`${name}: ${cl.name} not-written keys are planConfigEdit's`, same(M.notWritten(M.clientEnv(withPin)), plan.skipped), JSON.stringify(plan.skipped));
  }
  const t = M.sessionTerms(c);
  check(`${name}: session terms are askSession's`, same(t, w.session?.terms ?? null), `${JSON.stringify(t)} vs ${JSON.stringify(w.session?.terms)}`);
  if (t) check(`${name}: session command is init.js sessionCommand's`, M.sessionCommand(t) === I.sessionCommand(w.session.terms) && M.sessionCommand(t) === w.session.command);
  check(`${name}: the key is pinned in the file setup wrote`, r.pinned === true);
}
check('runs: the real setup ran for every combination', runs > 150, String(runs));

// the screen's own checks match the wizard's refusals
const bad = (o) => M.problems({ ...M.defaults(), ...o });
check('problems: per-tx above daily is refused (the wizard retries it)', Boolean(bad({ daily: 10, perTx: 20 }).perTx));
check('problems: hard cap below per-tx is refused', Boolean(bad({ daily: 50, perTx: 20, hard: 10 }).hard));
check('problems: "$50" style input is refused (the screen takes plain numbers)', Boolean(bad({ daily: 'fifty' }).daily));
check('problems: a chat id that is not a number is refused', Boolean(bad({ profile: 'payments', telegram: true, chatId: '@me' }).chatId));
check('problems: a pasted key that is not Ed25519 SPKI is refused', Boolean(bad({ pubkey: rsa }).pubkey));
check('problems: defaults are clean', !Object.keys(M.problems(M.defaults())).length);

// ---------- the screen's flow (flow.js) ----------
const F = await import(pathToFileURL(path.join(here, '..', 'flow.js')).href);
{
  const owned = F.STEP_FIELDS.flat();
  const keys = [...fs.readFileSync(path.join(here, '..', 'model.js'), 'utf8').matchAll(/\bp\.([a-zA-Z]+) = /g)].map((m) => m[1]);
  check('flow: every field problems() can name belongs to a step, so Next can show it', keys.length > 10 && keys.every((k) => owned.includes(k)), keys.filter((k) => !owned.includes(k)).join(', '));
  check('flow: six steps, client to verify, then the phone (review 18ba F10)', F.STEPS.map((x) => x.id).join(',') === 'client,profile,limits,install,verify,phone' && F.STEP_FIELDS.length === F.STEPS.length);
  const r = F.restore({ client: 'evil', profile: 'root', platform: 'beos', network: 'moon', chains: ['base', '<img src=x>', 'base', 'ethereum'], daily: '7', telegram: 'yes', session: true, extra: 1, merchants: 'x'.repeat(5000) });
  check('flow: restore keeps known values only, as their own types', r.client === 'claude-desktop' && r.profile === 'readonly' && r.platform === M.defaults().platform && r.network === 'testnet' && same(r.chains, ['base', 'ethereum']) && r.daily === '7' && r.telegram === false && r.session === true && !('extra' in r) && r.merchants.length === 2000);
  check('flow: restore of nothing is the defaults', same(F.restore(null), M.defaults()) && same(F.restore('x'), M.defaults()));
  check('flow: limits in words', same(F.limitsSay({ daily: 50, perTx: 25, hard: 500 }), ['Up to $50 a day passes without you.', 'A single spend above $25 waits for your approval.', 'Above $500, Leeway refuses it, even with your approval.']));
  check('flow: a preset is recognised from its three numbers, typed or not', F.presetOf({ daily: '3', perTx: '0.5', hard: '2' }) === 'research-agent' && F.presetOf(M.defaults()) === 'defaults' && F.presetOf({ daily: 1, perTx: 1, hard: 1 }) === 'custom');
}

fs.rmSync(scratch, { recursive: true, force: true });
console.log(`\n${passed} passed · ${failed} failed (${runs} real setup runs)`);
process.exit(failed ? 1 : 0);
