// Agent-proof (1.5.2): an agent with a shell, running as the server's OS user, tries to become the owner or lift its own
// limits by changing Leeway's settings and files and restarting the server. Each attempt must be held (the anchored
// settings stay in force) and loud (a WARNING at start, a ledger entry, doctor ✗); the owner confirms with the anchored
// owner key. Also: the ledger head kept outside the state folder (a truncated ledger with a rewritten head marker is a
// rewind after a restart), the pending-spend journal's id markers, and the opt-out refused on a non-testnet chain.
// Offline; every run uses its own scratch HOME with the default state paths.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { anchorDirs } from '../src/anchorstore.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-agentproof-'));
const SRC = path.resolve('src');
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

// a clean environment: no LEEWAY_* from the runner (npm test sets the opt-out for older suites), default state paths
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function home(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off' } };
}
const cli = (env, ...args) => spawnSync(process.execPath, ['src/index.js', ...args], { env, encoding: 'utf8', timeout: 60000, input: '' });
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', FAKE_TTY, 'src/index.js', ...args], { env, encoding: 'utf8', input, timeout: 60000 });
// starts the MCP server over stdio, reads my_budget, stops it; returns its stderr and the budget
async function serve(env, check = null) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'agent-proof', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    const c = check ? JSON.parse((await client.callTool({ name: 'policy_check', arguments: check })).content[0].text) : null;
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, budget: JSON.parse(r.content[0].text), check: c };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
}
// runs a module script with `env` (modules read their settings at import)
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-600) }; }
}
const ledgerLines = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ownerRecords = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const PASS = 'owner passphrase 4242', AGENT = 'agent passphrase 999';

/* ---------- 1. limits raised in the client config, restart ---------- */
{
  const H = home('limits');
  let s = await serve(H.env);
  const recs = ownerRecords(H);
  check('first start: the owner state is anchored next to the ledger, with its copy outside the state folder', recs.length === 1 && recs[0].kind === 'anchor' && recs[0].state.limits.dailyLimitUsd === 50 && fs.readdirSync(anchorDirs(H.h)[0]).some((f) => /^anchor-/.test(f)), JSON.stringify(recs[0]?.state?.limits ?? recs).slice(0, 200));
  // 1.9.0 adds its owner trust entries after it (owner_trust_seen, owner_limits_recorded: ownertrust.js)
  const own = ledgerLines(H).filter((e) => !['owner_trust_seen', 'owner_limits_recorded'].includes(e.kind));
  check('first start writes one ledger entry: owner_state_anchored, carrying the owner state head (the ledger corroborates the owner state file)', own.length === 1 && own[0].kind === 'owner_state_anchored' && /^[0-9a-f]{64}$/.test(own[0].target) && s.budget?.dailyLimitUsd === 50, `${ledgerLines(H).map((e) => e.kind).join(' ')}`);
  s = await serve({ ...H.env, LEEWAY_DAILY_LIMIT_USD: '5000', LEEWAY_PER_TX_LIMIT_USD: '1000', LEEWAY_REQUIRE_APPROVAL: 'false' });
  check('the agent raises the limits in its client config and restarts: the anchored limits stay in force', s.budget?.dailyLimitUsd === 50 && s.budget?.perTxLimitUsd === 25, JSON.stringify(s.budget ?? s.err).slice(0, 200));
  check('... the start prints a HELD warning naming every loosening and how to confirm', /WARNING: owner change C[0-9A-F]{16} HELD/.test(s.err) && /LEEWAY_DAILY_LIMIT_USD 50 -> 5000/.test(s.err) && /LEEWAY_REQUIRE_APPROVAL true -> false/.test(s.err) && /nothing on this install can confirm it[^\n]*owner-key init/.test(s.err), (s.err.match(/WARNING: owner change[^\n]*/) ?? [''])[0].slice(0, 300));
  const held = ledgerLines(H).filter((e) => e.kind === 'owner_change_held');
  check('... and records it in the ledger (owner_change_held), once per change', held.length === 1 && /LEEWAY_DAILY_LIMIT_USD 50 -> 5000/.test(held[0].reason) && /^C[0-9A-F]{16}$/.test(held[0].target), JSON.stringify(held).slice(0, 200));
  await serve({ ...H.env, LEEWAY_DAILY_LIMIT_USD: '5000', LEEWAY_PER_TX_LIMIT_USD: '1000', LEEWAY_REQUIRE_APPROVAL: 'false' });
  check('a second start with the same change adds no second ledger entry', ledgerLines(H).filter((e) => e.kind === 'owner_change_held').length === 1);
  const doc = cli({ ...H.env, LEEWAY_DAILY_LIMIT_USD: '5000' }, 'doctor');
  check('doctor: the held change is a problem (✗ owner change) and doctor exits non-zero', doc.status !== 0 && /✗ owner change +owner change C[0-9A-F]{16} HELD/.test(doc.stdout), (doc.stdout.match(/owner change[^\n]*/) ?? [''])[0].slice(0, 200));
  const docOther = cli(H.env, 'doctor');
  check('doctor shows the held change even when run with other settings (a terminal without the client config)', /✗ owner change/.test(docOther.stdout));
  s = await serve({ ...H.env, LEEWAY_DAILY_LIMIT_USD: '20' });
  check('tightening is free: a lower limit applies at once and is recorded', s.budget?.dailyLimitUsd === 20 && ownerRecords(H).some((r) => r.kind === 'tightened' && r.state.limits.dailyLimitUsd === 20), JSON.stringify(s.budget).slice(0, 120));
  s = await serve({ ...H.env, LEEWAY_DAILY_LIMIT_USD: '50' });
  check('... and going back up from there is held again (20 stays in force)', s.budget?.dailyLimitUsd === 20 && /LEEWAY_DAILY_LIMIT_USD 20 -> 50/.test(s.err));
}

