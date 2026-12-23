// The micro-payment daily cap (1.5.3, LEEWAY_MICRO_DAILY_USD): what the micro-allowance lets the agent pay without a
// human, summed per UTC day. Without an owner key (and without the opt-out) the default is $5 (five $1 micro-payments a day, not $50 of them); with
// an owner key the default is the daily limit (unchanged behaviour). A spend over it needs a human; spends an owner
// approval, grant, session or mandate covered do not count; LEEWAY_REQUIRE_APPROVAL=false leaves it out (the owner said
// no approval is needed up to the per-transaction limit). It is an anchored limit: raising it after the first start is
// held until the owner confirms; a config file can only lower it. Offline.
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-micro-daily-'));
const SRC = path.resolve('src');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
const pub = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
function scratch(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' } };
}
// runs policy code in a fresh process with `env` (modules read their settings at import); returns the last JSON line
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-600) }; }
}
// five $1 micro-payments at 01:00..05:00 UTC, then the question at 06:00 (and the next day)
const DAY = `
  const P = await import('SRC/policy.js');
  const at = (h, d = '2026-12-20') => Date.parse(\`\${d}T\${String(h).padStart(2, '0')}:00:00Z\`);
  const out = { cap: P.microDailyCapUsd() };
  const q = (v, h, d) => { const r = P.evaluate({ valueUsd: v, recipient: '0x' + '2'.repeat(40), now: at(h, d) }); return { d: r.decision, r: r.reasons.join('; ') }; };
`;

