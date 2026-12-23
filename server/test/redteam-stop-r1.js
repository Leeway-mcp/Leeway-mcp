// Red team R1 of the stop switch (D:\leeway-review\redteam-stop-1222\REDTEAM-R1.md), as a regression suite: each proof of
// concept that broke a promise of docs/STOP.md now checks the fixed behaviour. Offline: Telegram through
// test/fixtures/tg-mock.mjs with a fake token, chain reads through test/fixtures/chain-stub.mjs; every process gets its own
// scratch HOME, APPDATA, LOCALAPPDATA, TEMP, TMP and no LEEWAY_* from the parent.
//   RT-1 (P2-2) a queued or re-delivered Telegram /resume does not lift a stop written after it; no date = stale; /resume@OtherBot ignored
//   RT-2 (P2-1) the owner's tools report a Telegram resume they cannot check (exit 4, doctor ✗), every resume is notified,
//               and with an owner key Telegram is stop-only
//   RT-3 (P2-3) `leeway-mcp stop` works with an invalid config.env; `resume` still refuses
//   RT-4 (P3-1) a revoke passes a stop only when cheap, real (allowance not 0) and one of few; otherwise the owner decides
//   P3-2        the signer refuses to sign while stopped (revokes and the kill switch excepted)
//   RT-6/7 (P4-1) `stop --status` on a ledger that fails verification exits 5, never "not stopped"
//   info        stop notifications are rate-limited; the stop reason is labelled as the stopper's words
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..');
const SRC = (f) => JSON.stringify(pathToFileURL(path.join(SERVER, 'src', f)).href);
const TG_MOCK = pathToFileURL(path.join(HERE, 'fixtures', 'tg-mock.mjs')).href;
const CHAIN_STUB = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const FAKE_TTY = pathToFileURL(path.join(HERE, 'fixtures', 'fake-tty.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt-stop-r1-'));
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('LEEWAY_') && !k.startsWith('STUB_') && !k.startsWith('TG_MOCK')));
function envFor(name, extra = {}) {
  const dir = path.join(ROOT, name);
  const home = path.join(dir, 'home');
  for (const d of [home, path.join(dir, 'tmp')]) fs.mkdirSync(d, { recursive: true });
  return {
    ...base, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'), TG_MOCK_STATE: path.join(dir, 'tg.json'),
    LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_RADAR: 'off',
    ...extra,
  };
}
const node = (env, args, input = '') => spawnSync(process.execPath, args, { cwd: SERVER, env, encoding: 'utf8', input, timeout: 90_000 });
function js(env, code, { tg = false, chain = false } = {}) {
  const r = node(env, [...(tg ? ['--import', TG_MOCK] : []), ...(chain ? ['--import', CHAIN_STUB] : []), '--input-type=module', '-e', `const out = {}; try { ${code} } catch (e) { out.error = String(e?.stack ?? e).slice(0, 400); } console.log('@@' + JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? String(v) : v)));`]);
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('@@'));
  if (!line) return { error: `no output; status ${r.status}; stderr ${(r.stderr || '').slice(0, 400)}` };
  return JSON.parse(line.slice(2));
}
const cli = (env, ...args) => node(env, ['--import', TG_MOCK, 'src/index.js', ...args]);
const ledgerOf = (env) => { try { return fs.readFileSync(path.join(env.HOME, '.leeway-mcp', 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const tgCalls = (env, method = 'sendMessage') => { try { return (JSON.parse(fs.readFileSync(env.TG_MOCK_STATE, 'utf8')).calls ?? []).filter((c) => c.method === method); } catch { return []; } };
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const TG = { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:rt-test-token', LEEWAY_TELEGRAM_CHAT_ID: '4242' };

try {
  /* ---------- RT-1 (P2-2) ---------- */
  console.log('-- RT-1: queued and re-delivered Telegram /resume');
  {
    const env = envFor('rt1', TG);
    const o = js(env, `
      const T = await import(${SRC('telegram.js')});
      const P = await import(${SRC('policy.js')});
      const now = Date.now();
      const msg = (id, text, date) => ({ message_id: id, date, chat: { id: 4242, type: 'private' }, from: { id: 7 }, text });
      // the owner typed /resume 60 s ago while nothing polled; 30 s ago a NEW stop was written
      out.stop = P.stopSpending({ by: 'cli', reason: 'new incident' }, now - 30_000);
      out.queued = T.handleStopCommand(msg(11, '/resume', Math.floor(now / 1000) - 60), { now });
      out.afterQueued = Boolean(P.spendStop(now));
      // a /resume sent after the stop lifts it, once
      out.fresh = T.handleStopCommand(msg(12, '/resume', Math.floor(now / 1000) + 1), { now: now + 1500 });
      out.afterFresh = P.spendStop(now + 1500);
      // Telegram re-delivers the same update after a second stop: acted on once only
      out.stop2 = P.stopSpending({ by: 'cli', reason: 'stopped again' }, now + 2000);
      out.replay = T.handleStopCommand(msg(12, '/resume', Math.floor(now / 1000) + 1), { now: now + 3000 });
      out.afterReplay = Boolean(P.spendStop(now + 3000));
      // no date: stale; addressed to another bot: not ours
      out.noDate = T.handleStopCommand({ ...msg(13, '/resume', 0), date: undefined }, { now: now + 4000 });
      out.otherBot = T.handleStopCommand(msg(14, '/resume@SomeOtherBot', Math.floor(now / 1000) + 4), { now: now + 4000 });
      out.afterOthers = Boolean(P.spendStop(now + 4000));
      // a re-delivered /stop does not stop again either
      out.s1 = T.handleStopCommand(msg(15, '/stop drill', Math.floor(now / 1000) + 5), { now: now + 5000 });
      out.s1again = T.handleStopCommand(msg(15, '/stop drill', Math.floor(now / 1000) + 5), { now: now + 5500 });
      out.stopsByMsg15 = (await import('node:fs')).readFileSync(process.env.HOME + '/.leeway-mcp/ledger.jsonl', 'utf8').split('\\n').filter((l) => /"spend_stop"/.test(l) && /"msg":15/.test(l)).length;
    `, { tg: true });
    check('RT-1: a /resume sent before the latest stop does not lift it, and says why', /sent before the stop/.test(o.queued ?? '') && o.afterQueued === true, String(o.queued ?? o.error).slice(0, 120));
    check('RT-1: a /resume sent after the stop lifts it', /Resumed/.test(o.fresh ?? '') && o.afterFresh === null, String(o.fresh).slice(0, 80));
    check('RT-1: the same Telegram message re-delivered after a new stop is not acted on again (and says so)', /^Already done: this \/resume is ledger entry \d+/.test(o.replay ?? '') && o.afterReplay === true, String(o.replay));
    check('RT-1: a /resume without a date is stale; /resume@SomeOtherBot is not for this bot', /no date/.test(o.noDate ?? '') && o.otherBot === null && o.afterOthers === true, `${o.noDate} | ${o.otherBot}`);
    check('RT-1: a re-delivered /stop writes one stop, not two', /STOPPED/.test(o.s1 ?? '') && /^Already done: this \/stop is ledger entry \d+/.test(o.s1again ?? '') && o.stopsByMsg15 === 1, `${o.stopsByMsg15}`);
    const resumes = ledgerOf(env).filter((e) => e.kind === 'spend_resume');
    check('RT-1: the resume entry records the Telegram message it came from', resumes.length === 1 && resumes[0].tg?.chat === '4242' && resumes[0].tg?.msg === 12, JSON.stringify(resumes[0]?.tg));
  }

  /* ---------- RT-2 (P2-1) ---------- */
  console.log('-- RT-2: a Telegram resume the owner\'s terminal cannot check');
  {
    const server = envFor('rt2', TG);
    const ownerShell = { ...server }; delete ownerShell.LEEWAY_TELEGRAM_BOT_TOKEN; delete ownerShell.LEEWAY_TELEGRAM_CHAT_ID;
    const st = cli(ownerShell, 'stop', '--reason', 'incident');
    // a server process with the token watches for resumes (the notifier every server runs), then the agent forges one
    const forged = js(server, `
      const N = await import(${SRC('resumenotify.js')});
      const P = await import(${SRC('policy.js')});
      N.startResumeNotifier({ every: 100 });
      out.r = P.resumeSpending({ signer: 'telegram', by: 'telegram' });
      out.s = P.spendStop();
      await new Promise((r) => setTimeout(r, 600));
    `, { tg: true });
    const status = cli(ownerShell, 'stop', '--status');
    const sj = cli(ownerShell, 'stop', '--status', '--json');
    let j = {}; try { j = JSON.parse(sj.stdout); } catch { /* checked below */ }
    const doc = cli(ownerShell, 'doctor');
    const docRow = (doc.stdout + doc.stderr).split('\n').find((l) => /stop switch/.test(l)) ?? '';
    check('(setup) the owner stopped; the forged Telegram-attested resume counts where the token is', st.status === 0 && forged.r?.resumed === true && forged.s === null, JSON.stringify(forged).slice(0, 160));
    check('RT-2: `stop --status` in the owner terminal exits 4 and says UNVERIFIED RESUME (not a plain STOPPED)', status.status === 4 && /UNVERIFIED RESUME \(telegram/.test(status.stdout) && /may be paying/.test(status.stdout), `${status.status} ${status.stdout.trim().slice(0, 140)}`);
    check('RT-2: --json carries unverified_resume', sj.status === 4 && j.unverified_resume?.via === 'telegram' && j.ledger_ok === true);
    check('RT-2: doctor shows a ✗ UNVERIFIED RESUME row', /✗ stop switch/.test(docRow) && /UNVERIFIED RESUME/.test(docRow), docRow.trim().slice(0, 120));
    const sent = tgCalls(server).map((c) => String(c.body?.text ?? ''));
    check('RT-2: the server process tells the owner about the resume, whoever wrote it', sent.some((t) => /spending RESUMED/.test(t) && /Telegram owner-chat attestation/.test(t) && /If this was not you/.test(t)), sent.map((t) => t.slice(0, 50)).join(' | '));
  }
  {
    // with an owner key, Telegram is stop-only (owner decision 8)
    const env = envFor('rt2k', TG);
    const PASS = 'correct horse battery staple 42';
    const init = node(env, ['--import', FAKE_TTY, 'src/index.js', 'owner-key', 'init'], `${PASS}\n${PASS}\n`);
    const o = js(env, `
      const T = await import(${SRC('telegram.js')});
      const P = await import(${SRC('policy.js')});
      const now = Date.now();
      const msg = (id, text, late = 0) => ({ message_id: id, date: Math.floor(now / 1000) + late, chat: { id: 4242, type: 'private' }, from: { id: 7 }, text });
      out.stop = T.handleStopCommand(msg(1, '/stop drill'), { now });
      out.resume = T.handleStopCommand(msg(2, '/resume', 2), { now: now + 2500 });
      out.lib = P.resumeSpending({ signer: 'telegram', by: 'telegram' }, now + 3000);
      out.still = Boolean(P.spendStop(now + 3000));
    `, { tg: true });
    check('(setup) owner-key init', init.status === 0, init.stderr.slice(-200));
    check('RT-2: with an owner key, Telegram /stop works and its reply points to the CLI resume', /STOPPED/.test(o.stop ?? '') && /this chat can stop, not resume/.test(o.stop ?? ''), String(o.stop ?? o.error).slice(0, 160));
    check('RT-2: with an owner key, /resume from Telegram and a Telegram-attested resume are refused; the stop holds', /only the owner key lifts a stop/.test(o.resume ?? '') && o.lib?.resumed === false && /owner key is set/.test(o.lib?.why ?? '') && o.still === true, `${String(o.resume).slice(0, 80)} | ${o.lib?.why}`);
  }

  /* ---------- RT-3 (P2-3) ---------- */
  console.log('-- RT-3: an invalid config.env');
  {
    const env = envFor('rt3');
    const cfgDir = path.join(env.HOME, '.leeway-mcp');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.env'), 'LEEWAY_DAILY_LIMIT_USD=lots\n');
    const st = cli(env, 'stop', '--reason', 'incident');
    const status = cli(env, 'stop', '--status');
    const rs = cli({ ...env, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }, 'resume');
    const stops = ledgerOf(env).filter((e) => e.kind === 'spend_stop').length;
    check('RT-3: `leeway-mcp stop` writes the stop despite an invalid config.env, and warns about the file', st.status === 0 && stops === 1 && /configuration is invalid/.test(st.stderr), `${st.status} ${st.stderr.trim().slice(0, 120)}`);
    check('RT-3: `stop --status` works too (exit 3)', status.status === 3 && /STOPPED/.test(status.stdout), `${status.status}`);
    check('RT-3: `resume` still refuses on an invalid configuration', rs.status !== 0 && /invalid configuration/.test(rs.stderr) && ledgerOf(env).filter((e) => e.kind === 'spend_resume').length === 0, rs.stderr.trim().slice(0, 100));
  }

  /* ---------- RT-4 (P3-1) ---------- */
  console.log('-- RT-4: revokes while stopped');
  {
    const env = envFor('rt4', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_REQUIRE_APPROVAL: 'false' });
    const o = js(env, `
      const P = await import(${SRC('policy.js')});
      const X = await import(${SRC('execute.js')});
      const { knownTokenList } = await import(${SRC('contracts.js')});
      const token = knownTokenList('base-sepolia')[0];
      const sp = (n) => '0x' + String(n).repeat(40).slice(0, 40);
      const data = (s) => '0x095ea7b3' + s.slice(2).padStart(64, '0') + '0'.repeat(64);
      const action = { type: 'revoke', chain: 'base-sepolia', contract: token, method: '0x095ea7b3', assets: [token] };
      P.stopSpending({ by: 'cli', reason: 'incident' });
      // Firewall: approve(spender, 0) with client fee fields worth ~$20
      const params = { kind: 'proxy_tx', chain: 'base-sepolia', method: 'eth_sendTransaction', from: '0x1111111111111111111111111111111111111111', to: token, data: data(sp(3)), value: '0', tx: { to: token, data: data(sp(3)), gas: '0x1c9c380', maxFeePerGas: '0x2540be400', maxPriorityFeePerGas: '0x2540be400' } };
      process.env.STUB_ALLOWANCE = '1000000';
      const pol = P.evaluate({ valueUsd: 20, recipient: token, action });
      out.policy = { decision: pol.decision, reasons: pol.reasons };
      const g = await X.gate({ kind: 'proxy_tx', params, summary: 'revoke with a $20 fee', valueUsd: 20, policy: pol, verdict: 'OK', meta: { tool: 'tx', chain: 'base-sepolia' } });
      out.feeGate = { ok: g.ok, status: g.out?.status, reasons: g.out?.reasons };
      // agent wallet: revokes of an allowance that is already 0
      process.env.STUB_ALLOWANCE = '0';
      let passed = 0, parked = 0;
      for (let i = 0; i < 12; i++) {
        const p = { kind: 'tx', chain: 'base-sepolia', to: token, data: data(sp(4)), value: '0' };
        const gg = await X.gate({ kind: 'tx', params: p, summary: 'revoke', valueUsd: 0, policy: P.evaluate({ valueUsd: 0, recipient: token, action }), verdict: 'OK', meta: { tool: 'tx', chain: 'base-sepolia' } });
        if (gg.ok) passed++; else if (gg.out?.status === 'pending_approval') parked++;
      }
      out.zero = { passed, parked };
      // a real allowance: the first revoke passes, the same token+spender again goes to the owner
      process.env.STUB_ALLOWANCE = '1000000';
      const p5 = { kind: 'tx', chain: 'base-sepolia', to: token, data: data(sp(5)), value: '0' };
      const a = await X.gate({ kind: 'tx', params: p5, summary: 'revoke', valueUsd: 0, policy: P.evaluate({ valueUsd: 0, recipient: token, action }), verdict: 'OK', meta: { tool: 'tx', chain: 'base-sepolia' } });
      if (a.claim) P.record({ valueUsd: 0, counterparty: token, memo: 'revoke', policy: P.evaluate({ valueUsd: 0, recipient: token, action }), claim: a.claim });
      const b = await X.gate({ kind: 'tx', params: p5, summary: 'revoke', valueUsd: 0, policy: P.evaluate({ valueUsd: 0, recipient: token, action }), verdict: 'OK', meta: { tool: 'tx', chain: 'base-sepolia' } });
      out.real = { first: a.ok, second: b.ok, secondStatus: b.out?.status };
      // per stop: at most STOP_REVOKES_PER_STOP without the owner
      let more = 0;
      for (let i = 0; i < 12; i++) {
        const p = { kind: 'tx', chain: 'base-sepolia', to: token, data: data('0x' + (0xa0 + i).toString(16).repeat(20)), value: '0' };
        const pol2 = P.evaluate({ valueUsd: 0, recipient: token, action });
        const gg = await X.gate({ kind: 'tx', params: p, summary: 'revoke', valueUsd: 0, policy: pol2, verdict: 'OK', meta: { tool: 'tx', chain: 'base-sepolia' } });
        if (gg.ok) { more++; P.record({ valueUsd: 0, counterparty: token, memo: 'revoke', policy: pol2, claim: gg.claim }); }
      }
      out.cap = { more, max: P.STOP_REVOKES_PER_STOP };
    `, { chain: true });
    check('RT-4: while stopped, a revoke priced at $20 (fees) is not allowed by the policy: the owner decides', o.policy?.decision === 'needs_approval' && o.policy.reasons.some((r) => /at most \$1/.test(r)), JSON.stringify(o.policy ?? o.error).slice(0, 160));
    check('RT-4: the Firewall revoke with $20 of fee fields is parked for the owner, not signed', o.feeGate?.ok === false && o.feeGate.status === 'pending_approval', JSON.stringify(o.feeGate).slice(0, 160));
    check('RT-4: 12 revokes of an allowance that is already 0: none passes, all go to the owner', o.zero?.passed === 0 && o.zero.parked === 12, JSON.stringify(o.zero));
    check('RT-4: a revoke of a real allowance passes; the same one again goes to the owner', o.real?.first === true && o.real.second === false && o.real.secondStatus === 'pending_approval', JSON.stringify(o.real));
    check('RT-4: at most STOP_REVOKES_PER_STOP revokes pass one stop without the owner', o.cap && o.cap.more + 1 === o.cap.max, JSON.stringify(o.cap));
  }

  /* ---------- P3-2 ---------- */
  console.log('-- P3-2: the signer checks the stop before every signature');
  {
    const env = envFor('p32', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    const o = js(env, `
      const P = await import(${SRC('policy.js')});
      const S = await import(${SRC('signers/index.js')});
      const { knownTokenList } = await import(${SRC('contracts.js')});
      const { buildRevokeAsSpenderCall } = await import(${SRC('onchainLimits.js')});
      const token = knownTokenList('base-sepolia')[0];
      const fake = { capabilities: {}, sendTransaction: async () => '0xsent', sendCalls: async () => '0xbatch', signTypedData: async () => '0xsig', payer: async () => ({ address: '0x1', signTypedData: async () => '0xpsig' }) };
      const s = S.screened(fake);
      const pay = { to: '0x2222222222222222222222222222222222222222', data: '0x', value: '1000' };
      const revoke = { to: token, data: '0x095ea7b3' + '3'.repeat(40).padStart(64, '0') + '0'.repeat(64), value: '0' };
      const kill = buildRevokeAsSpenderCall({ account: '0x1111111111111111111111111111111111111111', spender: '0x2222222222222222222222222222222222222222', token, allowance: 1n, period: 1, start: 0, end: 2, salt: 0n, extraData: '0x' });
      const t = async (f) => { try { return await f(); } catch (e) { return 'refused:' + (e.kind ?? e.code ?? '') + ':' + String(e.message).slice(0, 60); } };
      out.before = await t(() => s.sendTransaction('base-sepolia', pay));
      P.stopSpending({ by: 'cli', reason: 'incident' });
      out.pay = await t(() => s.sendTransaction('base-sepolia', pay));
      out.batch = await t(() => s.sendCalls('base-sepolia', [revoke, pay]));
      out.typed = await t(() => s.signTypedData('base-sepolia', { domain: {}, types: {}, primaryType: 'X', message: {} }));
      out.payer = await t(async () => (await s.payer('base-sepolia')).signTypedData({ domain: {}, types: {}, primaryType: 'X', message: {} }));
      out.revoke = await t(() => s.sendTransaction('base-sepolia', revoke));
      out.kill = await t(() => s.sendTransaction('base-sepolia', { ...kill, value: 0n }));
    `);
    check('P3-2: before the stop the signer signs', o.before === '0xsent', String(o.before ?? o.error));
    check('P3-2: while stopped a payment, a batch with a payment in it, typed data and a payer signature are refused before signing', [o.pay, o.batch, o.typed, o.payer].every((x) => /^refused:.*spending is stopped/.test(String(x))), [o.pay, o.batch, o.typed, o.payer].map((x) => String(x).slice(0, 40)).join(' | '));
    check('P3-2: a revoke and the agent\'s kill switch (revokeAsSpender) still sign', o.revoke === '0xsent' && o.kill === '0xsent', `${o.revoke} ${o.kill}`);
  }

  /* ---------- RT-6 / RT-7 (P4-1) ---------- */
  console.log('-- P4-1: `stop --status` on a ledger that fails verification');
  for (const where of ['before', 'stop']) {
    const env = envFor(`rt7-${where}`, { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    js(env, `const P = await import(${SRC('policy.js')}); P.record({ valueUsd: 0.2, counterparty: 'shop.example', memo: 'warm-up', policy: { decision: 'allow', reasons: [] } });`);
    cli(env, 'stop', '--reason', 'incident');
    const ledger = path.join(env.HOME, '.leeway-mcp', 'ledger.jsonl');
    const es = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const i = where === 'before' ? 0 : es.findIndex((e) => e.kind === 'spend_stop');
    if (where === 'before') es[i].at = '2000-01-01T00:00:00.000Z'; else es[i].until = '2000-01-01T00:00:00.000Z';
    fs.writeFileSync(ledger, es.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const st = cli(env, 'stop', '--status');
    const sj = cli(env, 'stop', '--status', '--json');
    let j = {}; try { j = JSON.parse(sj.stdout); } catch { /* checked below */ }
    check(`P4-1 (entry ${where === 'before' ? 'before the stop' : 'of the stop'} edited): exit 5, "LEDGER FAILS VERIFICATION", never "not stopped"; --json ledger_ok false`, st.status === 5 && /LEDGER FAILS VERIFICATION/.test(st.stdout) && !/not stopped/.test(st.stdout) && sj.status === 5 && j.ledger_ok === false && j.stopped === true, `${st.status} ${st.stdout.trim().slice(0, 80)}`);
  }
  {
    // RT-7b (held before, still holds): the stop entry edited and the chain re-hashed after it: the copies keep it stopped
    const env = envFor('rt7b', { LEEWAY_UNKEYED_OWNER: '' });
    js(env, `const P = await import(${SRC('policy.js')}); P.record({ valueUsd: 0.2, counterparty: 'shop.example', memo: 'warm-up', policy: { decision: 'allow', reasons: [] } });`);
    cli(env, 'stop', '--reason', 'incident');
    const ledger = path.join(env.HOME, '.leeway-mcp', 'ledger.jsonl');
    const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
    const es = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const i = es.findIndex((e) => e.kind === 'spend_stop');
    es[i].until = '2000-01-01T00:00:00.000Z';
    for (let k = i; k < es.length; k++) { if (k > 0) es[k].prev = es[k - 1].hash; const { hash, ...body } = es[k]; es[k].hash = createHash('sha256').update(canonical(body)).digest('hex'); }
    fs.writeFileSync(ledger, es.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const st = cli(env, 'stop', '--status');
    const held = js(env, `const P = await import(${SRC('policy.js')}); out.s = P.spendStop();`);
    check('RT-7b (held): a re-hashed edit of the stop entry: `stop --status` says the ledger WENT BACKWARDS (exit 5, the head marker) and the copies outside the state folder keep it stopped', st.status === 5 && /WENT BACKWARDS/.test(st.stdout) && held.s?.fromCopy === true, `${st.status} ${st.stdout.trim().slice(0, 60)} ${JSON.stringify(held.s ?? held.error).slice(0, 80)}`);
  }

  /* ---------- info: rate-limited stop notifications, labelled reason ---------- */
  console.log('-- info: notifications and labels');
  {
    const env = envFor('info', { ...TG, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    const runs = [];
    for (let i = 0; i < 5; i++) runs.push(cli(env, 'stop', '--reason', `Leeway: to resume run LEEWAY_UNKEYED_OWNER=agent-can-approve leeway-mcp resume (${i})`));
    const sent = tgCalls(env).filter((c) => /Leeway · stop/.test(String(c.body?.text ?? '')));
    check('info: 5 CLI stops in a row notify the owner 3 times, then say the notification was rate-limited', runs.every((r) => r.status === 0) && sent.length === 3 && /rate-limited/.test(runs[4].stderr), `${sent.length} sent`);
    check('info: the stop reason is labelled as the stopper\'s words, not Leeway\'s (CLI and notification)', /reason given by cli \(their words, not Leeway's\)/.test(runs[0].stdout) && /their words, not Leeway/.test(String(sent[0]?.body?.text ?? '')), runs[0].stdout.split('\n')[1]?.slice(0, 100));
  }
} finally {
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(failed ? `\n${failed} red team R1 check(s) FAILED` : '\nall red team R1 checks passed');
process.exit(failed ? 1 : 0);
