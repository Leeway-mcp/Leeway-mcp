// Insights live source, end to end: leeway-mcp's own insights section (server/src/ownerconsole/insights.js, branch
// next/1.10-owner-console-insights) sealed into a state envelope with the Owner Console's own phone code
// (screens/console/protocol.js, feat/miniapp-console), read back through live.js readLive with a fake relay and a
// memory keystore. Checks the figures equal the screen's own aggregation of the same ledger, the Console's checks
// (signature, rollback, another machine), every status, and that the read only ever GETs one path.
// Run: node site/app/screens/insights/test/live.test.mjs
//   INSIGHTS_CONSOLE_DIR  folder with the Console's protocol.js (default: the feat/miniapp-console worktree, or ../console)
//   INSIGHTS_SERVER_SRC   server/src with ownerconsole/insights.js (default: the next/1.10-owner-console-insights worktree)
// Either missing: that part is skipped and says so.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as M from '../model.js';
import { readLive } from '../live.js';
import { makeLedger } from './gen.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const firstDir = (...xs) => xs.find((x) => x && fs.existsSync(path.join(x, 'protocol.js')));
const consoleDir = firstDir(process.env.INSIGHTS_CONSOLE_DIR, path.resolve(here, '../../console'), 'D:/leeway-wt-miniapp-console/site/app/screens/console');
const serverSrc = [process.env.INSIGHTS_SERVER_SRC, path.resolve(here, '../../../../../server/src'), 'D:/leeway-wt-110-console-insights/server/src'].find((x) => x && fs.existsSync(path.join(x, 'ownerconsole', 'insights.js')));

let passed = 0, failed = 0, skipped = 0;
const test = async (name, fn) => { try { await fn(); passed++; console.log(`✓ ${name}`); } catch (e) { failed++; console.log(`✕ ${name}\n  ${e.stack?.split('\n').slice(0, 4).join('\n  ')}`); } };
const skip = (name, why) => { skipped++; console.log(`- ${name} (skipped: ${why})`); };

const NOW = Date.UTC(2026, 11, 24, 18);
const entries = makeLedger({ seed: 'live', n: 160, days: 20, end: NOW - 60_000 });

