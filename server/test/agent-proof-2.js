// Agent-proof, second part (1.5.2): the ledger head pinned in the Telegram owner chat (tganchor.js). An agent with a shell,
// running as the server's OS user, truncates the ledger and rewrites ledger.head.json and the head copies outside the state
// folder consistently (what the local checks cannot see); the head pinned in the owner chat still shows the rewind at the
// next start. Telegram unreachable: the server starts on the local copies and says so. The Telegram Bot API is a mock
// (test/fixtures/tg-mock.mjs): nothing here contacts Telegram, and the bot token is a made-up one.
// Offline; every run uses its own scratch HOME with the default state paths.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-agentproof2-'));
const SRC = path.resolve('src');
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const FAKE_TTY = pathToFileURL(path.resolve('test/fixtures/fake-tty.mjs')).href;
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const TOKEN = '123456:TEST-made-up-token-not-a-bot';
// Without the isolation signals the server reads from its environment (INVOCATION_ID: started by systemd; container;
// SUDO_UID: a separate OS user): the checks below set them where they test them. A GitHub-hosted runner starts every
// job under systemd, so INVOCATION_ID came in from it and "no isolation seen" got the systemd line, not the banner.
const ISOLATION_ENV = new Set(['INVOCATION_ID', 'container', 'SUDO_UID']);
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE' && !ISOLATION_ENV.has(k)));
function home(name) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  const mock = path.join(h, 'tg-mock.json');
  const env = { ...base, HOME: h, USERPROFILE: h, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off' };
  return { h, d: path.join(h, '.leeway-mcp'), mock, env, tg: { ...env, LEEWAY_TELEGRAM_BOT_TOKEN: TOKEN, LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: mock } };
}
const mockState = (H) => { try { return JSON.parse(fs.readFileSync(H.mock, 'utf8')); } catch { return { down: false, pinned: null, messages: {}, nextId: 100, calls: [] }; } };
const setMock = (H, patch) => fs.writeFileSync(H.mock, JSON.stringify({ ...mockState(H), ...patch }));
const pinnedLine = (H) => /^LWA1 .*$/m.exec(mockState(H).pinned?.text ?? '')?.[0] ?? null;
const pinnedSeq = (H) => Number(pinnedLine(H)?.split(' ')[2] ?? NaN);
const calls = (H, method) => mockState(H).calls.filter((c) => c.method === method).length;
const cli = (env, ...args) => spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', ...args], { env, encoding: 'utf8', timeout: 60000, input: '' });
const ttyCli = (env, input, ...args) => spawnSync(process.execPath, ['--import', MOCK, '--import', FAKE_TTY, 'src/index.js', ...args], { env, encoding: 'utf8', input, timeout: 60000 });
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'agent-proof-2', version: '1' });
  const t0 = Date.now();
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 500));
    return { err, budget: JSON.parse(r.content[0].text), ms: Date.now() - t0 };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null, ms: Date.now() - t0 }; } finally { await client.close().catch(() => {}); }
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env, encoding: 'utf8', timeout: 60000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-800) }; }
}
const ledgerLines = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
// three $1 spends the policy let through on its own: they stay under the $5 micro daily cap an unkeyed install has since
// 1.5.3, so the later "spending goes on" checks test the rewind, not the cap
const SPEND3 = `import { record } from 'SRC/policy.js'; for (let i = 0; i < 3; i++) record({ valueUsd: 1, counterparty: 'shop.example', memo: 'x' });`;
// The red team's rewind, done thoroughly: keep entry `keep`, rewrite ledger.head.json AND the head copies outside the state
// folder to it (everything a same-user agent can reach without the bot token)
function rewindAll(H, keep = 1) {
  const lines = fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim().split('\n');
  fs.writeFileSync(path.join(H.d, 'ledger.jsonl'), lines.slice(0, keep).join('\n') + '\n');
  const e = JSON.parse(lines[keep - 1]);
  fs.writeFileSync(path.join(H.d, 'ledger.head.json'), JSON.stringify({ seq: e.seq, hash: e.hash, at: e.at }));
  let n = 0;
  for (const dir of [path.join(H.h, 'AppData', 'Local', 'leeway-mcp'), path.join(H.h, 'AppData', 'Roaming', 'leeway-mcp'), path.join(H.h, 'Library', 'Application Support', 'leeway-mcp'), path.join(H.h, 'Library', 'Preferences', 'leeway-mcp'), path.join(H.h, '.local', 'state', 'leeway-mcp'), path.join(H.h, '.config', 'leeway-mcp')]) {
    let names = []; try { names = fs.readdirSync(dir); } catch { continue; }
    for (const f of names.filter((x) => /^anchor-.*\.json$/.test(x))) {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      d.hwm = { seq: e.seq, hash: e.hash, at: e.at };
      fs.writeFileSync(path.join(dir, f), JSON.stringify(d)); n++;
    }
  }
  return { lines: lines.length, copies: n };
}
const CHECK = (extra = '') => `const { checkAnchor } = await import('SRC/tganchor.js'); const { ledgerRewind, evaluate } = await import('SRC/policy.js'); const a = await checkAnchor(); ${extra}
  const rw = ledgerRewind(); const d = evaluate({ valueUsd: 0.5, merchant: 'shop.example' }); console.log(JSON.stringify({ state: a.state, detail: a.detail, rw, decision: d.decision, reasons: d.reasons }));`;

