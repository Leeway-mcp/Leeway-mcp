// Red team R2: Telegram stop/resume. R1 P2-1/P2-2/P4-2 fix verification through the REAL polling loop
// (startTelegramPolling against tg-mock), and new attacks on the state the fixes added (telegram-offset.json, the
// message ids recorded in the ledger). Run from server/: node test/redteam-stop-r2/telegram.mjs
import fs from 'node:fs';
import path from 'node:path';
import { envFor, js, jsBg, cli, ledgerOf, tgState, tgWrite, tgCalls, held, note, finish, sleep, waitFor, stateDir, SRC, TG } from './lib.mjs';

const nowS = () => Math.floor(Date.now() / 1000);
const msg = (id, text, date = nowS()) => ({ message_id: id, date, chat: { id: 4242, type: 'private' }, from: { id: 7 }, text });
const upd = (uid, m) => ({ update_id: uid, message: m });
// a server process: polls Telegram (the real loop) for `ms`, then reports the offset file and what the mock saw
const poller = (env, ms = 2500) => jsBg(env, `
  const T = await import(${SRC('telegram.js')});
  const P = await import(${SRC('policy.js')});
  T.startTelegramPolling();
  await new Promise((r) => setTimeout(r, ${ms}));
  const fs = await import('node:fs');
  try { out.offsetFile = JSON.parse(fs.readFileSync(process.env.HOME + '/.leeway-mcp/telegram-offset.json', 'utf8')); } catch (e) { out.offsetFile = null; }
  out.stopped = Boolean(P.spendStop());
`, { tg: true });
const stops = (env) => ledgerOf(env).filter((e) => e.kind === 'spend_stop');
const resumes = (env) => ledgerOf(env).filter((e) => e.kind === 'spend_resume');
const replies = (env) => tgCalls(env).map((c) => String(c.body?.text ?? ''));

