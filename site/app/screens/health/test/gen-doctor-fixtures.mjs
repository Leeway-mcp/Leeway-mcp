// Generates the doctor fixtures the parser tests read: real `leeway-mcp doctor` output from server/src/index.js, each
// run in its own scratch HOME with every LEEWAY_* variable unset except the scenario's own (fake values only: no bot
// token, no wallet key, RPCs pointed at a closed local port so nothing leaves the machine).
// Run from the repository root: node site/app/screens/health/test/gen-doctor-fixtures.mjs <scratch dir>
// It writes site/app/screens/health/test/fixtures/doctor-<scenario>.txt and prints a summary line per scenario.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../../..');
const cli = path.join(root, 'server', 'src', 'index.js');
const scratchRoot = path.resolve(process.argv[2] || '');
if (!process.argv[2]) { console.error('usage: gen-doctor-fixtures.mjs <scratch dir>'); process.exit(2); }
fs.mkdirSync(scratchRoot, { recursive: true });
const CLOSED = 'http://127.0.0.1:9'; // nothing listens there: an RPC probe fails locally
const PASS = 'fixture passphrase 0123';

function baseEnv(dir) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^LEEWAY_/i.test(k) && !/^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|HOMEDRIVE|HOMEPATH|XDG_.*|container|NODE_OPTIONS)$/i.test(k)) env[k] = v;
  const home = path.join(dir, 'home');
  for (const d of ['home', 'home/AppData/Roaming', 'home/AppData/Local', 'tmp', 'project']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp') });
  return env;
}
const run = (dir, env, args, input = '') => spawnSync(process.execPath, [cli, ...args], { cwd: path.join(dir, 'project'), env, input, encoding: 'utf8', timeout: 120_000 });
// an owner key made with owner.js initOwnerKey, in the scenario's own HOME (owner.js reads the home folder at import)
function makeKey(dir, env) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const o = await import(${JSON.stringify(pathToFileURL(path.join(root, 'server', 'src', 'owner.js')).href)}); const k = o.initOwnerKey(${JSON.stringify(PASS)}); console.log(k.publicKey);`], { cwd: path.join(dir, 'project'), env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`owner key: ${r.stderr}`);
  return r.stdout.trim().split('\n').pop();
}
// the first start anchors the owner state: a stdio server that gets an empty stdin and exits
const firstStart = (dir, env) => run(dir, env, [], '');

const SCENARIOS = {
  // nothing set: what `npx -y leeway-mcp doctor` says on a machine that only installed Leeway
  fresh: { env: { LEEWAY_RPC_BASE_SEPOLIA: CLOSED } },
  // what `setup` leaves for a readonly install: an owner key, its pin in the client env, one start
  'setup-readonly': { env: { LEEWAY_PROFILE: 'readonly', LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500' }, key: 'pin', start: true },
  // payments on testnet, an owner key that is not pinned, a Telegram chat id without its bot token, the stop switch on
  'payments-stopped': { env: { LEEWAY_PROFILE: 'payments', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '30', LEEWAY_HARD_CAP_USD: '100', LEEWAY_TELEGRAM_CHAT_ID: '123456789', LEEWAY_RPC_BASE_SEPOLIA: CLOSED }, key: 'file', start: true, stop: true },
  // a container signal ($container), readonly, the key pinned
  container: { env: { container: 'docker', LEEWAY_PROFILE: 'readonly', LEEWAY_EXECUTION: 'off' }, key: 'pin', start: true },
  // the readonly install with a ledger entry edited afterwards
  'ledger-broken': { env: { LEEWAY_PROFILE: 'readonly', LEEWAY_EXECUTION: 'off' }, key: 'pin', start: true, stop: true, breakLedger: true },
  // mainnet signing with the unkeyed opt-out: the worst case the parser must show
  'mainnet-unkeyed': { env: { LEEWAY_PROFILE: 'full', LEEWAY_EXECUTION_CHAINS: 'base', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_RPC_BASE: CLOSED, LEEWAY_STRICT_CONTRACT_CALLS: 'off' } },
};

const only = process.argv.slice(3);
for (const [name, sc] of Object.entries(SCENARIOS)) {
  if (only.length && !only.includes(name)) continue;
  const dir = path.join(scratchRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  const env = { ...baseEnv(dir), ...sc.env };
  if (sc.key) { const pk = makeKey(dir, env); if (sc.key === 'pin') env.LEEWAY_OWNER_PUBKEY = pk; }
  if (sc.start) firstStart(dir, env);
  if (sc.stop) { const s = run(dir, env, ['stop', '--for', '30m', '--reason', 'drill']); if (s.status !== 0) console.error(`${name}: stop exited ${s.status}: ${s.stderr}`); }
  if (sc.breakLedger) {
    const f = path.join(env.HOME, '.leeway-mcp', 'ledger.jsonl');
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    const i = lines.findIndex((l) => l.includes('"reason":"drill"'));
    lines[i >= 0 ? i : 0] = lines[i >= 0 ? i : 0].replace('drill', 'edited');
    fs.writeFileSync(f, lines.join('\n'));
  }
  const d = run(dir, env, ['doctor']);
  const text = `${d.stdout}${d.stderr ? `\n${d.stderr}` : ''}`.replace(/\r\n/g, '\n');
  fs.writeFileSync(path.join(here, 'fixtures', `doctor-${name}.txt`), text);
  console.log(`${name}: exit ${d.status} · ${(text.match(/^\d+ problems? · \d+ warnings?$/m) || ['no summary'])[0]}`);
}