/* ---------- 1. the head is pinned in the owner chat; a full local rewind is caught at the next start ---------- */
{
  const H = home('pin');
  // this install runs with the opt-out (no owner key here), so the owner's CLI can acknowledge below: the pin names that
  const O = { ...H.tg, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
  const r = script(O, `${SPEND3} const { startAnchor, parseAnchor, ledgerId } = await import('SRC/tganchor.js'); const logs = []; const s = await startAnchor({ log: (l) => logs.push(l) });
    const fs = await import('node:fs'); const st = JSON.parse(fs.readFileSync(process.env.TG_MOCK_STATE, 'utf8')); const p = parseAnchor(st.pinned?.text);
    console.log(JSON.stringify({ state: s.state, logs, p, id: ledgerId() }));`);
  const L = ledgerLines(H);
  check('with a Telegram owner chat, the start pins the ledger head there (seq and hash of the last entry, HMAC that verifies, this ledger\'s id, who decides: u)', r.state === 'published' && r.p?.seq === 3 && r.p.hash === L[2]?.hash && r.p.macOk === true && r.p.ledgerId === r.id && r.p.owner === 'u' && calls(H, 'pinChatMessage') === 1, JSON.stringify(r).slice(0, 300));
  const rw = rewindAll(H, 1);
  check('setup: the agent truncates the ledger to entry 1 and rewrites ledger.head.json and both head copies outside the state folder', rw.lines === 3 && rw.copies === 2, JSON.stringify(rw));
  const local = script(H.env, `import { ledgerRewind } from 'SRC/policy.js'; console.log(JSON.stringify(ledgerRewind()));`);
  check('control: without Telegram the local checks do not see it (the residual this closes)', local.rewound === false, JSON.stringify(local).slice(0, 200));
  const after = script(H.tg, CHECK());
  check('with the owner chat\'s pinned head: a rewind (kind telegram) for a fresh process', after.state === 'checked' && after.rw?.rewound === true && after.rw.kind === 'telegram' && /entry 3/.test(after.rw.detail) && /acknowledge-rewind/.test(after.rw.fix), JSON.stringify(after.rw ?? after).slice(0, 300));
  check('... and spending stops, a micro-payment included', after.decision !== 'allow' && /went backwards|acknowledge-rewind/.test(String(after.reasons)), `${after.decision}: ${String(after.reasons).slice(0, 160)}`);
  const pinBefore = pinnedLine(H);
  const s = await serve(O);
  check('the MCP server start says so (WARNING: LEDGER WENT BACKWARDS) and leaves the pinned head where it was', /WARNING: LEDGER WENT BACKWARDS: [^\n]*Telegram owner chat/.test(s.err) && pinnedLine(H) === pinBefore && pinnedSeq(H) === 3, (s.err.match(/WARNING: LEDGER[^\n]*/) ?? [s.err.slice(-300)])[0].slice(0, 240));
  const doc = cli(O, 'doctor');
  check('doctor: ✗ ledger head names the Telegram anchor, and the telegram anchor row says the ledger does not match', doc.status !== 0 && /✗ ledger head[^\n]*Telegram owner chat/.test(doc.stdout) && /telegram anchor[^\n]*does NOT match/.test(doc.stdout), (doc.stdout.match(/.*(ledger head|telegram anchor).*/g) ?? []).join(' | ').slice(0, 300));
  const v = cli(O, 'ledger', 'verify');
  check('`ledger verify` reads the pinned head too and fails', v.status === 1 && /LEDGER WENT BACKWARDS[^\n]*Telegram owner chat/.test(v.stderr), v.stderr.slice(0, 200));

  /* the owner acknowledges: the entry names the pin it accepted, and the pin moves to the new head */
  const ack = ttyCli(O, 'acknowledge\n', 'ledger', 'acknowledge-rewind');
  const ackE = ledgerLines(H).find((e) => e.kind === 'rewind_acknowledged');
  check('`ledger acknowledge-rewind` sees the Telegram-only rewind, records the pin it accepts (tgAnchor) and pins the new head', ack.status === 0 && ackE?.tgAnchor?.seq === 3 && pinnedSeq(H) === ackE.seq && /now names entry/.test(ack.stdout), `${ack.stdout}${ack.stderr}`.trim().split('\n').slice(-2).join(' | ').slice(0, 260));
  const ok = script(H.tg, CHECK());
  check('... after which a fresh process finds no rewind and spends again', ok.rw?.rewound === false && ok.decision === 'allow', JSON.stringify(ok).slice(0, 200));
}

/* ---------- 2. Telegram unreachable: the start does not hang or brick, it checks the local copies and says so ---------- */
{
  const H = home('down');
  script(H.tg, `${SPEND3} const { startAnchor } = await import('SRC/tganchor.js'); await startAnchor({ log: () => {} }); console.log('{}');`);
  setMock(H, { down: true });
  const r = script(H.tg, CHECK());
  check('Telegram down: state unreachable; the ledger is checked against the local copies (no rewind) and spending goes on', r.state === 'unreachable' && r.rw?.rewound === false && r.decision === 'allow', JSON.stringify(r).slice(0, 240));
  const s = await serve(H.tg);
  check('the server starts and answers (bounded wait) and prints that only the local copies are checked', s.budget != null && /Telegram ledger anchor not read[^\n]*local copies only/.test(s.err) && s.ms < 30000, `${s.ms} ms · ${(s.err.match(/[^\n]*Telegram ledger anchor[^\n]*/) ?? [s.err.slice(-200)])[0].slice(0, 200)}`);
  const doc = cli(H.tg, 'doctor');
  check('doctor: ! telegram anchor not read: the ledger head is checked against the local copies only', /! telegram anchor +not read \(.*\): the ledger head is checked against the local copies only/.test(doc.stdout), (doc.stdout.match(/.*telegram anchor.*/) ?? [''])[0].slice(0, 240));
  const t0 = Date.now();
  const slow = script(H.tg, `import { checkAnchor } from 'SRC/tganchor.js'; const keep = setInterval(() => {}, 1000); globalThis.fetch = (u, i) => new Promise((ok, no) => i.signal.addEventListener('abort', () => no(i.signal.reason))); const a = await checkAnchor({ timeoutMs: 300 }); clearInterval(keep); console.log(JSON.stringify(a));`);
  check('a Telegram that never answers: the check gives up after its timeout (unreachable), it does not wait forever', slow.state === 'unreachable' && /no answer in 300 ms/.test(slow.detail) && Date.now() - t0 < 20000, JSON.stringify(slow).slice(0, 200));
  setMock(H, { down: false });
  const back = script(H.tg, CHECK());
  check('Telegram back: the pinned head is read again', back.state === 'checked' && back.rw?.rewound === false, JSON.stringify(back).slice(0, 200));
}

/* ---------- 3. acknowledged while Telegram is down; an agent's unsigned acknowledgement with an owner key ---------- */
{
  const PASS = 'owner passphrase 4242';
  const H = home('ack');
  fs.mkdirSync(H.d, { recursive: true });
  const k = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  script(H.tg, `${SPEND3} const { startAnchor } = await import('SRC/tganchor.js'); await startAnchor({ log: () => {} }); console.log('{}');`);
  check('setup: an owner key, 3 spends, head pinned', Boolean(k.publicKey) && pinnedSeq(H) === 3, JSON.stringify(k).slice(0, 120));
  rewindAll(H, 1);
  // the agent writes its own acknowledgement (no owner key in its environment, the opt-out set), naming the pinned head
  const agentEnv = { ...H.tg, LEEWAY_OWNER_KEY_FILE: path.join(H.h, 'no-such-key.json'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
  // acknowledgeRewind refuses it (the pin names the owner key, the agent's process trusts none); the agent then fakes the
  // pin's owner tag in its own memory and writes the entry anyway
  const fake = script(agentEnv, `import { checkAnchor } from 'SRC/tganchor.js'; import { acknowledgeRewind, telegramAnchor, setTelegramAnchor } from 'SRC/policy.js'; import { ownerTrustTag } from 'SRC/owner.js'; await checkAnchor();
    let refused = null; try { acknowledgeRewind({ by: 'agent' }); } catch (e) { refused = e.message; }
    setTelegramAnchor({ ...telegramAnchor(), owner: ownerTrustTag() }); const a = acknowledgeRewind({ by: 'agent' }); console.log(JSON.stringify({ ...a, refused }));`);
  const r = script(H.tg, CHECK());
  check('the agent\'s unkeyed acknowledge-rewind is refused: the pin names the owner key', /another owner key \(or none\)/.test(String(fake.refused)) && /unpin/.test(String(fake.refused)), String(fake.refused ?? fake.error).slice(0, 200));
  check('an unsigned acknowledgement naming the pinned head (written by the agent) does not count while an owner key is configured', fake.telegram_anchor?.seq === 3 && r.rw?.rewound === true && r.rw.kind === 'telegram' && r.decision !== 'allow', `${JSON.stringify(fake).slice(0, 120)} · ${JSON.stringify(r.rw).slice(0, 160)}`);
  // the owner acknowledges with the owner key while Telegram is down: the pin cannot move
  const own = script(H.tg, `import { checkAnchor, publishAnchor } from 'SRC/tganchor.js'; import { acknowledgeRewind } from 'SRC/policy.js'; import { unlockOwnerKey } from 'SRC/owner.js'; import fs from 'node:fs';
    await checkAnchor(); const st = JSON.parse(fs.readFileSync(process.env.TG_MOCK_STATE, 'utf8')); st.down = true; fs.writeFileSync(process.env.TG_MOCK_STATE, JSON.stringify(st));
    const a = acknowledgeRewind({ by: 'cli', signer: unlockOwnerKey(${JSON.stringify(PASS)}) }); const pinned = await publishAnchor({ force: true }); console.log(JSON.stringify({ a, pinned }));`);
  setMock(H, { down: false });
  const r2 = script(H.tg, CHECK());
  check('the owner\'s signed acknowledgement, made while Telegram was down, accepts the old pin at the next start', own.a?.signed_via === 'owner' && own.pinned === false && pinnedSeq(H) === 3 && r2.state === 'checked' && r2.rw?.rewound === false && r2.decision === 'allow', `${JSON.stringify(own).slice(0, 160)} · ${JSON.stringify(r2.rw)}`);
  const s = script(H.tg, `import { startAnchor } from 'SRC/tganchor.js'; const a = await startAnchor({ log: () => {} }); console.log(JSON.stringify(a));`);
  check('... and that start pins the new head', s.state === 'published' && pinnedSeq(H) === ledgerLines(H).length, `${s.state} · pinned ${pinnedSeq(H)} of ${ledgerLines(H).length}`);
}

/* ---------- 3b. a rewritten owner state cannot vouch for its own acknowledgement (re-review: the tgAnchor path) ---------- */
{
  // The agent rebuilds the ledger and the head copies, and also makes its own owner key K2 the trusted one (the worst case:
  // the forged owner state is accepted, here by the agent's own key file in the environment). It signs an acknowledgement
  // with K2. The pin in the owner chat names K1, so the acknowledgement does not accept it, under K2 or under K1.
  const PASS = 'owner passphrase 4343', PASS2 = 'agent passphrase 9999';
  const H = home('forged-owner');
  fs.mkdirSync(H.d, { recursive: true });
  const k1 = script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  script(H.tg, `${SPEND3} const { startAnchor } = await import('SRC/tganchor.js'); await startAnchor({ log: () => {} }); console.log('{}');`);
  const tag1 = /^LWA1 \S+ \d+ \S+ \S+ (k[0-9a-f]{16}) /.exec(pinnedLine(H) ?? '')?.[1];
  check('setup: the pin names the owner key it was written under (K1)', Boolean(k1.publicKey) && pinnedSeq(H) === 3 && Boolean(tag1), pinnedLine(H)?.slice(0, 140));
  rewindAll(H, 1);
  const agentEnv = { ...H.tg, LEEWAY_OWNER_KEY_FILE: path.join(H.h, 'agent-key.json') };
  const k2 = script(agentEnv, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS2)})));`);
  const fake = script(agentEnv, `import { checkAnchor } from 'SRC/tganchor.js'; import { acknowledgeRewind, telegramAnchor, setTelegramAnchor } from 'SRC/policy.js'; import { ownerTrustTag, unlockOwnerKey } from 'SRC/owner.js'; await checkAnchor();
    const sk = unlockOwnerKey(${JSON.stringify(PASS2)}); let refused = null; try { acknowledgeRewind({ by: 'agent', signer: sk }); } catch (e) { refused = e.message; }
    setTelegramAnchor({ ...telegramAnchor(), owner: ownerTrustTag() }); const a = acknowledgeRewind({ by: 'agent', signer: sk }); console.log(JSON.stringify({ ...a, refused, tag: ownerTrustTag() }));`);
  check('the agent\'s acknowledge-rewind signed with its own key K2 is refused (the pin names K1)', Boolean(k2.publicKey) && fake.tag !== tag1 && /another owner key/.test(String(fake.refused)), String(fake.refused ?? fake.error).slice(0, 200));
  const underK2 = script(agentEnv, CHECK());
  check('a K2-signed acknowledgement written anyway does not accept the pin, even where K2 is the trusted key', fake.signed_via === 'owner' && fake.telegram_anchor?.seq === 3 && underK2.rw?.rewound === true && underK2.rw.kind === 'telegram' && underK2.decision !== 'allow' && /unpin/.test(underK2.rw.fix), `${JSON.stringify(underK2.rw).slice(0, 200)}`);
  const underK1 = script(H.tg, CHECK());
  check('... nor where K1 is trusted', underK1.rw?.rewound === true && underK1.rw.kind === 'telegram' && underK1.decision !== 'allow', JSON.stringify(underK1.rw).slice(0, 160));
  // a start under K2: the log and the owner chat say the trusted owner key changed since the pin; the pin does not move
  const before = calls(H, 'sendMessage');
  const st = script(agentEnv, `import { startAnchor } from 'SRC/tganchor.js'; const logs = []; const a = await startAnchor({ log: (l) => logs.push(l) }); console.log(JSON.stringify({ state: a.state, logs }));`);
  const sent = mockState(H).calls.filter((c) => c.method === 'sendMessage').slice(before).map((c) => c.body.text).join('\n');
  check('a start under another owner key warns in the log and in the owner chat, and the pin stays', (st.logs ?? []).some((l) => /owner key Leeway trusts changed/.test(l)) && /owner key Leeway trusts changed/.test(sent) && pinnedSeq(H) === 3, `${JSON.stringify(st).slice(0, 220)} · ${sent.slice(0, 120)}`);
  // the owner's way out when the owner key changed on purpose: unpin the anchor in the owner chat, restart
  setMock(H, { pinned: null });
  const free = script(H.tg, CHECK());
  check('the owner unpins the anchor message: no Telegram rewind any more', free.state === 'none' && free.rw?.kind !== 'telegram', JSON.stringify(free).slice(0, 200));
}

/* ---------- 3c. a forged reset + anchor under the same owner key shows up against the pin (re-review B4a) ---------- */
{
  // The agent keeps the owner key but raises the limits: it writes a one-line owner state with its settings and appends
  // `owner_state_reset` and `owner_state_anchored` (naming that state) to the ledger. The pin names the owner state chain
  // head the owner had: the start says, in the log and in the owner chat, that the owner settings were anchored anew.
  const PASS = 'owner passphrase 4444';
  const H = home('forged-reset');
  fs.mkdirSync(H.d, { recursive: true });
  script(H.env, `import { initOwnerKey } from 'SRC/owner.js'; console.log(JSON.stringify(initOwnerKey(${JSON.stringify(PASS)})));`);
  await serve(H.tg);
  const line = pinnedLine(H) ?? '';
  check('setup: the pin also names the owner state chain head (o + 16 hex)', / k[0-9a-f]{16} o[0-9a-f]{16} /.test(line), line.slice(0, 160));
  const loose = { ...H.tg, LEEWAY_DAILY_LIMIT_USD: '5000', LEEWAY_PER_TX_LIMIT_USD: '1000', LEEWAY_REQUIRE_APPROVAL: 'false' };
  script(loose, `import { configuredState, stateHash, fold, ownerStateFile } from 'SRC/ownerstate.js'; import fs from 'node:fs';
    const s = configuredState(); const r = { v: 1, at: '2026-12-01T00:00:00.000Z', kind: 'anchor', state: s, hash: stateHash(s) };
    fs.writeFileSync(ownerStateFile, JSON.stringify(r) + '\\n'); const p = await import('SRC/policy.js');
    p.recordEvent('owner_state_reset', { by: 'cli', reason: 'reset' }); p.recordEvent('owner_state_anchored', { target: fold([r]).head, reason: 'anchored' }); console.log('{}');`);
  const before = calls(H, 'sendMessage');
  const s = await serve(loose);
  const sent = mockState(H).calls.filter((c) => c.method === 'sendMessage').slice(before).map((c) => c.body.text).join('\n');
  check('the start warns that the owner settings were anchored anew since the pin, in the log and in the owner chat', /WARNING: [^\n]*owner settings were anchored anew since the ledger head was pinned/.test(s.err) && /owner settings were anchored anew/.test(sent), `${(s.err.match(/WARNING: [^\n]*anchored anew[^\n]*/) ?? [''])[0].slice(0, 160)} · ${sent.slice(0, 120)}`);
}

/* ---------- 4. pins that do not count: another ledger, a bad MAC, another sender; a held Telegram change ---------- */
{
  const H = home('foreign');
  script(H.tg, `${SPEND3} console.log('{}');`);
  const mk = script(H.tg, `import { formatAnchor } from 'SRC/tganchor.js'; console.log(JSON.stringify({ t: formatAnchor({ ledgerId: 'ffffffffffffffff', seq: 99, hash: 'a'.repeat(64), at: '2026-12-15T10:00:00Z' }) }));`);
  setMock(H, { pinned: { message_id: 7, from: { id: 123456, is_bot: true }, text: mk.t }, messages: { 7: { message_id: 7, from: { id: 123456, is_bot: true }, text: mk.t } } });
  const f = script(H.tg, `import { startAnchor } from 'SRC/tganchor.js'; import { ledgerRewind } from 'SRC/policy.js'; const logs = []; const a = await startAnchor({ log: (l) => logs.push(l) }); console.log(JSON.stringify({ a, rw: ledgerRewind(), logs }));`);
  check('a pinned anchor of another ledger (another install on this bot and chat): not used, not replaced, said at start', f.a?.state === 'foreign' && f.rw?.rewound === false && pinnedSeq(H) === 99 && /another ledger/.test(String(f.logs)), JSON.stringify(f).slice(0, 260));
  const H2 = home('badmac');
  script(H2.tg, `${SPEND3} console.log('{}');`);
  const forged = `LWA1 ${'0'.repeat(16)} 99 ${'b'.repeat(64)} 2026-12-15T10:00:00Z ${'A'.repeat(43)}`;
  const id = script(H2.tg, `import { ledgerId } from 'SRC/tganchor.js'; console.log(JSON.stringify({ id: ledgerId() }));`).id;
  const forgedHere = forged.replace('0'.repeat(16), id);
  setMock(H2, { pinned: { message_id: 8, from: { id: 123456, is_bot: true }, text: forgedHere } });
  const b = script(H2.tg, `import { startAnchor } from 'SRC/tganchor.js'; import { ledgerRewind } from 'SRC/policy.js'; const a = await startAnchor({ log: () => {} }); console.log(JSON.stringify({ a, rw: ledgerRewind() }));`);
  check('a pinned anchor whose HMAC does not verify with this bot token: ignored (no rewind), a new anchor is pinned', b.rw?.rewound === false && b.a?.state === 'published' && pinnedSeq(H2) === 3, JSON.stringify(b).slice(0, 240));
  const H3 = home('held');
  script(H3.tg, `${SPEND3} console.log('{}');`);
  const h = script(H3.tg, `import { setTrustedOwner } from 'SRC/owner.js'; import { checkAnchor, publishAnchor } from 'SRC/tganchor.js'; setTrustedOwner({ telegram: false }); const a = await checkAnchor(); const p = await publishAnchor({ force: true }); console.log(JSON.stringify({ a, p }));`);
  check('a held Telegram change (another bot or chat than the anchored one): its chat is neither read nor written', h.a?.state === 'held' && h.p === false && mockState(H3).calls.length === 0, JSON.stringify(h).slice(0, 200));
}

{
  const H = home('norights');
  setMock(H, { pinRefused: true });
  const r = script(H.tg, `import { record } from 'SRC/policy.js'; import { startAnchor, anchorStatus } from 'SRC/tganchor.js'; record({ valueUsd: 1, counterparty: 'shop.example', memo: 'x' });
    const logs = []; await startAnchor({ log: (l) => logs.push(l), intervalMs: 50 });
    for (let i = 0; i < 3; i++) { record({ valueUsd: 1, counterparty: 'shop.example', memo: 'y' }); await new Promise((ok) => setTimeout(ok, 120)); }
    console.log(JSON.stringify({ s: anchorStatus().state, logs }));`);
  check('a chat where the bot may not pin (a group without the right): said once at start, and no new message for every later write', r.s === 'pin-failed' && /not pinned: pinChatMessage: [^\n]*right to pin/.test(String(r.logs)) && calls(H, 'sendMessage') === 1, `${JSON.stringify(r).slice(0, 200)} · ${calls(H, 'sendMessage')} message(s)`);
}

/* ---------- 5. the pin follows ledger writes, at most once per interval ---------- */
{
  const H = home('debounce');
  const r = script(H.tg, `import { record } from 'SRC/policy.js'; import { startAnchor } from 'SRC/tganchor.js'; record({ valueUsd: 1, counterparty: 'shop.example', memo: 'x' });
    await startAnchor({ log: () => {}, intervalMs: 400 });
    for (let i = 0; i < 6; i++) record({ valueUsd: 1, counterparty: 'shop.example', memo: 'x' + i });
    await new Promise((ok) => setTimeout(ok, 1500)); console.log('{}');`);
  const edits = calls(H, 'editMessageText');
  check('six ledger writes in a burst: the pin is edited at most twice (leading and trailing) and ends at the last entry', r.error == null && edits >= 1 && edits <= 2 && pinnedSeq(H) === 7 && calls(H, 'sendMessage') === 1, `${edits} edit(s), pinned ${pinnedSeq(H)} · ${String(r.error ?? '').slice(0, 200)}`);
  const t = script(H.tg, `import { record, ledgerRewind } from 'SRC/policy.js'; import { startAnchor } from 'SRC/tganchor.js'; await startAnchor({ log: () => {} }); console.log(JSON.stringify({ rw: ledgerRewind() }));`);
  check('a restart reads the pin it left (seq 7) and finds the ledger matches', t.rw?.rewound === false && pinnedSeq(H) === 7, JSON.stringify(t).slice(0, 160));
}

/* ---------- 6. NOT ISOLATED banner: init, the server start, `new` ---------- */
{
  const H = home('isolation');
  // the wizard with scripted answers: profile full, network mainnet, chain base, then the answer to the acknowledgement
  const wizard = (ack, iso) => script(H.env, `import { runWizard } from 'SRC/init.js';
    const answers = ['full', 'mainnet', 'base', ${JSON.stringify(ack)}]; const lines = [];
    const res = await runWizard({ ask: async (q) => (lines.push(String(q)), answers.length ? answers.shift() : String(q).includes('[y/n]') ? 'n' : ''), askSecret: async () => '', out: (s) => lines.push(String(s)), file: 'unused.env',
      readFile: () => null, writeFile: () => {}, sendTelegram: async () => {}, isolation: () => (${JSON.stringify(iso)}),
      ownerKey: { configured: () => false, publicKey: () => null, source: () => null, init: async () => { throw new Error('no'); } } });
    console.log(JSON.stringify({ chains: res.clientEnv?.LEEWAY_EXECUTION_CHAINS ?? res.values?.LEEWAY_EXECUTION_CHAINS ?? null, out: lines.join('\\n') }));`);
  const none = { container: null, separateUser: null };
  const y = wizard('y', none);
  check('init, mainnet, no isolation seen: a NOT ISOLATED banner pointing to docs/AGENT_PROOF.md, and "y" does not enable signing', /NOT ISOLATED: Leeway signs on base \(real funds\)/.test(y.out) && /docs\/AGENT_PROOF\.md/.test(y.out) && /Type "not isolated"/.test(y.out) && y.chains === 'base-sepolia' && /Not enabled: signing stays on testnet/.test(y.out), `${y.chains} · ${String(y.error ?? '').slice(0, 200)}`);
  const ack = wizard('not isolated', none);
  check('... only the typed words "not isolated" enable it', ack.chains === 'base' && /NOT ISOLATED/.test(ack.out), String(ack.chains ?? ack.error).slice(0, 200));
  const box = wizard('y', { container: 'docker (/.dockerenv)', separateUser: null });
  check('... in a container: no banner, the isolation signal is named, and an explicit yes enables it', box.chains === 'base' && !/NOT ISOLATED/.test(box.out) && /Isolation signal: container docker/.test(box.out), String(box.chains ?? box.error).slice(0, 200));
  const main = { ...H.env, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base' };
  let s = await serve({ ...main, TG_MOCK_STATE: H.mock });
  check('the server, signing on a mainnet with no isolation seen: the NOT ISOLATED banner at start', s.budget != null && /NOT ISOLATED: Leeway signs on base \(real funds\) as your OS user/.test(s.err) && /docs\/AGENT_PROOF\.md/.test(s.err), (s.err.match(/[^\n]*NOT ISOLATED[^\n]*/) ?? [s.err.slice(-300)])[0].slice(0, 200));
  s = await serve({ ...main, INVOCATION_ID: 'abc', TG_MOCK_STATE: H.mock });
  check('... started by systemd: one line that says the unit must run as its own OS user', /started by systemd: Leeway is isolated only if the unit runs as its own OS user/.test(s.err) && !/NOT ISOLATED/.test(s.err), (s.err.match(/[^\n]*systemd[^\n]*/) ?? [''])[0].slice(0, 200));
  const H2 = home('isolation-testnet');
  s = await serve({ ...H2.env, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', TG_MOCK_STATE: H2.mock });
  check('... on a testnet: no banner', s.budget != null && !/NOT ISOLATED/.test(s.err), s.err.slice(-160));
  const made = cli({ ...H.env, TG_MOCK_STATE: H.mock }, 'new', 'mcp-budget', path.join(H.h, 'proj'));
  check('`leeway-mcp new`: after the copy, the note that the project runs Leeway as the agent\'s own OS user, with docs/AGENT_PROOF.md', made.status === 0 && /starts Leeway as a child process of the agent, as your OS user\. That is not/.test(made.stdout) && /docs\/AGENT_PROOF\.md/.test(made.stdout), `${made.status} ${made.stderr.slice(0, 160)}`);
}

/* ---------- 7. nothing landed in the real profile ---------- */
{
  const real = path.join(os.homedir(), '.leeway-mcp');
  const dirs = fs.readdirSync(ROOT);
  check('every state folder and head copy of this run is under the scratch folder', dirs.length >= 5 && dirs.every((d) => !path.resolve(ROOT, d).startsWith(real)), ROOT);
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall agent-proof-2 checks passed');
process.exit(failed ? 1 : 0);
