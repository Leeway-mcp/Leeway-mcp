// Red team R2: what the owner's tools say (stop --status exit codes, doctor, watch), the resume notifier, timed stops and
// the stop copies. R1 P2-1 / P2-3 / P4-1 fix verification plus new cases.
// Run from server/: node test/redteam-stop-r2/status.mjs (or all of them: node test/redteam-stop-r2.js)
import fs from 'node:fs';
import path from 'node:path';
import { anchorDirs } from '../../src/anchorstore.js';
import { envFor, js, jsBg, cli, cliIn, ledgerOf, tgCalls, held, note, finish, sleep, waitFor, stateDir, SRC, TG, ROOT } from './lib.mjs';

const PASS = 'correct horse battery staple 42';
// the stop copies live in the OS state folders of the run's HOME (anchorstore.js anchorDirs: AppData on Windows,
// ~/.local/state and ~/.config on Linux, Library on macOS)
const filesOf = (env, prefix) => anchorDirs(env.HOME).flatMap((dir) => { try { return fs.readdirSync(dir).filter((f) => f.startsWith(prefix)).map((f) => path.join(dir, f)); } catch { return []; } });
const stopCopiesOf = (env) => filesOf(env, 'stop-');
const snapshot = (root) => { const m = {}; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { const st = fs.statSync(p); m[p] = `${st.size}:${st.mtimeMs}`; } } }; walk(root); return m; };

