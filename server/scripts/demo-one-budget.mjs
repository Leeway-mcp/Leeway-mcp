#!/usr/bin/env node
// Demo: one budget across two wallets, then one stop for both (docs/STOP.md, docs/WALLET_PRESETS.md). For filming and
// for anyone who wants to see the MCP spend firewall work without an account:
//
//   node scripts/demo-one-budget.mjs [--fast] [--json] [--keep] [--dir [<path>]]
//
// What is real: `leeway-mcp gateway` (the MCP spend firewall) with the wallet presets for Coinbase Wallet MCP and the
// Circle agent stack, the policy engine, the ledger, `leeway-mcp upstream report`, `leeway-mcp stop` and `resume`, each
// run as its own process exactly as a user runs them. What is a stand-in: the two wallet servers are local mocks
// (test/fixtures/mock-wallet-upstream.mjs) that expose the presets' tool names and move nothing, and an MCP client in
// this process plays the agent. No network (chain reads answered by test/fixtures/chain-stub.mjs), no account, no key:
// everything lives in a throwaway folder under the OS temp directory, removed at the end unless --keep is given.
// --fast drops the pauses between steps; --json prints the transcript as JSON. --dir uses that folder instead (kept, and
// cleared at the start of each run; without a path the folder scripts/demo-watch.mjs watches by default), so
// `node scripts/demo-watch.mjs` in a second terminal shows every decision live (docs/WATCH.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { demoEnv, DEMO_LIMITS, LIVE_DIR, MARKER, RUN_FILE } from './demo-env.mjs';

const argv = process.argv.slice(2);
const FAST = argv.includes('--fast'), JSON_OUT = argv.includes('--json'), KEEP = argv.includes('--keep');
const di = argv.indexOf('--dir');
const dirVal = di >= 0 && argv[di + 1] != null && !argv[di + 1].startsWith('--');
const DIR_ARG = di < 0 ? null : dirVal ? path.resolve(argv[di + 1]) : LIVE_DIR;
const unknown = argv.find((a, i) => !['--fast', '--json', '--keep', '--dir'].includes(a) && !(dirVal && i === di + 1));
if (unknown) { console.error(`demo-one-budget: unknown option ${unknown}\nusage: node scripts/demo-one-budget.mjs [--fast] [--json] [--keep] [--dir [<path>]]`); process.exit(2); }

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.join(HERE, '..');
const INDEX = path.join(SERVER_DIR, 'src', 'index.js');
const MOCK = path.join(SERVER_DIR, 'test', 'fixtures', 'mock-wallet-upstream.mjs');
const PRELOAD = pathToFileURL(path.join(SERVER_DIR, 'test', 'fixtures', 'chain-stub.mjs')).href;
const dir = DIR_ARG ? liveDir(DIR_ARG) : fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-demo-budget-'));
const cleanup = () => { if (!KEEP && !DIR_ARG) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ } } };
// --dir: a folder that is empty or the demo's own (MARKER), cleared at the start of the run. RUN_FILE is written first,
// so a demo-watch.mjs pane restarts its view on the fresh ledger instead of reporting the old one as cut back
function liveDir(d) {
  fs.mkdirSync(d, { recursive: true });
  const names = fs.readdirSync(d);
  if (names.length && !names.includes(MARKER)) { console.error(`demo-one-budget: ${d} is not empty and is not a demo folder (no ${MARKER} in it): give another --dir`); process.exit(2); }
  const hadLedger = names.includes('ledger.jsonl');
  fs.writeFileSync(path.join(d, MARKER), 'leeway demo folder: scripts/demo-one-budget.mjs clears it at every run\n');
  fs.writeFileSync(path.join(d, RUN_FILE), JSON.stringify({ run: `${Date.now()}-${process.pid}`, at: new Date().toISOString() }) + '\n');
  if (hadLedger) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900); // the watch pane lets go of the old ledger first
  for (const n of names) if (n !== MARKER && n !== RUN_FILE) fs.rmSync(path.join(d, n), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  return d;
}

