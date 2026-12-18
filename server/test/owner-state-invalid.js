// Owner state records with a setting Leeway never writes (1.5.3 review r2, F2). An owner state record whose limits are not
// numbers ("x"), out of range, or of another type is never accepted, whatever its kind (invalidSetting: the same rule as
// 1.6.0), so it cannot put NaN limits in force (NaN passes every comparison). A recording start moves such a record out of
// the owner state file into <file>.invalid, records an owner_state_restored ledger entry and says so in a WARNING; the
// owner state head does not move. applyOwnerState fails closed on any value of the wrong type. Offline, scratch HOME.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-ownerstate-invalid-'));
const SRC = path.resolve('src');
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const PASS = 'owner passphrase 4242';
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function home(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', ...extra } };
}
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, 'src/index.js', ...args], { env, encoding: 'utf8', input, timeout: 60000 });
async function serve(env, calls) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'owner-state-invalid', version: '1' });
  const out = [];
  try {
    await client.connect(transport);
    for (const c of calls) { const r = await client.callTool(c); out.push(JSON.parse(r.content[0].text)); }
    await new Promise((ok) => setTimeout(ok, 300));
    return { ok: true, err, out };
  } catch (e) { return { ok: false, err: `${err}\n${e.message}`, out }; } finally { await client.close().catch(() => {}); }
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-800) }; }
}
const ledgerLines = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ownerHeads = (H) => ledgerLines(H).filter((e) => e.kind === 'owner_state_anchored' || e.kind === 'owner_state_changed').map((e) => e.target);
const ownerFile = (H) => path.join(H.d, 'ledger.owner.jsonl');
const pc = (v) => ({ name: 'policy_check', arguments: { value_usd: v, merchant: 'api.example' } });
const dec = (o) => o?.decision ?? o?.policy?.decision;
// the fold as this version reads the owner state file now (no write)
const FOLD = `const O = await import('SRC/ownerstate.js'); const f = O.fold(O.readRecords().records);`;