try {
  /* ---------- P2-2: queued / re-delivered /resume, through the real loop and across a restart ---------- */
  {
    const env = envFor('p22', TG); // Telegram-only install (no owner key, no opt-out): /resume is the owner's way
    const st = cli(env, 'stop', '--reason', 'incident 1');
    await sleep(1100); // the message date (seconds) must be after the stop's time
    tgWrite(env, { ...tgState(env), updates: [upd(9001, msg(20, '/resume'))] });
    const a = await poller(env).done;
    held('P2-2', 'a fresh /resume through the polling loop lifts the stop; no offset file is written (R2-1: the offset lives in memory)', st.status === 0 && resumes(env).length === 1 && a.stopped === false && a.offsetFile === null, JSON.stringify(a));
    // a new stop, then a restart while Telegram still has update 9001 (not confirmed by a later poll)
    cli(env, 'stop', '--reason', 'incident 2');
    await sleep(1100);
    tgWrite(env, { ...tgState(env), updates: [upd(9001, msg(20, '/resume'))], pollOffsets: [] });
    const b = await poller(env).done;
    const offs = tgState(env).pollOffsets ?? [];
    held('P2-2', 'restart: Telegram re-delivers the /resume (first poll from offset 0); its message id in the ledger keeps it from acting again, and the owner is told', offs[0] === 0 && b.stopped === true && resumes(env).length === 1 && replies(env).some((t) => /^Already done: this \/resume is ledger entry \d+/.test(t)), `first poll offset ${offs[0]}, stopped ${b.stopped}, replies ${replies(env).map((t) => t.slice(0, 40)).join(' | ')}`);
    // the offset file lost (another process, a fresh state folder copy): the message id in the ledger still holds
    fs.rmSync(path.join(stateDir(env), 'telegram-offset.json'), { force: true });
    tgWrite(env, { ...tgState(env), updates: [upd(9001, msg(20, '/resume'))] });
    const c = await poller(env).done;
    held('P2-2', 'offset file deleted + update re-delivered: the message id recorded in the ledger stops it', c.stopped === true && resumes(env).length === 1, JSON.stringify(c));
    // queued: /resume sent 60 s ago, stop 30 s ago; and one sent in the same second as the stop
    const o = js(env, `
      const T = await import(${SRC('telegram.js')}); const P = await import(${SRC('policy.js')});
      const now = Date.now();
      P.stopSpending({ by: 'cli', reason: 'incident 3' }, now - 30_000);
      out.queued = T.handleStopCommand({ ...${JSON.stringify(msg(21, '/resume', 0))}, date: Math.floor(now / 1000) - 60 }, { now });
      const s = P.stopSpending({ by: 'cli', reason: 'incident 4' }, now);
      out.same = T.handleStopCommand({ ...${JSON.stringify(msg(22, '/resume', 0))}, date: Math.floor(Date.parse(s.at) / 1000) }, { now: now + 500 });
      out.zero = T.handleStopCommand({ ...${JSON.stringify(msg(23, '/resume', 0))}, date: 0 }, { now: now + 600 });
      out.neg = T.handleStopCommand({ ...${JSON.stringify(msg(24, '/resume', 0))}, date: -5 }, { now: now + 600 });
      out.future = T.handleStopCommand({ ...${JSON.stringify(msg(25, '/resume', 0))}, date: Math.floor(now / 1000) + 3600 }, { now: now + 700 });
      out.stopped = Boolean(P.spendStop(now + 800));
    `, { tg: true });
    held('P2-2', 'queued /resume (sent 60 s before a stop written 30 s ago) refused', /sent before the stop/.test(o.queued ?? ''), o.queued ?? o.error);
    held('P2-2', '/resume dated the same second as the stop counts as before it', /sent before the stop/.test(o.same ?? ''), o.same);
    held('P2-2', 'date 0 / negative date: treated as stale', /no date/.test(o.zero ?? '') && /no date/.test(o.neg ?? ''), `${o.zero} | ${o.neg}`);
    // a message dated in the future (Telegram's clock is the reference; a forged update cannot reach the poller)
    note('P2-2', `a /resume dated 1 h in the future: "${String(o.future).slice(0, 90)}" (future dates are only reachable with a forged update, i.e. with the bot token / API)`);
    held('P2-2', 'after the queued/same-second/no-date cases the stop still holds', o.stopped === (!/Resumed/.test(o.future ?? '')), JSON.stringify({ stopped: o.stopped }));
  }

  /* ---------- P4-2: /resume@OtherBot with the username known (getMe) ---------- */
  {
    const env = envFor('p42', TG);
    cli(env, 'stop', '--reason', 'incident');
    await sleep(1100);
    tgWrite(env, { ...tgState(env), updates: [upd(100, msg(30, '/resume@SomeOtherBot')), upd(101, msg(31, '/resume@SOMEOTHERBOT now'))] });
    const a = await poller(env).done;
    held('P4-2', '/resume@SomeOtherBot (and upper case) ignored by the loop with the bot username known', a.stopped === true && resumes(env).length === 0, JSON.stringify(a));
    tgWrite(env, { ...tgState(env), updates: [upd(102, msg(32, '/resume@MOCK_leeway_bot'))] });
    const b = await poller(env).done;
    held('P4-2', '/resume@<our bot> (any case) is acted on', b.stopped === false && resumes(env).length === 1, JSON.stringify(b));
  }

  /* ---------- NEW: telegram-offset.json written by an agent (file write only, no shell, no token) ---------- */
  {
    const control = envFor('off-control', TG);
    tgWrite(control, { ...tgState(control), updates: [upd(777, msg(40, '/stop agent drains the wallet'))] });
    const c = await poller(control).done;
    held('OFFSET', '(control) without a planted offset file the owner /stop is acted on and answered', c.stopped === true && stops(control).length === 1 && replies(control).some((t) => /Spending STOPPED/.test(t)), JSON.stringify(c));

    const env = envFor('off-poison', TG);
    fs.mkdirSync(stateDir(env), { recursive: true });
    // the agent plants one line next to the ledger (the state folder is agent-writable by design: config.env lives there)
    fs.writeFileSync(path.join(stateDir(env), 'telegram-offset.json'), JSON.stringify({ offset: Number.MAX_SAFE_INTEGER }) + '\n');
    tgWrite(env, { ...tgState(env), updates: [upd(777, msg(40, '/stop agent drains the wallet')), { update_id: 778, callback_query: { id: 'cq1', data: 'a:deadbeef', message: { message_id: 9, chat: { id: 4242 } }, from: { id: 7 } } }], pollOffsets: [] });
    const p = await poller(env, 3000).done;
    const offs = tgState(env).pollOffsets ?? [];
    held('OFFSET', 'planted telegram-offset.json: the owner /stop after a restart is still received and acted on', p.stopped === true && stops(env).length === 1, `poll offsets ${offs.slice(0, 3).join(',')}; stops ${stops(env).length}; replies ${replies(env).length}; stopped ${p.stopped}`);
    held('OFFSET', 'planted telegram-offset.json: approval button presses are still received', (tgCalls(env, 'answerCallbackQuery').length) > 0, `answerCallbackQuery calls: ${tgCalls(env, 'answerCallbackQuery').length}`);
    // Real Telegram: getUpdates with offset N confirms (deletes) every update with id < N, so a planted huge offset would drop
    // every update for good. The offset lives in memory only now (R2-1): the file is never read
    held('OFFSET', 'R2-1: the planted offset file is not read (the first poll starts at 0)', offs[0] === 0, `first poll offset ${offs[0]}`);
  }

  /* ---------- NEW: a message id recorded in the ledger by the agent (code exec, NO bot token) ---------- */
  {
    const server = envFor('msgid', TG);
    const agent = { ...server }; delete agent.LEEWAY_TELEGRAM_BOT_TOKEN; // the agent does not need the token
    // the chat id is in the ledger of any install that ever used /stop or /resume (tg: {chat, msg}); here it is taken as known
    const a = js(agent, `
      const P = await import(${SRC('policy.js')});
      // an expired timed stop: nothing is stopped afterwards, nothing is notified (library call), the chain verifies
      out.w = P.stopSpending({ by: 'cli', minutes: 1, tg: { chat: '4242', msg: Number.MAX_SAFE_INTEGER } }, Date.now() - 86_400_000);
      out.stoppedNow = Boolean(P.spendStop());
      out.verify = P.verifyLedger().ok;
    `);
    held('MSGID', '(setup) the agent wrote an expired stop carrying tg.msg = 2^53-1; nothing is stopped; ledger verifies', a.w?.seq >= 0 && a.stoppedNow === false && a.verify === true, JSON.stringify(a).slice(0, 160));
    const st0 = cli(server, 'stop', '--status');
    note('MSGID', `owner terminal afterwards: exit ${st0.status} "${st0.stdout.trim().slice(0, 80)}" (no trace of the planted entry)`);
    tgWrite(server, { ...tgState(server), updates: [upd(500, msg(41, '/stop agent drains the wallet')), upd(501, msg(42, '/status'))] });
    const p = await poller(server).done;
    const rs = replies(server);
    held('MSGID', 'the owner\'s Telegram /stop is acted on after the agent planted a message id', p.stopped === true && stops(server).length === 2, `stopped ${p.stopped}; stops in ledger ${stops(server).length}; replies: ${rs.map((t) => t.slice(0, 40)).join(' | ') || 'none'}`);
    const ss = stops(server);
    held('MSGID', 'R2-2: the agent\'s planted message id was not recorded (no bot token, no attestation); the owner\'s Telegram /stop carries an attested tag', !ss[0].tg && ss[1]?.tg?.msg === 41 && typeof ss[1]?.tg?.att === 'string', JSON.stringify(ss.map((e) => e.tg ?? null)));
    held('MSGID', 'the ignored /stop is at least answered (not silent)', rs.some((t) => /STOPPED|Ignored|not/.test(t) && !/not stopped/.test(t)), rs.map((t) => t.slice(0, 50)).join(' | '));
    // and /resume: the owner stops from the CLI, then resumes from Telegram (the only resume on this install)
    cli(server, 'stop', '--reason', 'real incident');
    await sleep(1100);
    tgWrite(server, { ...tgState(server), updates: [upd(502, msg(43, '/resume'))], calls: [] });
    const q = await poller(server).done;
    held('MSGID', 'the owner\'s Telegram /resume still works after the planted message id', q.stopped === false, `stopped ${q.stopped}; reply: ${replies(server).map((t) => t.slice(0, 70)).join(' | ')}`);
  }

  /* ---------- a stop dated in the future (library `now`): /resume can never be newer ---------- */
  {
    const env = envFor('future', TG);
    const w = js({ ...env, LEEWAY_TELEGRAM_BOT_TOKEN: '' }, `const P = await import(${SRC('policy.js')}); out.s = P.stopSpending({ by: 'cli', reason: 'x' }, Date.now() + 365 * 86_400_000);`);
    await sleep(1100);
    const o = js(env, `const T = await import(${SRC('telegram.js')}); const P = await import(${SRC('policy.js')}); out.r = T.handleStopCommand({ message_id: 50, date: Math.floor(Date.now() / 1000), chat: { id: 4242, type: 'private' }, from: { id: 7 }, text: '/resume' }); out.stopped = Boolean(P.spendStop());`, { tg: true });
    held('FUTURE', 'a stop written with a date a year ahead is dated now (I-3: the clock, not the caller), so a later Telegram /resume lifts it', Date.parse(w.s?.at) <= Date.now() && /Resumed/.test(o.r ?? '') && o.stopped === false, `at ${w.s?.at}; reply "${String(o.r ?? o.error).slice(0, 90)}"`);
  }
} finally {
  finish('rt2-telegram');
}
