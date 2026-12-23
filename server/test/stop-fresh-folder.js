// The stop switch with 1.9.0's owner-first rule (integration of feat/next-stop with next/1.9.0-owner-first). Anyone may
// stop, before any server ever started on the state folder too (`leeway-mcp stop`, Telegram /stop). Such a stop must not
// make the ledger "used": 1.9.0 anchors an owner state on a used ledger as one started over (on probation, bounded by
// the defaults), so a stop written before the first start would put a new install on probation for good. A ledger whose
// only entries are stop switch entries (and setup records) is a fresh state folder's; any other entry still is not.
//
// Offline; every install has its own scratch HOME with the default state paths (as test/owner-probation-4.js).
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-stopfresh-'));
const SRC = path.resolve('src');
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const PASS = 'correct horse battery staple';
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE'));
function scratch(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', TG_MOCK_STATE: path.join(h, 'tg-mock.json') } };
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env, encoding: 'utf8', timeout: 90000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
const cli = (env, ...args) => spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', ...args], { env, encoding: 'utf8', timeout: 90000, input: '' });
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'stop-fresh-folder', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, budget: JSON.parse(r.content[0].text) };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
}
const makeKey = (H) => script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);
const ledgerLines = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ownerLines = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const USED = /anchored now, on a ledger that already has entries/;
const NOTE = /NOTE: the owner state was anchored on a ledger that holds only/;

{
  // no owner key: `leeway-mcp stop` before the first start, then the first start
  const H = scratch('nokey-stop-first');
  const st = cli(H.env, 'stop', '--reason', 'before the first start');
  const before = ledgerLines(H).map((e) => e.kind);
  check('no key: `leeway-mcp stop` before any start writes only the stop', st.status === 0 && JSON.stringify(before) === '["spend_stop"]', JSON.stringify({ status: st.status, before, err: st.stderr.slice(-300) }));
  H.s = await serve(H.env);
  const anchor = ownerLines(H).find((r) => r.kind === 'anchor');
  check('no key: the first start anchors a fresh state folder (not "on a used ledger"), no probation, no WARNING about it', anchor && anchor.onUsedLedger !== true && H.s.budget?.owner?.probation !== true && !USED.test(H.s.err), JSON.stringify({ onUsed: anchor?.onUsedLedger, owner: H.s.budget?.owner ?? null, err: H.s.err.slice(-300) }).slice(0, 500));
  check('no key: the stop still holds after that start', Boolean(H.s.budget?.stopped), JSON.stringify(H.s.budget?.stopped ?? null));
}
{
  // owner key made and pinned before the first start; a stop and the owner's signed resume before it too
  const H = scratch('key-stop-resume-first');
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const r = script(H.pin, `const P = await import('SRC/policy.js'); const W = await import('SRC/owner.js');
    P.stopSpending({ by: 'cli', reason: 'test' }); const res = P.resumeSpending({ signer: W.unlockOwnerKey(${JSON.stringify(PASS)}), by: 'cli' });
    console.log(JSON.stringify({ resumed: res.resumed, why: res.why ?? null }));`);
  const before = ledgerLines(H).map((e) => e.kind);
  check('key: a stop and a signed resume before the first start', r.resumed === true && JSON.stringify(before) === '["spend_stop","spend_resume"]', JSON.stringify({ r, before }));
  H.s = await serve(H.pin);
  const anchor = ownerLines(H).find((x) => x.kind === 'anchor');
  check('key: the first start anchors a fresh state folder, the key confirmed (first start), no probation, no NOTE, no WARNING', anchor && anchor.onUsedLedger !== true && H.s.budget?.owner?.label === 'confirmed' && H.s.budget?.owner?.via === 'first-start' && H.s.budget?.owner?.probation !== true && !NOTE.test(H.s.err) && !USED.test(H.s.err), JSON.stringify({ onUsed: anchor?.onUsedLedger, owner: H.s.budget?.owner ?? null, err: H.s.err.slice(-300) }).slice(0, 500));
  const ae = ledgerLines(H).find((e) => e.kind === 'owner_state_anchored');
  check('key: that anchoring records no setup exemption (there was no setup record)', ae && ae.setupExempt == null, JSON.stringify(ae));
  check('key: not stopped (the resume counts)', !H.s.budget?.stopped, JSON.stringify(H.s.budget?.stopped ?? null));
}
{
  // owner key, `agents add` and a stop before the first start: the 1.8.0 exemption still applies, with its NOTE
  const H = scratch('key-agent-stop-first');
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const r = script(H.pin, `const W = await import('SRC/owner.js'); const AG = await import('SRC/agents.js'); const P = await import('SRC/policy.js');
    AG.addAgent('bot', { profile: 'payments' }, { signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }); P.stopSpending({ by: 'cli' }); console.log(JSON.stringify({ ok: true }));`);
  H.s = await serve(H.pin);
  const anchor = ownerLines(H).find((x) => x.kind === 'anchor');
  check('key + agent + stop: confirmed (first start), no probation, the one NOTE names the agent record', r.ok === true && anchor && anchor.onUsedLedger !== true && H.s.budget?.owner?.label === 'confirmed' && H.s.budget?.owner?.probation !== true && (H.s.err.match(/NOTE: the owner state was anchored on a ledger that holds only 1 agent setup record\(s\)/g) ?? []).length === 1, JSON.stringify({ r, onUsed: anchor?.onUsedLedger, owner: H.s.budget?.owner ?? null, err: H.s.err.slice(-400) }).slice(0, 600));
}
{
  // control: a stop and any other entry before the first start: still a used ledger
  for (const keyed of [false, true]) {
    const H = scratch(`used-${keyed ? 'key' : 'nokey'}`);
    if (keyed) H.env = { ...H.env, LEEWAY_OWNER_PUBKEY: makeKey(H).publicKey };
    const r = script(H.env, `const P = await import('SRC/policy.js'); P.stopSpending({ by: 'cli' }); P.recordEvent('policy_denied', { tool: 'pay', reasons: ['test'], usd: 1 }); console.log(JSON.stringify({ ok: true }));`);
    H.s = await serve(H.env);
    const anchor = ownerLines(H).find((x) => x.kind === 'anchor');
    check(`control (${keyed ? 'key' : 'no key'}): a stop and a decision entry before the first start: anchored on a used ledger, on probation`, r.ok === true && anchor?.onUsedLedger === true && H.s.budget?.owner?.probation === true && USED.test(H.s.err), JSON.stringify({ onUsed: anchor?.onUsedLedger, owner: H.s.budget?.owner ?? null }).slice(0, 400));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