/* ---------- 1. a crafted "tightened" record with string limits ---------- */
{
  const H = home('crafted', { LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500' });
  const i = ttyCli(H.env, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
  let s = await serve(H.env, [{ name: 'my_budget', arguments: {} }]);
  check('setup: the first start anchors daily $50, per-tx $25, approval off', i.status === 0 && s.ok && s.out[0]?.dailyLimitUsd === 50, `${i.stderr}${s.err}`.slice(-300));
  script(H.env, `const P = await import('SRC/policy.js'); for (let k = 0; k < 2; k++) P.record({ valueUsd: 20, counterparty: 'api.example', policy: { decision: 'allow', reasons: [] } }); console.log('{}');`);
  const heads0 = ownerHeads(H);
  const a = script(H.env, `import fs from 'node:fs'; ${FOLD}
    const st = JSON.parse(JSON.stringify(f.accepted)); st.limits.dailyLimitUsd = 'x'; st.limits.perTxLimitUsd = 'x'; st.limits.hardCapUsd = 'x'; st.limits.denylist = [...st.limits.denylist, 'evil.example'].sort();
    const r = { v: 1, at: new Date().toISOString(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(st), state: st };
    fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n');
    const f2 = O.fold(O.readRecords().records);
    console.log(JSON.stringify({ taken: f2.acceptedHash === r.to, head: f2.head === f.head, why: f2.ignored.map((x) => x.why), invalid: O.invalidSetting(st) }));`);
  check('the fold does not take a record whose limits are not numbers (no proof, no NaN limits)', a.taken === false && a.head === true && a.invalid === 'limits.dailyLimitUsd' && a.why.some((w) => /a setting out of range or of the wrong type \(limits\.dailyLimitUsd\)/.test(w)), JSON.stringify(a));
  s = await serve(H.env, [{ name: 'my_budget', arguments: {} }, pc(20), pc(400), pc(5000)]);
  check('the next start keeps the daily limit and the per-tx limit in force', s.ok && s.out[0]?.dailyLimitUsd === 50 && s.out[0]?.perTxLimitUsd === 25, JSON.stringify(s.out[0] ?? s.err).slice(0, 300));
  check('... $20 more ($60 of $50) is not allowed', dec(s.out[1]) === 'needs_approval', JSON.stringify(s.out[1]).slice(0, 200));
  check('... $400 (above the $25 per-tx limit) is not allowed', dec(s.out[2]) === 'needs_approval', JSON.stringify(s.out[2]).slice(0, 200));
  check('... $5000 (above the $500 hard cap) is denied', dec(s.out[3]) === 'deny', JSON.stringify(s.out[3]).slice(0, 200));
  const w = (s.err.match(/WARNING: 1 record\(s\) in [^\n]*/) ?? [''])[0];
  check('the start says so: a WARNING names the record, the setting and where it was moved', /with a setting out of range or of the wrong type \(tightened [^)]*limits\.dailyLimitUsd\) were ignored and moved to [^\n]*ledger\.owner\.jsonl\.invalid/.test(w) && /something running as your OS user/.test(w), w || s.err.slice(-400));
  check('no held change comes of it (the record never moved the owner state)', !/HELD/.test(s.err), (s.err.match(/WARNING[^\n]*HELD[^\n]*/) ?? [''])[0]);
  const recs = fs.readFileSync(ownerFile(H), 'utf8');
  const aside = fs.existsSync(`${ownerFile(H)}.invalid`) ? fs.readFileSync(`${ownerFile(H)}.invalid`, 'utf8') : '';
  check('the record is moved out of the owner state file into ledger.owner.jsonl.invalid (an older version never reads it)', !recs.includes('"x"') && aside.includes('"dailyLimitUsd":"x"'), aside.slice(0, 200));
  const ev = ledgerLines(H).filter((e) => e.kind === 'owner_state_restored');
  check('the ledger records it (owner_state_restored)', ev.length === 1 && /record\(s\) with a setting out of range or of the wrong type moved to ledger\.owner\.jsonl\.invalid/.test(ev[0].reason ?? ''), JSON.stringify(ev).slice(0, 300));
  check('the owner state head does not move (no new head in the ledger)', JSON.stringify(ownerHeads(H)) === JSON.stringify(heads0), JSON.stringify(ownerHeads(H)));
  const f = script(H.env, `${FOLD} console.log(JSON.stringify({ head: f.head, ignored: f.ignored.length }));`);
  check('... and the fold of the file now ends on the ledger\'s last owner head, nothing ignored', f.head === heads0.at(-1) && f.ignored === 0, JSON.stringify(f));
  s = await serve(H.env, [{ name: 'my_budget', arguments: {} }]);
  check('the start after it starts quietly (said once)', s.ok && !/out of range or of the wrong type/.test(s.err) && s.out[0]?.dailyLimitUsd === 50, s.err.slice(-300));
}

/* ---------- 2. other settings of the wrong type or out of range ---------- */
{
  const H = home('kinds');
  ttyCli(H.env, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
  await serve(H.env, [{ name: 'my_budget', arguments: {} }]);
  const r = script(H.env, `${FOLD}
    const bad = [['microDailyUsd', 'x'], ['microAllowanceUsd', -1], ['maxTxPerHour', null], ['grantMaxHours', 721], ['sessionDailyCapUsd', '5'], ['requireApproval', 'false'], ['allowlist', 'a.example'], ['newRecipient', 'sometimes'], ['counterpartyLimits', { 'a.example': 'x' }], ['counterpartyLimits', { 'a.example': -5 }]];
    const out = {};
    for (const [k, v] of bad) { const st = JSON.parse(JSON.stringify(f.accepted)); st.limits[k] = v; out[k + ':' + JSON.stringify(v)] = O.invalidSetting(st); }
    const st = JSON.parse(JSON.stringify(f.accepted)); st.execution.enabled = 'yes'; out['execution.enabled'] = O.invalidSetting(st);
    const ok = JSON.parse(JSON.stringify(f.accepted)); ok.limits.counterpartyLimits = { 'big.example': null }; out.nullBudget = O.invalidSetting(ok);
    console.log(JSON.stringify(out));`);
  const named = Object.entries(r).filter(([k]) => k !== 'nullBudget');
  check('every anchored number out of range or of another type, a flag, a list, a mode and a budget of the wrong type is named', named.length === 11 && named.every(([k, v]) => typeof v === 'string' && v.startsWith(k.startsWith('execution') ? 'execution' : `limits.${k.split(':')[0]}`)), JSON.stringify(r));
  check('a 1.5.2-written null counterparty budget is still accepted (applied as $0)', r.nullBudget === null, JSON.stringify(r));
}

/* ---------- 3. applyOwnerState fails closed on a value of the wrong type ---------- */
{
  const H = home('apply');
  const r = script(H.env, `const P = await import('SRC/policy.js'); const O = await import('SRC/ownerstate.js'); const W = await import('SRC/wallet.js');
    const ev = O.evaluateOwnerState();
    const e = JSON.parse(JSON.stringify(ev.effective));
    Object.assign(e.limits, { dailyLimitUsd: 'x', perTxLimitUsd: null, hardCapUsd: 1e400, microDailyUsd: -3, maxTxPerHour: '20', requireApproval: 'no', allowlist: 'a.example', denylist: 'b.example', newRecipient: 'maybe', counterpartyLimits: { 'c.example': 'x' } });
    e.execution = { enabled: 'yes', chains: 'base-sepolia' };
    O.applyOwnerState({ ...ev, effective: e, held: [] });
    console.log(JSON.stringify({ daily: P.policy.dailyLimitUsd, perTx: P.policy.perTxLimitUsd, hard: P.policy.hardCapUsd, microDaily: P.policy.microDailyUsd, tx: P.policy.maxTxPerHour, approval: P.policy.requireApproval, allow: P.policy.allowlist, deny: P.policy.denylist, nr: P.policy.newRecipient, cp: P.policy.counterpartyLimits['c.example'], exec: W.execution.enabled, decision: P.evaluate({ valueUsd: 1, merchant: 'api.example' }).decision }));`);
  check('applyOwnerState puts no NaN in force: a limit of the wrong type or out of range applies as 0', r.daily === 0 && r.hard === 0 && r.microDaily === 0 && r.tx === 0 && r.cp === 0, JSON.stringify(r));
  check('... a missing (null) limit keeps the configured one', r.perTx === 25, JSON.stringify(r));
  check('... approval stays required, the allowlist matches nothing, the new-recipient mode is deny, execution stays off', r.approval === true && JSON.stringify(r.allow) === '["!none"]' && r.nr === 'deny' && r.exec === false, JSON.stringify(r));
  check('... and a $1 spend is not allowed', r.decision !== 'allow', JSON.stringify(r));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} owner state checks FAILED` : `\nall ${passed} owner state checks passed`);
process.exit(failed ? 1 : 0);
