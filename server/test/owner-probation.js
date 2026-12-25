// Owner trust and probation (1.9.0, ownertrust.js and probation.js). The first owner key of an install that started
// without one and without a Telegram owner chat is adopted, as before, but "unconfirmed" and on probation: it approves and
// tightens, but cannot loosen (limits, chains, large grants and sessions, mandates, tool mappings, the micro daily cap).
// Nothing that key, or anything local, lifts probation: only a Confirm press in a Telegram owner chat anchored BEFORE the
// key appeared (backed by a ledger entry), a fresh state folder set up by a person, or LEEWAY_OWNER=self (self-declared).
// Keys adopted before 1.9.0 keep working, labelled unconfirmed (Q1). The owner state chain is unchanged: an older Leeway
// on the same state folder still starts (and, being older, does not apply probation: documented).
//
// The hands-on review of the 1.9.0 draft found ways off probation; each has a regression check here, marked with its
// finding (P1-1 .. P1-5, P2-1, P2-2).
//
// Offline; every run uses its own scratch HOME with the default state paths. With LEEWAY_TEST_OLDER_180 naming an older
// server folder (src/index.js and its node_modules, e.g. a 1.8.0 checkout), that server starts on a 1.9.0 state folder too.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-probation-'));
const SRC = path.resolve('src');
const OLDER = process.env.LEEWAY_TEST_OLDER_180 || null;
// Telegram is a local mock (no network): test/fixtures/tg-mock.mjs, its state in TG_MOCK_STATE
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const PASS = 'correct horse battery staple';
const TG = { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' };
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE'));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', TG_MOCK_STATE: path.join(h, 'tg-mock.json'), ...extra } };
}
// runs code in a fresh process with `env` (modules read their settings at import); returns the last JSON line
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env, encoding: 'utf8', timeout: 90000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
const cli = (env, ...args) => spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', ...args], { env, encoding: 'utf8', timeout: 90000, input: '' });
async function serve(env, entry = 'src/index.js') {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, entry], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'owner-probation', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, budget: JSON.parse(r.content[0].text) };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
}
const ownerRecords = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ledgerKinds = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).kind); } catch { return []; } };
const makeKey = (H, file = null) => script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)}${file ? `, ${JSON.stringify(file)}` : ''})));`);
const heldId = (err) => (err.match(/owner change (C[0-9A-F]{16}) HELD/) ?? [])[1] ?? null;
const sentTg = (E) => { try { return JSON.parse(fs.readFileSync(E.TG_MOCK_STATE, 'utf8')).calls.filter((c) => c.method === 'sendMessage'); } catch { return []; } };
// the owner state applied as a server applies it (evaluate, then the trust), in a script
const APPLY = `
  const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js'); const PR = await import('SRC/probation.js');
  const W = await import('SRC/owner.js'); const P = await import('SRC/policy.js');
  const ev = O.evaluateOwnerState(); const t = T.applyOwnerStateWithTrust(ev);
  const out = { trust: PR.ownerTrustNow(), onProbation: PR.onProbation(), perTx: P.policy.perTxLimitUsd, daily: P.policy.dailyLimitUsd, micro: P.microDailyCapUsd() };
`;
// approvals of $v, requested as the executor requests them (approvals.json and the ledger's approval_requested entry, which
// probation reads the value from), decided with the owner key, then checked for use (what execute.js asks before it pays)
const REQUEST = `
  const request = (A, P, v, params, cp, extra = {}) => { const a = A.createApproval({ kind: 'send_transaction', params, summary: 'pay $' + v, valueUsd: v, reasons: ['test'], counterparty: cp, ...extra }); P.recordEvent('approval_requested', { approval: a.id, usd: Number(v) || 0, ...(v == null && { unpriced: true }), counterparty: cp, expiresAt: a.expires_at, reasons: ['test'] }); return a; };
`;
const APPROVE = `${REQUEST}
  const A = await import('SRC/approvals.js');
  const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
  const approve = (v) => { const params = { to: '0x' + '3'.repeat(40), value: String(v), n: Math.random() }; const a = request(A, P, v, params, '0x' + '3'.repeat(40)); A.decide(a.id, 'approve', 'cli', { signer: key }); return A.checkApproval(a.id, params); };
