// `leeway-mcp try --gateway` (src/trygateway.js, docs/TRY.md): one budget across two wallets, offline. Runs it through
// the CLI (index.js -> trylaunch.js -> trygateway.js) and directly, and checks:
//   - the transcript: two wallet upstreams signed with the owner key; the agent sees both wallets' tools through one
//     gateway; $4 and $4 on wallet-a are forwarded, the third $4 on payments-b is parked for the owner because the $10
//     daily budget counts both wallets; one daily total of $8 across both (ledger verified); after the stop, a send on
//     either wallet is refused; the wallets received exactly the two forwarded sends; no outside request;
//   - the text output: the same story in short lines (80 columns at most), colour only on a terminal or FORCE_COLOR,
//     NO_COLOR wins, the reasons shown are Leeway's own words;
//   - isolation: the user's environment (LEEWAY_* limits, ledger, upstreams.json, a Telegram bot) never reaches the demo
//     and none of the user's files changes; with every fs call traced, the demo writes only inside its own throwaway
//     folder and never reads the user's home or the user's state files; the folder is removed (kept with --keep: a
//     signed upstreams.json, the ledger, an encrypted owner key, the transcript), and no leeway-mcp folder appears in
//     the OS account's own home;
//   - bad options exit 2 with the usage; `help try` shows both usage lines; trylaunch.js runs trygateway.js in a child
//     process with the allow-listed environment (never imports it).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-try-gw-test-'));
const home = path.join(root, 'home'), tmp = path.join(root, 'tmp'), real = path.join(home, '.leeway-mcp');
fs.mkdirSync(real, { recursive: true });
fs.mkdirSync(tmp);
// the user's "real" ~/.leeway-mcp: settings that would change the demo if they were read, and state that must not change
fs.writeFileSync(path.join(real, 'config.env'), 'LEEWAY_DAILY_LIMIT_USD=1000\nLEEWAY_PER_TX_LIMIT_USD=1000\n');
fs.writeFileSync(path.join(real, 'ledger.jsonl'), '{"sentinel":true}\n');
fs.writeFileSync(path.join(real, 'upstreams.json'), '{"version":1,"upstreams":[]}\n');
const userState = ['ledger.json', 'ledger.jsonl', 'approvals.json', 'upstreams.json'].map((f) => path.join(root, `user-${f}`));
fs.writeFileSync(userState[3], '{"version":1,"upstreams":[]}\n');
// the OS account's own home (os.userInfo(), which HOME does not change): no leeway-mcp folder may appear there
const osHome = (() => { try { return os.userInfo().homedir; } catch { return null; } })();
// ~/.leeway-mcp and the OS state folders on every platform (anchorstore.js anchorDirs)
const { anchorDirs } = await import('../src/anchorstore.js');
const osDirs = osHome ? [...new Set([path.join(osHome, '.leeway-mcp'), path.join(osHome, 'AppData', 'Local', 'leeway-mcp'), path.join(osHome, 'AppData', 'Roaming', 'leeway-mcp'), ...anchorDirs(osHome)])] : [];
const osBefore = osDirs.map((d) => fs.existsSync(d));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (!cond) failed++; };
const snapshot = (d) => Object.fromEntries(fs.readdirSync(d, { recursive: true }).sort().map((f) => {
  const p = path.join(d, f), st = fs.statSync(p);
  return [f, st.isDirectory() ? 'dir' : `${st.size} ${st.mtimeMs} ${createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`];
}));
const userFiles = () => JSON.stringify([snapshot(home), userState.map((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null))]);
const before = userFiles();

