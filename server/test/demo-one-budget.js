// scripts/demo-one-budget.mjs (the filmed demo of the MCP spend firewall and the stop switch) runs end to end and shows
// what it says: one daily budget across two wallets, one stop for both, reads still pass, the owner resumes. Offline.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const before = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('leeway-demo-budget-')));
const r = spawnSync(process.execPath, ['scripts/demo-one-budget.mjs', '--fast', '--json'], { cwd: SERVER, env: { ...process.env }, encoding: 'utf8', timeout: 240_000 });
let out = null;
try { out = JSON.parse(r.stdout); } catch { /* checked below */ }
check('the demo exits 0 and prints its transcript as JSON', r.status === 0 && out?.demo === 'one-budget-two-wallets', `${r.status} ${r.stderr.slice(-300)}`);
const t = out?.transcript ?? [];
const agent = t.filter((x) => x.step === 'agent');
const o = (label) => agent.find((x) => x.label === label)?.outcome;
check('two wallets set up from their presets', t.filter((x) => x.step === 'setup').map((x) => x.preset).join(',') === 'coinbase-wallet-mcp,circle-agent-stack-mcp');
check('$4 on one wallet and $3 on the other are forwarded', o('$4 on Coinbase Wallet') === 'forwarded' && o('$3 on Circle') === 'forwarded');
check('the next $3 waits for the owner: the $8 daily budget counts both wallets', o('$3 more on Coinbase Wallet') === 'needs_approval' && /daily budget/.test(agent.find((x) => x.label === '$3 more on Coinbase Wallet')?.why ?? ''));
check('upstream report: one total of $7 across both wallets', t.find((x) => x.step === 'report')?.totalUsd === 7);
check('after `leeway-mcp stop`, both wallets are refused by the running gateway', t.some((x) => x.step === 'stop') && o('$1 on Coinbase Wallet') === 'blocked' && o('$1 on Circle') === 'blocked');
check('a read still passes while stopped, and `stop --status` says stopped', o('read the portfolio') === 'forwarded' && t.find((x) => x.step === 'status')?.stopped === true);
check('after `leeway-mcp resume`, a payment within the budget is forwarded', t.find((x) => x.step === 'resume')?.ok === true && o('$0.50 on Circle') === 'forwarded');
check('4 wallet calls forwarded in all: the two payments, the read and the payment after the resume', t.find((x) => x.step === 'end')?.forwarded === 4);
const after = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('leeway-demo-budget-') && !before.has(n));
check('the throwaway folder is removed at the end', after.length === 0, after.join(', '));
// --dir (the filmed two-pane setup, docs/WATCH.md): a folder that is not empty and not the demo's own is refused untouched
const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-demo-foreign-'));
fs.writeFileSync(path.join(foreign, 'keep.txt'), 'mine');
const rf = spawnSync(process.execPath, ['scripts/demo-one-budget.mjs', '--fast', '--dir', foreign], { cwd: SERVER, env: { ...process.env }, encoding: 'utf8', timeout: 60_000 });
check('--dir refuses a folder that is not empty and not a demo folder, and leaves it as it was', rf.status === 2 && /not a demo folder/.test(rf.stderr) && fs.readdirSync(foreign).join() === 'keep.txt', `${rf.status} ${rf.stderr.trim()}`);
fs.rmSync(foreign, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} demo check(s) failed`); process.exit(1); }
console.log('\nall demo checks passed');