// the server module reads LEEWAY_* at import: a scratch state folder, every real setting removed
let I = null;
if (serverSrc) {
  const dir = fs.mkdtempSync(path.join(process.env.INSIGHTS_SCRATCH || os.tmpdir(), 'lw-insights-live-'));
  for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
  Object.assign(process.env, { LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner.json'), LEEWAY_CONSOLE_DIR: path.join(dir, 'console') });
  I = await import(pathToFileURL(path.join(serverSrc, 'ownerconsole', 'insights.js')).href);
}
const P = consoleDir && globalThis.crypto?.subtle ? await import(pathToFileURL(path.join(consoleDir, 'protocol.js')).href) : null;

const DAY = 86_400_000;
const from = Date.parse(`${new Date(NOW).toISOString().slice(0, 10)}T00:00:00Z`) - 13 * DAY;
const mine = M.aggregate(M.eventsFromEntries(entries), { from, to: NOW, now: NOW });
const figures = (x) => ({ totals: x.totals, days: x.days, by: x.by, reasons: x.reasons, approvals: x.approvals, sessions: x.sessions, biggest: x.biggest.map(({ address, ...b }) => b) });

if (I) {
  await test('leeway-mcp\'s insights section and this screen\'s aggregation give the same figures for the same 14 days', async () => {
    const section = JSON.parse(JSON.stringify(I.insightsOf(entries, { now: NOW })));
    const back = M.fromState({ generated_at: NOW, ledger: { ok: true, entries: entries.length }, insights: section });
    assert.deepEqual(figures(back), figures(mine));
    assert.ok(mine.totals.paid.count > 10 && mine.totals.held.count > 3 && mine.totals.refused.count > 3, 'the ledger exercises every part');
  });
} else skip('server section parity', 'no server/src with ownerconsole/insights.js');

if (P && I) {
  const machine = await P.newKeys({ extractable: true });
  const device = await P.newKeys();
  const stateOf = (extra = {}) => ({ kind: 'state', generated_at: NOW, machine: { id: machine.id, label: 'Test Leeway' }, ledger: { ok: true, entries: entries.length, error: null }, today: { daily_limit_usd: 50, spent_usd: 1 }, insights: I.insightsOf(entries, { now: NOW }), ...extra });
  const sealState = (body, seq = 5, by = machine) => P.seal(by, { id: device.id, boxPub: device.boxPub }, 'state', body, { seq, iat: NOW, exp: NOW + DAY });
  const keystore = (recs) => { const m = new Map(recs.map((r) => [r.machineId, r])); return { list: async () => [...m.values()], get: async (id) => m.get(id) ?? null, put: async () => { throw new Error('Insights must never write the keystore'); }, del: async () => { throw new Error('never'); } }; };
  const rec = (o = {}) => ({ machineId: machine.id, machine: { id: machine.id, signPub: machine.signPub, boxPub: machine.boxPub }, device, mbox: 'MBOXabcdefghijklmnopqr', lastStateSeq: 3, machineLabel: '', ...o });
  const relay = (answer) => { const calls = []; return { calls, api: async (p, o) => { calls.push({ p, o }); if (typeof answer === 'function') return answer(p); return answer; } }; };
  const deps = (recs) => ({ openKeystore: async () => keystore(recs), openFromMachine: (pairing, env, opts) => P.openFromMachine(pairing, env, { ...opts, now: NOW }) });

  await test('a paired phone reads the signed state: the figures arrive intact and the cap comes from the state', async () => {
    const env = await sealState(stateOf());
    const r0 = relay({ env, received_at: NOW });
    const r = await readLive({ api: r0.api, deps: deps([rec()]) });
    assert.equal(r.status, 'ok', r.message);
    assert.deepEqual(figures(r.insights), figures(mine));
    assert.deepEqual(r.insights.cap, { usd: 50, source: 'daily limit now (from your Leeway)' });
    assert.equal(r.insights.integrity.verified, true);
    assert.equal(r.machine.label, 'Test Leeway');
    assert.deepEqual(r0.calls.map((c) => [c.p, c.o]), [['/console/m/MBOXabcdefghijklmnopqr/state', undefined]], 'one GET, no body, nothing else');
  });
  await test('an older state than the Console already accepted is refused (rollback)', async () => {
    const env = await sealState(stateOf(), 2);
    const r = await readLive({ api: relay({ env }).api, deps: deps([rec({ lastStateSeq: 4 })]) });
    assert.equal(r.status, 'refused'); assert.match(r.message, /older state/);
  });
  await test('a state signed by another key, or altered on the way, is refused', async () => {
    const other = await P.newKeys({ extractable: true });
    const forged = await sealState(stateOf(), 6, { ...other, id: machine.id });
    assert.equal((await readLive({ api: relay({ env: forged }).api, deps: deps([rec()]) })).status, 'refused');
    const env = await sealState(stateOf());
    const bent = { ...env, ct: `${env.ct.slice(0, 10)}${env.ct[10] === 'A' ? 'B' : 'A'}${env.ct.slice(11)}` };
    assert.equal((await readLive({ api: relay({ env: bent }).api, deps: deps([rec()]) })).status, 'refused');
  });
  await test('a state without the section (Leeway too old, or insights off) says how to turn it on', async () => {
    const { insights, ...plain } = stateOf();
    const r = await readLive({ api: relay({ env: await sealState(plain) }).api, deps: deps([rec()]) });
    assert.equal(r.status, 'off');
  });
  await test('a state whose ledger does not verify is shown as not verified', async () => {
    const r = await readLive({ api: relay({ env: await sealState(stateOf({ ledger: { ok: false, error: 'hash does not match the entry' } })) }).api, deps: deps([rec()]) });
    assert.equal(r.status, 'ok'); assert.equal(r.insights.integrity.verified, false); assert.match(r.insights.integrity.detail, /hash does not match/);
  });
  await test('every other status: no Console, not paired, no Telegram, gone, no state, relay down', async () => {
    assert.equal((await readLive({ api: relay({}).api, deps: null })).status, 'no-console');
    assert.equal((await readLive({ api: relay({}).api, deps: deps([]) })).status, 'unpaired');
    assert.equal((await readLive({ api: relay({}).api, deps: { openKeystore: async () => null } })).status, 'unpaired');
    const thrower = (e) => ({ api: async () => { throw e; } });
    assert.equal((await readLive({ ...thrower({ code: 'no_telegram' }), deps: deps([rec()]) })).status, 'telegram');
    assert.equal((await readLive({ ...thrower({ status: 404, code: 'pairing_gone' }), deps: deps([rec()]) })).status, 'unpaired');
    assert.equal((await readLive({ ...thrower({ code: 'network', message: 'down' }), deps: deps([rec()]) })).status, 'error');
    assert.equal((await readLive({ api: relay({ env: null }).api, deps: deps([rec()]) })).status, 'no-state');
  });
} else skip('live end to end', !P ? 'no Console protocol.js' : 'no server insights.js');

console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