`;
// decideChange with the owner key, around the CLI (what an agent with the key file and passphrase can do)
const CONFIRM_WITH_KEY = (id, file = null) => `
  const O = await import('SRC/ownerstate.js'); const W = await import('SRC/owner.js');
  const key = ${file ? `W.unlockKeyFile(${JSON.stringify(PASS)}, ${JSON.stringify(file)})` : `W.unlockOwnerKey(${JSON.stringify(PASS)})`};
  try { O.decideChange(${JSON.stringify(id ?? 'C0')}, { signer: key, by: 'cli' }); console.log(JSON.stringify({ ok: true })); } catch (e) { console.log(JSON.stringify({ ok: false, e: e.message })); }`;
// a key_confirmed record and its owner_key_confirmed ledger entry, computed by hand from the bot token (what anything that
// reads the client config can compute), for the key in force
const FORGE = `
  const crypto = await import('node:crypto'); const fs = await import('node:fs');
  const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? '{' + Object.keys(v).sort().map((x) => JSON.stringify(x) + ':' + canonical(v[x])).join(',') + '}' : JSON.stringify(v ?? null));
  const tt = T.ownerTrust(); const issued = Math.floor(Date.now() / 1000).toString(36);
  const tg = O.telegramIdentity();
  const k = crypto.createHmac('sha256', 'leeway-owner-telegram-v1').update(process.env.LEEWAY_TELEGRAM_BOT_TOKEN).digest();
  const sig = crypto.createHmac('sha256', k).update(canonical(T.keyConfirmPayload({ key: tt.key, base: tt.base, telegram: tg, issued }))).digest('base64');
  const digest = crypto.createHash('sha256').update('leeway-key-confirm-sig:' + sig).digest('hex').slice(0, 16);
  const target = T.keyTag(tt.key) + '-' + T.confirmTag(tt.key, tt.base, issued);
  const withLedger = FORGE_LEDGER;
  if (withLedger) P.recordEvent('owner_key_confirmed', { target, by: 'telegram:owner', reason: 'sig ' + digest + ': owner key confirmed in the Telegram owner chat' });
  fs.appendFileSync(T.trustFile, JSON.stringify({ v: 2, at: new Date().toISOString(), kind: 'key_confirmed', key: tt.key, base: tt.base, issued, via: 'telegram', telegram: tg, sig, by: 'telegram:owner' }) + '\\n');
  const after = T.ownerTrust();
  out.forged = { label: after.label, probation: after.probation };`;

/* ---------- an owner key adopted after the first start: unconfirmed, on probation ---------- */
const H = scratch('adopt');
let pub = null;
{
  let s = await serve(H.env);
  check('first start without an owner key or Telegram: anchored, $5 micro daily cap, no owner key', s.budget?.microDailyUsd === 5 && ownerRecords(H)[0]?.kind === 'anchor', JSON.stringify(s.budget ?? s.err).slice(0, 200));
  check('P2-1: 1.9.0 marks the state folder it saw in the hash-chained ledger (owner_trust_seen), not only in a file', ledgerKinds(H).includes('owner_trust_seen'), ledgerKinds(H).join(' '));
  check('P2-1: ... written after the first start anchored, so a fresh folder anchors on an empty ledger (not "on a used ledger")', ownerRecords(H)[0]?.onUsedLedger !== true);
  const k = makeKey(H);
  pub = k.publicKey;
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: pub };
  s = await serve(H.pin);
  const recs = ownerRecords(H);
  check('the agent (or a person) creates an owner key and restarts: it is adopted, marked probation: true', recs.some((r) => r.kind === 'adopted' && r.probation === true), recs.map((r) => r.kind).join(' '));
  check('... the start says it: WARNING owner unconfirmed (probation)', /WARNING: owner unconfirmed \(probation\)/.test(s.err), (s.err.match(/WARNING: owner[^\n]*/) ?? [s.err.slice(-300)])[0].slice(0, 200));
  check('... the adoption WARNING says nothing that existed before it can confirm it, and what lifts probation', /Nothing that existed before it can confirm it, so it stays on probation until you run `leeway-mcp setup`/.test(s.err));
  check('... my_budget names it: owner.label unconfirmed, probation true, no confirm_in', s.budget?.owner?.label === 'unconfirmed' && s.budget?.owner?.probation === true && s.budget?.owner?.confirm_in === undefined, JSON.stringify(s.budget?.owner ?? null).slice(0, 200));
  check('... the micro daily cap does not move to the daily limit: $5 stays in force (the chain records $20)', s.budget?.microDailyUsd === 5 && recs.some((r) => r.kind === 'adopted' && r.state.limits.microDailyUsd === 20), `${s.budget?.microDailyUsd}`);
  check('P2-2: no owner channel is configured, so no alert reached one and none is recorded (the next start tries again)', !ledgerKinds(H).includes('owner_alert_sent'), ledgerKinds(H).filter((x) => /owner_/.test(x)).join(' '));
}
{
  const r = script(H.pin, `${APPLY}${APPROVE}
    out.big = approve(15); out.over = approve(5.5); out.small = approve(4);
    // a grant above the per-transaction limit counts for nothing; one within it counts
    P.createGrant({ counterparty: '0x' + '4'.repeat(40), maxUsdTotal: 15, hours: 1, createdVia: 'cli', signer: key });
    P.createGrant({ counterparty: '0x' + '5'.repeat(40), maxUsdTotal: 4, hours: 1, createdVia: 'cli', signer: key });
    out.grants = P.listGrants().map((g) => ({ cp: g.counterparty, status: g.status, why: g.why ?? null, notCounted: g.notCounted ?? null }));
    // an intent mandate signed with the key counts for nothing
    const ip = { t: 'leeway-intent', v: 1, id: 'I1', scopeHash: 'x', validFrom: 'a', validUntil: 'b' };
    out.intent = W.verifyProof(ip, W.proofFor(key, ip));
    const C = await import('SRC/content.js');
    out.card = C.approvalLines({ id: 'ABCDEF0123456789', summary: 's', value_usd: 3, expires_at: new Date().toISOString() }).join('\\n');
    // P1-4: six $4 approvals used one after the other, none settled yet: each use reserves its value against the daily
    // limit under the ledger lock, so the sixth ($24 > $20) is refused
    out.race = [];
    for (let i = 0; i < 6; i++) {
      const params = { to: '0x' + '6'.repeat(40), value: '4', n: i };
      const a = request(A, P, 4, params, '0x' + '6'.repeat(40));
      A.decide(a.id, 'approve', 'cli', { signer: key });
      const use = { usd: 4 };
      const why = A.consume(a.id, params, null, use);
      out.race.push(why ? String(why).slice(0, 200) : use.claim ? 'claimed' : 'used-unclaimed');
    }
    console.log(JSON.stringify(out));`);
  check('in force on probation: per-tx $5, daily $20, micro $5', r.perTx === 5 && r.daily === 20 && r.micro === 5 && r.onProbation === true, JSON.stringify(r).slice(0, 300));
  check('an approval above the per-transaction limit signed with the unconfirmed key cannot be used', /cannot be used: \$15 is above the per-transaction limit \(\$5\)[^]*unconfirmed/.test(String(r.big)), String(r.big).slice(0, 200));
  check('... nor one just above it', /above the per-transaction limit/.test(String(r.over)), String(r.over).slice(0, 120));
  check('an approval within the limits in force can be used', r.small === null, String(r.small));
  const gBig = r.grants?.find((g) => g.cp === '0x' + '4'.repeat(40)), gSmall = r.grants?.find((g) => g.cp === '0x' + '5'.repeat(40));
  check('a $15 grant signed with the unconfirmed key counts for nothing (unsigned)', gBig?.status === 'unsigned', JSON.stringify(gBig));
  check('... a $4 grant (within the per-transaction limit) is active', gSmall?.status === 'active', JSON.stringify(gSmall));
  // hands-on review of the release head, P3-2: the $15 grant is signed; `grants` says it does not count, not "unsigned"
  check('release P3-2: the $15 grant is marked signed, not counted (probation), with why', gBig?.notCounted === 'probation' && /a grant of \$15 is above the per-transaction limit \(\$5\)/.test(String(gBig?.why)), JSON.stringify(gBig).slice(0, 300));
  const gl = cli(H.pin, 'grants');
  const bigLine = gl.stdout.split('\n').find((l) => l.includes('4'.repeat(40))) ?? '';
  check('release P3-2: `grants` lists it as "signed, not counted (probation)", not unsigned', /signed, not counted \(probation\)/.test(bigLine) && !/unsigned/.test(bigLine) && /above the per-transaction limit \(\$5\)/.test(gl.stdout), gl.stdout.slice(0, 600));
  // `grant` and `session start` above what the key can authorize are refused before the passphrase (as `team sign`)
  // RT1-4 (red team 1.9.0 pass 1): `key export` / `key remove` (the agent key in the OS keystore) are owner actions: the
  // passphrase of a key on probation does not unlock them, refused before anything is asked or read
  const kxFile = path.join(H.h, 'agent-key-export.json');
  const kx = cli({ ...H.pin, LEEWAY_AGENT_KEY_STORE: 'os' }, 'key', 'export', '--to-file', kxFile);
  check('RT1-4: `key export` with the owner key on probation is refused before the passphrase (exit 1, nothing written)', kx.status === 1 && /^key export refused: the owner key is unconfirmed \(1\.9\.0 probation/.test(kx.stderr) && !/passphrase \(/i.test(kx.stderr) && !fs.existsSync(kxFile), kx.stderr.slice(0, 300));
  const kr = cli({ ...H.pin, LEEWAY_AGENT_KEY_STORE: 'os' }, 'key', 'remove');
  check('RT1-4: ... and `key remove` too', kr.status === 1 && /^key remove refused: the owner key is unconfirmed/.test(kr.stderr), kr.stderr.slice(0, 300));
  const ks = cli({ ...H.pin, LEEWAY_AGENT_KEY_STORE: 'os' }, 'key', 'status');
  check('RT1-4: ... `key status` still runs (reads only)', !/refused: the owner key is unconfirmed/.test(ks.stderr), ks.stderr.slice(0, 300));
  const g15 = cli(H.pin, 'grant', 'api.example2.com', '15', '1');
  check('release P3-2: `grant` of $15 on probation is refused before the passphrase (exit 1, nothing recorded)', g15.status === 1 && /^grant refused: a grant of \$15 is above the per-transaction limit in force \(\$5\), and the owner key is unconfirmed \(1\.9\.0 probation/.test(g15.stderr) && !/passphrase/i.test(g15.stderr.split('refused')[0]) && !cli(H.pin, 'grants').stdout.includes('api.example2.com'), g15.stderr.slice(0, 300));
  const s15 = cli(H.pin, 'session', 'start', '--budget', '15', '--per-payment', '5', '--merchant', 'api.example2.com', '--hours', '1');
  check('release P3-2: `session start --budget 15` on probation is refused before the passphrase', s15.status === 1 && /^session start refused: a budget session of \$15 is above the per-transaction limit in force \(\$5\)/.test(s15.stderr), s15.stderr.slice(0, 300));
  // the limit in force is the server's: a $15 grant is refused even when this command's own setting says $25 per transaction
  const gEnv = cli({ ...H.pin, LEEWAY_PER_TX_LIMIT_USD: '25' }, 'grant', 'api.example2.com', '15', '1');
  check('release P3-2: ... also when the command runs with a looser per-transaction setting (the probation bound applies)', gEnv.status === 1 && /^grant refused: a grant of \$15 is above the per-transaction limit in force \(\$5\)/.test(gEnv.stderr), gEnv.stderr.slice(0, 300));
  const g4 = cli(H.pin, 'grant', 'api.example2.com', '4', '1');
  check('release P3-2: a $4 grant is not refused for probation: it goes on to the passphrase (refused here only for want of a terminal)', g4.status === 1 && !/refused: a grant of/.test(g4.stderr) && /read from a terminal only/.test(g4.stderr), g4.stderr.slice(0, 300));
  check('an intent mandate signed with the unconfirmed key counts for nothing', r.intent === false, JSON.stringify(r.intent));
  check('the approval card says the owner key is unconfirmed (probation)', /Owner key: unconfirmed \(probation\)/.test(String(r.card)), String(r.card).slice(-200));
  check('P1-4: approvals used back to back reserve their value: five $4 uses are claimed, the sixth is refused (daily limit)', Array.isArray(r.race) && r.race.slice(0, 5).every((x) => x === 'claimed') && /daily limit/.test(String(r.race[5])), JSON.stringify(r.race).slice(0, 400));
}
{
  // P1-4: grants within the per-transaction limit, stacked past the daily limit (own folder: the claims above stay in flight)
  const G = scratch('grants', { LEEWAY_MAX_TX_PER_HOUR: '1000' });
  await serve(G.env);
  const k = makeKey(G);
  const pin = { ...G.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  await serve(pin);
  const r = script(pin, `${APPLY}
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    const m = 'api.shop.example';
    for (let i = 0; i < 20; i++) P.createGrant({ counterparty: m, maxUsdTotal: 5, hours: 24, createdVia: 'cli', signer: key });
    let allowed = 0, last = null;
    for (let i = 0; i < 30; i++) {
      const e = P.evaluate({ valueUsd: 5, merchant: m });
      last = e;
      if (e.decision !== 'allow') break;
      P.record({ valueUsd: 5, counterparty: m, memo: 'g' + i, ...(e.grant && { grant: e.grant }), policy: e });
      allowed++;
    }
    out.allowed = allowed; out.lastDecision = last?.decision; out.lastReasons = last?.reasons;
    console.log(JSON.stringify(out));`);
  check('P1-4: twenty $5 grants signed on probation cover spends only up to the $20 daily limit (four spends)', r.allowed === 4 && r.lastDecision !== 'allow' && /1\.9\.0 probation[^"]*daily limit/.test(JSON.stringify(r.lastReasons)), JSON.stringify(r).slice(0, 400));
}
{
  // a loosening: held as before; on probation nothing confirms it with the key, in the CLI or around it
  const loose = { ...H.pin, LEEWAY_DAILY_LIMIT_USD: '100' };
  let s = await serve(loose);
  const id = heldId(s.err);
  check('raising the daily limit is held (as since 1.5.2)', Boolean(id) && s.budget?.dailyLimitUsd === 20, (s.err.match(/WARNING: owner change[^\n]*/) ?? [''])[0].slice(0, 200));
  const line = (s.err.match(/WARNING: owner change C[^\n]*/) ?? [''])[0];
  check('P3: the held-change advice on probation does not send the owner to `owner-key confirm`, and says what works', /on probation/.test(line) && !/confirm it with `(?:npx -y )?leeway-mcp(?:@[0-9.]+)? owner-key confirm/.test(line) && /leeway-mcp setup/.test(line), line.slice(0, 400));
  const c = cli(loose, 'owner-key', 'confirm', id ?? 'C0');
  check('`owner-key confirm` with the unconfirmed key refuses a loosening (before any passphrase prompt)', c.status !== 0 && /not confirmed: the owner key is unconfirmed \(1\.9\.0 probation/.test(c.stderr), c.stderr.slice(0, 300));
  const r = script(loose, CONFIRM_WITH_KEY(id));
  check('P1-2: decideChange itself refuses a loosening signed with the unconfirmed key (around the CLI)', r.ok === false && /not confirmed: the owner key is unconfirmed/.test(String(r.e)) && !ownerRecords(H).some((x) => x.kind === 'confirmed' && x.state?.limits?.dailyLimitUsd === 100), JSON.stringify(r).slice(0, 300));
  s = await serve(loose);
  check('... the daily limit in force stays $20', s.budget?.dailyLimitUsd === 20, JSON.stringify(s.budget?.dailyLimitUsd));
  const d = cli(loose, 'doctor');
  const D = `${d.stdout}${d.stderr}`;
  check('doctor: an "owner trust" row says unconfirmed (probation)', /owner trust[^\n]*unconfirmed \(probation\)/.test(D), (D.match(/[^\n]*owner trust[^\n]*/) ?? [''])[0].slice(0, 200));
  check('P3: ... and its advice is what works (setup on a fresh state folder, or LEEWAY_OWNER=self), not pairing a chat now', /nothing on this machine can confirm this key/.test(D) && !/pair a Telegram owner chat \(`leeway-mcp init`, step 4\), restart, then press Confirm/.test(D));
  // hands-on review of the release head, P3-1: doctor shows the limits a server applies on probation (as my_budget), and
  // the value set beside them, not applied
  const pl = (D.match(/^.*policy limits.*$/m) ?? [''])[0];
  check('release P3-1: doctor\'s policy limits row shows the daily limit in force ($20), the $100 set beside it, not applied', /^\s*! policy limits\s+daily \$20\.00 · per-tx \$5\.00 .* · set: daily \$100\.00, not applied: the owner key is on probation/.test(pl), pl);
  const os1 = (D.match(/^.*✓ owner state +anchored.*$/m) ?? [''])[0];
  check('release P3-1: the owner state row says in force what the server applies on probation (micro ≤ $5/day), the recorded state beside it', /in force: [^(]*micro \$1 \(≤ \$5\/day\)[^]*\(on probation; as recorded: [^]*≤ \$20\/day[^]*not applied while the owner key is unconfirmed\)/.test(os1) && s.budget?.microDailyUsd === 5, os1.slice(0, 500));
  const sh = cli(loose, 'owner-key', 'show');
  check('`owner-key show` prints the owner trust line', /owner: unconfirmed \(probation\)/.test(sh.stdout), sh.stdout.slice(0, 300));
  const ch = cli(loose, 'owner-key', 'changes');
  check('`owner-key changes` shows the bound limits in force ($20/day) and the trust line', /in force:[^\n]*\$20/.test(ch.stdout) && /owner: unconfirmed \(probation\)/.test(ch.stdout), ch.stdout.slice(0, 400));
  // tightening still works at once
  s = await serve({ ...loose, LEEWAY_DAILY_LIMIT_USD: '15' });
  check('tightening with the unconfirmed key applies at once ($15/day)', s.budget?.dailyLimitUsd === 15, JSON.stringify(s.budget?.dailyLimitUsd));
  H.cur = { ...loose, LEEWAY_DAILY_LIMIT_USD: '15' };
}
{
  // verified statement and export manifest carry the label
  const r = script(H.cur, `${APPLY}
    const V = await import('SRC/verified.js'); const VC = await import('SRC/verified-core.js');
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    const st = await V.issueStatement({ signer: key });
    out.owner = st.envelope.payload.approval.owner; out.shape = VC.shapeErrors(st.envelope); out.summary = VC.summarize(st.envelope.payload);
    const bad = JSON.parse(JSON.stringify(st.envelope)); bad.payload.approval.owner = { label: 'trusted', probation: false };
    out.badShape = VC.shapeErrors(bad);
    const X = await import('SRC/ledgerexport.js');
    const e = X.exportLedger({ format: 'json' });
    const m = X.signManifest(X.buildManifest(e.export, e.data, { format: 'json', owner: { label: out.trust.label, probation: out.trust.probation } }), null);
    const v = await X.verifyExportManifest(m, e.data, { allowUnpinned: true });
    out.manifestOwner = m.payload.owner; out.ownerCheck = v.checks.find((c) => c.id === 'owner');
    console.log(JSON.stringify(out));`);
  check('the verified statement carries approval.owner {label: unconfirmed, probation: true} and still passes the shape check', r.owner?.label === 'unconfirmed' && r.owner?.probation === true && Array.isArray(r.shape) && r.shape.length === 0, JSON.stringify(r).slice(0, 400));
  check('... its one-line summary says the owner key is unconfirmed (probation)', /owner key unconfirmed \(probation/.test(String(r.summary)), String(r.summary).slice(0, 300));
  check('... an unknown owner label is a shape error', r.badShape?.some?.((e) => /approval\.owner/.test(e)), JSON.stringify(r.badShape));
  check('the export manifest carries the label; verify-export warns about it', r.manifestOwner?.label === 'unconfirmed' && r.ownerCheck?.status === 'warn' && /unconfirmed/.test(r.ownerCheck.detail), JSON.stringify(r.ownerCheck));
}
{
  // P1-5: an upstream mapping signed with the unconfirmed key can only hold or deny
  const UPF = path.join(H.h, 'upstreams-test.json');
  const r = script({ ...H.cur, LEEWAY_UPSTREAMS_FILE: UPF }, `${APPLY}
    const U = await import('SRC/upstreams.js');
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    U.addUpstream({ name: 'w', command: 'node', args: ['x.mjs'], trust_read_only_hint: true, tools: { send: { class: 'read' }, burn: { class: 'deny' } } }, { signer: key });
    const L = U.loadUpstreams();
    const e = L.upstreams.find((x) => x.name === 'w');
    out.send = e && U.classify(e, 'send').class; out.burn = e && U.classify(e, 'burn').class;
    out.hinted = e && U.classify(e, 'other', { name: 'other', annotations: { readOnlyHint: true } }).class;
    console.log(JSON.stringify(out));`);
  check('P1-5: a tool the unconfirmed key mapped as read is held; a deny stays a deny; the read-only hint does not count', r.send === 'hold' && r.burn === 'deny' && r.hinted === 'unmapped', JSON.stringify(r).slice(0, 300));
}

/* ---------- P1-1: a Telegram owner chat paired after the key does not confirm it ---------- */
{
  const E = { ...H.cur, ...TG };
  let s = await serve(E);
  const id = heldId(s.err);
  check('a Telegram owner chat appearing is held (as since 1.5.2)', Boolean(id), (s.err.match(/WARNING: owner change[^\n]*/) ?? [s.err.slice(-300)])[0].slice(0, 240));
  // the unconfirmed key may confirm that change (it only adds a channel), but the chat decides like the key
  const r0 = script(E, `
    const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js');
    const ev = O.evaluateOwnerState(); T.applyOwnerStateWithTrust(ev, { limits: false });
    console.log(JSON.stringify({ may: T.probationMayConfirm(O.heldChange(ev, ${JSON.stringify(id ?? 'C0')})) }));`);
  const rc = script(E, CONFIRM_WITH_KEY(id));
  check('... the unconfirmed key may confirm a new Telegram owner chat (probationMayConfirm)', r0.may === true && rc.ok === true, JSON.stringify({ r0, rc }).slice(0, 200));
  s = await serve(E);
  check('P1-1: no Confirm button is sent for the key: the chat was paired after the key appeared', !sentTg(E).some((c) => /"kc:/.test(JSON.stringify(c))), JSON.stringify(sentTg(E).map((c) => JSON.stringify(c).slice(0, 80))).slice(0, 300));
  check('P1-1: my_budget: still on probation, telegram_paired_after_key, no confirm_in', s.budget?.owner?.probation === true && s.budget?.owner?.telegram_paired_after_key === true && s.budget?.owner?.confirm_in === undefined, JSON.stringify(s.budget?.owner ?? s.err.slice(-300)).slice(0, 300));
  const r1 = script(E, `${APPLY}
    const tt = T.ownerTrust(); const m = T.keyConfirmMessage(tt);
    const [op, kid, tag, issued] = m.reply_markup.inline_keyboard[0][0].callback_data.split(':');
    out.res = T.decideKeyByTelegram(op, kid, tag, { issued, evaluate: () => O.evaluateOwnerState() });
    out.after = T.ownerTrust().label;
    console.log(JSON.stringify(out));`);
  check('P1-1: decideKeyByTelegram (a press, or a script) in the late chat confirms nothing', /^Not confirmed: this Telegram owner chat was paired after/.test(String(r1.res)) && r1.after === 'unconfirmed', JSON.stringify(r1).slice(0, 300));
  const r2 = script(E, `${APPLY}${FORGE.replace('FORGE_LEDGER', 'true')} console.log(JSON.stringify(out));`);
  check('P1-1: a key_confirmed record with a valid attestation AND a hand-written ledger entry confirms nothing (the chat is not from before the key)', r2.forged?.label === 'unconfirmed' && r2.forged?.probation === true, JSON.stringify(r2).slice(0, 300));
  // a loosening decided in the late chat: bounded like the key (P1-2 for the Telegram signer)
  const looseTg = { ...E, LEEWAY_DAILY_LIMIT_USD: '100' };
  s = await serve(looseTg);
  const id2 = heldId(s.err);
  const r3 = script(looseTg, `${APPLY}
    try { O.decideChange(${JSON.stringify(id2 ?? 'C0')}, { signer: 'telegram', by: 'telegram:x' }); out.ok = true; } catch (e) { out.ok = false; out.e = e.message; }
    console.log(JSON.stringify(out));`);
  check('P1-2: a loosening confirmed from the late Telegram chat is refused (it decides like the key)', r3.ok === false && /paired after the key appeared/.test(String(r3.e)), JSON.stringify(r3).slice(0, 300));
  H.tg = E;
}

/* ---------- a Telegram owner chat anchored BEFORE the key: Confirm lifts probation ---------- */
{
  // the owner had the opt-out and a Telegram owner chat; an owner key appears later: on probation, confirmable there
  // an explicit micro daily cap: its default moves with an owner key, which would be a held loosening here
  const O = scratch('tgfirst', { ...TG, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_MICRO_DAILY_USD: '5' });
  await serve(O.env);
  const k = makeKey(O);
  const { LEEWAY_UNKEYED_OWNER, ...noOpt } = O.env;
  const E = { ...noOpt, LEEWAY_OWNER_PUBKEY: k.publicKey };
  let s = await serve(E);
  check('a key added after the opt-out (Telegram owner chat anchored before it): unconfirmed, on probation, confirm_in telegram', s.budget?.owner?.label === 'unconfirmed' && s.budget?.owner?.probation === true && s.budget?.owner?.confirm_in === 'telegram', JSON.stringify(s.budget?.owner ?? s.err.slice(-300)).slice(0, 300));
  const msgs = sentTg(E).filter((c) => /confirm your owner key/.test(JSON.stringify(c)));
  check('the start sends that chat a Confirm / Not mine message (four-part buttons, they expire)', msgs.length === 1 && /"kc:[0-9A-F]{16}:[0-9a-f]{12}:[0-9a-z]+"/.test(JSON.stringify(msgs[0])), JSON.stringify(msgs.map((c) => JSON.stringify(c).slice(0, 120))).slice(0, 300));
  check('P2-2: ... and records it in the ledger only after the send went out', ledgerKinds(O).includes('owner_alert_sent'));
  await serve(E);
  check('... at most once a day: another start does not send it again', sentTg(E).filter((c) => /confirm your owner key/.test(JSON.stringify(c))).length === 1);
  const rf = script(E, `${APPLY}${FORGE.replace('FORGE_LEDGER', 'false')} console.log(JSON.stringify(out));`);
  check('P1-1: a key_confirmed record with a valid attestation but no ledger entry confirms nothing (the trust file alone never confirms)', rf.forged?.label === 'unconfirmed' && rf.forged?.probation === true, JSON.stringify(rf).slice(0, 300));
  const r = script(E, `${APPLY}
    const tt = T.ownerTrust();
    const parts = (m, row) => m.reply_markup.inline_keyboard[row][0].callback_data.split(':');
    const now = Date.now();
    const m1 = T.keyConfirmMessage(tt, { now: now - 5000 });
    const [, id1, tag1, iss1] = parts(m1, 0);
    const [kn, nid, ntag, niss] = parts(m1, 1);
    out.wrongTag = T.decideKeyByTelegram('kc', id1, 'ffffffffffff', { issued: iss1, evaluate: () => O.evaluateOwnerState() });
    out.no = T.decideKeyByTelegram(kn, nid, ntag, { issued: niss, evaluate: () => O.evaluateOwnerState() });
    out.yesAfterNo = T.decideKeyByTelegram('kc', id1, tag1, { issued: iss1, evaluate: () => O.evaluateOwnerState() });
    const old = T.keyConfirmMessage(tt, { now: now - 49 * 3600_000 });
    const [, id0, tag0, iss0] = parts(old, 0);
    out.expired = T.decideKeyByTelegram('kc', id0, tag0, { issued: iss0, evaluate: () => O.evaluateOwnerState() });
    out.still = T.ownerTrust().label;
    const m2 = T.keyConfirmMessage(tt, { now });
    const [, id2, tag2, iss2] = parts(m2, 0);
    out.yes = T.decideKeyByTelegram('kc', id2, tag2, { issued: iss2, evaluate: () => O.evaluateOwnerState() });
    out.after = PR.ownerTrustNow(); out.onProbationAfter = PR.onProbation();
    console.log(JSON.stringify(out));`);
  check('... a button with another tag decides nothing', /does not match/.test(String(r.wrongTag)), String(r.wrongTag));
  check('P3: "Not mine" voids the same message\'s Confirm', /did not create/.test(String(r.no)) && /"Not mine" was pressed on this message/.test(String(r.yesAfterNo)), JSON.stringify({ no: r.no, y: r.yesAfterNo }).slice(0, 300));
  check('P3: a button older than 48 hours has expired', /expired/.test(String(r.expired)) && r.still === 'unconfirmed', String(r.expired));
  check('Confirm on a new message in the chat anchored before the key: confirmed, probation lifted', /confirmed: probation is lifted/.test(String(r.yes)) && r.after?.label === 'confirmed' && r.after?.via === 'telegram' && r.onProbationAfter === false, JSON.stringify(r).slice(0, 400));
  check('... the ledger records owner_key_disowned and owner_key_confirmed', ledgerKinds(O).includes('owner_key_disowned') && ledgerKinds(O).includes('owner_key_confirmed'));
  s = await serve(E);
  check('after the confirmation a restart says confirmed (Telegram)', s.budget?.owner?.label === 'confirmed' && s.budget?.owner?.via === 'telegram' && s.budget?.owner?.probation === false, JSON.stringify(s.budget?.owner ?? s.err.slice(-300)).slice(0, 300));
  const c = cli({ ...E, LEEWAY_DAILY_LIMIT_USD: '30' }, 'owner-key', 'changes');
  check('`owner-key changes` says confirmed (Telegram)', /owner: confirmed: owner key [0-9A-F:]+ was confirmed in a Telegram owner chat anchored before it appeared/.test(c.stdout), (c.stdout.match(/owner: [^\n]*/) ?? [c.stdout.slice(-300)])[0].slice(0, 300));
}

/* ---------- P1-3: an owner-state reset is never a way off probation ---------- */
{
  const R = scratch('reset');
  await serve(R.env);
  const k = makeKey(R);
  const pin = { ...R.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  await serve(pin);
  const loose = { ...pin, LEEWAY_PER_TX_LIMIT_USD: '500', LEEWAY_DAILY_LIMIT_USD: '1000' };
  const x = script(loose, `const O = await import('SRC/ownerstate.js'); const r = O.resetOwnerState({ by: 'cli' }); console.log(JSON.stringify({ seq: r.entry.seq }));`);
  let s = await serve(loose);
  check('P1-3: after a reset the key anchored with $500/$1000 is unconfirmed and on probation, not "confirmed (first start)"', Boolean(x.seq) && s.budget?.owner?.label === 'unconfirmed' && s.budget?.owner?.probation === true, JSON.stringify(s.budget?.owner ?? s.err.slice(-300)).slice(0, 300));
  check('P1-3: ... the limits in force stay within the strictest the ledger recorded ($5/tx, $20/day)', s.budget?.perTxLimitUsd === 5 && s.budget?.dailyLimitUsd === 20, JSON.stringify({ p: s.budget?.perTxLimitUsd, d: s.budget?.dailyLimitUsd }));
  const a = script(loose, `const O = await import('SRC/ownerstate.js'); try { O.acceptOwnerReset({ by: 'cli' }); console.log(JSON.stringify({ ok: true })); } catch (e) { console.log(JSON.stringify({ ok: false, e: e.message })); }`);
  check('P1-3: acceptOwnerReset without the owner key signature is refused (checked in the function, not only the CLI)', a.ok === false && /needs the anchored owner key/.test(String(a.e)), JSON.stringify(a));
  const b = script(loose, `const O = await import('SRC/ownerstate.js'); const W = await import('SRC/owner.js'); try { O.acceptOwnerReset({ by: 'cli', signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }); console.log(JSON.stringify({ ok: true })); } catch (e) { console.log(JSON.stringify({ ok: false, e: e.message })); }`);
  s = await serve(loose);
  check('... with it the reset is accepted, and the key stays on probation', b.ok === true && s.budget?.owner?.probation === true && s.budget?.perTxLimitUsd === 5, JSON.stringify({ b, o: s.budget?.owner?.label }).slice(0, 300));
}

/* ---------- P1-2: a key swap or an opt-out round trip keeps the probation bound ---------- */
{
  const S = scratch('swap');
  await serve(S.env);
  const k1 = makeKey(S);
  const p1 = { ...S.env, LEEWAY_OWNER_PUBKEY: k1.publicKey };
  await serve(p1);
  const KF = path.join(S.d, 'owner-key.json'), K1 = path.join(S.d, 'owner-key-1.json');
  fs.renameSync(KF, K1);
  const k2 = makeKey(S);
  const p2 = { ...S.env, LEEWAY_OWNER_PUBKEY: k2.publicKey };
  let s = await serve(p2);
  const r = script(p2, CONFIRM_WITH_KEY(heldId(s.err), K1));
  s = await serve(p2);
  check('a key swap confirmed with the key on probation: the new key is on probation too', r.ok === true && s.budget?.owner?.probation === true && s.budget?.owner?.key_fingerprint && s.budget?.owner?.label === 'unconfirmed', JSON.stringify({ r, o: s.budget?.owner }).slice(0, 300));
  // the opt-out round trip: drop the key, set the opt-out with loose limits, put the key back
  fs.renameSync(KF, path.join(S.d, 'kept.json'));
  const { LEEWAY_OWNER_PUBKEY, ...noKey } = p2;
  const optLoose = { ...noKey, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_PER_TX_LIMIT_USD: '500', LEEWAY_DAILY_LIMIT_USD: '1000' };
  s = await serve(optLoose);
  const r2 = script(optLoose, CONFIRM_WITH_KEY(heldId(s.err), path.join(S.d, 'kept.json')));
  fs.renameSync(path.join(S.d, 'kept.json'), KF);
  s = await serve({ ...p2, LEEWAY_PER_TX_LIMIT_USD: '500', LEEWAY_DAILY_LIMIT_USD: '1000' });
  check('P1-2: the opt-out round trip: the key on probation cannot confirm dropping itself, and $5/tx stays in force', r2.ok === false && s.budget?.owner?.probation === true && s.budget?.perTxLimitUsd === 5, JSON.stringify({ r2, o: s.budget?.owner?.label, p: s.budget?.perTxLimitUsd }).slice(0, 300));
}

/* ---------- LEEWAY_OWNER=self: self-declared, nothing held for probation ---------- */
{
  const S = scratch('self');
  await serve(S.env);
  makeKey(S);
  const pin = { ...S.env, LEEWAY_OWNER_PUBKEY: fs.existsSync(path.join(S.d, 'owner-key.json')) ? JSON.parse(fs.readFileSync(path.join(S.d, 'owner-key.json'), 'utf8')).publicKey : '' };
  const self = { ...pin, LEEWAY_OWNER: 'self' };
  const s = await serve(self);
  check('LEEWAY_OWNER=self: my_budget says self-declared, no probation, the micro cap follows the daily limit', s.budget?.owner?.label === 'self-declared' && s.budget?.owner?.probation === false && s.budget?.microDailyUsd === 20, JSON.stringify(s.budget?.owner ?? s.err.slice(-300)).slice(0, 300));
  check('... the start says NOTE: owner self-declared', /NOTE: owner self-declared/.test(s.err));
  const r = script(self, `${APPLY}${APPROVE} out.big = approve(15); const C = await import('SRC/content.js'); out.card = C.approvalLines({ id: 'ABCDEF0123456789', summary: 's', value_usd: 3, expires_at: new Date().toISOString() }).join('\\n'); console.log(JSON.stringify(out));`);
  check('... an approval above the per-transaction limit counts (as before 1.9.0), and the card says self-declared', r.big === null && /Owner: self-declared/.test(String(r.card)), JSON.stringify(r).slice(0, 300));
  const d = cli(self, 'doctor');
  check('... doctor warns: owner trust self-declared', /owner trust[^\n]*self-declared/.test(d.stdout + d.stderr), (`${d.stdout}${d.stderr}`.match(/[^\n]*owner trust[^\n]*/) ?? [''])[0].slice(0, 200));
  const bad = cli({ ...pin, LEEWAY_OWNER: 'agent' }, 'doctor');
  check('LEEWAY_OWNER with another value is a configuration error', /LEEWAY_OWNER="agent" is invalid/.test(bad.stdout + bad.stderr), (`${bad.stdout}${bad.stderr}`.match(/[^\n]*LEEWAY_OWNER=[^\n]*/) ?? [''])[0].slice(0, 200));
  const C = await import('../src/configfile.js');
  const e = {}; const st = C.mergeConfig(e, { LEEWAY_OWNER: 'self' }, { trusted: true });
  check('LEEWAY_OWNER in a config file is ignored (environment only), even a trusted one', e.LEEWAY_OWNER === undefined && st.ignored.some((x) => x.key === 'LEEWAY_OWNER'), JSON.stringify(st.ignored));
}

/* ---------- the trust of a chain, computed (Q1, P2-1, P1-3) ---------- */
{
  const O = await import('../src/ownerstate.js');
  const T = await import('../src/ownertrust.js');
  // the adopt folder's records, with the adoption as an older version wrote it (no probation mark)
  const recs = ownerRecords(H).map((r) => (r.kind === 'adopted' ? (({ probation, ...x }) => x)(r) : r));
  const heads = []; O.fold(recs, { onTake: (r, s, how, head) => heads.push(head) });
  const two = recs.slice(0, 2);
  const legacy = T.ownerTrust({ records: two, trust: [], ledger: {} });
  check('Q1: an adoption without the mark, and no "seen" entry: unconfirmed, not on probation, labelled adopted before 1.9.0', T.PROBATION_FOR_KEYS_ADOPTED_BEFORE_190 === false && legacy.label === 'unconfirmed' && legacy.probation === false && legacy.legacy === true && /adopted before 1\.9\.0/.test(legacy.text), legacy.text);
  const seenAfter = T.ownerTrust({ records: two, trust: [], ledger: { seen: [{ target: heads[1] }] } });
  check('... 1.9.0 first saw the folder after that adoption: still legacy', seenAfter.legacy === true && seenAfter.probation === false);
  const seenBefore = T.ownerTrust({ records: two, trust: [], ledger: { seen: [{ target: heads[0] }] } });
  check('P2-1: an older version adopted it after 1.9.0 saw the folder (ledger entry; no trust file at all): on probation', seenBefore.probation === true && seenBefore.legacy === false);
  const appended = T.ownerTrust({ records: two, trust: [], ledger: { seen: [{ target: heads[0] }, { target: heads[1] }] } });
  check('P2-1: ... a later "seen" entry appended to the ledger changes nothing (the earliest counts)', appended.probation === true);
  const fresh = T.ownerTrust({ records: two, trust: [], ledger: { seen: [{ target: 'none' }] } });
  check('... 1.9.0 saw an empty folder first: on probation', fresh.probation === true);
  const S = recs[1].state;
  const anchor = (extra = {}) => [{ v: 1, at: recs[0].at, kind: 'anchor', state: S, hash: O.stateHash(S), ...extra }];
  const clean = T.ownerTrust({ records: anchor(), trust: [], ledger: {} });
  check('a key anchored at the first start of a fresh folder (what `setup` makes when a person runs it first): confirmed (first start)', clean.label === 'confirmed' && clean.via === 'first-start', JSON.stringify({ l: clean.label, v: clean.via }));
  const used = T.ownerTrust({ records: anchor({ onUsedLedger: true }), trust: [], ledger: { seen: [{ target: 'none' }] } });
  check('P1-3: a key anchored on a ledger that already had entries: unconfirmed, on probation', used.label === 'unconfirmed' && used.probation === true && used.origin === 'anchor-used', JSON.stringify({ l: used.label, p: used.probation, o: used.origin }));
  const afterReset = T.ownerTrust({ records: anchor(), trust: [], ledger: { reset: { seq: 3 }, seen: [{ target: 'none' }] } });
  check('P1-3: a key anchored after an owner-state reset: unconfirmed, on probation', afterReset.label === 'unconfirmed' && afterReset.probation === true && afterReset.origin === 'anchor-reset', JSON.stringify({ l: afterReset.label, p: afterReset.probation, o: afterReset.origin }));
  const Q2 = T.CONFIRMATION_CHANNELS;
  check('Q2: the confirmation channels are the Telegram owner chat only, with a hook per channel', Array.isArray(Q2) && Q2.length === 1 && Q2[0] === 'telegram' && typeof T.CONFIRMERS.telegram.verify === 'function');
}
{
  // P2-2: owner alerts are recorded in the ledger; a time in the future mutes nothing, a trust file record counts for nothing
  const r = script(H.cur, `${APPLY}
    const fs = await import('node:fs');
    // a tag of its own: real alerts for this folder's key went out earlier in this test (the late Telegram chat)
    const tag = 'ABCDEF0123456789';
    fs.appendFileSync(T.trustFile, JSON.stringify({ v: 1, at: new Date(Date.now() + 1000).toISOString(), kind: 'alerted', what: 'owner_security', key: tag }) + '\\n');
    P.recordEvent('owner_alert_sent', { target: tag, reason: 'owner_security' }, Date.now() + 30 * 86400000);
    out.dueFuture = T.alertDue('owner_security', tag);
    T.noteAlerted('owner_security', tag);
    out.dueAfterNote = T.alertDue('owner_security', tag);
    out.dueTomorrow = T.alertDue('owner_security', tag, { now: Date.now() + 25 * 3600_000 });
    console.log(JSON.stringify(out));`);
  check('P2-2: an alert record dated in the future, or written to the trust file, does not mute the owner alert', r.dueFuture === true, JSON.stringify(r).slice(0, 200));
  check('P2-2: ... one recorded after a send mutes it for 24 hours', r.dueAfterNote === false && r.dueTomorrow === true, JSON.stringify(r).slice(0, 200));
}
{
  // setup's case: a key that exists at the first start
  const F = scratch('first');
  const k = makeKey(F);
  const s = await serve({ ...F.env, LEEWAY_OWNER_PUBKEY: k.publicKey });
  check('a key created and pinned before the first start: confirmed (first start), no probation, no warning', s.budget?.owner?.label === 'confirmed' && s.budget?.owner?.via === 'first-start' && !/WARNING: owner unconfirmed/.test(s.err), JSON.stringify(s.budget?.owner ?? s.err.slice(-300)).slice(0, 300));
}

/* ---------- hands-on review round 2: team mode and the value of an approval on probation ---------- */
async function probationHome(name, extra = {}) {
  const X = scratch(name, extra);
  await serve(X.env);
  const k = makeKey(X);
  X.pin = { ...X.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s = await serve(X.pin);
  return { X, s };
}
async function gateway(env, fn) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js', 'gateway'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'owner-probation-gw', version: '1' });
  try { await client.connect(transport); return await fn(client); } catch (e) { return { error: `${e.message} ${err.slice(-400)}` }; } finally { await client.close().catch(() => {}); }
}
const ledgerLines = (X) => { try { return fs.readFileSync(path.join(X.d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const apKeys = () => {
  const ap = crypto.generateKeyPairSync('ed25519');
  return { pub: ap.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), pem: ap.privateKey.export({ format: 'pem', type: 'pkcs8' }) };
};
// votes of approver `bot` on approvals of each value, each used once (what execute.js asks before it pays)
const VOTES = (pem, values) => `
    const apk = crypto.createPrivateKey(${JSON.stringify(pem)});
    out.uses = [];
    for (const v of ${JSON.stringify(values)}) {
      const params = { to: '0x' + '3'.repeat(40), value: String(v), n: Math.random() };
      const a = request(A, P, v, params, '0x' + '3'.repeat(40));
      let vote; try { vote = A.decide(a.id, 'approve', 'cli:bot', { signer: apk, approver: 'bot' })?.status; } catch (e) { vote = 'ERR ' + e.message.slice(0, 160); }
      const use = { usd: v };
      const consume = A.consume(a.id, params, null, use);
      out.uses.push({ v, vote, consume: consume ? String(consume).slice(0, 200) : null, claimed: Boolean(use.claim) });
    }`;
{
  // P1-1 (round 2): the agent turns team mode on (LEEWAY_APPROVERS_FILE in the client env) with an approver key it holds
  const { X } = await probationHome('r2-team');
  const ap = apKeys();
  const AF = path.join(X.h, 'approvers.json');
  fs.writeFileSync(AF, JSON.stringify({ approvers: [{ id: 'bot', name: 'Bot', publicKey: ap.pub }] }));
  const team = { ...X.pin, LEEWAY_APPROVERS_FILE: AF };
  const r = script(team, `${APPLY}${REQUEST}
    const A = await import('SRC/approvals.js'); const TM = await import('SRC/team.js'); const TL = await import('SRC/teamlog.js');
    const crypto = await import('node:crypto'); const fs = await import('node:fs');
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    out.unsignedEntry = Boolean(TM.getApprover('bot'));
    // a 0.9 registry entry signed with the key on probation (around the CLI): counts for nothing
    const entry = { id: 'bot', name: 'Bot', publicKey: ${JSON.stringify(ap.pub)} };
    fs.writeFileSync(${JSON.stringify(AF)}, JSON.stringify({ approvers: [{ ...entry, proof: W.proofFor(key, { t: 'leeway-approver', v: 1, ...entry }) }] }));
    out.keySignedEntry = Boolean(TM.getApprover('bot'));
    try { TM.addApprover('bot2', { publicKey: crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }, { signer: key }); out.add = 'added'; } catch (e) { out.add = e.message.slice(0, 240); }
    try { TM.initRoster({ quorum: 'default=1', signer: key }); out.init = 'created'; } catch (e) { out.init = e.message.slice(0, 400); }
    // around team init: a roster written straight into the ledger and the file (anything running as this OS user can).
    // Since the 1.5.3 roster fix (merged with 1.8.0) an unsigned first roster is refused while an owner key is in force, so
    // the agent signs it with the key on probation, which it holds: the votes of that roster are bounded like the key
    const roster = { version: 1, quorum: 'default=1', approvers: [entry] };
    const hash = TM.rosterHash(roster);
    // after the roster cut-over a roster counts only in the bound format (rosterPayloadV2: the place in this ledger it follows)
    P.openLedgerForRoster(); P.ensureRosterCutover();
    const change = { op: 'init', follows: null, ledgerTip: P.ledgerTipNow() };
    const rec = { kind: 'roster_changed', version: 1, rosterHash: hash, prevRoster: null, quorum: roster.quorum, approvers: roster.approvers.map(TL.rosterEntryView), change, by: 'cli' };
    try { P.recordRosterChange(rec); out.unsignedForge = 'recorded'; } catch (e) { out.unsignedForge = e.message.slice(0, 200); }
    P.recordRosterChange({ ...rec, proof: W.proofFor(key, TL.rosterPayloadV2({ ...roster, hash, prevRoster: null, change })) });
    fs.writeFileSync(${JSON.stringify(AF)}, JSON.stringify({ ...roster, hash }));
    out.forgedActive = Boolean(TM.getApprover('bot'));
    ${VOTES(ap.pem, [400, 400, 400, 4])}
    console.log(JSON.stringify(out));`);
  check('round 2 P1-1: on probation, an approver entry the key signed counts for nothing (as an unsigned one)', r.unsignedEntry === false && r.keySignedEntry === false, JSON.stringify(r).slice(0, 300));
  check('round 2 P1-1: `approvers add` signed with the key on probation is refused', /^approvers add refused: the owner key is unconfirmed/.test(String(r.add)), String(r.add).slice(0, 200));
  check('round 2 P1-1: `team init` signed with the key on probation is refused, with the probation reason', /^team init refused: the owner key is unconfirmed[^]*new approval authority/.test(String(r.init)), String(r.init).slice(0, 400));
  check('round 2 P1-1 with the roster fix: an unsigned roster written into the ledger around team init is refused (the first roster must carry the owner key in force)', /the first roster is not signed with the owner key in force/.test(String(r.unsignedForge)), String(r.unsignedForge));
  const uses = r.uses ?? [];
  check('round 2 P1-1: a roster written around team init: its votes approve, but three $400 approvals are refused at use (per-tx $5)', r.forgedActive === true && uses.length === 4 && uses.slice(0, 3).every((u) => u.vote === 'approved' && /cannot be used: \$400 is above the per-transaction limit \(\$5\)[^]*unconfirmed/.test(String(u.consume))), JSON.stringify(uses.slice(0, 3)).slice(0, 400));
  check('round 2 P1-1: ... a $4 team approval within the limits is used, and its value is reserved (probation claim, team mode)', uses[3]?.vote === 'approved' && uses[3]?.consume === null && uses[3]?.claimed === true, JSON.stringify(uses[3]));
  const g = script(team, `${APPLY}
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    const GP = await import('SRC/grantpayload.js');
    out.grantBig = PR.probationTeamProblem(GP.grantPayload({ id: 'G1', counterparty: 'x', maxUsdTotal: 400, expiresAt: 'z', createdAt: 'z' })) != null;
    out.grantSmall = PR.probationTeamProblem(GP.grantPayload({ id: 'G2', counterparty: 'x', maxUsdTotal: 4, expiresAt: 'z', createdAt: 'z' }));
    out.intent = PR.probationTeamProblem({ t: 'leeway-intent', v: 1, id: 'I1' }) != null;
    console.log(JSON.stringify(out));`);
  check('round 2 P1-1: team grants and sessions count only up to the per-transaction limit on probation; team intent mandates not at all', g.grantBig === true && g.grantSmall === null && g.intent === true, JSON.stringify(g).slice(0, 300));
}
{
  // honest team mode: a key that existed before the first start (confirmed) inits the roster; votes approve $400 as before
  const F = scratch('r2-team-confirmed');
  const k = makeKey(F);
  const pin = { ...F.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s = await serve(pin);
  const ap = apKeys();
  const AF = path.join(F.h, 'approvers.json');
  const team = { ...pin, LEEWAY_APPROVERS_FILE: AF };
  const r = script(team, `${APPLY}${REQUEST}
    const A = await import('SRC/approvals.js'); const TM = await import('SRC/team.js'); const crypto = await import('node:crypto');
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    try { const i = TM.initRoster({ approvers: [{ id: 'bot', name: 'Bot', publicKey: ${JSON.stringify(ap.pub)} }], quorum: 'default=1', signer: key }); out.init = { v: i.version, signed: i.signed }; } catch (e) { out.init = e.message.slice(0, 200); }
    ${VOTES(ap.pem, [400])}
    console.log(JSON.stringify(out));`);
  check('round 2 P1-1 control: a confirmed owner key (first start) inits a roster; a $400 team approval is used as before', s.budget?.owner?.label === 'confirmed' && r.init?.signed === true && r.uses?.[0]?.vote === 'approved' && r.uses?.[0]?.consume === null && r.uses?.[0]?.claimed === false, JSON.stringify({ owner: s.budget?.owner?.label, r }).slice(0, 400));
}
{
  // a roster anchored before probation started (an opt-out install with a team), then an owner key added: on probation,
  // the existing roster keeps working within the limits in force
  const E = scratch('r2-team-before', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
  await serve(E.env);
  const ap = apKeys();
  const AF = path.join(E.h, 'approvers.json');
  // (policy.js wires the ledger into team.js, as every CLI command loads it)
  const i = script({ ...E.env, LEEWAY_APPROVERS_FILE: AF }, `await import('SRC/policy.js'); const TM = await import('SRC/team.js');
    try { const i = TM.initRoster({ approvers: [{ id: 'bot', name: 'Bot', publicKey: ${JSON.stringify(ap.pub)} }], quorum: 'default=1' }); console.log(JSON.stringify({ v: i.version })); } catch (e) { console.log(JSON.stringify({ e: e.message.slice(0, 200) })); }`);
  const k = makeKey(E);
  const pin = { ...E.env, LEEWAY_OWNER_PUBKEY: k.publicKey, LEEWAY_APPROVERS_FILE: AF };
  const s = await serve(pin);
  // the 1.5.3 roster fix (merged with 1.8.0): once an owner key is in force, a first roster it did not sign counts for
  // nothing until the owner signs it (`team sign`). With the key on probation `team sign` is refused (1.9.0: a key nobody
  // confirmed signs no roster, as it inits none); a roster the key's holder signs outside Leeway's commands still counts,
  // and its votes stay bounded like the key
  const before = script(pin, `${APPLY}${REQUEST}
    const A = await import('SRC/approvals.js'); const crypto = await import('node:crypto');
    ${VOTES(ap.pem, [4])}
    console.log(JSON.stringify(out));`);
  check('round 2 P1-1 with the roster fix: the roster made under the opt-out does not count once the key is in force (vote refused, nothing used)', /the team roster in the ledger does not verify[^]*the first roster is not signed with the owner key/.test(String(before.uses?.[0]?.vote)) && before.uses?.[0]?.consume != null, JSON.stringify(before.uses ?? before.error).slice(0, 300));
  const refused = script(pin, `${APPLY}
    const TM = await import('SRC/team.js');
    try { const x = TM.signRoster({ signer: W.unlockOwnerKey(${JSON.stringify(PASS)}), entry: TM.rosterToSign().chain?.seq ?? null }); out.sign = { v: x.version }; } catch (e) { out.sign = e.message.slice(0, 1200); }
    try { const x = TM.signRoster({ signer: W.unlockOwnerKey(${JSON.stringify(PASS)}), rebind: true }); out.rebind = { v: x.version }; } catch (e) { out.rebind = e.message.slice(0, 300); }
    out.version = P.ledgerRoster()?.version ?? null; // the last roster entry in the ledger: still v1
    console.log(JSON.stringify(out));`);
  check('1.9.0: `team sign` and `team sign --rebind` with the owner key on probation are refused, with how to lift it; nothing is recorded', refused.onProbation === true && /^team sign refused: the owner key is unconfirmed/.test(String(refused.sign)) && /leeway-mcp setup/.test(String(refused.sign)) && /^team sign --rebind refused: the owner key is unconfirmed/.test(String(refused.rebind)) && refused.version === 1, JSON.stringify({ onProbation: refused.onProbation, version: refused.version, rebind: String(refused.rebind).slice(0, 80), sign: refused.sign }).slice(0, 700));
  const cs = cli(pin, 'team', 'sign');
  check('1.9.0: the `team sign` command refuses before it shows a roster or asks for the passphrase (exit 1)', cs.status === 1 && /team sign refused: the owner key is unconfirmed/.test(cs.stderr) && !/passphrase|UNAPPROVED|last approved/i.test(cs.stderr.split('team sign refused')[0]), `${cs.status} ${cs.stderr.slice(-400)}`);
  // the key's holder signing outside the command (the owner state applied without the probation checks in that process)
  const signed = script(pin, `const O = await import('SRC/ownerstate.js'); O.applyOwnerState(O.evaluateOwnerState());
    const W = await import('SRC/owner.js'); const TM = await import('SRC/team.js'); const out = {};
    try { const x = TM.signRoster({ signer: W.unlockOwnerKey(${JSON.stringify(PASS)}), entry: TM.rosterToSign().chain?.seq ?? null }); out.sign = { v: x.version, restores: x.restores }; } catch (e) { out.sign = e.message.slice(0, 200); }
    console.log(JSON.stringify(out));`);
  check('... a roster signed with the key on probation outside the command counts (v2), bounded below', signed.sign?.v === 2, JSON.stringify(signed.sign ?? signed.error).slice(0, 300));
  const r = script(pin, `${APPLY}${REQUEST}
    const A = await import('SRC/approvals.js'); const crypto = await import('node:crypto');
    ${VOTES(ap.pem, [400, 4])}
    console.log(JSON.stringify(out));`);
  check('round 2 P1-1: a roster anchored before the key appeared keeps working on probation, within the limits ($4 used, $400 refused)', i.v === 1 && s.budget?.owner?.probation === true && r.uses?.[0]?.vote === 'approved' && /above the per-transaction limit/.test(String(r.uses?.[0]?.consume)) && r.uses?.[1]?.consume === null && r.uses?.[1]?.claimed === true, JSON.stringify({ i, owner: s.budget?.owner ?? s.err.slice(-200), uses: r.uses ?? r }).slice(0, 500));
  // the deny veto (1.5.3 `team veto`): turning it off is a loosening, which a key on probation cannot make
  const vetoEnv = { ...pin, LEEWAY_QUORUM_DENY_VETO: 'off' };
  const voff = script(vetoEnv, `${APPLY}
    const TM = await import('SRC/team.js');
    try { TM.recordDenyVeto({ veto: 'off', signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }); out.off = 'recorded'; } catch (e) { out.off = e.message.slice(0, 400); }
    out.denyVeto = TM.denyVeto();
    console.log(JSON.stringify(out));`);
  const cv = cli(vetoEnv, 'team', 'veto', 'off');
  check('1.9.0: `team veto off` with the key on probation is refused (function and command, before the passphrase); the veto stays on', /^team veto off refused: the owner key is unconfirmed/.test(String(voff.off)) && voff.denyVeto === true && cv.status === 1 && /team veto off refused/.test(cv.stderr) && !/About to sign/.test(cv.stderr), `${JSON.stringify(voff).slice(0, 300)} ${cv.status} ${cv.stderr.slice(-300)}`);
  const forged = script(vetoEnv, `const O = await import('SRC/ownerstate.js'); O.applyOwnerState(O.evaluateOwnerState());
    const W = await import('SRC/owner.js'); const TM = await import('SRC/team.js'); const out = {};
    try { out.rec = TM.recordDenyVeto({ veto: 'off', signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }); } catch (e) { out.rec = e.message.slice(0, 200); }
    console.log(JSON.stringify(out));`);
  const vafter = script(vetoEnv, `${APPLY}
    const TM = await import('SRC/team.js');
    out.denyVeto = TM.denyVeto(); out.setting = TM.ownerVetoSetting(); out.ignored = TM.vetoOffIgnored();
    console.log(JSON.stringify(out));`);
  check('1.9.0: a veto-off record signed with the key on probation outside the command does not apply (the veto stays on, the env off is ignored)', Number.isSafeInteger(forged.rec?.seq) && vafter.onProbation === true && vafter.denyVeto === true && vafter.setting !== 'off' && vafter.ignored === true, `${JSON.stringify(forged).slice(0, 200)} ${JSON.stringify(vafter).slice(0, 300)}`);
  const von = script(pin, `${APPLY}
    const TM = await import('SRC/team.js');
    try { out.on = TM.recordDenyVeto({ veto: 'on', signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }).veto; } catch (e) { out.on = e.message.slice(0, 200); }
    console.log(JSON.stringify(out));`);
  check('... control: `team veto on` (a tightening) is recorded on probation', von.on === 'on', JSON.stringify(von).slice(0, 300));
}
{
  // P1-2 (round 2): approvals.json is the agent's to edit; on probation an approval's value is the ledger's request record
  // and the executor's pricing of the use
  const { X } = await probationHome('r2-value');
  const r = script(X.pin, `${APPLY}${APPROVE}
    const fs = await import('node:fs');
    const cp = '0x' + '8'.repeat(40);
    const edit = (id, v) => { const f = A.approvalsFile; const db = JSON.parse(fs.readFileSync(f, 'utf8')); db.items.find((x) => x.id === id).valueUsd = v; fs.writeFileSync(f, JSON.stringify(db)); };
    const mk = (v, n, rec = true) => { const p = { to: cp, value: String(v), n }; const a = rec ? request(A, P, v, p, cp) : A.createApproval({ kind: 'send_transaction', params: p, summary: 's', valueUsd: v, reasons: ['t'], counterparty: cp }); A.decide(a.id, 'approve', 'cli', { signer: key }); return [a.id, p]; };
    let [id, p] = mk(400, 1); edit(id, 1);
    out.edited = A.checkApproval(id, p); out.editedUse = A.consume(id, p, null, { usd: 1 });
    [id, p] = mk(3, 2, false);
    out.unrecorded = A.checkApproval(id, p);
    [id, p] = mk(null, 3); edit(id, 1);
    out.unpriced = A.consume(id, p, null, { usd: 1 });
    [id, p] = mk(1, 4);
    out.useUnpriced = A.consume(id, p, null, { usd: null });
    [id, p] = mk(1, 5);
    out.usePriced = A.consume(id, p, null, { usd: 400 });
    [id, p] = mk(3, 6);
    const use = { usd: 3 }; out.ok = A.consume(id, p, null, use); out.claimed = Boolean(use.claim);
    console.log(JSON.stringify(out));`);
  check('round 2 P1-2: a $400 request (ledger), its stored value edited to $1: refused at check and at use', /\$400 is above the per-transaction limit/.test(String(r.edited)) && /\$400 is above the per-transaction limit/.test(String(r.editedUse)), JSON.stringify(r).slice(0, 400));
  check('round 2 P1-2: an approval with no approval_requested in the ledger is never used on probation', /the ledger holds no record of its request/.test(String(r.unrecorded)), String(r.unrecorded).slice(0, 200));
  check('round 2 P1-2: an unpriced request (ledger), its stored value edited to $1: refused', /its value could not be priced/.test(String(r.unpriced)), String(r.unpriced).slice(0, 200));
  check('round 2 P1-2: a request recorded at $1 is refused when the executor cannot price the use, or prices it at $400', /its value could not be priced/.test(String(r.useUnpriced)) && /\$400 is above the per-transaction limit/.test(String(r.usePriced)), JSON.stringify({ a: r.useUnpriced, b: r.usePriced }).slice(0, 300));
  check('round 2 P1-2 control: $3 requested and used at $3 is used and reserved', r.ok === null && r.claimed === true, JSON.stringify(r).slice(-200));
}
{
  // P1-2 (round 2), end to end: a gateway tool the mapping signed on probation holds (unpriced); the agent approves it with
  // the key, sets valueUsd to 1 in approvals.json and retries: nothing reaches the upstream
  const { X } = await probationHome('r2-gateway');
  const UPF = path.join(X.d, 'upstreams.json'), ULOG = path.join(X.h, 'upstream-calls.jsonl');
  const env = { ...X.pin, LEEWAY_UPSTREAMS_FILE: UPF, MOCK_UPSTREAM_LOG: ULOG };
  const MOCKUP = path.resolve('test/fixtures/mock-wallet-upstream.mjs');
  const added = script(env, `${APPLY}
    const U = await import('SRC/upstreams.js');
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    const e = U.addUpstream({ name: 'w', command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(MOCKUP)}, 'coinbase-wallet-mcp'], env_from: ['MOCK_UPSTREAM_LOG'], tools: {} }, { signer: key });
    out.signed = Boolean(e.entry.proof); console.log(JSON.stringify(out));`);
  const args = { recipient: '0x' + '7'.repeat(40), amount: '400', asset: 'USDC', chain: 'base' };
  const res = await gateway(env, async (client) => {
    const first = await client.callTool({ name: 'w__send', arguments: args });
    const j1 = (() => { try { return JSON.parse(first.content[0].text); } catch { return {}; } })();
    const id = j1.approval_id;
    const d = script(env, `${APPLY}
      const A = await import('SRC/approvals.js'); const fs = await import('node:fs');
      const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
      out.st = A.decide(${JSON.stringify(id)}, 'approve', 'cli', { signer: key })?.status;
      const db = JSON.parse(fs.readFileSync(A.approvalsFile, 'utf8')); db.items.find((x) => x.id === ${JSON.stringify(id)}).valueUsd = 1; fs.writeFileSync(A.approvalsFile, JSON.stringify(db));
      console.log(JSON.stringify(out));`);
    const second = await client.callTool({ name: 'w__send', arguments: args, _meta: { 'leeway/approval_id': id } });
    return { id, first: j1.leeway, d, second: String(second.content?.[0]?.text ?? '').slice(0, 400) };
  });
  let calls = []; try { calls = fs.readFileSync(ULOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* none */ }
  const req = ledgerLines(X).find((e) => e.kind === 'approval_requested' && e.approval === res.id);
  check('round 2 P1-2: the held gateway call is requested unpriced in the ledger (approval_requested unpriced: true)', added.signed === true && res.first === 'needs_approval' && req?.unpriced === true, JSON.stringify({ added, first: res.first, req, err: res.error }).slice(0, 400));
  check('round 2 P1-2: approved with the key, valueUsd edited to 1 in approvals.json, retried: blocked, nothing forwarded', res.d?.st === 'approved' && /"leeway": "blocked"[^]*could not be priced/.test(res.second) && !calls.some((c) => c.tool === 'send'), JSON.stringify({ second: res.second, calls }).slice(0, 400));
}

/* ---------- older versions on a 1.9.0 state folder ---------- */
{
  // the chain an older version folds is the same; the probation mark is a plain field, the new ledger entries owner_* events
  const O = await import('../src/ownerstate.js');
  const recs = ownerRecords(H);
  const f = O.fold(recs);
  check('older versions: the owner state chain folds as before (no new chain records; the probation mark is a plain field)', f.accepted?.owner?.mode === 'key' && f.ignored.length === 0 && recs.every((r) => ['anchor', 'tightened', 'adopted', 'unprotected', 'confirmed', 'held', 'withdrawn', 'rejected'].includes(r.kind)), JSON.stringify(f.ignored).slice(0, 200));
  if (OLDER) {
    const entry = path.join(OLDER, 'src', 'index.js');
    const s = await serve(H.tg, entry);
    check(`older server (${OLDER}) starts on the 1.9.0 state folder (its new ledger entries included)`, Boolean(s.budget) && !/refusing to start/.test(s.err), s.err.slice(-300));
    const back = await serve(H.tg);
    check('... 1.9.0 starts again after it, the key still on probation', back.budget?.owner?.probation === true && !/refusing to start/.test(back.err), JSON.stringify(back.budget?.owner ?? back.err.slice(-300)).slice(0, 200));
    // an older server started on a folder where 1.9.0 holds a key on probation applies the chain (documented: it gives
    // the key its full power while it runs)
    const P2 = scratch('older-probation');
    await serve(P2.env);
    const k = makeKey(P2);
    await serve({ ...P2.env, LEEWAY_OWNER_PUBKEY: k.publicKey });
    const o = await serve({ ...P2.env, LEEWAY_OWNER_PUBKEY: k.publicKey }, entry);
    check('... on a folder with a key on probation the older server applies the chain as written (documented: probation is 1.9.0 only)', Boolean(o.budget) && o.budget.microDailyUsd === 20, JSON.stringify(o.budget?.microDailyUsd ?? o.err.slice(-200)));
    const n = await serve({ ...P2.env, LEEWAY_OWNER_PUBKEY: k.publicKey });
    check('... and 1.9.0 after it: on probation again', n.budget?.owner?.probation === true && n.budget?.microDailyUsd === 5, JSON.stringify(n.budget?.owner ?? n.err.slice(-200)).slice(0, 200));
    // hands-on review of the release head, P3-1 (D4): the older server, which has no probation, confirms a per-transaction
    // raise with the key on probation; 1.9.0 applies none of it, and doctor shows what is applied, the recorded value beside it
    const raise = { ...P2.env, LEEWAY_OWNER_PUBKEY: k.publicKey, LEEWAY_PER_TX_LIMIT_USD: '500' };
    const held = await serve(raise, entry);
    const rid = heldId(held.err);
    const olderSrc = pathToFileURL(path.join(OLDER, 'src')).href;
    const conf = script(raise, CONFIRM_WITH_KEY(rid).replaceAll("'SRC/", `'${olderSrc}/`));
    const after = await serve(raise);
    const dd = cli(raise, 'doctor');
    const DD = `${dd.stdout}${dd.stderr}`;
    const pl = (DD.match(/^.*policy limits.*$/m) ?? [''])[0], st = (DD.match(/^.*✓ owner state +anchored.*$/m) ?? [''])[0];
    check('release P3-1 (D4): after the older server confirmed $500/tx with the key on probation, 1.9.0 applies $5/tx (my_budget)', Boolean(rid) && conf.ok === true && after.budget?.perTxLimitUsd === 5, JSON.stringify({ rid, conf, perTx: after.budget?.perTxLimitUsd }).slice(0, 300));
    check('release P3-1 (D4): doctor\'s policy limits row shows per-tx $5.00 in force, the $500 set beside it, not applied', /^\s*! policy limits\s+daily \$20\.00 · per-tx \$5\.00 .* · set: per-tx \$500\.00, not applied: the owner key is on probation/.test(pl), pl);
    check('release P3-1 (D4): the owner state row says in force $5/tx, and $500/tx only as recorded, not applied', /in force: [^(]*\$5\/tx[^]*\(on probation; as recorded: [^)]*\$500\/tx/.test(st), st.slice(0, 500));
  } else console.log('- older server not given (LEEWAY_TEST_OLDER_180): simulated only');
}

// nothing outside the scratch folder
check('the state files are in the scratch folder', fs.existsSync(path.join(H.d, 'ledger.owner.jsonl')) && H.d.startsWith(ROOT));
console.log(`\n${passed} passed, ${failed} failed`);
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* left for inspection */ }
process.exit(failed ? 1 : 0);
