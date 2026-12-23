// `leeway-mcp watch` (feat/next-stop) on a 1.9.0 owner state on probation: the daily limit it shows (and the "left today"
// it counts down from) is the one the server enforces, the probation bound, not the limit set in the environment. Watch
// stays read-only: the owner state is read, never written.
//
// Offline; a scratch HOME with the default state paths.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-watchprob-'));
const SRC = path.resolve('src');
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE'));
const h = path.join(ROOT, 'home');
fs.mkdirSync(h, { recursive: true });
const env = { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '40', LEEWAY_DAILY_LIMIT_USD: '400', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', TG_MOCK_STATE: path.join(h, 'tg-mock.json') };
const f = path.join(ROOT, 'used.mjs');
fs.writeFileSync(f, `const P = await import(${JSON.stringify(pathToFileURL(SRC).href + '/policy.js')}); P.recordEvent('policy_denied', { tool: 'pay', reasons: ['test'], usd: 1 }); console.log('{}');`);
spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 60000 });

// the first start anchors on a used ledger: on probation, the limits bounded by Leeway's defaults
const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js'], env, stderr: 'pipe' });
const client = new Client({ name: 'watch-probation', version: '1' });
let budget = null;
try { await client.connect(transport); budget = JSON.parse((await client.callTool({ name: 'my_budget', arguments: {} })).content[0].text); } catch (e) { console.log(e.message); } finally { await client.close().catch(() => {}); }
check('setup: the server is on probation and enforces a daily limit below the one set (400)', budget?.owner?.probation === true && Number(budget?.dailyLimitUsd) < 400, JSON.stringify({ daily: budget?.dailyLimitUsd, owner: budget?.owner?.label }));

const ownerFile = path.join(h, '.leeway-mcp', 'ledger.owner.jsonl');
const before = fs.readFileSync(ownerFile, 'utf8');
const w = spawnSync(process.execPath, ['src/index.js', 'watch', '--json', '--no-follow', '--since', 'all'], { env, encoding: 'utf8', timeout: 60000 });
let start = null;
for (const l of w.stdout.split('\n')) { try { const j = JSON.parse(l); if (j.type === 'start') start = j; } catch { /* not JSON */ } }
check('watch shows the daily limit the server enforces (the probation bound), not the one set', start && Number(start.limits?.dailyUsd) === Number(budget?.dailyLimitUsd), JSON.stringify({ watch: start?.limits ?? null, server: budget?.dailyLimitUsd, exit: w.status, err: w.stderr.slice(-300) }));
check('watch wrote nothing to the owner state', fs.readFileSync(ownerFile, 'utf8') === before);

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