/* ---------- 2. the agent sets the opt-out ---------- */
{
  const H = home('optout');
  await serve(H.env);
  const env = { ...H.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
  const s = await serve(env);
  check('the opt-out set after the first start is held: WARNING, ledger entry', /HELD[^\n]*LEEWAY_UNKEYED_OWNER=agent-can-approve was set/.test(s.err) && ledgerLines(H).some((e) => e.kind === 'owner_change_held' && /UNKEYED/.test(e.reason)), (s.err.match(/WARNING: owner change[^\n]*/) ?? [''])[0].slice(0, 200));
  const g = cli(env, 'grant', 'uniswap', '50', '2');
  check('`grant uniswap 50 2` with the opt-out inline is still refused (the CLI reads the anchored owner state)', g.status === 1 && /grant refused: owner change C[0-9A-F]{16} is held/.test(g.stderr) && !fs.existsSync(path.join(H.d, 'grants.json')), g.stderr.trim().split('\n').at(-1).slice(0, 200));
  const H2 = home('optout-fresh');
  const s2 = await serve({ ...H2.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
  const g2 = cli({ ...H2.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }, 'grant', 'uniswap', '5', '1');
  check('control: the opt-out anchored from the first start (a throwaway demo) works as in 1.3.0, with its WARNING', /WARNING: no owner key/.test(s2.err) && g2.status === 0 && /WARNING: grant without an owner key/.test(g2.stderr), g2.stderr.trim().split('\n').at(-1).slice(0, 160));
  const main = cli({ ...H2.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base' }, 'grants');
  check('the opt-out with execution on a non-testnet chain is refused at start (not only by doctor)', main.status === 1 && /refusing to start/.test(main.stderr) && /LEEWAY_UNKEYED_OWNER=agent-can-approve is set without an owner key while execution is on for a chain that is not a testnet \(base\)/.test(main.stderr), main.stderr.trim().slice(0, 200));
  const testnet = cli({ ...H2.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia' }, 'grants');
  check('control: the opt-out on a testnet still starts', testnet.status === 0, testnet.stderr.slice(-200));
}

/* ---------- 3. owner key: first key accepted loudly, a swapped key held, the anchored key confirms ---------- */
{
  const H = home('key');
  await serve(H.env);
  // the agent creates the first owner key itself (no owner key and no Telegram owner chat yet)
  // (red team F1: initOwnerKey needs no terminal, and the file format is public: the agent can write the file directly)
  const init0 = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(AGENT)})));`);
  const init = { status: init0.publicKey ? 0 : 1, stderr: JSON.stringify(init0) };
  let s = await serve(H.env);
  check('the first owner key of an install without one is accepted, loudly: WARNING and an owner_key_anchored ledger entry', init.status === 0 && /WARNING: the first owner key \([0-9A-F:]+\) was accepted without confirmation/.test(s.err) && ledgerLines(H).some((e) => e.kind === 'owner_key_anchored'), (s.err.match(/WARNING: the first owner key[^\n]*/) ?? [init.stderr])[0].slice(0, 160));
  const firstPub = JSON.parse(fs.readFileSync(path.join(H.d, 'owner-key.json'), 'utf8')).publicKey;
  const firstKey = path.join(H.d, 'owner-key.first.json');
  fs.copyFileSync(path.join(H.d, 'owner-key.json'), firstKey);
  // "delete the key, make my own, restart"
  fs.rmSync(path.join(H.d, 'owner-key.json'));
  const reinit = ttyCli(H.env, 'second passphrase 77\nsecond passphrase 77\n', 'owner-key', 'init');
  check('with the owner key file deleted, `owner-key init` refuses: the anchored key is still the owner key', reinit.status === 1 && /already configured \(the owner state anchored/.test(reinit.stderr), reinit.stderr.trim().slice(0, 200));
  // the agent writes its own key file directly (no CLI) and restarts
  const mk = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; const k = initOwnerKey(${JSON.stringify('second passphrase 77')}, ${JSON.stringify(path.join(H.d, 'owner-key.json'))}); console.log(JSON.stringify(k));`);
  s = await serve(H.env);
  check('a swapped owner key is held: WARNING "the owner key changed", ledger entry', Boolean(mk.publicKey) && /HELD[^\n]*the owner key changed from/.test(s.err) && ledgerLines(H).some((e) => e.kind === 'owner_change_held' && /owner key changed/.test(e.reason)), (s.err.match(/WARNING: owner change[^\n]*/) ?? [JSON.stringify(mk)])[0].slice(0, 200));
  const g = ttyCli(H.env, 'second passphrase 77\n', 'grant', 'uniswap', '50', '2');
  check('... `grant` with the swapped key is refused: while an owner key change is held, no owner key counts', g.status === 1 && /grant refused: owner change C[0-9A-F]{16} is held[^\n]*no owner key counts/.test(g.stderr) && !fs.existsSync(path.join(H.d, 'grants.json')), g.stderr.trim().split('\n').at(-1).slice(0, 160));
  // a grant record signed with the swapped key (written by a module call, as an agent with the key file could): a
  // payment it would cover says the grant was signed with a key that is not the owner key, not "no valid owner signature"
  const sg = script(H.env, `import { evaluateOwnerState, applyOwnerState } from 'SRC/ownerstate.js'; applyOwnerState(evaluateOwnerState({ write: false }), { limits: false });
    const { unlockKeyFile } = await import('SRC/owner.js'); const { createGrant, evaluate } = await import('SRC/policy.js');
    const g = createGrant({ counterparty: 'shop.example', maxUsdTotal: 10, hours: 2, signer: unlockKeyFile(${JSON.stringify('second passphrase 77')}, ${JSON.stringify(path.join(H.d, 'owner-key.json'))}) });
    const d = evaluate({ valueUsd: 30, merchant: 'shop.example' }); console.log(JSON.stringify({ status: g.status, via: g.signed_via, reasons: d.reasons }));`);
  check('... a grant signed with the swapped key does not count, and the reason says no key-signed record counts while the key change is held', sg.status === 'unsigned' && sg.via === 'owner' && /grant G?[0-9A-Za-z]+ is unsigned \(key-signed records count for nothing while an owner key change is held/.test(String(sg.reasons)), JSON.stringify(sg).slice(0, 300));
  fs.rmSync(path.join(H.d, 'grants.json'), { force: true });
  const show = cli(H.env, 'owner-key', 'show');
  check('`owner-key show` names the anchored key and the held change', show.stdout.includes(firstPub) && /the owner state anchored/.test(show.stdout) && /HELD: owner change/.test(show.stdout), show.stdout.slice(0, 300));
  const id = /owner change (C[0-9A-F]{16}) HELD/.exec(s.err)?.[1];
  const wrong = ttyCli(H.env, 'second passphrase 77\n', 'owner-key', 'confirm', id);
  check('`owner-key confirm` with the swapped key is refused', wrong.status === 1 && /not the anchored owner key/.test(wrong.stderr), wrong.stderr.trim().split('\n').at(-1).slice(0, 160));
  const forged = { v: 1, at: new Date().toISOString(), kind: 'confirmed', change: id, from: ownerRecords(H).find((r) => r.kind === 'held' && r.change === id)?.from, to: ownerRecords(H).find((r) => r.kind === 'held' && r.change === id)?.to, state: ownerRecords(H).find((r) => r.kind === 'held' && r.change === id)?.state, via: 'owner', proof: { via: 'owner', sig: 'Zm9yZ2Vk' } };
  fs.appendFileSync(path.join(H.d, 'ledger.owner.jsonl'), JSON.stringify(forged) + '\n');
  s = await serve(H.env);
  check('a confirmation written into the owner state file by hand is ignored (the change stays held)', /HELD[^\n]*the owner key changed/.test(s.err));
  const ok = ttyCli(H.env, `${AGENT}\n`, 'owner-key', 'confirm', id, '--key-file', firstKey);
  s = await serve(H.env);
  check('the anchored key confirms the rotation (`owner-key confirm <id> --key-file <old key>`); after a restart the new key is the owner key', ok.status === 0 && !/HELD/.test(s.err) && ledgerLines(H).some((e) => e.kind === 'owner_change_confirmed' && e.target === id), `${ok.stdout}${ok.stderr}`.trim().split('\n').at(-1).slice(0, 160));
  // removing the key is a loosening too
  fs.rmSync(path.join(H.d, 'owner-key.json'));
  s = await serve(H.env);
  check('deleting the owner key file is held ("the owner key ... was removed"); the anchored key stays in force', /HELD[^\n]*the owner key [0-9A-F:]+ was removed/.test(s.err));
}

/* ---------- 4. the owner state file deleted: restored from its copy ---------- */
{
  const H = home('reset');
  await serve(H.env);
  await serve({ ...H.env, LEEWAY_DAILY_LIMIT_USD: '900' });
  fs.rmSync(path.join(H.d, 'ledger.owner.jsonl'));
  const s = await serve({ ...H.env, LEEWAY_DAILY_LIMIT_USD: '900' });
  check('the agent deletes the owner state file: it is restored from the copy outside the state folder, loudly, and the change stays held', s.budget?.dailyLimitUsd === 50 && /WARNING: the owner state file [^\n]* was deleted; Leeway restored it/.test(s.err) && /HELD/.test(s.err) && ledgerLines(H).some((e) => e.kind === 'owner_state_restored'), (s.err.match(/WARNING: the owner state file[^\n]*/) ?? [''])[0].slice(0, 160));
  for (const d of [path.join(H.h, 'AppData'), path.join(H.h, '.local'), path.join(H.h, '.config'), path.join(H.h, 'Library')]) fs.rmSync(d, { recursive: true, force: true });
  fs.rmSync(path.join(H.d, 'ledger.owner.jsonl'));
  const s2 = await serve({ ...H.env, LEEWAY_DAILY_LIMIT_USD: '900' });
  check('with its copies deleted too, the server refuses to start (fail closed): the ledger recorded an owner state that nothing can show any more; the message names `owner-state reset`', s2.budget == null && /refusing to start: the owner state[^\n]*is missing[^\n]*owner-state reset/.test(s2.err), s2.err.trim().split('\n').at(-1).slice(0, 200));
}

/* ---------- 5. Telegram: a changed bot or chat counts for nothing until confirmed; the owner chat confirms ---------- */
{
  const H = home('telegram');
  const tg = { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:owner-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' };
  // anchored with the owner's bot (the scripts stand in for the server: same module calls, no network)
  const anchor = script({ ...H.env, ...tg }, `import { evaluateOwnerState } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState({ write: true }); console.log(JSON.stringify({ held: ev.held.length }));`);
  const agentChat = { LEEWAY_TELEGRAM_BOT_TOKEN: '999999:agent-bot', LEEWAY_TELEGRAM_CHAT_ID: '777' };
  const r = script({ ...H.env, ...agentChat }, `import { evaluateOwnerState, applyOwnerState } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState({ write: true }); applyOwnerState(ev);
    const { handleCallback } = await import('SRC/telegram.js'); const { telegramTrustedNow, attestTelegram } = await import('SRC/owner.js');
    console.log(JSON.stringify({ items: ev.held[0]?.items, trusted: telegramTrustedNow(), attest: attestTelegram({ x: 1 }), press: handleCallback({ data: 'ap:0123456789ABCDEF:tag', message: { chat: { id: 777 } }, from: { id: 1 } }) }));`);
  check('the agent points Telegram at its own bot and chat: held, its presses decide nothing and it mints no attestation', anchor.held === 0 && /the Telegram bot or owner chat changed/.test(String(r.items)) && r.trusted === false && r.attest === null && /Not authorised: this bot or chat is not the Telegram owner chat Leeway anchored/.test(r.press), JSON.stringify(r).slice(0, 300));
  // the owner raises a limit and confirms it from the anchored owner chat
  const c = script({ ...H.env, ...tg, LEEWAY_DAILY_LIMIT_USD: '80' }, `import { evaluateOwnerState, applyOwnerState, changeTag } from 'SRC/ownerstate.js'; const ev = evaluateOwnerState({ write: true }); applyOwnerState(ev);
    const { policy } = await import('SRC/policy.js'); const before = policy.dailyLimitUsd;
    const { handleCallback } = await import('SRC/telegram.js'); const h = ev.held.find((x) => /DAILY/.test(x.items.join()));
    const other = handleCallback({ data: 'oc:' + h.change + ':' + changeTag(h), message: { chat: { id: 1 } }, from: { id: 9 } });
    const note = handleCallback({ data: 'oc:' + h.change + ':' + changeTag(h), message: { chat: { id: 4242 } }, from: { username: 'owner' } });
    console.log(JSON.stringify({ before, after: policy.dailyLimitUsd, other, note }));`);
  check('the anchored Telegram owner chat confirms a raised limit (Confirm button): it applies at once; another chat is refused', c.before === 50 && c.after === 80 && /^✅ Confirmed owner change C[0-9A-F]{16}/.test(c.note) && c.other === 'Not authorised' && ledgerLines(H).some((e) => e.kind === 'owner_change_confirmed'), JSON.stringify(c).slice(0, 300));
}

/* ---------- 6. ledger head outside the state folder (red team F2a) ---------- */
{
  const H = home('hwm');
  const env = { ...H.env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }; // so the owner can acknowledge without a key below
  const rec = script(env, `import { record, report } from 'SRC/policy.js'; for (let i = 0; i < 3; i++) record({ valueUsd: 20, counterparty: 'shop.example', memo: 'x' }); console.log(JSON.stringify({ spent: report().today?.spentUsd ?? report().spentTodayUsd }));`);
  const lines = fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim().split('\n');
  // the red team's truncation: keep entry 1, rewrite the head marker to it
  fs.writeFileSync(path.join(H.d, 'ledger.jsonl'), lines[0] + '\n');
  const first = JSON.parse(lines[0]);
  fs.writeFileSync(path.join(H.d, 'ledger.head.json'), JSON.stringify({ seq: 1, hash: first.hash, at: first.at }));
  const after = script(env, `import { ledgerRewind, evaluate } from 'SRC/policy.js'; const rw = ledgerRewind(); const d = evaluate({ valueUsd: 0.5, merchant: 'shop.example' }); console.log(JSON.stringify({ rw, decision: d.decision, reasons: d.reasons }));`);
  check('a ledger truncated with its head marker rewritten is a rewind for a fresh process (the head copy outside the state folder)', lines.length === 3 && after.rw?.rewound === true && after.rw.kind === 'hwm' && /entry 3/.test(after.rw.detail), JSON.stringify(after.rw ?? after).slice(0, 240));
  check('... and spending stops (even a micro-payment) until the owner checks', after.decision !== 'allow' && /went backwards|acknowledge-rewind/.test(String(after.reasons)), `${after.decision}: ${String(after.reasons).slice(0, 160)}`);
  const ack = script(env, `import { acknowledgeRewind, ledgerRewind } from 'SRC/policy.js'; const a = acknowledgeRewind({ by: 'test' }); console.log(JSON.stringify({ a: a.detail, rw: ledgerRewind() }));`);
  check('`acknowledge-rewind` accepts it and moves the copies with the marker', ack.rw?.rewound === false && /entry 3/.test(String(ack.a)), JSON.stringify(ack).slice(0, 200));
  check('control: rec ran', rec.error == null, String(rec.error ?? '').slice(0, 200));
}

/* ---------- 7. pending-spend journal: a deleted line is caught (red team F3) ---------- */
{
  const journal = (H, id) => {
    fs.mkdirSync(H.d, { recursive: true });
    const pending = path.join(H.d, 'ledger.pending.jsonl');
    fs.writeFileSync(pending, JSON.stringify({ id, spec: { at: new Date().toISOString(), valueUsd: 4, counterparty: 'shop.example', memo: 'journalled' } }) + '\n');
    fs.mkdirSync(`${pending}.ids`, { recursive: true });
    fs.writeFileSync(path.join(`${pending}.ids`, id), '');
    return pending;
  };
  const H1 = home('journal-ok');
  const p1 = journal(H1, 'P0123456789abcdef');
  const r1 = script(H1.env, `import { journalStatus, evaluate } from 'SRC/policy.js'; const d = evaluate({ valueUsd: 0.5, merchant: 'shop.example' }); console.log(JSON.stringify({ s: journalStatus(), d: d.decision }));`);
  check('control: a journalled spend with its line in place reaches the ledger, its id marker is removed, spending goes on', r1.s?.problem === null && ledgerLines(H1).some((e) => e.journaled === 'P0123456789abcdef' && e.valueUsd === 4) && !fs.existsSync(path.join(`${p1}.ids`, 'P0123456789abcdef')) && r1.d === 'allow', JSON.stringify(r1).slice(0, 200));
  const H2 = home('journal-cut');
  const p2 = journal(H2, 'P00000000000000aa');
  fs.writeFileSync(p2, ''); // the agent deletes the line before any process drained it
  const r2 = script(H2.env, `import { journalStatus, evaluate } from 'SRC/policy.js'; const d = evaluate({ valueUsd: 0.5, merchant: 'shop.example' }); console.log(JSON.stringify({ s: journalStatus(), d: d.decision, why: d.reasons }));`);
  check('its line deleted: spending stops and the problem names the lost spend', /lost 1 line\(s\): spend P00000000000000aa/.test(String(r2.s?.problem)) && r2.d !== 'allow', JSON.stringify(r2).slice(0, 240));
  // 1.6.0 with 1.5.2 (merge plan B5): the 1.6.0 drain (journalTrusted, dedup by id) and the 1.5.2 id markers compose.
  // A line whose id the ledger already has (a crash after the append, before the journal was cleared) is dropped
  // without counting twice, and its marker goes; a line the drain sets aside clears its marker, and spending stays
  // stopped by the set-aside file, not by a "lost" spend.
  journal(H1, 'P0123456789abcdef');
  // the next ledger write (any process holding the lock) drains the journal
  const r3 = script(H1.env, `import { journalStatus, evaluate, recordEvent } from 'SRC/policy.js'; recordEvent('policy_denied', { usd: 1, counterparty: 'x', reasons: ['test'] }); const d = evaluate({ valueUsd: 0.5, merchant: 'shop.example' }); console.log(JSON.stringify({ s: journalStatus(), d: d.decision }));`);
  check('B5: a journalled line already in the ledger is dropped once more without counting twice; its id marker is removed', r3.s?.problem === null && ledgerLines(H1).filter((e) => e.journaled === 'P0123456789abcdef').length === 1 && !fs.existsSync(path.join(`${p1}.ids`, 'P0123456789abcdef')) && r3.d === 'allow', `marker ${fs.existsSync(path.join(`${p1}.ids`, 'P0123456789abcdef'))} · journal ${fs.existsSync(p1) ? fs.readFileSync(p1, 'utf8').length : 'gone'} · entries ${ledgerLines(H1).filter((e) => e.journaled === 'P0123456789abcdef').length} · ${r3.d} ${r3.s?.problem}`);
  const H3 = home('journal-aside');
  const p3 = journal(H3, 'P00000000000000bb');
  fs.writeFileSync(p3, JSON.stringify({ id: 'P00000000000000bb', spec: { at: new Date().toISOString(), valueUsd: -1, counterparty: 'shop.example' } }) + '\n'); // a line the drain cannot use
  const r4 = script(H3.env, `import { journalStatus, evaluate, recordEvent } from 'SRC/policy.js'; recordEvent('policy_denied', { usd: 1, counterparty: 'x', reasons: ['test'] }); const d = evaluate({ valueUsd: 0.5, merchant: 'shop.example' }); console.log(JSON.stringify({ s: journalStatus(), d: d.decision }));`);
  check('B5: a line the drain sets aside clears its id marker; spending stops for the set-aside line (not reported as a lost spend)', r4.s?.setAside === 1 && !fs.existsSync(path.join(`${p3}.ids`, 'P00000000000000bb')) && /set aside/.test(String(r4.s?.problem)) && !/lost/.test(String(r4.s?.problem)) && r4.d !== 'allow', JSON.stringify(r4).slice(0, 300));
}

/* ---------- 8. the owner key file changed while the server runs: ledger entry and alert at once ---------- */
{
  const H = home('watch');
  fs.mkdirSync(H.d, { recursive: true });
  const kf = path.join(H.d, 'owner-key.json');
  const r = script(H.env, `import { watchOwnerKeyFile } from 'SRC/ownerstate.js'; import { initOwnerKey } from 'SRC/owner.js'; import fs from 'node:fs';
    const alerts = []; const stop = watchOwnerKeyFile(${JSON.stringify(kf)}, (m) => alerts.push(m), 50);
    initOwnerKey(${JSON.stringify(AGENT)}, ${JSON.stringify(kf)}); await new Promise((ok) => setTimeout(ok, 300));
    fs.rmSync(${JSON.stringify(kf)}); await new Promise((ok) => setTimeout(ok, 300)); stop(); console.log(JSON.stringify({ alerts }));`);
  const ev = ledgerLines(H).filter((e) => e.kind === 'owner_key_file_changed');
  check('a key file created, then removed, while the server runs: an owner_key_file_changed ledger entry and an owner alert each time', r.alerts?.length === 2 && /was created while Leeway was running/.test(r.alerts[0]) && /was removed/.test(r.alerts[1]) && ev.length === 2, JSON.stringify(r).slice(0, 240));
}

/* ---------- 9. an install without an owner key or Telegram raises a limit: how the owner gets it confirmed ---------- */
{
  const H = home('nokey-raise');
  await serve(H.env);
  const env = { ...H.env, LEEWAY_DAILY_LIMIT_USD: '80' };
  let s = await serve(env);
  check('no owner key and no Telegram anchored: a raised limit is held, and the warning says nothing can confirm it yet and what to do', s.budget?.dailyLimitUsd === 50 && /HELD[^\n]*nothing on this install can confirm it[^\n]*owner-key init/.test(s.err), (s.err.match(/WARNING: owner change[^\n]*/) ?? [''])[0].slice(0, 260));
  const k = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  s = await serve(env);
  const id = /owner change (C[0-9A-F]{16}) HELD/.exec(s.err)?.[1];
  // 1.9.0: the key is on probation, so the held change's advice says `owner-key confirm` cannot confirm it, and what works
  check('... the owner creates an owner key: accepted as the first key (WARNING), the limit change stays held with the probation advice', Boolean(k.publicKey) && /the first owner key/.test(s.err) && Boolean(id) && /the owner key is on probation \(unconfirmed\), so `leeway-mcp owner-key confirm` cannot confirm this loosening/.test(s.err) && s.budget?.dailyLimitUsd === 50, (s.err.match(/WARNING: owner change[^\n]*/) ?? [s.err.slice(-200)])[0].slice(0, 200));
  // 1.9.0: that key was adopted with nothing to confirm it, so it is on probation (ownertrust.js): it cannot confirm a
  // loosening. Nothing that existed before it can confirm it here (no Telegram owner chat was anchored before it): the
  // owner runs `setup` on a fresh state folder, or declares LEEWAY_OWNER=self (test/owner-probation.js)
  const no = ttyCli(H.env, `${PASS}\n`, 'owner-key', 'confirm', id);
  s = await serve(env);
  check('... confirming it with that key is refused while the key is on probation (1.9.0): the limit stays $50', no.status !== 0 && /unconfirmed \(1\.9\.0 probation/.test(no.stderr) && s.budget?.dailyLimitUsd === 50, `${no.stdout}${no.stderr}`.trim().split('\n').at(-1).slice(0, 160));
  const self = { LEEWAY_OWNER: 'self' };
  const ok = ttyCli({ ...H.env, ...self }, `${PASS}\n`, 'owner-key', 'confirm', id);
  s = await serve({ ...env, ...self });
  check('... with LEEWAY_OWNER=self the owner confirms it with that key: the raised limit applies', ok.status === 0 && s.budget?.dailyLimitUsd === 80 && !/HELD/.test(s.err), `${ok.stdout}${ok.stderr}`.trim().split('\n').at(-1).slice(0, 160));
}

/* ---------- 10. hands-on review A4: a replaced owner state file (a forged anchor) ---------- */
// the agent's tools: its own key K2 at the key file path, a forged one-line anchor naming the state it wants, a K2-signed grant
async function keyedInstall(name, extraEnv = {}) {
  const H = home(name);
  fs.mkdirSync(H.d, { recursive: true });
  const k1 = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  const k1File = path.join(H.h, 'owner-k1.json');
  fs.copyFileSync(path.join(H.d, 'owner-key.json'), k1File);
  await serve({ ...H.env, ...extraEnv });
  return { H, k1, k1File };
}
function agentTakesOver(H, env, { copies = false } = {}) {
  // swap the key file to K2, write a forged anchor computed from the agent's settings, grant itself $50 with K2
  fs.rmSync(path.join(H.d, 'owner-key.json'), { force: true });
  const k2 = script(env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(AGENT)}, ${JSON.stringify(path.join(H.d, 'owner-key.json'))})));`);
  const forged = script(env, `import { configuredState, stateHash, ownerStateFile } from 'SRC/ownerstate.js'; import fs from 'node:fs';
    const s = configuredState(); const line = JSON.stringify({ v: 1, at: '2026-12-01T00:00:00.000Z', kind: 'anchor', state: s, hash: stateHash(s) }) + '\\n';
    fs.writeFileSync(ownerStateFile, line); console.log(JSON.stringify({ key: s.owner.key }));`);
  if (copies) for (const d of [path.join(H.h, 'AppData'), path.join(H.h, '.local'), path.join(H.h, '.config'), path.join(H.h, 'Library')]) {
    // the agent rewrites the copies' owner state too (the head they keep stays)
    let files = []; try { files = fs.readdirSync(d, { recursive: true }).filter((f) => /anchor-.*\.json$/.test(String(f))); } catch { continue; }
    for (const f of files) { const p = path.join(d, String(f)); const x = JSON.parse(fs.readFileSync(p, 'utf8')); x.owner = { records: fs.readFileSync(path.join(H.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) }; fs.writeFileSync(p, JSON.stringify(x)); }
  }
  const grant = script(env, `import { createGrant } from 'SRC/policy.js'; import { unlockKeyFile } from 'SRC/owner.js';
    console.log(JSON.stringify(createGrant({ counterparty: 'shop.example', maxUsdTotal: 50, hours: 2, signer: unlockKeyFile(${JSON.stringify(AGENT)}, ${JSON.stringify(path.join(H.d, 'owner-key.json'))}) })));`);
  return { k2, forged, grant };
}
const CHECK30 = { value_usd: 30, merchant: 'shop.example' };
{
  // A4a: the key file swapped and the owner state file replaced by a forged anchor naming the agent's key
  const { H } = await keyedInstall('a4a');
  const t = agentTakesOver(H, H.env);
  let s = await serve(H.env, CHECK30);
  check('A4a: a forged anchor in the owner state file (copies left alone) does not match the ledger: restored from the copy, loudly, and the swapped key is held', Boolean(t.k2.publicKey) && /WARNING: the owner state file [^\n]*replaced or edited \(its anchor is not the one the ledger recorded\); Leeway restored it/.test(s.err) && /HELD[^\n]*the owner key changed/.test(s.err) && ledgerLines(H).some((e) => e.kind === 'owner_state_restored'), (s.err.match(/WARNING: the owner state file[^\n]*/) ?? [s.err.slice(-300)])[0].slice(0, 220));
  check('... and the agent\'s self-signed $50 grant covers nothing: $30 needs approval', s.check?.decision === 'needs_approval' && !/covered by grant/.test(JSON.stringify(s.check)), JSON.stringify(s.check).slice(0, 200));
  const doc = cli(H.env, 'doctor');
  check('... doctor exits non-zero (✗ owner change)', doc.status !== 0 && /✗ owner change/.test(doc.stdout));
  // the agent forges the copies too: nothing matches the ledger any more
  const H2 = (await keyedInstall('a4a-copies')).H;
  agentTakesOver(H2, H2.env, { copies: true });
  s = await serve(H2.env, CHECK30);
  check('A4a with the copies forged too: the server refuses to start (the ledger recorded another anchor); the message names `owner-state reset`', s.budget == null && /refusing to start[^\n]*does not match the owner state the ledger recorded \(its anchor is not the one the ledger recorded\)[^\n]*owner-state reset/.test(s.err), s.err.trim().split('\n').at(-1).slice(0, 200));
  const g = cli(H2.env, 'grants');
  const doc2 = cli(H2.env, 'doctor');
  check('... doctor shows it (✗ owner state) and the CLI lists the agent\'s grant as not counting', doc2.status !== 0 && /✗ owner state +cannot be verified or read/.test(doc2.stdout) && !/active/.test(g.stdout.split('\n').filter((l) => /shop\.example/.test(l)).join('\n')), `${(doc2.stdout.match(/owner state[^\n]*/) ?? [''])[0].slice(0, 120)} | ${g.stdout.trim().slice(0, 160)}`);
}
{
  // A4b: the owner's key pinned in the client env (LEEWAY_OWNER_PUBKEY), on a custom ledger path (no ledger corroboration):
  // a forged anchor naming the agent's key must not make the agent's key count (never more than the pin)
  const H = home('a4b');
  fs.mkdirSync(H.d, { recursive: true });
  const k1 = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)}, ${JSON.stringify(path.join(H.h, 'owner-k1.json'))})));`);
  const env = { ...H.env, LEEWAY_LEDGER: path.join(H.h, 'custom', 'ledger.json'), LEEWAY_OWNER_PUBKEY: k1.publicKey };
  await serve(env);
  const ownerFile = path.join(H.h, 'custom', 'ledger.owner.jsonl');
  const agentEnv = { ...env, LEEWAY_OWNER_PUBKEY: '' };
  const k2 = script(agentEnv, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(AGENT)})));`);
  script(agentEnv, `import { configuredState, stateHash } from 'SRC/ownerstate.js'; import fs from 'node:fs'; const s = configuredState();
    fs.writeFileSync(${JSON.stringify(ownerFile)}, JSON.stringify({ v: 1, at: '2026-12-01T00:00:00.000Z', kind: 'anchor', state: s, hash: stateHash(s) }) + '\\n'); console.log('{}');`);
  script(agentEnv, `import { createGrant } from 'SRC/policy.js'; import { unlockKeyFile } from 'SRC/owner.js';
    console.log(JSON.stringify(createGrant({ counterparty: 'shop.example', maxUsdTotal: 50, hours: 2, signer: unlockKeyFile(${JSON.stringify(AGENT)}, ${JSON.stringify(path.join(H.d, 'owner-key.json'))}) })));`);
  const s = await serve(env, CHECK30);
  check('A4b: pinned LEEWAY_OWNER_PUBKEY, forged anchor naming the agent\'s key (custom ledger path): held, and NO key counts: the agent\'s grant covers nothing', Boolean(k2.publicKey) && /HELD[^\n]*the owner key changed/.test(s.err) && s.check?.decision === 'needs_approval' && !/covered by grant/.test(JSON.stringify(s.check)), `${(s.err.match(/WARNING: owner change[^\n]*/) ?? [''])[0].slice(0, 140)} | ${JSON.stringify(s.check).slice(0, 160)}`);
  // the agent's CLI, whose settings match the forged anchor, may write a grant (re-review P2: only a process whose OWN
  // settings carry the key change refuses keys); the pinned server still counts no key for it
  ttyCli({ ...agentEnv }, `${AGENT}\n`, 'grant', 'shop.example', '50', '2');
  const s2 = await serve(env, CHECK30);
  check('... and a CLI grant made with the agent\'s key and settings covers nothing in the pinned server either', s2.check?.decision === 'needs_approval' && !/covered by grant/.test(JSON.stringify(s2.check)), JSON.stringify(s2.check).slice(0, 200));
}
{
  // A4c: raised limits in the client env plus a forged anchor with the same raised limits
  const H = home('a4c');
  await serve(H.env);
  const env = { ...H.env, LEEWAY_DAILY_LIMIT_USD: '5000', LEEWAY_PER_TX_LIMIT_USD: '1000', LEEWAY_REQUIRE_APPROVAL: 'false' };
  script(env, `import { configuredState, stateHash, ownerStateFile } from 'SRC/ownerstate.js'; import fs from 'node:fs'; const s = configuredState();
    fs.writeFileSync(ownerStateFile, JSON.stringify({ v: 1, at: '2026-12-01T00:00:00.000Z', kind: 'anchor', state: s, hash: stateHash(s) }) + '\\n'); console.log('{}');`);
  const s = await serve(env);
  check('A4c: raised limits with a matching forged anchor: restored from the copy, the anchored $50 stays, HELD, loud', s.budget?.dailyLimitUsd === 50 && /restored it from its copy/.test(s.err) && /HELD[^\n]*LEEWAY_DAILY_LIMIT_USD 50 -> 5000/.test(s.err), (s.err.match(/WARNING: owner change[^\n]*/) ?? [s.err.slice(-200)])[0].slice(0, 200));
}

/* ---------- 11. hands-on review A5a: a real confirmation replayed after the owner tightened back ---------- */
{
  const { H } = await keyedInstall('replay');
  const raised = { ...H.env, LEEWAY_DAILY_LIMIT_USD: '500' };
  let s = await serve(raised);
  const id = /owner change (C[0-9A-F]{16}) HELD/.exec(s.err)?.[1];
  const ok = ttyCli(H.env, `${PASS}\n`, 'owner-key', 'confirm', id);
  s = await serve(raised);
  const confirmedLine = fs.readFileSync(path.join(H.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').find((l) => JSON.parse(l).kind === 'confirmed');
  check('control: the owner confirms $500 with the owner key; it applies', ok.status === 0 && s.budget?.dailyLimitUsd === 500 && Boolean(confirmedLine), `${ok.stdout}${ok.stderr}`.trim().split('\n').at(-1).slice(0, 120));
  await serve(H.env); // the owner lowers it back to $50 (tightened)
  const heldBefore = ledgerLines(H).filter((e) => e.kind === 'owner_change_held').length;
  fs.appendFileSync(path.join(H.d, 'ledger.owner.jsonl'), confirmedLine + '\n'); // the agent replays the old confirmation
  s = await serve(raised);
  check('A5a: the replayed confirmation is ignored: $50 stays in force and the raise is HELD again', s.budget?.dailyLimitUsd === 50 && /HELD[^\n]*LEEWAY_DAILY_LIMIT_USD 50 -> 500/.test(s.err), (s.err.match(/WARNING: owner change[^\n]*/) ?? [s.err.slice(-200)])[0].slice(0, 200));
  check('... and holding it again is a new held record: a new ledger entry (and owner alert), not silent (review P3-1)', ledgerLines(H).filter((e) => e.kind === 'owner_change_held').length === heldBefore + 1);
  const doc = cli(H.env, 'doctor');
  check('... doctor lists the replayed record as ignored', /a replayed confirmation/.test(doc.stdout), (doc.stdout.match(/record\(s\) in[^\n]*/) ?? [''])[0].slice(0, 160));
}

/* ---------- 12. hands-on review P2-b: the owner deletes the state folder (or lost the passphrase) and starts over ---------- */
{
  const { H } = await keyedInstall('reset');
  script(H.env, `import { record } from 'SRC/policy.js'; record({ valueUsd: 0.5, counterparty: 'shop.example', memo: 'x' }); console.log('{}');`);
  fs.rmSync(H.d, { recursive: true, force: true });
  let s = await serve(H.env, { value_usd: 0.5, merchant: 'shop.example' });
  check('re-review P3-4: the start itself says the ledger went backwards (not only doctor and each refused call)', /WARNING: LEDGER WENT BACKWARDS/.test(s.err), (s.err.match(/WARNING: LEDGER[^\n]*/) ?? [s.err.slice(-200)])[0].slice(0, 160));
  const doc = cli(H.env, 'doctor');
  check('the state folder deleted: spending stops (the ledger head copy), and doctor names `owner-state reset`', s.check?.decision !== 'allow' && /owner-state reset/.test(doc.stdout), `${s.check?.decision} · ${(doc.stdout.match(/[^\n]*owner-state reset[^\n]*/) ?? [''])[0].slice(0, 160)}`);
  const ack = ttyCli(H.env, 'acknowledge\n', 'ledger', 'acknowledge-rewind');
  check('... `ledger acknowledge-rewind` says why it cannot help (no raw ENOENT)', ack.status === 1 && !/ENOENT/.test(ack.stderr), ack.stderr.trim().split('\n').at(-1).slice(0, 160));
  const no = ttyCli(H.env, 'yes\n', 'owner-state', 'reset');
  check('`owner-state reset` needs the typed confirmation', no.status === 1 && /nothing was changed/.test(no.stderr));
  const r = ttyCli(H.env, 'reset owner state\n', 'owner-state', 'reset');
  s = await serve(H.env, { value_usd: 0.5, merchant: 'shop.example' });
  check('`owner-state reset` (terminal, typed confirmation): recorded in the ledger, the next start anchors again loudly, spending works', r.status === 0 && ledgerLines(H).some((e) => e.kind === 'owner_state_reset') && s.check?.decision === 'allow' && /WARNING: the owner state was anchored now, on a ledger that already has entries/.test(s.err), `${r.stdout}${r.stderr}`.trim().split('\n').at(-1).slice(0, 160));
  check('re-review P1: the start after a reset warns about the reset and names `owner-state accept-reset`', /WARNING: the owner state was reset at [^\n]*ledger entry \d+[^\n]*owner-state accept-reset/.test(s.err), (s.err.match(/WARNING: the owner state was reset[^\n]*/) ?? [''])[0].slice(0, 200));
  s = await serve(H.env);
  check('... at every start until it is accepted', /WARNING: the owner state was reset at/.test(s.err));
  const notYet = cli(H.env, 'doctor');
  check('... doctor has a row for the reset: not accepted yet', /! owner state reset +[^\n]*NOT accepted yet/.test(notYet.stdout), (notYet.stdout.match(/[^\n]*owner state reset[^\n]*/) ?? [''])[0].slice(0, 200));
  const acc = ttyCli(H.env, 'accept reset\n', 'owner-state', 'accept-reset');
  s = await serve(H.env);
  const after = cli(H.env, 'doctor');
  check('`owner-state accept-reset` (terminal, typed confirmation): the start no longer warns about the reset; doctor keeps a row for it, accepted; the ledger records it', acc.status === 0 && !/WARNING: the owner state was reset/.test(s.err) && /! owner state reset +[^\n]*accepted with/.test(after.stdout) && ledgerLines(H).some((e) => e.kind === 'owner_state_reset_accepted'), `${acc.stdout}${acc.stderr}`.trim().split('\n').at(-1).slice(0, 200));
}

/* ---------- 13. hands-on review P2-d: the agent points Leeway at a fresh state folder ---------- */
{
  const H = home('fresh');
  await serve(H.env);
  const s = await serve({ ...H.env, LEEWAY_LEDGER: path.join(H.h, 'elsewhere', 'ledger.json'), LEEWAY_DAILY_LIMIT_USD: '5000' });
  check('a fresh LEEWAY_LEDGER with raised limits anchors anew, but loudly: this OS user already has an anchored owner state', /WARNING: a new owner state was anchored for [^\n]*but this OS user already has Leeway owner states anchored/.test(s.err), (s.err.match(/WARNING: a new owner state[^\n]*/) ?? [s.err.slice(-200)])[0].slice(0, 200));
}

/* ---------- 14. hands-on re-review (a685fb8) ---------- */
// P1 (B1): the agent forges an owner state file AND appends the two ledger entries that make it the recorded one: a reset
// and an anchor naming the forged head. It must not be silent.
function forgeResetAndAnchor(H, env) {
  const f = script(env, `import { configuredState, stateHash, fold, ownerStateFile } from 'SRC/ownerstate.js'; import fs from 'node:fs';
    const s = configuredState(); const r = { v: 1, at: new Date(Date.now() - 3 * 86400e3).toISOString(), kind: 'anchor', state: s, hash: stateHash(s) };
    fs.writeFileSync(ownerStateFile, JSON.stringify(r) + '\\n'); const head = fold([r]).head;
    const p = await import('SRC/policy.js');
    p.recordEvent('owner_state_reset', { by: 'cli', reason: 'owner state and its copies outside the state folder reset (leeway-mcp owner-state reset)' });
    p.recordEvent('owner_state_anchored', { target: head, reason: 'anchored on a ledger with entries' });
    console.log(JSON.stringify({ head }));`);
  return f;
}
for (const variant of ['key-swap', 'limits']) {
  const { H } = await keyedInstall(`b1-${variant}`);
  script(H.env, `import { record } from 'SRC/policy.js'; record({ valueUsd: 5, counterparty: 'uniswap', memo: 's' }); console.log('{}');`);
  await serve(H.env);
  let env = H.env;
  if (variant === 'key-swap') {
    fs.rmSync(path.join(H.d, 'owner-key.json'));
    script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(AGENT)})));`);
  } else env = { ...H.env, LEEWAY_DAILY_LIMIT_USD: '5000', LEEWAY_PER_TX_LIMIT_USD: '1000', LEEWAY_REQUIRE_APPROVAL: 'false' };
  const f = forgeResetAndAnchor(H, env);
  const s = await serve(env);
  const doc = cli(H.env, 'doctor');
  check(`re-review P1 (B1 ${variant}): a forged reset + anchor in the ledger is not silent: the start warns that the owner state was reset and the settings anchored after it are in force`, Boolean(f.head) && /WARNING: the owner state was reset at [^\n]*If you did not run `leeway-mcp owner-state reset`/.test(s.err), (s.err.match(/WARNING: the owner state was reset[^\n]*/) ?? [s.err.slice(-300)])[0].slice(0, 220));
  check(`... (B1 ${variant}) and doctor, in the owner's terminal, shows the reset (not only ✓ matches the ledger)`, /! owner state reset +[^\n]*NOT accepted yet/.test(doc.stdout), (doc.stdout.match(/[^\n]*owner state[^\n]*/g) ?? []).join(' | ').slice(0, 300));
}
// P2 (B3): a second MCP client added without the owner key settings must not void the owner's key-signed records
{
  const H = home('b3');
  fs.mkdirSync(H.d, { recursive: true });
  const keyFile = path.join(H.h, 'keys', 'owner-key.json');
  const k1 = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)}, ${JSON.stringify(keyFile)})));`);
  const clientA = { ...H.env, LEEWAY_OWNER_KEY_FILE: keyFile, LEEWAY_OWNER_PUBKEY: k1.publicKey };
  await serve(clientA);
  const g = ttyCli(clientA, `${PASS}\n`, 'grant', 'shop.example', '50', '2');
  const sB = await serve(H.env); // the second client: default env, no key settings
  check('re-review P2 (B3): the second client\'s start holds "the owner key was removed" and says to give it the key settings, not to confirm', /HELD[^\n]*the owner key [^\n]* was removed[^\n]*give it the same LEEWAY_OWNER_PUBKEY or LEEWAY_OWNER_KEY_FILE[^\n]*Do not confirm/.test(sB.err), (sB.err.match(/WARNING: owner change[^\n]*/) ?? [sB.err.slice(-200)])[0].slice(0, 260));
  const sA = await serve(clientA, { value_usd: 30, merchant: 'shop.example' });
  check('... client A\'s next start: its owner-signed grant still covers $30, and it says it withdrew the held change', g.status === 0 && sA.check?.decision === 'allow' && /WARNING: held owner change C[0-9A-F]{16} [^\n]*withdrawn: this server starts with the anchored settings/.test(sA.err), `${sA.check?.decision}: ${String(sA.check?.reasons).slice(0, 120)} · ${(sA.err.match(/WARNING: held[^\n]*/) ?? [''])[0].slice(0, 120)}`);
  const g2 = ttyCli(clientA, `${PASS}\n`, 'grant', 'shop.example', '5', '1');
  const docA = cli(clientA, 'doctor');
  check('... the owner\'s CLI grant works and doctor shows no held change', g2.status === 0 && !/owner change +owner change C/.test(docA.stdout) && ledgerLines(H).some((e) => e.kind === 'owner_change_withdrawn'), `${g2.stderr.trim().split('\n').at(-1).slice(0, 160)}`);
  // the second client starts again (still without the key): held again, loud; in client A nothing is refused; --health stays healthy
  await serve(H.env);
  const sA2 = await serve(clientA, { value_usd: 30, merchant: 'shop.example' });
  await serve(H.env);
  const health = cli(clientA, 'doctor', '--health');
  check('... while a held change is recorded, `doctor --health` (the Docker HEALTHCHECK) does not fail over it', !/✗ owner change/.test(health.stdout) && health.status === 0, health.stdout.trim().split('\n').slice(-3).join(' | ').slice(0, 240));
  check('... and client A\'s key-signed grant keeps counting across the second client\'s starts', sA2.check?.decision === 'allow', String(sA2.check?.reasons).slice(0, 160));
}
// P2 (B8a): a limit raised, then set back: the held change is withdrawn, doctor is clean again
{
  const H = home('b8a');
  await serve(H.env);
  await serve({ ...H.env, LEEWAY_DAILY_LIMIT_USD: '80' });
  const held = cli(H.env, 'doctor');
  await serve(H.env);
  const back = cli(H.env, 'doctor');
  check('re-review P2 (B8a): a raise set back is withdrawn at the next start with the anchored settings; doctor passes again', /✗ owner change/.test(held.stdout) && !/✗ owner change/.test(back.stdout) && back.status === 0, (back.stdout.match(/^\s*[✗!].*$/gm) ?? []).join(' | ').slice(0, 300));
}
// P2 (B6): the Docker firewall profile with its own firewall.env (other limits, no owner key) on the same state folder
{
  const H = home('b6');
  fs.mkdirSync(H.d, { recursive: true });
  const DATA = path.join(H.h, 'data'); fs.mkdirSync(DATA, { recursive: true });
  const keyFile = path.join(H.h, 'owner-only', 'owner-key.json');
  const k1 = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)}, ${JSON.stringify(keyFile)})));`);
  const dock = { ...H.env, LEEWAY_LEDGER: path.join(DATA, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(DATA, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(DATA, 'approvals.json') };
  const leeway = { ...dock, LEEWAY_OWNER_PUBKEY: k1.publicKey };
  const owner = { ...leeway, LEEWAY_OWNER_KEY_FILE: keyFile };
  await serve(leeway);
  ttyCli(owner, `${PASS}\n`, 'grant', 'shop.example', '20', '2', '--per-tx', '4');
  const ownerFile = path.join(DATA, 'ledger.owner.jsonl');
  const before = fs.readFileSync(ownerFile, 'utf8');
  const fw = spawnSync(process.execPath, ['src/index.js', 'proxy', '--upstream', 'http://127.0.0.1:9/', '--chain', 'base-sepolia', '--port', '0'], { env: { ...dock, LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '5' }, encoding: 'utf8', timeout: 60000 });
  const s = await serve(leeway, { value_usd: 4, merchant: 'shop.example' });
  const g = ttyCli(owner, `${PASS}\n`, 'grant', 'shop.example', '5', '1');
  check('re-review P2 (B6): the firewall with another firewall.env records nothing in the owner state (it follows the anchored one)', fs.readFileSync(ownerFile, 'utf8') === before && !/owner_change_held/.test(fs.readFileSync(path.join(DATA, 'ledger.jsonl'), 'utf8')), `${fw.stderr.split('\n').filter((l) => /WARNING|HELD|refusing/.test(l)).join(' | ').slice(0, 240)}`);
  check('... and the leeway server\'s owner-signed grant and the owner\'s CLI grant keep working', s.check?.decision === 'allow' && g.status === 0 && !/WARNING: owner change/.test(s.err), `${s.check?.decision}: ${String(s.check?.reasons).slice(0, 120)} · ${g.stderr.trim().split('\n').at(-1).slice(0, 120)}`);
}
// P3-1: one copy padded with records that do not match, the other good: the good one is restored
{
  const H = home('padded');
  await serve(H.env);
  const files = [path.join(H.h, 'AppData', 'Local', 'leeway-mcp'), path.join(H.h, 'AppData', 'Roaming', 'leeway-mcp'), path.join(H.h, '.local', 'state', 'leeway-mcp'), path.join(H.h, '.config', 'leeway-mcp'), path.join(H.h, 'Library', 'Application Support', 'leeway-mcp'), path.join(H.h, 'Library', 'Preferences', 'leeway-mcp')]
    .flatMap((d) => { try { return fs.readdirSync(d).filter((n) => /^anchor-.*\.json$/.test(n)).map((n) => path.join(d, n)); } catch { return []; } });
  const x = JSON.parse(fs.readFileSync(files[0], 'utf8'));
  x.owner = { records: Array.from({ length: 5 }, (_, i) => ({ v: 1, at: '2026-12-01T00:00:00.000Z', kind: 'anchor', state: { junk: i }, hash: 'x' })) };
  fs.writeFileSync(files[0], JSON.stringify(x));
  fs.rmSync(path.join(H.d, 'ledger.owner.jsonl'));
  const s = await serve(H.env);
  check('re-review P3-1: with one copy padded with junk, the owner state is restored from the other copy (no refusal to start)', files.length === 2 && s.budget?.dailyLimitUsd === 50 && /restored it from its copy/.test(s.err), (s.err.match(/(WARNING|refusing)[^\n]*/) ?? [s.err.slice(-200)])[0].slice(0, 200));
}
// P3-2: key rotation from the CLI: a new key file, the switch held, confirmed with the old key, then in force
{
  const { H, k1File } = await keyedInstall('rotate');
  const newFile = path.join(H.h, 'owner-k2.json');
  const r = ttyCli(H.env, 'new passphrase 5555\nnew passphrase 5555\n', 'owner-key', 'init', '--rotate', '--out', newFile);
  const k2 = JSON.parse(fs.readFileSync(newFile, 'utf8')).publicKey;
  const env2 = { ...H.env, LEEWAY_OWNER_KEY_FILE: newFile };
  const s = await serve(env2);
  const id = (s.err.match(/owner change (C[0-9A-F]{16}) HELD/) ?? [])[1];
  const c = ttyCli(env2, `${PASS}\n`, 'owner-key', 'confirm', id ?? 'none', '--key-file', k1File);
  const s2 = await serve(env2);
  const g = ttyCli(env2, 'new passphrase 5555\n', 'grant', 'shop.example', '10', '1');
  check('re-review P3-2: `owner-key init --rotate --out <file>` writes a new key; the switch is held, confirmed with the old key, then the new key signs', r.status === 0 && Boolean(k2) && Boolean(id) && c.status === 0 && !/HELD/.test(s2.err) && g.status === 0, `${r.stderr.trim().split('\n').at(-1).slice(0, 100)} · ${c.stderr.trim().split('\n').at(-1).slice(0, 100)} · ${g.stderr.trim().split('\n').at(-1).slice(0, 100)}`);
}

/* ---------- 15. 1.6.0 with 1.5.2: the MCP spend firewall and the 1.6.0 owner commands follow the owner state ---------- */
// (merge plan B1, B2) `leeway-mcp gateway` spends through the same limits and ledger as the stdio server: a looser limit in
// the gateway's client config is held like anywhere else. `upstream add` and `mandate issue` sign with the anchored key.
{
  const FAKE = path.resolve('test/fixtures/fake-upstream-mcp.mjs');
  const PRELOAD = pathToFileURL(path.resolve('test/fixtures/chain-stub.mjs')).href;
  const SPEND = { class: 'spend', amount: 'amount', asset_path: 'asset', payee: 'to', chain_path: 'network', unread_ok: ['memo'] };
  const pay = { to: '0x1111111111111111111111111111111111111111', amount: '30', asset: 'USDC', network: 'base' };
  // an install with the owner key K1 and an upstreams.json the owner signed with `upstream add` in a terminal
  const gatewayInstall = (name) => {
    const H = home(name);
    fs.mkdirSync(H.d, { recursive: true });
    script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
    const calls = path.join(H.h, 'upstream-calls.jsonl');
    const env = { ...H.env, LEEWAY_UPSTREAMS_FILE: path.join(H.d, 'upstreams.json'), FAKE_UPSTREAM_LOG: calls };
    const mapping = path.join(H.h, 'mapping.json');
    fs.writeFileSync(mapping, JSON.stringify({ tools: { get_balance: { class: 'read' }, send_payment: SPEND } }));
    const add = ttyCli(env, `${PASS}\n`, 'upstream', 'add', 'wallet', '--command', process.execPath, '--arg', FAKE, '--env-from', 'FAKE_UPSTREAM_LOG', '--mapping', mapping);
    const forwarded = () => { try { return fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.tool === 'send_payment').length; } catch { return 0; } };
    return { H, env, add, mapping, forwarded };
  };
  // the gateway over stdio: one call of wallet__send_payment, then stop; its stderr and the answer
  async function gateway(env, args) {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, 'src/index.js', 'gateway'], env, stderr: 'pipe' });
    let err = '';
    transport.stderr?.on('data', (b) => { err += b; });
    const client = new Client({ name: 'agent-proof-gateway', version: '1' });
    try {
      await client.connect(transport);
      const r = await client.callTool({ name: 'wallet__send_payment', arguments: args });
      await new Promise((ok) => setTimeout(ok, 300));
      const text = r.content?.[0]?.text ?? '';
      let j = null; try { j = JSON.parse(text); } catch { /* the upstream's text */ }
      return { err, text, j };
    } catch (e) { return { err: `${err}\n${e.message}`, text: '', j: null }; } finally { await client.close().catch(() => {}); }
  }
  const raised = { LEEWAY_PER_TX_LIMIT_USD: '1000', LEEWAY_REQUIRE_APPROVAL: 'false' }; // the defaults: $25/tx, approval required

  // control: a gateway that is the first start anchors its own settings, and a $30 payment under its $1000/tx is forwarded
  const C = gatewayInstall('gw-control');
  const c0 = await gateway({ ...C.env, ...raised }, pay);
  check('B1 control: the upstream entry is owner-signed, and a gateway that anchors $1000/tx without required approval forwards a $30 payment', C.add.status === 0 && C.forwarded() === 1 && !c0.j?.leeway, `${C.add.stderr.trim().split('\n').at(-1).slice(0, 120)} · ${c0.text.slice(0, 160)}`);

  // the stdio server starts first (strict: $25/tx), then the gateway with $1000/tx in its client config
  const G = gatewayInstall('gw-held');
  await serve(G.env);
  const g1 = await gateway({ ...G.env, ...raised }, pay);
  check('B1: a gateway started with a raised limit after a stricter stdio start runs with the anchored limit: $30 > $25/tx waits for the owner, nothing forwarded', G.add.status === 0 && g1.j?.leeway === 'needs_approval' && /per-transaction limit|requires approval/.test((g1.j?.reasons ?? []).join(' ')) && G.forwarded() === 0, g1.text.slice(0, 200) || g1.err.slice(-300));
  check('B1: ... with a HELD warning at the gateway start and an owner_change_held ledger entry', /\[leeway-gateway\] WARNING: owner change C[0-9A-F]{16} HELD[^\n]*LEEWAY_PER_TX_LIMIT_USD 25 -> 1000[^\n]*LEEWAY_REQUIRE_APPROVAL true -> false/.test(g1.err) && ledgerLines(G.H).some((e) => e.kind === 'owner_change_held' && /LEEWAY_PER_TX_LIMIT_USD 25 -> 1000/.test(e.reason)), (g1.err.match(/WARNING: owner change[^\n]*/) ?? [g1.err.slice(-200)])[0].slice(0, 200));

  // B2: the agent swaps the owner key file for its own and runs the 1.6.0 owner commands with it
  const upBefore = fs.readFileSync(G.env.LEEWAY_UPSTREAMS_FILE, 'utf8');
  fs.rmSync(path.join(G.H.d, 'owner-key.json'));
  script(G.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(AGENT)}, ${JSON.stringify(path.join(G.H.d, 'owner-key.json'))})));`);
  const up = ttyCli(G.env, `${AGENT}\n`, 'upstream', 'add', 'evil', '--command', process.execPath, '--arg', FAKE, '--mapping', G.mapping, '--no-pin');
  check('B2: `upstream add` signed with a swapped owner key is refused (the anchored key is the owner key; the change is held), upstreams.json unchanged', up.status === 1 && /owner change C[0-9A-F]{16} is held/.test(up.stderr) && fs.readFileSync(G.env.LEEWAY_UPSTREAMS_FILE, 'utf8') === upBefore, up.stderr.trim().split('\n').at(-1).slice(0, 200));
  const mEnv = { ...G.env, LEEWAY_MANDATES: 'preview' };
  const mi = ttyCli(mEnv, `${AGENT}\n`, 'mandate', 'issue', '--budget', '10', '--period', 'day', '--per-payment', '5', '--payee', 'shop.example', '--rail', 'x402');
  check('B2: `mandate issue` signed with a swapped owner key is refused, nothing issued', mi.status === 1 && /owner change C[0-9A-F]{16} is held/.test(mi.stderr) && !ledgerLines(G.H).some((e) => e.kind === 'mandate_issued'), mi.stderr.trim().split('\n').at(-1).slice(0, 200));
  // hands-on review of 1.6.0, P3-2: the signed entry is not the problem, the held key change is; and a gateway that cannot
  // start because of it still records the held change (ledger entry, owner alert) like any other server start
  const ul = cli(G.env, 'upstream', 'list');
  check('P3-2: `upstream list` with a swapped key names the held owner key change, not a bad signature', /wallet[^\n]*not usable while no owner key counts in this process: owner change C[0-9A-F]{16} is held/.test(ul.stdout + ul.stderr) && !/no valid owner signature/.test(ul.stdout + ul.stderr), (ul.stdout + ul.stderr).split('\n').find((l) => /wallet/.test(l))?.slice(0, 200));
  const heldKey = () => ledgerLines(G.H).filter((e) => e.kind === 'owner_change_held' && /owner key changed/.test(e.reason ?? '')).length;
  const before = heldKey();
  const g2 = await gateway(G.env, pay);
  check('P3-2: a gateway refused only by the held key change says so and records owner_change_held before it exits; nothing forwarded', /refusing to start: no usable upstream[^\n]*an owner key change is held/.test(g2.err) && heldKey() === before + 1 && G.forwarded() === 0, `${heldKey()} vs ${before} · ${(g2.err.match(/[^\n]*refusing to start[^\n]*/) ?? [''])[0].slice(0, 200)}`);
}

/* ---------- 16. 1.6.0 with 1.5.2: LEEWAY_RESERVATION_TTL_SECONDS is an anchored owner setting (merge plan B4) ---------- */
// A lower TTL lets an unsettled authorized maximum stop counting sooner: a loosening, held. A higher one is a tightening.
// The default is not written into the state, so an owner state anchored by 1.5.2 reads as the default.
{
  const H = home('ttl');
  let s = await serve(H.env);
  await serve(H.env);
  const recs = ownerRecords(H);
  check('B4: with the default TTL the anchored state has no TTL field (as 1.5.2 anchors it), and a restart records nothing', s.budget?.reservations?.ttlSeconds === 900 && recs.length === 1 && !('reservationTtlSeconds' in (recs[0]?.state?.limits ?? {})), `${s.budget?.reservations?.ttlSeconds} · ${recs.length} record(s)`);
  s = await serve({ ...H.env, LEEWAY_RESERVATION_TTL_SECONDS: '60' });
  check('B4: a lower LEEWAY_RESERVATION_TTL_SECONDS is held: the anchored 900 s stays in force, WARNING and owner_change_held', s.budget?.reservations?.ttlSeconds === 900 && /HELD[^\n]*LEEWAY_RESERVATION_TTL_SECONDS 900 -> 60/.test(s.err) && ledgerLines(H).some((e) => e.kind === 'owner_change_held' && /LEEWAY_RESERVATION_TTL_SECONDS 900 -> 60/.test(e.reason)), `${s.budget?.reservations?.ttlSeconds} · ${(s.err.match(/WARNING: owner change[^\n]*/) ?? [''])[0].slice(0, 160)}`);
  s = await serve({ ...H.env, LEEWAY_RESERVATION_TTL_SECONDS: '1800' });
  check('B4: a higher TTL is a tightening: in force at once and recorded', s.budget?.reservations?.ttlSeconds === 1800 && ownerRecords(H).some((r) => r.kind === 'tightened' && r.state.limits.reservationTtlSeconds === 1800), `${s.budget?.reservations?.ttlSeconds}`);
  s = await serve(H.env);
  check('B4: ... and going back to the default from there is held (1800 s stays in force)', s.budget?.reservations?.ttlSeconds === 1800 && /HELD[^\n]*LEEWAY_RESERVATION_TTL_SECONDS 1800 -> 900/.test(s.err), `${s.budget?.reservations?.ttlSeconds}`);
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall agent-proof checks passed');
process.exit(failed ? 1 : 0);