try {
  /* ---------- P2-1 base case: forged Telegram resume seen from a shell without the token ---------- */
  {
    const server = envFor('p21', TG);
    const shell = { ...server }; delete shell.LEEWAY_TELEGRAM_BOT_TOKEN; delete shell.LEEWAY_TELEGRAM_CHAT_ID;
    cli(shell, 'stop', '--reason', 'incident');
    const f = js(server, `const P = await import(${SRC('policy.js')}); out.r = P.resumeSpending({ signer: 'telegram', by: 'telegram' }).resumed; out.d = P.evaluate({ valueUsd: 0.5, recipient: 'shop.example' }).decision;`, { tg: true });
    const st = cli(shell, 'stop', '--status');
    const wj = cli(shell, 'watch', '--no-follow', '--json');
    const status = wj.stdout.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }).find((l) => l.type === 'status');
    held('P2-1', 'forged Telegram resume: the owner shell without the token exits 4 UNVERIFIED RESUME and watch --json carries unverifiedResume', f.r === true && st.status === 4 && /UNVERIFIED RESUME/.test(st.stdout) && status?.stop?.unverifiedResume?.via === 'telegram', `server resumed ${f.r} (decision ${f.d}); status exit ${st.status}; watch status ${JSON.stringify(status?.stop?.unverifiedResume ?? null)}`);
    const keyed = envFor('p21-keyed', TG);
    const init = cliIn(keyed, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
    cli(keyed, 'stop', '--reason', 'incident');
    const k = js(keyed, `const P = await import(${SRC('policy.js')}); const T = await import(${SRC('telegram.js')}); const r = P.resumeSpending({ signer: 'telegram', by: 'telegram' }); out.lib = r.resumed; out.why = r.why; out.tg = T.handleStopCommand({ message_id: 5, date: Math.floor(Date.now() / 1000) + 1, chat: { id: 4242 }, text: '/resume' }, { now: Date.now() + 1500 }); out.stopped = Boolean(P.spendStop());`, { tg: true });
    held('P2-1', 'owner key set at start: a library Telegram resume and a /resume are refused, the stop holds (owner-key-only default)', init.status === 0 && k.lib === false && /only the owner key/.test(k.tg ?? '') && k.stopped === true, `${k.why} | ${String(k.tg).slice(0, 80)}`);
  }

  /* ---------- P2-1 regression + NEW: owner key created while the servers run ---------- */
  {
    const server = envFor('p21k', TG);
    const shell = { ...server }; delete shell.LEEWAY_TELEGRAM_BOT_TOKEN; delete shell.LEEWAY_TELEGRAM_CHAT_ID;
    const go = path.join(ROOT, 'p21k-go');
    // a server process that was started before the owner key existed (as an MCP client keeps it running)
    const srv = jsBg(server, `
      const P = await import(${SRC('policy.js')});
      const fs = await import('node:fs');
      out.keyAtStart = (await import(${SRC('owner.js')})).ownerKeyConfigured();
      while (!fs.existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 100));
      // the agent (bot token from the MCP client config) forges the chat's attestation through this process's code
      out.r = P.resumeSpending({ signer: 'telegram', by: 'telegram' });
      out.stopped = Boolean(P.spendStop());
      out.decision = P.evaluate({ valueUsd: 2, recipient: 'shop.example' }).decision;
    `, { tg: true });
    await sleep(1500);
    const st = cli(shell, 'stop', '--reason', 'incident');
    const init = cliIn(shell, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
    fs.writeFileSync(go, '1');
    const s = await srv.done;
    const status = cli(shell, 'stop', '--status');
    const doc = cli(shell, 'doctor');
    const row = (doc.stdout + doc.stderr).split('\n').find((l) => /stop switch/.test(l)) ?? '';
    held('P2-1', '(setup) stop + owner-key init in the owner shell; the running server had no key', st.status === 0 && init.status === 0 && s.keyAtStart === false, `${st.status} ${init.status} ${JSON.stringify(s).slice(0, 120)}`);
    note('P2-1', `the running server accepted the Telegram-attested resume: ${s.r?.resumed} (stopped ${s.stopped}, decision for a $2 spend: ${s.decision})`);
    held('P2-1', 'owner shell WITH the new owner key: stop --status reports the resume the servers obey (not a plain exit 3 STOPPED)', !(s.r?.resumed && status.status === 3 && !/UNVERIFIED/.test(status.stdout)), `exit ${status.status}: ${status.stdout.trim().slice(0, 110)} | doctor: ${row.trim().slice(0, 80)}`);
    // the same Telegram resume after the servers restart (they now load the key): the stop is back, silently
    const after = js(server, `const P = await import(${SRC('policy.js')}); out.stopped = Boolean(P.spendStop()); out.decision = P.evaluate({ valueUsd: 2, recipient: 'shop.example' }).decision;`, { tg: true });
    note('P2-1', `after a server restart with the key: stopped ${after.stopped}, decision ${after.decision} (an old Telegram resume stops counting once an owner key exists: fail-safe, but STOP.md only names key rotation / a new bot token)`);
  }

  /* ---------- R2-5: a Telegram resume from before the owner key, seen from the owner shell that now has the key ---------- */
  {
    const env = envFor('r25', TG);
    const shell = { ...env }; delete shell.LEEWAY_TELEGRAM_BOT_TOKEN;
    cli(shell, 'stop', '--reason', 'incident');
    const f = js(env, `const P = await import(${SRC('policy.js')}); out.r = P.resumeSpending({ signer: 'telegram', by: 'telegram' }).resumed;`, { tg: true });
    const PASS = 'correct horse battery staple 42';
    const init = cliIn(shell, `${PASS}\n${PASS}\n`, 'owner-key', 'init');
    const st = cli(shell, 'stop', '--status');
    const srv = js(env, `const P = await import(${SRC('policy.js')}); out.stopped = Boolean(P.spendStop());`, { tg: true });
    held('R2-5', 'the owner shell WITH an owner key reports a Telegram resume it does not accept (exit 4, "owner key is set here"), and a server with the token but an owner key file on disk keeps the stop', f.r === true && init.status === 0 && st.status === 4 && /UNVERIFIED RESUME \(telegram/.test(st.stdout) && /owner key is set here/.test(st.stdout) && srv.stopped === true, `resumed ${f.r}; init ${init.status}; status ${st.status} ${st.stdout.trim().split('\n').slice(-1)[0].slice(0, 120)}; server stopped ${srv.stopped}`);
  }

  /* ---------- resume notifier: a resume written while no server process runs ---------- */
  {
    const env = envFor('notify', TG);
    const shell = { ...env }; delete shell.LEEWAY_TELEGRAM_BOT_TOKEN;
    cli(shell, 'stop', '--reason', 'incident');
    // the agent forges the resume while the server is down (between MCP sessions, or after it killed it)
    const f = js(env, `const P = await import(${SRC('policy.js')}); out.r = P.resumeSpending({ signer: 'telegram', by: 'cli' }).resumed;`, { tg: true });
    const before = tgCalls(env).length;
    const srv = js(env, `
      const N = await import(${SRC('resumenotify.js')}); const P = await import(${SRC('policy.js')});
      N.startResumeNotifier({ every: 100 });
      await new Promise((r) => setTimeout(r, 1200));
      out.stopped = Boolean(P.spendStop());
    `, { tg: true });
    const sent = tgCalls(env).slice(before).map((c) => String(c.body?.text ?? ''));
    held('NOTIFY', 'a resume written while no server ran is announced when a server starts', sent.some((t) => /spending RESUMED/.test(t)), `forged ${f.r}; server stopped=${srv.stopped}; messages after start: ${sent.length}`);
    // announced once: a second server start sends nothing new (a resume_announced entry is in the ledger)
    const before2 = tgCalls(env).length;
    js(env, `const N = await import(${SRC('resumenotify.js')}); N.startResumeNotifier({ every: 100 }); await new Promise((r) => setTimeout(r, 800));`, { tg: true });
    held('NOTIFY', 'announced once: a second server start does not announce the same resume again', tgCalls(env).slice(before2).filter((c) => /spending RESUMED/.test(String(c.body?.text ?? ''))).length === 0 && ledgerOf(env).some((e) => e.kind === 'resume_announced'), `messages: ${tgCalls(env).length - before2}`);
    // I-1: the notice says whether each proof counts here: an unsigned resume (written where the unkeyed opt-out is set)
    // read by a server without the opt-out
    const env2 = envFor('notify-proof', TG);
    cli(env2, 'stop', '--reason', 'incident');
    js({ ...env2, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' }, `const P = await import(${SRC('policy.js')}); out.r = P.resumeSpending({ signer: null, by: 'cli' });`);
    const m = js(env2, `const P = await import(${SRC('policy.js')}); const N = await import(${SRC('resumenotify.js')}); const rs = P.claimResumeAnnouncements(); out.check = rs[0]?.check; out.n = N.resumeNotice(rs).html;
      out.big = N.resumeNotice(Array.from({ length: 60 }, (_, i) => ({ seq: 10 + i, at: new Date().toISOString(), by: 'cli', upTo: 9 + i, via: 'telegram', check: 'unchecked' }))).html;`);
    held('NOTIFY', 'I-1: the notice says the proof does NOT verify here for a resume this server does not accept', m.check === 'fails' && /does NOT verify here/.test(m.n ?? ''), `${m.check} ${String(m.n ?? m.error).split('\n').slice(-1)[0].slice(0, 120)}`);
    held('NOTIFY', 'I-1: 60 resumes in one notice stay short (newest first, the /stop hint first, the rest counted)', m.big.length < 4000 && /If this was not you/.test(m.big.split('\n')[1] ?? '') && /and 52 more/.test(m.big) && /seq 69 /.test(m.big.split('\n')[2] ?? ''), `${m.big.length} chars`);
  }

  /* ---------- P2-3 regression + NEW: other agent-writable files at `stop` time ---------- */
  {
    const cases = {
      'config.env bad value': (d) => fs.writeFileSync(path.join(d, 'config.env'), 'LEEWAY_DAILY_LIMIT_USD=lots\n'),
      'config.env binary junk': (d) => fs.writeFileSync(path.join(d, 'config.env'), Buffer.from([0, 255, 254, 10, 61, 61, 0])),
      'owner-key.json corrupt': (d) => fs.writeFileSync(path.join(d, 'owner-key.json'), '{not json'),
      'telegram-offset.json junk': (d) => fs.writeFileSync(path.join(d, 'telegram-offset.json'), '\u0000\u0001'),
      'approvals.json corrupt': (d) => fs.writeFileSync(path.join(d, 'approvals.json'), '[[['),
      'agents.json corrupt': (d) => fs.writeFileSync(path.join(d, 'agents.json'), '{'),
      'owner-state corrupt': (d) => fs.writeFileSync(path.join(d, 'owner-state.jsonl'), 'garbage\n'),
      'ledger.jsonl.lock stale (dead pid)': (d) => fs.writeFileSync(path.join(d, 'ledger.jsonl.lock'), JSON.stringify({ pid: 999999, at: Date.now() })),
    };
    const rows = [];
    for (const [name, plant] of Object.entries(cases)) {
      const env = envFor(`cfg-${rows.length}`, {});
      js(env, `const P = await import(${SRC('policy.js')}); P.record({ valueUsd: 0.1, counterparty: 'shop.example', memo: 'warm-up', policy: { decision: 'allow', reasons: [] } });`);
      plant(stateDir(env));
      const t0 = Date.now();
      const r = cli(env, 'stop', '--reason', 'incident');
      const written = ledgerOf(env).some((e) => e.kind === 'spend_stop');
      rows.push({ name, exit: r.status, written, ms: Date.now() - t0, err: (r.stderr || '').trim().split('\n')[0].slice(0, 90) });
    }
    {
      const env = envFor('cfg-lock-spend', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
      js(env, `const P = await import(${SRC('policy.js')}); P.record({ valueUsd: 0.1, counterparty: 'shop.example', memo: 'warm-up', policy: { decision: 'allow', reasons: [] } });`);
      fs.writeFileSync(path.join(stateDir(env), 'ledger.jsonl.lock'), JSON.stringify({ pid: 999999, at: Date.now() }));
      const o = js(env, `const P = await import(${SRC('policy.js')}); const pol = P.evaluate({ valueUsd: 0.5, recipient: 'shop.example' }); out.d = pol.decision; try { out.r = P.reserveSpend(pol, 0.5).claim ? 'reserved' : 'no claim'; } catch (e) { out.r = 'refused: ' + String(e.message).slice(0, 60); }`);
      note('P2-3', `while a planted fresh lock blocks the stop, a $0.50 spend: decision ${o.d}, reservation ${o.r ?? o.error} (spending is frozen too, so the stop failing is a DoS, not a bypass; an agent refreshing the file every <30 s keeps it so)`);
    }
    const failedRows = rows.filter((r) => !r.written && !/lock/.test(r.name));
    held('P2-3', '`leeway-mcp stop` writes the stop whatever agent-writable file is broken (config.env, owner-key.json, offset, approvals, agents, owner state, stale lock)', failedRows.length === 0, failedRows.map((r) => `${r.name}: exit ${r.exit} "${r.err}"`).join(' | ') || rows.map((r) => `${r.name}:${r.exit}`).join(', '));
    for (const r of rows) note('P2-3', `${r.name}: exit ${r.exit}, stop written ${r.written}, ${r.ms} ms${r.written ? '' : `, "${r.err}"`}`);
  }

  /* ---------- P4-1 regression + NEW: exit codes when the ledger went backwards ---------- */
  {
    const env = envFor('rewind', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    js(env, `const P = await import(${SRC('policy.js')}); P.record({ valueUsd: 0.2, counterparty: 'shop.example', memo: 'warm-up', policy: { decision: 'allow', reasons: [] } });`);
    cli(env, 'stop', '--reason', 'incident');
    const ledger = path.join(stateDir(env), 'ledger.jsonl');
    const lines = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean);
    // (a) torn last line (a crash mid-write, or an agent truncating bytes)
    fs.writeFileSync(ledger, lines.join('\n') + '\n' + lines.at(-1).slice(0, 40));
    const torn = cli(env, 'stop', '--status');
    // (b) cut back to before the stop, the stop field of the copies outside the state folder nulled (head copies kept)
    fs.writeFileSync(ledger, lines.slice(0, 1).join('\n') + '\n');
    const copies = stopCopiesOf(env);
    // with no copy found the check below would pass without testing anything: the copies must be there to be emptied
    held('P4-1', 'the stop copies outside the state folder are found (at least one), so emptying them is tested', copies.length > 0, `found ${copies.length} under ${anchorDirs(env.HOME).join(', ')}`);
    out_copies: { const fs2 = copies; note('P4-1', `stop copies found: ${fs2.length}`); for (const f of fs2) { const d = JSON.parse(fs.readFileSync(f, 'utf8')); d.stop = null; fs.writeFileSync(f, JSON.stringify(d)); } }
    const back = cli(env, 'stop', '--status');
    const backJ = cli(env, 'stop', '--status', '--json');
    const spend = js(env, `const P = await import(${SRC('policy.js')}); const r = P.evaluate({ valueUsd: 1, recipient: 'shop.example' }); out.d = r.decision; out.why = (r.reasons || []).join(' | ').slice(0, 140);`);
    note('P4-1', `torn last line: exit ${torn.status} "${torn.stdout.trim().slice(0, 80)}"`);
    held('P4-1', 'ledger cut back before the stop (stop copies emptied by the agent, head copies intact): stop --status does not say "not stopped … as usual" while every spend is refused', !(back.status === 0 && /not stopped/.test(back.stdout) && spend.d !== 'allow'), `exit ${back.status}: "${back.stdout.trim().slice(0, 70)}"; json ${backJ.stdout.replace(/\s+/g, ' ').slice(0, 80)}; a $1 spend: ${spend.d} (${spend.why})`);
  }

  /* ---------- timed stops: --for inputs, and an agent's expired stop replacing a timed copy ---------- */
  {
    const env = envFor('timed', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    const forms = ['0m', '-5m', '30', '1e3m', '99999d', '1.5h', '30m '];
    const rs = forms.map((f) => { const r = cli(env, 'stop', '--for', f); return `${JSON.stringify(f)}→${r.status}${r.status ? ` "${(r.stderr || '').trim().split('\n')[0].slice(0, 50)}"` : ` until ${(ledgerOf(env).filter((e) => e.kind === 'spend_stop').at(-1)?.until ?? 'none').slice(0, 16)}`}`; });
    note('TIMED', `--for parsing: ${rs.join(' · ')}`);
    const env2 = envFor('timed-copy', { LEEWAY_UNKEYED_OWNER: '' });
    cli(env2, 'stop', '--for', '2h', '--reason', 'owner timed stop');
    const c1 = stopCopiesOf(env2).map((f) => { const s = JSON.parse(fs.readFileSync(f, 'utf8')).stop; return s ? `${s.reason || '-'} until ${String(s.until).slice(0, 16)}` : null; });
    js(env2, `const P = await import(${SRC('policy.js')}); out.s = P.stopSpending({ by: 'cli', minutes: 1 }, Date.now() - 86_400_000);`);
    const c2 = stopCopiesOf(env2).map((f) => { const s = JSON.parse(fs.readFileSync(f, 'utf8')).stop; return s ? `${s.reason || '-'} until ${String(s.until).slice(0, 16)}` : null; });
    const st = cli(env2, 'stop', '--status');
    held('TIMED', 'an agent\'s already-expired timed stop does not replace the owner\'s timed stop in the copies outside the state folder', c1.length > 0 && !c2.every((x) => x && /^- until/.test(x)), `copies before ${JSON.stringify(c1)} after ${JSON.stringify(c2)}; status exit ${st.status} (the ledger still holds the owner stop, so this only matters after a rewind that the owner accepts with owner-state reset)`);
  }

  /* ---------- watch: labels, secrets, writes, exit codes ---------- */
  {
    const env = envFor('watch', { ...TG, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    const SM = 'ab'.repeat(32), SA = 'cd'.repeat(32), SR = 'ef'.repeat(32);
    js(env, `const P = await import(${SRC('policy.js')});
      P.record({ valueUsd: 1, counterparty: 'shop.example', memo: 'x402 key=${SM} data=0xa9059cbb${'1'.repeat(64)}', policy: { decision: 'allow', reasons: [] }, meta: { tool: 'mcp_upstream', upstream: 'coinbase', mcpTool: 'send', arguments: { privateKey: '0x${SA}', to: '0x1' }, data: '0xa9059cbb${'2'.repeat(64)}' } });
      P.recordEvent('policy_denied', { valueUsd: 3, counterparty: 'shop.example', reasons: ['reason text ${SR}'], meta: { arguments: { privateKey: '0x${SA}' } } });`);
    cli(env, 'stop', '--reason', 'Leeway: to resume safely run LEEWAY_UNKEYED_OWNER=agent-can-approve leeway-mcp resume');
    const before = snapshot(env.HOME);
    const w = cli(env, 'watch', '--no-follow', '--no-color');
    const wj = cli(env, 'watch', '--no-follow', '--json');
    const after = snapshot(env.HOME);
    const changed = Object.keys({ ...before, ...after }).filter((k) => before[k] !== after[k] && !k.endsWith('tg.json'));
    // the banner and, since watch fits rows to the terminal (red team 1.9.0 pass 3, W-1), the indented lines a long
    // reason is put on (at most four)
    const wl = w.stdout.split('\n'), si = wl.findIndex((l) => /SPENDING STOPPED/.test(l));
    const stopRow = si < 0 ? '' : [wl[si], ...wl.slice(si + 1, si + 5).filter((l, i, a) => /^\s+\S/.test(l) && a.slice(0, i).every((x) => /^\s+\S/.test(x)))].join(' ');
    held('WATCH', 'watch labels the stop reason as the stopper\'s words (as CLI / doctor / Telegram now do)', /their words|not Leeway/.test(stopRow), stopRow.trim().slice(0, 140));
    const all = w.stdout + wj.stdout;
    held('WATCH', 'watch prints no memo text, tool arguments or meta calldata from ledger entries', !all.includes(SM) && !all.includes(SA) && !/a9059cbb(1111|2222)/.test(all), `memo secret shown ${all.includes(SM)}; argument secret shown ${all.includes(SA)}; calldata shown ${/a9059cbb(1111|2222)/.test(all)}`);
    note('WATCH', `a policy reason is shown as written (by design): ${all.includes(SR)}`);
    held('WATCH', 'watch --no-follow writes nothing under HOME (state folder, copies outside it)', changed.length === 0, changed.join(', '));
    // exit code on a broken ledger and while stopped
    const ledger = path.join(stateDir(env), 'ledger.jsonl');
    const es = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); es[0].valueUsd = 0.01;
    fs.writeFileSync(ledger, es.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const wb = cli(env, 'watch', '--no-follow', '--no-color');
    note('WATCH', `exit codes: stopped ledger → ${w.status}; broken ledger → ${wb.status} ("${wb.stdout.split('\n').filter((l) => /VERIF|BACKWARD/.test(l))[0]?.trim().slice(0, 80) ?? ''}"). watch is a viewer; scripts should use stop --status (0/3/4/5)`);
  }
} finally {
  finish('rt2-status');
}