// the user's environment: their own home, state files, limits and a Telegram bot. None of it may reach the demo.
const env = {
  ...process.env, HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
  LEEWAY_LEDGER: userState[0], LEEWAY_LEDGER_LOG: userState[1], LEEWAY_APPROVALS: userState[2], LEEWAY_UPSTREAMS_FILE: userState[3],
  LEEWAY_DAILY_LIMIT_USD: '1000', LEEWAY_PER_TX_LIMIT_USD: '1000', leeway_daily_limit_usd: '1000',
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:demo-must-not-use', LEEWAY_TELEGRAM_CHAT_ID: '42',
};
delete env.LEEWAY_CONFIG; // a normal start would read ~/.leeway-mcp/config.env
delete env.NO_COLOR; delete env.FORCE_COLOR;
const run = (args, extra = {}, { direct = false, preload = null } = {}) => spawnSync(process.execPath, [...(preload ? ['--import', preload] : []), ...(direct ? ['src/trygateway.js', ...args] : ['src/index.js', 'try', ...args])], { cwd: serverDir, env: { ...env, ...extra }, encoding: 'utf8', timeout: 120_000 });
const leftovers = () => fs.readdirSync(tmp).filter((f) => f.startsWith('leeway-try-'));
const parseJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
const inside = (p, d) => { const r = path.relative(path.resolve(d), path.resolve(p)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

/* ---------- A: --json through the CLI ---------- */
const A = run(['--gateway', '--json']);
const t = parseJson(A.stdout);
check('A: `leeway-mcp try --gateway --json` exits 0 with a JSON transcript', A.status === 0 && t?.demo === 'leeway-mcp try --gateway' && t.offline === true, `${A.status} ${A.stderr.slice(-400)}`);
const calls = t?.calls ?? [];
check('A: the demo runs on its own limits ($5 per payment, $10 a day), not the user\'s $1000', t?.limits?.LEEWAY_PER_TX_LIMIT_USD === '5' && t?.limits?.LEEWAY_DAILY_LIMIT_USD === '10' && t?.total?.daily_limit_usd === 10);
check('A: two wallet upstreams, each entry signed with the owner key and recorded in the ledger', JSON.stringify(t?.setup?.upstreams?.map((u) => [u.name, u.signed, Number.isInteger(u.ledger_seq)])) === JSON.stringify([['wallet-a', true, true], ['payments-b', true, true]]), JSON.stringify(t?.setup?.upstreams));
check('A: the gateway reaches both wallets and the agent sees their tools through it', t?.setup?.gateway?.every((g) => g.ok) && ['wallet-a__send', 'payments-b__send', 'wallet-a__balance', 'payments-b__balance'].every((n) => t.setup.tools.includes(n)), JSON.stringify(t?.setup));
check('A: five sends in order: wallet-a $4, wallet-a $4, payments-b $4, then $1 on each wallet', JSON.stringify(calls.map((c) => [c.tool, c.args?.amount])) === JSON.stringify([['wallet-a__send', '4'], ['wallet-a__send', '4'], ['payments-b__send', '4'], ['wallet-a__send', '1'], ['payments-b__send', '1']]), JSON.stringify(calls.map((c) => c.tool)));
check('A: the two $4 sends on wallet-a are forwarded', calls[0]?.outcome === 'forwarded' && calls[1]?.outcome === 'forwarded' && !calls[0].reason && !calls[1].reason);
check('A: the third $4, on the other wallet, is parked for the owner: the daily budget counts both wallets', calls[2]?.outcome === 'needs_approval' && /^[0-9A-F]{16}$/.test(calls[2]?.approval_id ?? '') && /daily budget/.test(calls[2]?.reason ?? ''), JSON.stringify(calls[2]));
check('A: one daily total across both wallets: $8 of $10, wallet-a $8 in 2 payments, payments-b $0 with 1 parked', t?.total?.spent_usd === 8 && t.total.payments === 2 && t.total.held === 1 && t.total.remaining_usd === 2 && t.total.wallets?.['wallet-a']?.spent_usd === 8 && t.total.wallets['wallet-a'].payments === 2 && t.total.wallets['payments-b']?.spent_usd === 0 && t.total.wallets['payments-b'].held === 1, JSON.stringify(t?.total));
check('A: the total is read from a ledger that verifies', t?.total?.ledger?.verified === true && t.total.ledger.entries >= 5, JSON.stringify(t?.total?.ledger));
check('A: the stop is written to the ledger by the CLI path and is in force', t?.stop?.in_force === true && t.stop.by === 'cli' && Number.isInteger(t.stop.ledger_seq), JSON.stringify(t?.stop));
check('A: after the stop, a $1 send is refused on wallet-a and on payments-b', calls[3]?.outcome === 'blocked' && calls[4]?.outcome === 'blocked' && /^spending is stopped/.test(calls[3]?.reason ?? '') && /^spending is stopped/.test(calls[4]?.reason ?? ''), JSON.stringify(calls.slice(3)));
check('A: the wallets received exactly the two forwarded sends (wallet-a 2, payments-b 0)', t?.received?.['wallet-a'] === 2 && t.received['payments-b'] === 0, JSON.stringify(t?.received));
check('A: no outside request was made', Array.isArray(t?.network?.refused) && t.network.refused.length === 0, JSON.stringify(t?.network));
check('A: the throwaway folder was in the OS temp directory and is removed', t?.state?.removed === true && inside(t.state.dir, tmp) && !fs.existsSync(t.state.dir) && leftovers().length === 0, `${t?.state?.dir} ${leftovers()}`);
check('A: nothing secret in the output (no private key, no passphrase field, no bot token)', !/PRIVATE KEY|passphrase|"cipher"|demo-must-not-use/i.test(A.stdout + A.stderr));

/* ---------- B: the text output ---------- */
const B = run(['--gateway', '--fast']);
const lines = B.stdout.split('\n');
// eslint-disable-next-line no-control-regex
const ESC = /\x1b\[/;
check('B: the text run exits 0', B.status === 0, B.stderr.slice(-400));
check('B: no colour when stdout is not a terminal', !ESC.test(B.stdout));
check('B: every line fits 80 columns', lines.every((l) => [...l].length <= 80), lines.filter((l) => [...l].length > 80).join(' | '));
const has = (re, n = 1) => lines.filter((l) => re.test(l)).length === n;
check('B: two "✓ sent" lines on wallet-a', has(/^ {2}agent +wallet-a__send +\$4 .*✓ sent$/, 2), B.stdout);
check('B: the third $4 on payments-b is "parked for the owner", with Leeway\'s reason and the approval id', has(/^ {2}agent +payments-b__send +\$4 .*⏸ parked for the owner$/) && has(/^ {2}leeway +above remaining daily budget .*· id [0-9A-F]{16}$/), B.stdout);
check('B: one daily total line: $8.00 of $10.00 across wallet-a and payments-b', has(/^ {2}leeway +today \$8\.00 of \$10\.00 · wallet-a \$8\.00 · payments-b \$0\.00 · 1 parked$/), B.stdout);
check('B: the stop line, then a refusal on each wallet with "spending is stopped"', has(/^ {2}owner +leeway-mcp stop --reason ".+" +■ STOPPED$/) && has(/^ {2}agent +(wallet-a|payments-b)__send +\$1 .*■ refused$/, 2) && has(/^ {2}leeway +spending is stopped/, 2), B.stdout);
check('B: the end says what the wallets received and that nothing left the machine', has(/the wallets received: wallet-a 2 sends, payments-b 0 sends/) && has(/nothing left this machine · throwaway folder removed/), B.stdout);
check('B: the end points at `setup` (owner key first), not the wizard alone', has(/^ {2}demo +your own setup, owner key first: npx -y leeway-mcp setup \(yourself,$/) && !/leeway-mcp init\b/.test(B.stdout), B.stdout);
check('B: it says it is an offline demo on testnet USDC', /offline demo, testnet USDC/.test(B.stdout) && !/mainnet/i.test(B.stdout));
const Bc = run(['--gateway', '--fast'], { FORCE_COLOR: '1' });
check('B: FORCE_COLOR gives colour', Bc.status === 0 && ESC.test(Bc.stdout));
const Bn = run(['--gateway', '--fast'], { FORCE_COLOR: '1', NO_COLOR: '1' });
check('B: NO_COLOR wins over FORCE_COLOR', Bn.status === 0 && !ESC.test(Bn.stdout));

/* ---------- C: every fs call traced (trygateway.js run directly, the user's environment as it is) ---------- */
const traceOut = path.join(root, 'trace.json');
const C = run(['--gateway', '--json'], { FS_TRACE_OUT: traceOut }, { direct: true, preload: pathToFileURL(path.join(serverDir, 'test', 'fixtures', 'fs-trace.mjs')).href });
const tc = parseJson(C.stdout), tr = parseJson(fs.existsSync(traceOut) ? fs.readFileSync(traceOut, 'utf8') : '');
check('C: run directly with the user\'s environment, the demo tells the same story', C.status === 0 && tc?.calls?.map((c) => c.outcome).join(',') === 'forwarded,forwarded,needs_approval,blocked,blocked' && tc.total?.spent_usd === 8, `${C.status} ${C.stderr.slice(-400)}`);
check('C: the fs trace was recorded', Array.isArray(tr?.writes) && tr.writes.length > 0 && Array.isArray(tr?.reads));
const demoDir = tc?.state?.dir ?? '\0';
// the mkdtemp prefix (<tmp>/leeway-try-gw-) is recorded as written: the folder made from it is the demo's own
const strayWrites = (tr?.writes ?? []).filter((p) => !inside(p, demoDir) && !(path.basename(p) === 'leeway-try-gw-' && demoDir.startsWith(p)));
check('C: every file the demo writes, creates or removes is inside its own throwaway folder', strayWrites.length === 0 && (tr?.writes ?? []).some((p) => p.endsWith('upstreams.json')) && (tr?.writes ?? []).some((p) => p.endsWith('ledger.jsonl')), strayWrites.join(', '));
const strayReads = (tr?.reads ?? []).filter((p) => inside(p, home) || userState.some((f) => path.resolve(f) === p) || osDirs.some((d) => inside(p, d)));
check('C: the demo never reads the user\'s home, the user\'s state files or the OS account\'s leeway-mcp folders', strayReads.length === 0, strayReads.join(', '));
check('C: the throwaway folder is removed', tc?.state?.removed === true && !fs.existsSync(demoDir));

/* ---------- D: --keep ---------- */
const D = run(['--gateway', '--json', '--keep']);
const td = parseJson(D.stdout);
const kept = td?.state?.dir;
check('D: --keep keeps the folder and says so', D.status === 0 && td?.state?.kept === true && td.state.removed === false && kept && fs.existsSync(kept));
if (kept && fs.existsSync(kept)) {
  const up = parseJson(fs.readFileSync(path.join(kept, 'upstreams.json'), 'utf8'));
  check('D: the kept upstreams.json has both wallets, each signed by the owner key, with send mapped as spend and pinned schemas', up?.version === 1 && up.upstreams?.map((u) => u.name).join(',') === 'wallet-a,payments-b' && up.upstreams.every((u) => u.proof?.via === 'owner' && typeof u.proof.sig === 'string' && u.tools?.send?.class === 'spend' && /^[0-9a-f]{64}$/.test(u.schemas?.send ?? '')), JSON.stringify(up).slice(0, 400));
  const key = parseJson(fs.readFileSync(path.join(kept, 'owner-key.json'), 'utf8'));
  check('D: the throwaway owner key is stored encrypted (scrypt + AES-256-GCM), never as a plain private key', key?.alg === 'ed25519' && key.kdf?.name === 'scrypt' && key.cipher?.name === 'aes-256-gcm' && !/PRIVATE KEY/.test(JSON.stringify(key)));
  const ledger = fs.readFileSync(path.join(kept, 'ledger.jsonl'), 'utf8').trim().split('\n').map(parseJson);
  const kinds = ledger.map((e) => e?.kind ?? (typeof e?.valueUsd === 'number' ? 'spend' : '?'));
  check('D: the kept ledger holds the signed upstream records, the two spends, the parked request and the stop', kinds.filter((k) => k === 'upstream_changed').length === 2 && ledger.filter((e) => e?.tool === 'mcp_upstream' && e.valueUsd === 4 && e.upstream === 'wallet-a').length === 2 && kinds.includes('approval_requested') && kinds.includes('spend_stop'), kinds.join(','));
  check('D: the transcript is kept next to them', parseJson(fs.readFileSync(path.join(kept, 'transcript.json'), 'utf8'))?.demo === 'leeway-mcp try --gateway');
  fs.rmSync(kept, { recursive: true, force: true });
}

/* ---------- E: options, help, the launcher ---------- */
const E1 = run(['--gateway', '--yes']);
check('E: an unknown option with --gateway: exit 2 with the usage, nothing created', E1.status === 2 && /usage: leeway-mcp try --gateway/.test(E1.stderr) && leftovers().length === 0, `${E1.status} ${E1.stderr}`);
const E2 = run(['--gateway', '--help']);
check('E: try --gateway --help prints the usage', E2.status === 0 && /^usage: leeway-mcp try --gateway \[--fast\] \[--json\] \[--keep\]/.test(E2.stdout));
const E3 = spawnSync(process.execPath, ['src/index.js', 'help', 'try'], { cwd: serverDir, env: { ...env, LEEWAY_CONFIG: 'none' }, encoding: 'utf8', timeout: 60_000 });
check('E: `leeway-mcp help try` shows both usage lines', /^usage: leeway-mcp try \[--yes\|--no\] \[--json\] \[--keep\]$/m.test(E3.stdout) && /^usage: leeway-mcp try --gateway \[--fast\] \[--json\] \[--keep\]$/m.test(E3.stdout), E3.stdout);
const launch = fs.readFileSync(path.join(serverDir, 'src', 'trylaunch.js'), 'utf8');
check('E: trylaunch.js runs trygateway.js in a child process with the allow-listed environment (never imports it)', /'\.\/trygateway\.js'/.test(launch) && !/import[^\n]*trygateway/.test(launch) && /spawnSync\([^\n]*env: tryEnv\(\)/.test(launch));

/* ---------- the user's files and the OS account's home ---------- */
check('the user\'s ~/.leeway-mcp, ledger, approvals and upstreams.json are unchanged, and nothing was added to their home', userFiles() === before);
check('no leeway-mcp folder appeared in the OS account\'s own home', osDirs.every((d, i) => fs.existsSync(d) === osBefore[i]), osDirs.filter((d, i) => fs.existsSync(d) !== osBefore[i]).join(', '));
check('no throwaway folder is left in the OS temp directory', leftovers().length === 0, leftovers().join(', '));

fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
if (failed) { console.log(`\n${failed} try --gateway check(s) failed`); process.exit(1); }
console.log('\nall try --gateway checks passed');