/* ---------- the rule, unkeyed default ---------- */
{
  const H = scratch('unkeyed');
  const r = script(H.env, `${DAY}
    out.first = q(1, 1);
    for (let i = 1; i <= 5; i++) P.record({ valueUsd: 1, counterparty: '0x' + '2'.repeat(40), memo: 'micro ' + i, policy: { decision: 'allow' }, now: at(i) });
    out.sixth = q(1, 6); out.half = q(0.5, 6); out.zero = q(0, 6);
    out.nextDay = q(1, 1, '2026-12-21');
    out.budget = P.agentBudget(null, at(6));
    console.log(JSON.stringify(out));`);
  check('no owner key, no setting: the micro daily cap defaults to $5', r.cap === 5, JSON.stringify(r).slice(0, 200));
  check('the first $1 micro-payment of the day is allowed', r.first?.d === 'allow' && /within micro-payment allowance/.test(r.first.r));
  check('after five $1 micro-payments ($5) a sixth needs a human, and says why', r.sixth?.d === 'needs_approval' && /^micro-payments today: \$5\.00 of the \$5 micro daily cap \(LEEWAY_MICRO_DAILY_USD\)/.test(r.sixth.r), r.sixth?.r);
  check('... a smaller one that would pass the cap too', r.half?.d === 'needs_approval');
  check('... a $0 action is not a micro-payment and is unaffected', r.zero?.d === 'allow', r.zero?.r);
  check('the next UTC day starts again', r.nextDay?.d === 'allow');
  check('my_budget shows the cap and what was paid under it today', r.budget?.microDailyUsd === 5 && r.budget?.microSpentTodayUsd === 5, JSON.stringify(r.budget).slice(0, 300));
}
{
  const H = scratch('covered');
  const r = script(H.env, `${DAY}
    for (let i = 1; i <= 4; i++) P.record({ valueUsd: 1, counterparty: '0x' + '2'.repeat(40), memo: 'micro ' + i, policy: { decision: 'allow' }, now: at(i) });
    P.record({ valueUsd: 1, counterparty: '0x' + '2'.repeat(40), memo: 'approved', approval: 'ABCDEF12', approvedBy: 'telegram:ABCDEF12', policy: { decision: 'allow' }, now: at(5) });
    P.record({ valueUsd: 0.75, counterparty: '0x' + '2'.repeat(40), memo: 'granted', grant: 'G1', policy: { decision: 'allow' }, now: at(5) + 60000 });
    out.after = q(1, 6); out.over = q(1.01, 6);
    console.log(JSON.stringify(out));`);
  check('spends an owner approval or a grant covered do not count toward the cap ($4 counted, a fifth $1 still allowed)', r.after?.d === 'allow', JSON.stringify(r).slice(0, 300));
}
{
  const H = scratch('explicit');
  const r = script({ ...H.env, LEEWAY_MICRO_DAILY_USD: '2' }, `${DAY}
    P.record({ valueUsd: 1, counterparty: '0x' + '2'.repeat(40), memo: 'm', policy: { decision: 'allow' }, now: at(1) });
    P.record({ valueUsd: 0.5, counterparty: '0x' + '2'.repeat(40), memo: 'm', policy: { decision: 'allow' }, now: at(2) });
    out.ok = q(0.5, 3); out.over = q(0.51, 3);
    console.log(JSON.stringify(out));`);
  check('LEEWAY_MICRO_DAILY_USD=2: $1.50 paid, $0.50 more fits exactly, $0.51 does not', r.cap === 2 && r.ok?.d === 'allow' && r.over?.d === 'needs_approval', JSON.stringify(r).slice(0, 300));
}
{
  const H = scratch('keyed');
  const r = script({ ...H.env, LEEWAY_OWNER_PUBKEY: pub }, `${DAY}
    for (let i = 1; i <= 8; i++) P.record({ valueUsd: 1, counterparty: '0x' + '2'.repeat(40), memo: 'm', policy: { decision: 'allow' }, now: at(i) });
    out.ninth = q(1, 9);
    console.log(JSON.stringify(out));`);
  check('with an owner key and no setting: the default is the daily limit ($50, as before 1.5.3)', r.cap === 50 && r.ninth?.d === 'allow', JSON.stringify(r).slice(0, 300));
  const r2 = script({ ...H.env, LEEWAY_OWNER_PUBKEY: pub, LEEWAY_MICRO_DAILY_USD: '3', LEEWAY_LEDGER: path.join(H.h, 'k2', 'ledger.json') }, `${DAY}
    for (let i = 1; i <= 3; i++) P.record({ valueUsd: 1, counterparty: '0x' + '2'.repeat(40), memo: 'm', policy: { decision: 'allow' }, now: at(i) });
    out.fourth = q(1, 4);
    console.log(JSON.stringify(out));`);
  check('with an owner key, an explicit LEEWAY_MICRO_DAILY_USD applies', r2.cap === 3 && r2.fourth?.d === 'needs_approval', JSON.stringify(r2).slice(0, 300));
}
{
  const H = scratch('optout');
  const r = script({ ...H.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }, `${DAY}
    console.log(JSON.stringify(out));`);
  check('no owner key but the LEEWAY_UNKEYED_OWNER opt-out (the agent can grant itself anything): the default is the daily limit', r.cap === 50, JSON.stringify(r).slice(0, 200));
}
{
  // review P2-1: lowering the micro-allowance (a tightening, applied at once) must not empty the day's count
  const H = scratch('stepdown');
  const r1 = script(H.env, `${DAY}
    for (let i = 1; i <= 5; i++) P.record({ valueUsd: 1, counterparty: '0x' + '2'.repeat(40), memo: 'm', policy: { decision: 'allow' }, now: at(i) });
    console.log(JSON.stringify(out));`);
  const r2 = script({ ...H.env, LEEWAY_MICRO_ALLOWANCE_USD: '0.99' }, `${DAY}
    out.next = q(0.99, 6); out.budget = P.agentBudget(null, at(6));
    console.log(JSON.stringify(out));`);
  check('$5 of $1 micro-payments, then the micro-allowance lowered to $0.99: the day still counts $5 and a $0.99 micro-payment needs a human', !r1.error && r2.next?.d === 'needs_approval' && r2.budget?.microSpentTodayUsd === 5, JSON.stringify(r2).slice(0, 300));
}
{
  const H = scratch('noapproval');
  const r = script({ ...H.env, LEEWAY_REQUIRE_APPROVAL: 'false' }, `${DAY}
    for (let i = 1; i <= 5; i++) P.record({ valueUsd: 1, counterparty: '0x' + '2'.repeat(40), memo: 'm', policy: { decision: 'allow' }, now: at(i) });
    out.sixth = q(1, 6);
    console.log(JSON.stringify(out));`);
  check('LEEWAY_REQUIRE_APPROVAL=false: the cap does not park a $1 spend (no approval was asked for up to the per-transaction limit)', r.sixth?.d === 'allow', JSON.stringify(r).slice(0, 300));
}
{
  const H = scratch('invalid');
  const r = script({ ...H.env, LEEWAY_MICRO_DAILY_USD: 'lots' }, `${DAY}
    const C = await import('SRC/config.js');
    out.errors = C.configErrors.filter((e) => /LEEWAY_MICRO_DAILY_USD/.test(e));
    out.first = q(1, 1);
    console.log(JSON.stringify(out));`);
  check('an invalid LEEWAY_MICRO_DAILY_USD is a configuration error and fails closed ($0: every micro-payment needs a human)', r.errors?.length === 1 && r.cap === 0 && r.first?.d === 'needs_approval', JSON.stringify(r).slice(0, 300));
}

/* ---------- config file: only lower ---------- */
{
  const C = await import('../src/configfile.js');
  const merge = (values, env = {}) => { const e = { ...env }; const st = C.mergeConfig(e, values, { trusted: false }); return { e, st }; };
  const up = merge({ LEEWAY_MICRO_DAILY_USD: '20' });
  check('untrusted config file: LEEWAY_MICRO_DAILY_USD above the $5 default is refused (the default is pinned)', up.e.LEEWAY_MICRO_DAILY_USD === '5' && up.st.ignored.some((x) => x.key === 'LEEWAY_MICRO_DAILY_USD'), JSON.stringify(up));
  check('untrusted config file: a lower value applies; the key is known', merge({ LEEWAY_MICRO_DAILY_USD: '3' }).e.LEEWAY_MICRO_DAILY_USD === '3' && C.KNOWN_KEYS.has('LEEWAY_MICRO_DAILY_USD'));
}