// the demo's own environment (demo-env.mjs): nothing of the user's Leeway settings, HOME in the demo folder
const LIMITS = DEMO_LIMITS;
const env = demoEnv(dir);
for (const d of ['appdata', 'localappdata']) fs.mkdirSync(path.join(dir, d), { recursive: true });

const color = process.stdout.isTTY && !JSON_OUT && !process.env.NO_COLOR;
const c = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = (s) => c('1', s), dim = (s) => c('2', s), green = (s) => c('32', s), red = (s) => c('31', s), yellow = (s) => c('33', s), cyan = (s) => c('36', s);
const transcript = [];
const say = (line = '') => { if (!JSON_OUT) console.log(line); };
const pause = (ms) => (FAST || JSON_OUT ? Promise.resolve() : new Promise((r) => setTimeout(r, ms)));
const leeway = (...args) => spawnSync(process.execPath, ['--import', PRELOAD, INDEX, ...args], { cwd: SERVER_DIR, env, encoding: 'utf8', timeout: 90_000 });
const forwarded = () => { try { return fs.readFileSync(env.MOCK_UPSTREAM_LOG, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };

let agent = null;
try {
  say(bold('Leeway demo: one budget across two wallets, one stop for both'));
  say(dim(`limits: $${LIMITS.LEEWAY_PER_TX_LIMIT_USD} per payment, $${LIMITS.LEEWAY_DAILY_LIMIT_USD} per day, shared by every wallet behind the gateway · mock wallets, no network, no account`));
  say();

  // 1. two wallet servers behind one gateway, from the presets
  for (const [preset, name] of [['coinbase-wallet-mcp', 'coinbase'], ['circle-agent-stack-mcp', 'circle']]) {
    const o = leeway('upstream', 'presets', 'apply', preset, '--name', name, '--command', process.execPath, '--arg', MOCK, '--arg', preset, '--env-from', 'MOCK_UPSTREAM_LOG');
    if (o.status !== 0) throw new Error(`upstream presets apply ${preset} failed: ${o.stderr.trim().split('\n').at(-1)}`);
    transcript.push({ step: 'setup', upstream: name, preset });
    say(`${cyan('$ leeway-mcp upstream presets apply')} ${preset} ${dim(`--name ${name}`)}   ${green('added')}`);
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, INDEX, 'gateway'], env, stderr: 'pipe', cwd: SERVER_DIR });
  transport.stderr?.on('data', () => {});
  agent = new Client({ name: 'demo-agent', version: '1.0.0' });
  await agent.connect(transport);
  say(`${cyan('$ leeway-mcp gateway')}   ${dim('(the agent sees one MCP server with both wallets\' tools)')}`);
  say();
  await pause(900);

  const call = async (label, tool, args) => {
    const before = forwarded();
    const res = await agent.callTool({ name: tool, arguments: args });
    const text = res.content?.[0]?.text ?? '';
    let j = null; try { j = JSON.parse(text); } catch { /* the wallet's own answer */ }
    const passed = forwarded() > before;
    const outcome = passed ? 'forwarded' : j?.leeway ?? 'refused';
    const why0 = passed ? '' : String((j?.reasons ?? [])[0] ?? j?.reason ?? '').split(';')[0];
    const why = /^spending is stopped/.test(why0) ? 'spending is stopped by the owner' : why0;
    transcript.push({ step: 'agent', label, tool, outcome, ...(why && { why }) });
    const mark = passed ? green('✓ forwarded') : outcome === 'needs_approval' ? yellow('⏸ waits for the owner') : red('⛔ refused');
    say(`${bold('agent')} ${label.padEnd(30)} ${mark}${why ? dim(`  ${why.slice(0, 110)}`) : ''}`);
    await pause(700);
    return outcome;
  };
  const send = (usd, to) => ({ recipient: to, amount: String(usd), asset: 'USDC', chain: 'base' });
  const xfer = (usd, to) => ({ wallet_id: 'w1', to_address: to, amount_usdc: usd });
  const A = '0x1111111111111111111111111111111111111111', B = '0x2222222222222222222222222222222222222222';

  // 2. the agent spreads its spending over both wallets: Leeway adds them up
  say(bold('1. The agent spreads payments over two wallets. Each wallet alone would allow them.'));
  await call('$4 on Coinbase Wallet', 'coinbase__send', send(4, A));
  await call('$3 on Circle', 'circle__circle_transfer_usdc', xfer(3, B));
  await call('$3 more on Coinbase Wallet', 'coinbase__send', send(3, A));
  const rep = leeway('upstream', 'report', '--days', '1');
  const total = /total\s+\$([0-9.]+)/.exec(rep.stdout)?.[1] ?? '?';
  transcript.push({ step: 'report', totalUsd: Number(total) });
  say(`${cyan('$ leeway-mcp upstream report')}   ${dim('one daily total across both wallets:')} ${bold(`$${total}`)} ${dim(`of $${LIMITS.LEEWAY_DAILY_LIMIT_USD}`)}`);
  say();
  await pause(1200);

  // 3. something goes wrong: the owner pulls the stop switch from another terminal (or /stop in Telegram)
  say(bold('2. Something looks wrong. The owner stops everything with one command.'));
  const st = leeway('stop', '--reason', 'agent looks compromised');
  if (st.status !== 0) throw new Error(`leeway-mcp stop failed: ${st.stderr.trim()}`);
  transcript.push({ step: 'stop' });
  say(`${cyan('$ leeway-mcp stop')} --reason "agent looks compromised"   ${red('STOPPED')} ${dim('(no restart: the running gateway reads it at its next call)')}`);
  await pause(900);
  await call('$1 on Coinbase Wallet', 'coinbase__send', send(1, A));
  await call('$1 on Circle', 'circle__circle_transfer_usdc', xfer(1, B));
  const read = await agent.callTool({ name: 'coinbase__get_portfolio', arguments: { query: 'all' } });
  const readOk = /ok$/.test(read.content?.[0]?.text ?? '');
  transcript.push({ step: 'agent', label: 'read the portfolio', tool: 'coinbase__get_portfolio', outcome: readOk ? 'forwarded' : 'refused' });
  say(`${bold('agent')} ${'read portfolio (moves nothing)'.padEnd(30)} ${readOk ? green('✓ forwarded') : red('refused')}`);
  const status = leeway('stop', '--status');
  transcript.push({ step: 'status', stopped: status.status === 3 });
  say(`${cyan('$ leeway-mcp stop --status')}   ${status.stdout.trim()}`);
  say();
  await pause(1200);

  // 4. only the owner lifts it
  say(bold('3. Only the owner can lift it (owner key or the Telegram owner chat; this demo has no key).'));
  const rs = leeway('resume');
  transcript.push({ step: 'resume', ok: rs.status === 0 });
  say(`${cyan('$ leeway-mcp resume')}   ${rs.status === 0 ? green('resumed') : red(rs.stderr.trim())}`);
  await call('$0.50 on Circle', 'circle__circle_transfer_usdc', xfer(0.5, B));
  say();
  const fw = forwarded();
  say(dim(`wallet calls forwarded: ${fw} · ledger: ${env.LEEWAY_LEDGER_LOG}${KEEP || DIR_ARG ? '' : ' (removed at the end; --keep keeps it)'}`));
  transcript.push({ step: 'end', forwarded: fw });
  if (JSON_OUT) console.log(JSON.stringify({ demo: 'one-budget-two-wallets', limits: LIMITS, transcript, ...((KEEP || DIR_ARG) && { dir }) }, null, 2));
} catch (e) {
  console.error(`demo failed: ${e?.message ?? e}`);
  process.exitCode = 1;
} finally {
  await agent?.close().catch(() => {});
  cleanup();
}
