// Telegram polling (1.5.2): a getUpdates answer that is not ok backs off instead of re-polling 200 ms later. 409 is what
// Telegram answers when another process polls the same bot token (the leeway server and the firewall proxy share the
// owner's bot), so two pollers must not displace each other several times a second: 30 s after a 409, 5 s after any
// other error. With a single poller an owner's Approve press is still received, decided and answered.
// The Telegram Bot API is a mock (test/fixtures/tg-mock.mjs): nothing here contacts Telegram, and the bot token is a
// made-up one. Offline; every case runs in its own child process with its own scratch HOME and default state paths.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-tgpoll-'));
const SRC = pathToFileURL(path.resolve('src')).href;
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE'));
function home(name, mockState) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  const mock = path.join(h, 'tg-mock.json');
  fs.writeFileSync(mock, JSON.stringify({ down: false, pinned: null, messages: {}, nextId: 100, calls: [], ...mockState }));
  const env = {
    ...base, HOME: h, USERPROFILE: h, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: mock,
  };
  return { h, mock, env };
}
const state = (H) => JSON.parse(fs.readFileSync(H.mock, 'utf8'));
function script(H, code) {
  const f = path.join(H.h, 'case.mjs');
  fs.writeFileSync(f, code.replaceAll('SRC/', `${SRC}/`));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env: H.env, encoding: 'utf8', timeout: 60000 });
  let out = null;
  try { out = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { out = { error: `${r.stdout}${r.stderr}`.slice(-800) }; }
  return { ...out, stderr: r.stderr };
}

// 1. The retry delays themselves
{
  const r = script(home('delays', {}), `
    import { pollRetryMs } from 'SRC/telegram.js';
    console.log(JSON.stringify({ ok: pollRetryMs({ ok: true, result: [] }), c409: pollRetryMs({ ok: false, error_code: 409 }), c429: pollRetryMs({ ok: false, error_code: 429 }), c502: pollRetryMs({ ok: false, error_code: 502 }), none: pollRetryMs(undefined), junk: pollRetryMs({ result: [] }) }));
  `);
  check('retry delays: 200 ms after an ok answer, 30 s after a 409, 5 s after any other error or a malformed answer',
    r.ok === 200 && r.c409 === 30000 && r.c429 === 5000 && r.c502 === 5000 && r.none === 5000 && r.junk === 5000, JSON.stringify(r).slice(0, 200));
}

// 2. Another process holds the poll (409): one poll in 3 s, not a hot loop, and one log line about it
const watch = (ms) => `
  import fs from 'node:fs';
  import { startTelegramPolling } from 'SRC/telegram.js';
  startTelegramPolling();
  await new Promise((ok) => setTimeout(ok, ${ms}));
  const s = JSON.parse(fs.readFileSync(process.env.TG_MOCK_STATE, 'utf8'));
  console.log(JSON.stringify({ polls: s.polls ?? 0 }));
  process.exit(0);
`;
{
  const H = home('conflict', { pollError: 409 });
  const r = script(H, watch(3000));
  check('409 Conflict (another poller on this token): one poll in 3 s, then a 30 s wait (was a re-poll every 200 ms)', r.polls === 1, `polls ${r.polls} ${r.error ?? ''}`);
  const lines = (r.stderr.match(/another process polls this bot token \(409 Conflict\)/g) ?? []).length;
  check('... and it says so once on stderr', lines === 1, r.stderr.slice(-300));
}
{
  const H = home('error', { pollError: 502 });
  const r = script(H, watch(3000));
  check('another error (502): one poll in 3 s, then a 5 s wait', r.polls === 1, `polls ${r.polls} ${r.error ?? ''}`);
  check('... and no conflict line', !/409 Conflict/.test(r.stderr), r.stderr.slice(-300));
}
// the healthy case is unchanged: the mock holds an empty long poll for 500 ms, then the next poll follows at once
{
  const H = home('healthy', { updates: [] });
  const r = script(H, watch(3000));
  check('ok answers: polling continues (a long poll after each answer)', r.polls >= 4, `polls ${r.polls} ${r.error ?? ''}`);
}

// 3. A single poller: the owner's Approve press arrives through getUpdates, is decided, answered and not delivered twice
{
  const H = home('approve', { updates: [] });
  const r = script(H, `
    import fs from 'node:fs';
    import { createApproval, callbackTag, getApproval } from 'SRC/approvals.js';
    import { startTelegramPolling } from 'SRC/telegram.js';
    const a = createApproval({ kind: 'transfer', params: { to: '0x1111111111111111111111111111111111111111', amount: '30' }, summary: 'send 30 USDC', valueUsd: 30, reasons: ['owner requires approval for non-micro spends'], counterparty: 'shop.example' });
    const tag = callbackTag(a.id, 'ap');
    const s0 = JSON.parse(fs.readFileSync(process.env.TG_MOCK_STATE, 'utf8'));
    s0.updates = [{ update_id: 7, callback_query: { id: 'cq1', from: { id: 4242, username: 'owner' }, message: { message_id: 100, chat: { id: 4242 } }, data: 'ap:' + a.id + ':' + tag } }];
    fs.writeFileSync(process.env.TG_MOCK_STATE, JSON.stringify(s0));
    startTelegramPolling();
    const t0 = Date.now();
    while (getApproval(a.id)?.status === 'pending' && Date.now() - t0 < 10000) await new Promise((ok) => setTimeout(ok, 100));
    await new Promise((ok) => setTimeout(ok, 1200));
    const s = JSON.parse(fs.readFileSync(process.env.TG_MOCK_STATE, 'utf8'));
    const answered = s.calls.filter((c) => c.method === 'answerCallbackQuery');
    const edited = s.calls.filter((c) => c.method === 'editMessageReplyMarkup');
    console.log(JSON.stringify({ status: getApproval(a.id)?.status, by: getApproval(a.id)?.decidedBy ?? null, answered: answered.map((c) => c.body.text), edited: edited.length, offsets: s.pollOffsets }));
    process.exit(0);
  `);
  check('single poller: the Approve press from the owner chat approves the request', r.status === 'approved', JSON.stringify(r).slice(0, 300));
  check('... the press is answered once ("✅ Approved") and its buttons replaced', r.answered?.length === 1 && r.answered[0] === '✅ Approved' && r.edited === 1, JSON.stringify(r.answered));
  check('... and the next poll asks from the following update (offset 8), so the press is not delivered again', Array.isArray(r.offsets) && r.offsets[0] === 0 && r.offsets.slice(1).every((o) => o === 8) && r.offsets.length >= 2, JSON.stringify(r.offsets));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nall telegram-poll checks passed');
process.exit(failed ? 1 : 0);