/* ---------- anchored: raising it after the first start is held ---------- */
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'micro-daily', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, budget: JSON.parse(r.content[0].text) };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
}
const ownerRecords = (h) => { try { return fs.readFileSync(path.join(h, '.leeway-mcp', 'ledger.owner.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
{
  const H = scratch('anchored');
  let s = await serve(H.env);
  check('first start without an owner key: the $5 cap is anchored with the owner state', s.budget?.microDailyUsd === 5 && ownerRecords(H.h)[0]?.state?.limits?.microDailyUsd === 5, JSON.stringify(s.budget ?? s.err).slice(0, 200));
  s = await serve({ ...H.env, LEEWAY_MICRO_DAILY_USD: '100' });
  check('the agent raises LEEWAY_MICRO_DAILY_USD in its client config and restarts: held, the anchored $5 stays in force', s.budget?.microDailyUsd === 5 && /WARNING: owner change C[0-9A-F]{16} HELD[^\n]*LEEWAY_MICRO_DAILY_USD 5 -> 100/.test(s.err), (s.err.match(/WARNING: owner change[^\n]*/) ?? [s.err.slice(-200)])[0].slice(0, 240));
  s = await serve({ ...H.env, LEEWAY_MICRO_DAILY_USD: '2' });
  check('lowering it is free: $2 applies at once', s.budget?.microDailyUsd === 2 && ownerRecords(H.h).some((r) => r.kind === 'tightened' && r.state.limits.microDailyUsd === 2), JSON.stringify(s.budget).slice(0, 200));
}
{
  const H = scratch('adopt');
  let s = await serve(H.env);
  const pinEnv = { ...H.env, LEEWAY_OWNER_PUBKEY: pub };
  s = await serve(pinEnv);
  // 1.9.0: the adopted key is unconfirmed and on probation (ownertrust.js): the move is recorded, the $5 cap stays in force
  // until the key is confirmed in the Telegram owner chat, or at once with LEEWAY_OWNER=self (test/owner-probation.js)
  check('the first owner key of an unkeyed install: no held change of its own; on probation the $5 cap stays in force', s.budget?.microDailyUsd === 5 && !/HELD[^\n]*LEEWAY_MICRO_DAILY_USD/.test(s.err), `${JSON.stringify(s.budget?.microDailyUsd)} ${(s.err.match(/[^\n]*MICRO_DAILY[^\n]*/) ?? [''])[0].slice(0, 200)}`);
  const self = await serve({ ...pinEnv, LEEWAY_OWNER: 'self' });
  check('... with LEEWAY_OWNER=self the default follows the key to the daily limit', self.budget?.microDailyUsd === 50, JSON.stringify(self.budget?.microDailyUsd));
  const recs = ownerRecords(H.h);
  check('... the move is recorded in the "adopted" record and said in its WARNING, not labelled "tightened" (review P3-2)', recs.some((r) => r.kind === 'adopted' && r.state.limits.microDailyUsd === 50) && !recs.some((r) => r.kind === 'tightened' && r.state.limits.microDailyUsd === 50) && /first owner key[^\n]*micro daily cap \(LEEWAY_MICRO_DAILY_USD\) moves from \$5 to \$50/.test(s.err), recs.map((r) => `${r.kind}:${r.state?.limits?.microDailyUsd}`).join(' '));
}
// A "tightened" record whose micro daily cap is above the accepted one is not a tightening, whether it calls its value
// the default or says nothing about it: the default is checked against what the state's owner mode and daily limit
// imply, so the record is ignored and a later raise of LEEWAY_MICRO_DAILY_USD is still held (re-review P2-A)
for (const [label, drop] of [['default flag kept', ''], ['default flag left out', 'delete s.limits.microDailyDefault;']]) {
  const H = scratch(`raised-record-${label.replace(/ /g, '-')}`);
  await serve(H.env);
  const o = script(H.env, `import fs from 'node:fs';
    const O = await import('SRC/ownerstate.js');
    const { records } = O.readRecords(); const f = O.fold(records);
    const s = JSON.parse(JSON.stringify(f.accepted)); s.limits.microDailyUsd = 1000; ${drop}
    const r = { v: 1, at: new Date().toISOString(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s };
    fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n');
    const g = O.fold([...records, r]);
    console.log(JSON.stringify({ cap: g.accepted.limits.microDailyUsd, ignored: g.ignored.length, moved: g.acceptedHash !== f.acceptedHash }));`);
  check(`[${label}] a "tightened" record that raises the micro daily cap is not accepted`, o.cap === 5 && o.ignored === 1 && o.moved === false, JSON.stringify(o));
  const s = await serve({ ...H.env, LEEWAY_MICRO_DAILY_USD: '1000' });
  check(`[${label}] ... and raising LEEWAY_MICRO_DAILY_USD after it is held: the anchored $5 stays in force`, s.budget?.microDailyUsd === 5 && /WARNING: owner change C[0-9A-F]{16} HELD[^\n]*LEEWAY_MICRO_DAILY_USD 5 -> 1000/.test(s.err), `${s.budget?.microDailyUsd} ${(s.err.match(/[^\n]*(HELD|WARNING)[^\n]*/) ?? [''])[0].slice(0, 240)}`);
}

/* ---------- an older version's start on a folder 1.5.3 anchored (review P1-1) ---------- */
// What a 1.5.2 start writes: a `tightened` record whose state lacks the fields 1.5.2 does not know (the micro daily cap),
// the ledger entry with its head, and the copies outside the state folder. 1.5.3 must start after it, keep what it
// anchored, and its next record must follow the older record's hash (so the older version still folds the chain).
const OLDER_START = `
  const O = await import('SRC/ownerstate.js'); const P = await import('SRC/policy.js'); const A = await import('SRC/anchorstore.js');
  const { records } = O.readRecords(); const f = O.fold(records);
  const s = JSON.parse(JSON.stringify(f.accepted)); delete s.limits.microDailyUsd; delete s.limits.microDailyDefault; DROP
  const r = { v: 1, at: new Date().toISOString(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s };
  fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n');
  const g = O.fold([...records, r]);
  P.recordEvent('owner_state_changed', { target: g.head, reason: 'tightened (older version)' });
  A.writeOwnerCopy(P.stateFiles.ledgerLog, [...records, r]);
  console.log(JSON.stringify({ to: r.to, head: g.head, folded: g.heads.has(g.head) }));`;
const olderStart = (env, drop = '') => script(env, `import fs from 'node:fs';\n${OLDER_START.replace('DROP', drop)}`);
for (const [label, extra, first, again, want] of [
  ['default unkeyed', {}, {}, {}, 5],
  ['default keyed', { LEEWAY_OWNER_PUBKEY: pub }, {}, {}, 50],
  ['explicit 2', {}, { LEEWAY_MICRO_DAILY_USD: '2' }, { LEEWAY_MICRO_DAILY_USD: '2' }, 2],
  ['keyed explicit 20', { LEEWAY_OWNER_PUBKEY: pub }, { LEEWAY_MICRO_DAILY_USD: '20' }, { LEEWAY_MICRO_DAILY_USD: '20' }, 20],
]) {
  const H = scratch(`older-${label.replace(/ /g, '-')}`);
  const env = { ...H.env, ...extra };
  await serve({ ...env, ...first });
  const o = olderStart(env);
  const s = await serve({ ...env, ...again });
  const recs = ownerRecords(H.h), last = recs.at(-1);
  check(`[${label}] 1.5.3, then an older version's start, then 1.5.3: it starts, the cap stays $${want}, its next record follows the older record`, !o.error && s.budget?.microDailyUsd === want && !/refusing to start/.test(s.err) && (last.to === o.to || last.from === o.to), `${o.error ?? ''} ${JSON.stringify(s.budget?.microDailyUsd)} ${(s.err.match(/[^\n]*(refusing|does not match)[^\n]*/) ?? [''])[0].slice(0, 300)}`);
  if (label === 'explicit 2') {
    // the explicit cap survives the older start: dropping the setting afterwards is a raise (2 -> 5), held
    const d = await serve(H.env);
    check(`[${label}] ... the explicit cap survives the older start: dropping LEEWAY_MICRO_DAILY_USD after it is held (2 -> 5)`, d.budget?.microDailyUsd === 2 && /HELD[^\n]*LEEWAY_MICRO_DAILY_USD 2 -> 5/.test(d.err), (d.err.match(/[^\n]*(HELD|refusing)[^\n]*/) ?? [''])[0].slice(0, 300));
  }
}
{
  // generic: a field added by any later version is inherited the same way (a future anchored limit, a future top-level part)
  const r = script(scratch('future').env, `
    const O = await import('SRC/ownerstate.js');
    const base = { v: 1, owner: { mode: 'strict', key: null }, telegram: null, limits: { dailyLimitUsd: 50, futureCapUsd: 3, denylist: [] }, execution: { enabled: false, chains: [] }, future: { on: true } };
    const older = { v: 1, owner: { mode: 'strict', key: null }, telegram: null, limits: { dailyLimitUsd: 40, denylist: [] }, execution: { enabled: false, chains: [] } };
    const a = { v: 1, at: 'x', kind: 'anchor', state: base, hash: O.stateHash(base) };
    const t = { v: 1, at: 'y', kind: 'tightened', from: O.stateHash(base), to: O.stateHash(older), state: older };
    const f = O.fold([a, t]);
    console.log(JSON.stringify({ heads: f.heads.size, hash: f.acceptedHash === t.to, cap: f.accepted.limits.futureCapUsd, daily: f.accepted.limits.dailyLimitUsd, future: f.accepted.future, ignored: f.ignored.length }));`);
  check('fold: a record without a field a later version added keeps the accepted value (limits and top level), applies what it does change, and keeps its own hash', r.heads === 2 && r.hash && r.cap === 3 && r.daily === 40 && r.future?.on === true && r.ignored === 0, JSON.stringify(r));
}

/* ---------- a 1.5.2 confirmation never puts an unseen micro daily cap raise in force (1.6.0 re-review P2-1) ---------- */
// 1.5.2 has no micro daily cap: its CLI and Telegram button never show a raise of it, but its v2 signature binds the whole
// target state. A decision 1.5.3 and 1.6.0 write also carries a signature over the v2 payload plus `shows` (proof.sigShows);
// one without it is read with the micro daily cap never looser than the accepted one, on the same owner state head.
{
  const kp = generateKeyPairSync('ed25519');
  const kpub = kp.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const kpem = kp.privateKey.export({ format: 'pem', type: 'pkcs8' });
  const H = scratch('shows');
  const keyed = { ...H.env, LEEWAY_OWNER_PUBKEY: kpub, LEEWAY_MICRO_DAILY_USD: '5' };
  const raised = { ...keyed, LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_MICRO_DAILY_USD: '100' };
  await serve(keyed);
  let s = await serve(raised);
  check('[shows] daily 50 -> 100 and micro 5 -> 100 are held', /HELD[^\n]*LEEWAY_DAILY_LIMIT_USD 50 -> 100; LEEWAY_MICRO_DAILY_USD 5 -> 100/.test(s.err) && s.budget?.microDailyUsd === 5, (s.err.match(/[^\n]*HELD[^\n]*/) ?? [''])[0].slice(0, 240));
  // the confirmation 1.5.2's CLI writes: the v2 signature only, its record shape, its ledger head and copies
  const CANON = `const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? \`{\${Object.keys(v).sort().map((k) => \`\${JSON.stringify(k)}:\${canonical(v[k])}\`).join(',')}}\` : JSON.stringify(v ?? null));`;
  const c = script(raised, `import fs from 'node:fs'; import crypto from 'node:crypto';
    const O = await import('SRC/ownerstate.js'); const P = await import('SRC/policy.js'); const A = await import('SRC/anchorstore.js');
    ${CANON}
    const { records } = O.readRecords(); const f = O.fold(records);
    const h = [...f.held.values()].at(-1);
    const key = crypto.createPrivateKey(${JSON.stringify(kpem)});
    const sig = crypto.sign(null, Buffer.from(canonical(O.changePayload(h, 'confirm', 2))), key).toString('base64');
    const r = { v: 1, at: new Date().toISOString(), kind: 'confirmed', change: h.change, nonce: h.nonce, from: h.from, to: h.to, state: h.state, via: 'owner', by: 'cli', proof: { via: 'owner', sig } };
    const forged = { ...r, shows: O.SHOWS, proof: { ...r.proof, sigShows: sig } };
    const shown = { ...r, shows: O.SHOWS, proof: { ...r.proof, sigShows: crypto.sign(null, Buffer.from(canonical(O.shownPayload(h))), key).toString('base64') } };
    const g = O.fold([...records, r]), gf = O.fold([...records, forged]), gs = O.fold([...records, shown]);
    fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n');
    P.recordEvent('owner_state_changed', { target: g.head, reason: 'confirmed (older version)' });
    A.writeOwnerCopy(P.stateFiles.ledgerLog, [...records, r]);
    console.log(JSON.stringify({ micro: g.accepted.limits.microDailyUsd, daily: g.accepted.limits.dailyLimitUsd, hash: g.acceptedHash === r.to, moved: g.head !== f.head, how: g.history.at(-1).how, forged: gf.accepted.limits.microDailyUsd, shown: gs.accepted.limits.microDailyUsd }));`);
  check('[shows] a confirmation without the SHOWS signature (1.5.2) is taken with its own hash, daily 100 in force, the micro daily cap kept at $5', c.micro === 5 && c.daily === 100 && c.hash && c.moved && /confirmed with an older version that cannot show it; kept: limits\.microDailyUsd/.test(c.how), JSON.stringify(c));
  check('[shows] ... a SHOWS signature that does not verify reads the same; a valid one puts $100 in force', c.forged === 5 && c.shown === 100, JSON.stringify(c));
  s = await serve(raised);
  const recs = ownerRecords(H.h), hd = recs.filter((r) => r.kind === 'held').at(-1);
  check('[shows] the next 1.6.0 start: daily 100, micro $5, the raise held again (from == to), and the WARNING says why', s.budget?.dailyLimitUsd === 100 && s.budget?.microDailyUsd === 5 && hd?.from === hd?.to && /HELD \(not applied; confirmed with an older version that cannot show the micro daily cap\): LEEWAY_MICRO_DAILY_USD 5 -> 100/.test(s.err), (s.err.match(/[^\n]*HELD[^\n]*/) ?? [s.err.slice(-300)])[0].slice(0, 300));
  // the advice names this version: a `leeway-mcp` that resolves to 1.5.2 would confirm and keep the cap again (review r2, F3-2)
  check('[shows] ... and its advice names the version to confirm it with (npx -y leeway-mcp@<this version>)', /cannot show the micro daily cap\): [^\n]*confirm it with this version: `npx -y leeway-mcp@\d+\.\d+\.\d+ owner-key confirm C[0-9A-F]{16}`/.test(s.err), (s.err.match(/[^\n]*HELD[^\n]*/) ?? [s.err])[0].slice(0, 500));
  const d = script(raised, `import crypto from 'node:crypto';
    const O = await import('SRC/ownerstate.js');
    const ev = O.evaluateOwnerState();
    const h = ev.recordedHeld.at(-1);
    const res = O.decideChange(h.change, { signer: crypto.createPrivateKey(${JSON.stringify(kpem)}) });
    const r = O.readRecords().records.at(-1);
    console.log(JSON.stringify({ res: Boolean(res), shows: r.shows, sigShows: typeof r.proof?.sigShows === 'string', micro: O.fold(O.readRecords().records).accepted.limits.microDailyUsd }));`);
  check('[shows] confirmed with this version: the record carries `shows` and the SHOWS signature, and $100 is in force', d.res && JSON.stringify(d.shows) === '["limits.microDailyUsd"]' && d.sigShows && d.micro === 100, JSON.stringify(d));
  s = await serve(raised);
  check('[shows] ... the next start applies it, nothing held', s.budget?.microDailyUsd === 100 && !/HELD/.test(s.err), (s.err.match(/[^\n]*HELD[^\n]*/) ?? [''])[0].slice(0, 200));
  // the reservation TTL lowered in a change 1.6.0 held and confirmed with 1.5.x (v2, no knows): the TTL is kept, and the
  // next start holds it again (from == to) with a WARNING that says why (1.6.0 re-review P3-1)
  const ttl60 = { ...raised, LEEWAY_RESERVATION_TTL_SECONDS: '60' };
  s = await serve(ttl60);
  const t = script(ttl60, `import fs from 'node:fs'; import crypto from 'node:crypto';
    const O = await import('SRC/ownerstate.js'); const P = await import('SRC/policy.js'); const A = await import('SRC/anchorstore.js');
    ${CANON}
    const { records } = O.readRecords(); const f = O.fold(records);
    const h = [...f.held.values()].at(-1);
    const key = crypto.createPrivateKey(${JSON.stringify(kpem)});
    const sig = crypto.sign(null, Buffer.from(canonical(O.changePayload(h, 'confirm', 2))), key).toString('base64');
    const sigShows = crypto.sign(null, Buffer.from(canonical(O.shownPayload(h))), key).toString('base64');
    const r = { v: 1, at: new Date().toISOString(), kind: 'confirmed', change: h.change, nonce: h.nonce, from: h.from, to: h.to, state: h.state, shows: O.SHOWS, via: 'owner', by: 'cli', proof: { via: 'owner', sig, sigShows } };
    fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n');
    const g = O.fold([...records, r]);
    P.recordEvent('owner_state_changed', { target: g.head, reason: 'confirmed (older version)' });
    A.writeOwnerCopy(P.stateFiles.ledgerLog, [...records, r]);
    console.log(JSON.stringify({ held: h.items, ttl: g.accepted.limits.reservationTtlSeconds ?? 900, how: g.history.at(-1).how }));`);
  check('[shows] a TTL 900 -> 60 change confirmed as 1.5.3 confirms it (v2 and SHOWS, no knows): taken, the TTL kept at 900', t.ttl === 900 && /limits\.reservationTtlSeconds/.test(t.how), JSON.stringify(t));
  s = await serve(ttl60);
  check('[shows] ... the next start holds TTL 60 again (from == to), and the WARNING says it was confirmed with an older version that cannot show the TTL', /HELD \(not applied; confirmed with an older version that cannot show the TTL\): LEEWAY_RESERVATION_TTL_SECONDS 900 -> 60/.test(s.err), (s.err.match(/[^\n]*HELD[^\n]*/) ?? [s.err.slice(-300)])[0].slice(0, 300));
}

/* ---------- a counterparty budget too large to be a number (1.6.0 re-review P2-2) ---------- */
{
  const H = scratch('cp-huge');
  const r = script({ ...H.env, LEEWAY_COUNTERPARTY_LIMITS: `api.example.com=${'9'.repeat(400)},b.example=2` }, `
    const C = await import('SRC/config.js'); const P = await import('SRC/policy.js');
    console.log(JSON.stringify({ errors: C.configErrors.filter((e) => /LEEWAY_COUNTERPARTY_LIMITS/.test(e)).length, cp: Object.keys(P.policy.counterpartyLimits) }));`);
  check('a counterparty budget of 400 digits is a configuration error (never Infinity, never written to the owner state as null)', r.errors === 1 && JSON.stringify(r.cp) === '["b.example"]', JSON.stringify(r));
  // what 1.5.2 records for one: a `tightened` record with the budget as null. 1.5.3 takes it and applies $0
  await serve(H.env);
  const o = script(H.env, `import fs from 'node:fs';
    const O = await import('SRC/ownerstate.js'); const P = await import('SRC/policy.js'); const A = await import('SRC/anchorstore.js');
    const { records } = O.readRecords(); const f = O.fold(records);
    const s = JSON.parse(JSON.stringify(f.accepted)); delete s.limits.microDailyUsd; delete s.limits.microDailyDefault; s.limits.counterpartyLimits = { 'api.example.com': null };
    const r = { v: 1, at: new Date().toISOString(), kind: 'tightened', from: f.acceptedHash, to: O.stateHash(s), state: s };
    fs.appendFileSync(O.ownerStateFile, JSON.stringify(r) + '\\n');
    const g = O.fold([...records, r]);
    P.recordEvent('owner_state_changed', { target: g.head, reason: 'tightened (older version)' });
    A.writeOwnerCopy(P.stateFiles.ledgerLog, [...records, r]);
    const ev = O.evaluateOwnerState(); O.applyOwnerState(ev);
    console.log(JSON.stringify({ taken: g.head !== f.head, cp: P.policy.counterpartyLimits['api.example.com'], d: P.evaluate({ valueUsd: 0.5, merchant: 'api.example.com' }).decision }));`);
  check('a 1.5.2 record with a counterparty budget of null is taken (same head) and applied as $0: a payment there asks the owner', o.taken && o.cp === 0 && o.d === 'needs_approval', JSON.stringify(o));
  const s = await serve(H.env);
  check('... and the server still starts', s.budget != null && !/refusing to start/.test(s.err), s.err.slice(-300));
  // a held change shows such a budget as $0, not $null (review r2, F3-3)
  const v = script(H.env, `const O = await import('SRC/ownerstate.js'); const f = O.fold(O.readRecords().records);
    const b = JSON.parse(JSON.stringify(f.accepted)); b.limits.counterpartyLimits = {};
    console.log(JSON.stringify({ items: O.looser(f.accepted, b) }));`);
  check('... and a held change that drops it reads "$0 -> none"', v.items?.some((i) => i === 'LEEWAY_COUNTERPARTY_LIMITS api.example.com $0 -> none'), JSON.stringify(v));
}

/* ---------- the default micro daily cap moving with a held owner key is said (review r2, F3-5) ---------- */
{
  // a strict install with a Telegram owner chat: an owner key that appears is held, not adopted; the default micro daily
  // cap ($5 without a key, the daily limit with one) moves with it, and the held change says so before it is confirmed
  const H = scratch('key-appears');
  const tg = { ...H.env, LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' };
  const a = script(tg, `const O = await import('SRC/ownerstate.js'); const ev = O.evaluateOwnerState({ write: true }); console.log(JSON.stringify({ micro: ev.accepted.limits.microDailyUsd, mode: ev.accepted.owner.mode }));`);
  const h = script({ ...tg, LEEWAY_OWNER_PUBKEY: pub }, `const O = await import('SRC/ownerstate.js'); const ev = O.evaluateOwnerState({ write: true }); console.log(JSON.stringify({ items: ev.held[0]?.items ?? [], line: ev.held[0] ? O.heldLine(ev.held[0]) : '', micro: ev.effective.limits.microDailyUsd }));`);
  check('a strict install with a Telegram owner chat anchors the $5 default', a.micro === 5 && a.mode === 'strict', JSON.stringify(a));
  check('an owner key that appears is held, and the held change lists the default micro daily cap moving from $5 to the daily limit', h.items?.[0]?.startsWith('an owner key appeared') && h.items.includes('LEEWAY_MICRO_DAILY_USD 5 -> 50 (its default, which follows the owner key)') && h.micro === 5, JSON.stringify(h));
}

/* ---------- two processes sharing a ledger: a decision taken after waiting for the ledger lock (1.5.3) ---------- */
// A hold another process opens while this one waits for the ledger lock is stamped later than the `now` read before the
// wait; the decision under the lock must still count it (micro daily cap, daily limit, counterparty budget, Safe hourly cap).
for (const [label, limits, why] of [
  ['micro daily cap', { LEEWAY_DAILY_LIMIT_USD: '5', LEEWAY_PER_TX_LIMIT_USD: '1', LEEWAY_MICRO_ALLOWANCE_USD: '0.5', LEEWAY_MICRO_DAILY_USD: '0.6', LEEWAY_REQUIRE_APPROVAL: 'true' }, /micro daily cap/],
  ['daily limit', { LEEWAY_DAILY_LIMIT_USD: '0.6', LEEWAY_PER_TX_LIMIT_USD: '1', LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_REQUIRE_APPROVAL: 'false' }, /daily budget/],
]) {
  const H = scratch(`lockwait-${label.replace(/ /g, '-')}`);
  const env = { ...H.env, ...limits, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_HARD_CAP_USD: '5', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_NEW_RECIPIENT: 'off', LEEWAY_COUNTERPARTY_LIMITS: 'cp.example=0.6' };
  const r = script(env, `
    import fs from 'node:fs';
    import { spawn } from 'node:child_process';
    const P = await import('SRC/policy.js');
    const claimsFile = process.env.HOME + '/.leeway-mcp/ledger.claims.json';
    const claims = () => { try { return JSON.parse(fs.readFileSync(claimsFile, 'utf8')).claims; } catch { return []; } };
    const out = {};
    const prior = P.evaluate({ valueUsd: 0.4, merchant: 'api.example' });
    out.prior = prior.decision;
    // a real wait: a second process holds the ledger lock, reserves $0.40 (stamped after this one's now) and lets go
    const holder = process.argv[1] + '.holder.mjs';
    fs.writeFileSync(holder, "const P = await import('SRC/policy.js'); P.withLock(() => { process.stdout.write('held\\\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); const r = P.reserveSpend(P.evaluate({ valueUsd: 0.4, merchant: 'api.example' }), 0.4); process.stdout.write((r.claim ? 'claimed' : 'refused') + '\\\\n'); });");
    const h = spawn(process.execPath, [holder], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
    let hout = '';
    const closed = new Promise((ok) => h.on('close', ok));
    await new Promise((ok) => h.stdout.on('data', (d) => { hout += d; if (/held/.test(hout)) ok(); }));
    const asked = Date.now();
    const w = P.reserveSpend(prior, 0.4);
    out.waitedMs = Date.now() - asked;
    await closed;
    out.holder = hout.trim().split(/\\s+/).at(-1);
    out.waited = { claim: Boolean(w.claim), decision: w.policy?.decision, reasons: w.policy?.reasons };
    for (const c of claims()) P.releaseClaim(c.id);
    // the same with a now read before another reservation was made (the form the hands-on review reproduced)
    const t0 = Date.now() - 50;
    const tA = Date.now();
    const a = P.reserveSpend(prior, 0.4, tA);
    const b = P.reserveSpend(prior, 0.4, t0);
    out.stale = { a: Boolean(a.claim), b: Boolean(b.claim), decision: b.policy?.decision };
    out.stamp = claims().find((c) => c.id === a.claim)?.at === tA; // a hold keeps the time it was asked with
    for (const c of claims()) P.releaseClaim(c.id);
    // an intent mandate's reservation: the counterparty budget (never waived) sees the hold opened meanwhile
    const cpPrior = P.evaluate({ valueUsd: 0.4, merchant: 'cp.example' });
    const t1 = Date.now() - 50;
    const c1 = P.reserveSpend(cpPrior, 0.4, Date.now());
    const m = P.claimMandate({ prior: cpPrior, valueUsd: 0.4, now: t1, pick: () => ({ mandate: 'MTEST', reason: 'covered' }) });
    out.mandate = { first: Boolean(c1.claim), claim: Boolean(m.claim), why: m.refused?.[0]?.why ?? '' };
    for (const c of claims()) P.releaseClaim(c.id);
    // a Safe proposal slot: the hourly cap counts a proposal recorded after this one's now
    const safe = '0x' + '5'.repeat(40);
    const t2 = Date.now() - 50;
    P.recordSafeProposal({ safeTxHash: '0x' + 'ab'.repeat(32), safe, chain: 'base', nonce: 0, usd: 0, decision: 'allow', now: Date.now() });
    const s = P.reserveSafeProposal({ safe, chain: 'base', onchainNonce: 1, maxPerHour: 1, now: t2 });
    out.safe = s.refused ? 'refused' : 'slot';
    if (s.slot) P.releaseSafeSlot(s.slot);
    out.verified = P.verifyLedger().ok;
    console.log(JSON.stringify(out));`);
  check(`[${label}] the first $0.40 is allowed`, r.prior === 'allow', JSON.stringify(r).slice(0, 400));
  check(`[${label}] a reservation decided after waiting for the ledger lock sees the $0.40 hold another process opened meanwhile: $0.80 against $0.60 is not reserved`, r.holder === 'claimed' && r.waitedMs >= 300 && r.waited?.claim === false && r.waited.decision === 'needs_approval' && r.waited.reasons.some((x) => why.test(x)), JSON.stringify(r).slice(0, 600));
  check(`[${label}] ... and with a now read before the other hold was opened`, r.stale?.a === true && r.stale.b === false && r.stale.decision === 'needs_approval', JSON.stringify(r.stale));
  check(`[${label}] ... a hold keeps the time it was asked with`, r.stamp === true, JSON.stringify(r).slice(0, 300));
  check(`[${label}] ... an intent mandate's reservation counts it against the counterparty budget too`, r.mandate?.first === true && r.mandate.claim === false && /never waives:.*above daily budget for cp\.example/.test(r.mandate.why), JSON.stringify(r.mandate));
  check(`[${label}] ... a Safe proposal slot counts a proposal recorded meanwhile against the hourly cap`, r.safe === 'refused', JSON.stringify(r).slice(0, 300));
  check(`[${label}] ... the ledger verifies`, r.verified === true);
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} of ${passed + failed} micro daily cap checks FAILED` : `\nall ${passed} micro daily cap checks passed`);
process.exit(failed ? 1 : 0);
