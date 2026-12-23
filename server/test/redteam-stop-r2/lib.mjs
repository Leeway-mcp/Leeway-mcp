// Red team R2 (stop switch + watch, D:\leeway-review\redteam-stop-1222\RETEST-R2.md) as a regression suite: the shared
// harness of test/redteam-stop-r2/*.mjs (run by test/redteam-stop-r2.js). Each check states the defence; ✕ is a regression.
// Every child process gets its own scratch HOME / USERPROFILE / APPDATA / LOCALAPPDATA / TEMP / TMP and no LEEWAY_* or
// STUB_* / TG_MOCK* from the parent. Telegram only through test/fixtures/tg-mock.mjs (fake token), chain reads only
// through test/fixtures/chain-stub.mjs. Nothing here can reach a network.
import { spawnSync, spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'); // server/test
export const SERVER = path.join(HERE, '..');
export const SRC = (f) => JSON.stringify(pathToFileURL(path.join(SERVER, 'src', f)).href);
export const TG_MOCK = pathToFileURL(path.join(HERE, 'fixtures', 'tg-mock.mjs')).href;
export const CHAIN_STUB = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
export const FAKE_TTY = pathToFileURL(path.join(HERE, 'fixtures', 'fake-tty.mjs')).href;
export const ROOT = fs.mkdtempSync(path.join(process.env.RT_SCRATCH || os.tmpdir(), 'leeway-rt-stop-r2-'));
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('LEEWAY_') && !k.startsWith('STUB_') && !k.startsWith('TG_MOCK')));
export const TG = { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:rt2-fake-token', LEEWAY_TELEGRAM_CHAT_ID: '4242' };
export function envFor(name, extra = {}) {
  const dir = path.join(ROOT, name);
  const home = path.join(dir, 'home');
  for (const d of [home, path.join(dir, 'tmp')]) fs.mkdirSync(d, { recursive: true });
  return {
    ...base, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'), TG_MOCK_STATE: path.join(dir, 'tg.json'),
    LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_RADAR: 'off',
    ...extra,
  };
}
export const stateDir = (env) => path.join(env.HOME, '.leeway-mcp');
const node = (env, args, input = '') => spawnSync(process.execPath, args, { cwd: SERVER, env, encoding: 'utf8', input, timeout: 120_000 });
const wrap = (code) => `const out = {}; try { ${code} } catch (e) { out.error = String(e?.stack ?? e).slice(0, 600); } console.log('@@' + JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? String(v) : v))); process.exit(0);`;
const imports = ({ tg = false, chain = false } = {}) => [...(tg ? ['--import', TG_MOCK] : []), ...(chain ? ['--import', CHAIN_STUB] : [])];
const parse = (stdout, status, stderr) => {
  const line = (stdout || '').split('\n').find((l) => l.startsWith('@@'));
  if (!line) return { error: `no output; status ${status}; stderr ${(stderr || '').slice(0, 600)}` };
  return JSON.parse(line.slice(2));
};
/** Runs `code` (an async module body that fills `out`) in a fresh node process with `env`. */
export function js(env, code, opts = {}) {
  const r = node(env, [...imports(opts), '--input-type=module', '-e', wrap(code)]);
  return parse(r.stdout, r.status, r.stderr);
}
/** The same, in the background: returns { done: Promise<out>, child }. */
export function jsBg(env, code, opts = {}) {
  const child = spawn(process.execPath, [...imports(opts), '--input-type=module', '-e', wrap(code)], { cwd: SERVER, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let so = '', se = '';
  child.stdout.on('data', (d) => { so += d; });
  child.stderr.on('data', (d) => { se += d; });
  const done = new Promise((ok) => child.on('close', (status) => ok(parse(so, status, se))));
  const t = setTimeout(() => child.kill(), 120_000); t.unref();
  return { child, done };
}
export const cli = (env, ...args) => node(env, ['--import', TG_MOCK, 'src/index.js', ...args]);
export const cliIn = (env, input, ...args) => node(env, ['--import', TG_MOCK, '--import', FAKE_TTY, 'src/index.js', ...args], input);
export const ledgerOf = (env) => { try { return fs.readFileSync(path.join(stateDir(env), 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
export const tgState = (env) => { try { return JSON.parse(fs.readFileSync(env.TG_MOCK_STATE, 'utf8')); } catch { return { down: false, pinned: null, messages: {}, nextId: 100, calls: [] }; } };
export const tgWrite = (env, s) => fs.writeFileSync(env.TG_MOCK_STATE, JSON.stringify(s));
export const tgCalls = (env, method = 'sendMessage') => (tgState(env).calls ?? []).filter((c) => c.method === method);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const waitFor = async (f, ms = 15_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (f()) return true; await sleep(100); } return false; };

const results = [];
/** `ok` true: the defence held. A false one is a regression (the suite exits 1). */
export function held(id, name, ok, extra = '') {
  results.push({ id, ok });
  console.log(`${ok ? '✓' : '✕'} [${id}] ${name}${extra ? `  · ${String(extra).replace(/\s+/g, ' ').slice(0, 260)}` : ''}`);
}
export const note = (id, text) => console.log(`  note [${id}] ${String(text).replace(/\s+/g, ' ').slice(0, 300)}`);
export function finish(title) {
  const v = results.filter((r) => !r.ok).length;
  console.log(`\n${title}: ${v ? `${v} check(s) FAILED` : 'all checks passed'} (${results.length})`);
  try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* scratch */ }
  if (v) process.exitCode = 1;
}
