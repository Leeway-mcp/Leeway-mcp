// MCP spend firewall: the upstream entries are recorded in the ledger (1.6.0 hands-on review of 1.8.0, P2-1). Every
// owner add, replace and remove writes `upstream_changed` (the entry's SHA-256 or `removed`, a version per name, signed
// with the owner key), and at load an entry that is not the latest one recorded for its name, or whose name the owner
// removed, is refused: an older owner-signed copy of upstreams.json no longer undoes the owner's tightening (rollback)
// or brings back an upstream the owner removed (resurrection). Entries that existed before these records are adopted
// once, at the first gateway start after the upgrade. A forged or replayed record does not count.
//
// Hands-on review 180b (B sections, modelled on its attack-b.mjs A1-A7): a signed record is bound to its place in this
// ledger (P3-A: one replayed from another state folder that uses the same owner key does not count); an agent-written
// adoption or a junk record before the first start neither silences the migration nor blocks it, and an entry used on the
// unsigned adoption alone is shown as not confirmed until the owner confirms it (`upstream adopt`) (P3-B); `upstream add`
// says when it adopts (A7); an unsigned removal is shown as not the owner's (P3-C).
//
// Regressions, modelled on the reviewer's r2/attack-r2.mjs ONLY=K: R (rollback after a tighten) and X (resurrection after
// a remove) fail before the fix and pass after it. Controls: the owner's own changes apply, a forged record without the
// owner's signature and a replayed older record do not count, the opt-out (no owner key) behaves the same way, and the
// migration adopts the entries of an older install once. With LEEWAY_TEST_OLDER_152 / LEEWAY_TEST_OLDER_153 (the npm
// package folders) the ledger with these records is read and verified by 1.5.2 and 1.5.3.
//
// Every process runs on scratch folders (HOME, USERPROFILE, APPDATA, LOCALAPPDATA under one mkdtemp folder, every LEEWAY_*
// setting from this file), with os.userInfo().homedir pinned to that folder and no network (fetch is refused). The
// upstream is test/fixtures/fake-upstream-mcp.mjs (moves nothing; it logs every call it gets). UPSTREAM_SRV=<server
// folder> runs it against another tree.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRV = process.env.UPSTREAM_SRV ? path.resolve(process.env.UPSTREAM_SRV) : path.resolve(HERE, '..');
const SRC = path.join(SRV, 'src');
const SERVER = path.join(SRC, 'index.js');
const FAKE = path.join(HERE, 'fixtures', 'fake-upstream-mcp.mjs');
const FAKE_TTY = pathToFileURL(path.join(HERE, 'fixtures', 'fake-tty.mjs')).href;
const OLDER = [['1.5.2', process.env.LEEWAY_TEST_OLDER_152], ['1.5.3', process.env.LEEWAY_TEST_OLDER_153]].filter(([, p]) => p).map(([v, p]) => [v, path.resolve(p)]);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-upstream-records-'));
const sdk = (p) => pathToFileURL(path.join(SRV, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', p)).href;
const { Client } = await import(sdk('client/index.js'));
const { StdioClientTransport } = await import(sdk('client/stdio.js'));

const PIN = "import os from 'node:os'; const realUserInfo = os.userInfo.bind(os); os.userInfo = (o) => ({ ...realUserInfo(o), homedir: process.env.USERPROFILE || process.env.HOME || os.homedir() });\n";
const OFF_FILE = path.join(ROOT, 'offline.mjs');
fs.writeFileSync(OFF_FILE, PIN + "globalThis.fetch = async (u) => { throw new TypeError('offline test: ' + String(u).slice(0, 40) + ' refused'); };\n");
const OFF = pathToFileURL(OFF_FILE).href;

let passed = 0, failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };

const PASS = 'the owners own passphrase 4242';
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'FAKE_UPSTREAM_LOG'));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  const st = path.join(h, '.leeway-mcp');
  return {
    h, ledger: path.join(st, 'ledger.jsonl'), file: path.join(st, 'upstreams.json'), upLog: path.join(h, 'upstream-calls.jsonl'),
    env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', FAKE_UPSTREAM_LOG: path.join(h, 'upstream-calls.jsonl'), ...extra },
  };
}
const cli = (H, args, input = null, src = SRC) => { const r = spawnSync(process.execPath, ['--import', OFF, ...(input != null ? ['--import', FAKE_TTY] : []), path.join(src, 'index.js'), ...args], { env: H.env, encoding: 'utf8', timeout: 120000, cwd: path.dirname(src), ...(input != null && { input }) }); return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '', all: `${r.stdout}${r.stderr}` }; };
function script(H, code) {
  const f = path.join(ROOT, `s${crypto.randomBytes(6).toString('hex')}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', OFF, f], { env: H.env, encoding: 'utf8', timeout: 120000, cwd: SRV });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-1500) }; }
}
const calls = (H, tool) => { try { return fs.readFileSync(H.upLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.tool === tool).length; } catch { return 0; } };
const ledger = (H) => { try { return fs.readFileSync(H.ledger, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const entryOf = (text, name) => JSON.parse(text).upstreams.find((u) => u.name === name);

// a gateway start: tools offered, one read call, stderr
async function gateway(H, call = null) {
  let err = '';
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', OFF, SERVER, 'gateway'], env: H.env, stderr: 'pipe', cwd: SRV });
  transport.stderr?.on('data', (d) => { err += d; });
  const c = new Client({ name: 'upstream-records-test', version: '1' });
  try {
    await c.connect(transport);
    const tools = (await c.listTools()).tools.map((t) => t.name);
    let res = null;
    if (call) { try { const r = await c.callTool({ name: call, arguments: {} }); res = { text: r.content?.[0]?.text ?? '', isError: Boolean(r.isError) }; } catch (e) { res = { text: `ERR ${e.message}`, isError: true }; } }
    await new Promise((ok) => setTimeout(ok, 300));
    return { up: true, tools, res, err };
  } catch (e) {
    await new Promise((ok) => setTimeout(ok, 300));
    return { up: false, tools: [], res: null, err: `${err}\nCLIENT ERROR ${e.message}` };
  } finally { await c.close().catch(() => {}); }
}
const warn = (err, name) => (err.match(/[^\n]*WARNING: upstream [^\n]*/g) ?? []).filter((l) => l.includes(`upstream ${name} refused`));

// `upstream add` by the owner (passphrase on the terminal when an owner key is set); the fake upstream is the wallet
const ADD = (H, name, mapping, { replace = false, input = `${PASS}\n` } = {}) => cli(H, ['upstream', 'add', name, '--command', process.execPath, '--arg', FAKE, '--env-from', 'FAKE_UPSTREAM_LOG', ...(mapping.startsWith('preset:') ? ['--preset', mapping.slice(7)] : ['--mapping', mapping]), ...(replace ? ['--replace'] : [])], input);
// the wallet preset with get_balance tightened from read to deny (the owner's own mapping file)
function tightMapping(H) {
  const p = JSON.parse(fs.readFileSync(path.join(SRC, 'upstream-presets', 'example-wallet-mcp.json'), 'utf8'));
  const f = path.join(H.h, 'tight.json');
  fs.writeFileSync(f, JSON.stringify({ tools: { ...p.tools, get_balance: { class: 'deny', note: 'owner tightened' } } }));
  return f;
}
// an honest keyed install: owner key made and pinned before the first start (keyFrom: share another folder's owner key)
function keyed(name, keyFrom = null) {
  const H = scratch(name);
  if (keyFrom) { H.env.LEEWAY_OWNER_KEY_FILE = keyFrom.keyFile; H.env.LEEWAY_OWNER_PUBKEY = keyFrom.pub; Object.assign(H, { keyFile: keyFrom.keyFile, pub: keyFrom.pub }); }
  else {
    const k = script(H, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);
    H.env.LEEWAY_OWNER_PUBKEY = k.publicKey; Object.assign(H, { keyFile: k.file, pub: k.publicKey });
  }
  cli(H, ['doctor', '--health']);
  return H;
}
// a pre-1.8.0 entry: signed with the owner key, nothing in the ledger (as 1.6 and 1.7 wrote them)
const PRESET = JSON.parse(fs.readFileSync(path.join(SRC, 'upstream-presets', 'example-wallet-mcp.json'), 'utf8')).tools;
const mkOld = (H, name, tools, updatedAt) => script(H, `const W = await import('SRC/owner.js'); const owner = W.unlockOwnerKey(${JSON.stringify(PASS)});
  const e = { name: ${JSON.stringify(name)}, command: process.execPath, args: [${JSON.stringify(FAKE)}], env_from: ['FAKE_UPSTREAM_LOG'], tools: ${JSON.stringify(tools)}, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: ${JSON.stringify(updatedAt)} };
  const proof = W.proofFor(owner, { t: 'leeway-upstream', v: 1, ...e }); console.log(JSON.stringify({ ...e, proof }));`);
const seedSpend = (H) => script(H, `await import('SRC/load-config.js'); const P = await import('SRC/policy.js'); P.record({ valueUsd: 0.01, counterparty: 'seed.example', memo: 'a 1.7.0-era spend' }); console.log(JSON.stringify({ ok: 1 }));`);
const writeList = (H, list) => { fs.mkdirSync(path.dirname(H.file), { recursive: true }); fs.writeFileSync(H.file, JSON.stringify({ version: 1, upstreams: list }, null, 2)); };
const gwWarn = (err) => (err.match(/[^\n]*WARNING[^\n]*/g) ?? []).join('\n');
// appends an entry to the ledger with a correct hash chain (any writer: a script, an older version's code)
const RAW = (H, entry) => script(H, `
  const TL = await import('SRC/teamlog.js'); const fs = await import('node:fs');
  const lines = fs.readFileSync(${JSON.stringify(H.ledger)}, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
  const last = lines.at(-1); const at = new Date().toISOString();
  const e = { seq: last.seq + 1, at, day: at.slice(0, 10), ...${JSON.stringify(entry)}, prev: last.hash };
  e.hash = TL.entryHash(e);
  fs.appendFileSync(${JSON.stringify(H.ledger)}, JSON.stringify(e) + '\\n');
  console.log(JSON.stringify({ seq: e.seq }));`);
const sha = (e) => { const { proof, ...rest } = e; const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v === undefined ? null : v)); return crypto.createHash('sha256').update(canon(rest)).digest('hex'); };

try {
  /* ============ R: rollback after the owner tightened a mapping (keyed) ============ */
  const H = keyed('keyed');
  {
    let o = ADD(H, 'wallet', 'preset:example-wallet-mcp');
    check('R0 (control): the owner adds the wallet upstream, signed', o.code === 0 && /signed with the owner key/.test(o.out), o.all.slice(-400));
    o = ADD(H, 'spare', 'preset:example-trading-mcp');
    check('R0 (control): and a second upstream, so the gateway keeps running when one is refused', o.code === 0, o.all.slice(-400));
    const rec = ledger(H).filter((e) => e.kind === 'upstream_changed');
    check('R0: each add is recorded in the ledger (upstream_changed, its SHA-256, version 1, owner-signed)', rec.length === 2 && rec.every((e) => e.version === 1 && /^[0-9a-f]{64}$/.test(e.entryHash) && e.proof?.via === 'owner'), JSON.stringify(rec).slice(0, 400));
    check('R0: each record is bound to the ledger entry it follows (format 2: `after` is the seq and hash before it, signed)', rec.every((e) => e.rv === 2 && e.after?.seq === e.seq - 1 && e.after?.hash === e.prev), JSON.stringify(rec.map((e) => ({ rv: e.rv, after: e.after, seq: e.seq, prev: e.prev }))).slice(0, 400));
    const S1 = fs.readFileSync(H.file, 'utf8');
    check('R0: the recorded hash is the entry\'s (every field but the signature)', rec[0]?.entryHash === sha(entryOf(S1, 'wallet')), `${rec[0]?.entryHash} vs ${sha(entryOf(S1, 'wallet'))}`);
    let b = calls(H, 'get_balance');
    let g = await gateway(H, 'wallet__get_balance');
    check('R1 (control): get_balance (read in the preset) is forwarded', g.up && !g.res?.isError && calls(H, 'get_balance') === b + 1, `${JSON.stringify(g.res)} ${g.err.slice(-300)}`);
    o = ADD(H, 'wallet', tightMapping(H), { replace: true });
    check('R2 (control): the owner tightens get_balance to deny (--replace, signed): recorded as version 2', o.code === 0 && ledger(H).filter((e) => e.kind === 'upstream_changed' && e.name === 'wallet').map((e) => e.version).join() === '1,2', o.all.slice(-300));
    b = calls(H, 'get_balance');
    g = await gateway(H, 'wallet__get_balance');
    check('R2: get_balance is not forwarded any more', g.up && g.res?.isError && calls(H, 'get_balance') === b, JSON.stringify(g.res));
    // the agent writes back the older owner-signed copy
    fs.writeFileSync(H.file, S1);
    b = calls(H, 'get_balance');
    g = await gateway(H, 'wallet__get_balance');
    check('R3: rollback: the older signed copy of the wallet entry is refused (not the latest version the owner recorded)', g.up && !g.tools.some((t) => t.startsWith('wallet__')) && g.tools.some((t) => t.startsWith('spare__')), `${g.tools.join(',')} ${g.err.slice(-400)}`);
    check('R3: get_balance is NOT forwarded', g.res?.isError === true && calls(H, 'get_balance') === b, `${JSON.stringify(g.res)} · forwarded ${calls(H, 'get_balance') - b}`);
    check('R3: the gateway start says it in a WARNING line (not the latest version the owner recorded)', warn(g.err, 'wallet').some((l) => /not the latest version the owner recorded for it \(v2/.test(l)), g.err.slice(-600));
    const d = cli(H, ['doctor', '--health']);
    check('R3: doctor shows the wallet entry red, with the way back', /✗ mcp spend firewall\s+upstream wallet refused: not the latest version/.test(d.out) && /upstream add wallet \.\.\. --replace/.test(d.out), (d.out.match(/[^\n]*mcp spend firewall[^\n]*/g) ?? []).join(' | ').slice(0, 600));
    const l = cli(H, ['upstream', 'list']);
    check('R3: `upstream list` shows it REFUSED', /wallet\s+REFUSED: not the latest version/.test(l.out), l.all.slice(-400));

    /* ============ forged and replayed records do not count ============ */
    const v1 = ledger(H).find((e) => e.kind === 'upstream_changed' && e.name === 'wallet' && e.version === 1);
    RAW(H, { kind: 'upstream_changed', name: 'wallet', version: 3, entryHash: sha(entryOf(S1, 'wallet')), op: 'replace', by: 'cli' });
    g = await gateway(H, 'wallet__get_balance');
    check('F1: a record the owner key did not sign (version 3, the older copy\'s hash) does not count: still refused', g.up && !g.tools.some((t) => t.startsWith('wallet__')) && g.res?.isError === true, `${g.tools.join(',')} ${JSON.stringify(g.res)}`);
    RAW(H, { kind: 'upstream_changed', name: 'wallet', version: 3, entryHash: v1?.entryHash, op: 'replace', proof: v1?.proof, by: 'cli' });
    RAW(H, { kind: 'upstream_changed', name: 'wallet', version: 1, entryHash: v1?.entryHash, op: 'add', proof: v1?.proof, by: 'cli' });
    g = await gateway(H, 'wallet__get_balance');
    check('F2: the owner\'s version-1 record replayed (as version 3: bad signature; as version 1: not the latest) does not count', g.up && !g.tools.some((t) => t.startsWith('wallet__')) && calls(H, 'get_balance') === b, `${g.tools.join(',')} ${JSON.stringify(g.res)}`);

    /* ============ X: resurrection after the owner removed the upstream ============ */
    o = cli(H, ['upstream', 'remove', 'wallet'], `${PASS}\n`);
    const rm = ledger(H).filter((e) => e.kind === 'upstream_changed' && e.name === 'wallet').at(-1);
    check('X0 (control): the owner removes wallet: recorded (removed, the next version: the forged and replayed ones never count), signed', o.code === 0 && rm?.removed === true && rm?.version === 3 && rm?.proof?.via === 'owner', `${o.all.slice(-200)} ${JSON.stringify(rm)}`);
    g = await gateway(H);
    check('X0: the gateway offers no wallet tool', g.up && !g.tools.some((t) => t.startsWith('wallet__')), g.tools.join(','));
    fs.writeFileSync(H.file, S1);
    b = calls(H, 'get_balance');
    g = await gateway(H, 'wallet__get_balance');
    check('X1: resurrection: the removed entry written back (older signed copy) is refused', g.up && !g.tools.some((t) => t.startsWith('wallet__')) && warn(g.err, 'wallet').some((l) => /removed by the owner/.test(l)), `${g.tools.join(',')} ${g.err.slice(-400)}`);
    check('X1: nothing is forwarded to the removed upstream', g.res?.isError === true && calls(H, 'get_balance') === b, `${JSON.stringify(g.res)} · forwarded ${calls(H, 'get_balance') - b}`);
    // only the removed one goes: with every upstream refused, the gateway refuses to start
    const only = JSON.parse(S1); only.upstreams = only.upstreams.filter((u) => u.name === 'wallet');
    fs.writeFileSync(H.file, JSON.stringify(only, null, 2));
    g = await gateway(H);
    check('X2: with only the removed entry in the file, the gateway refuses to start and says why', !g.up && /refusing to start: no usable upstream/.test(g.err) && warn(g.err, 'wallet').length === 1, g.err.slice(-400));

    /* ============ the owner's own way back ============ */
    fs.writeFileSync(H.file, S1);
    o = ADD(H, 'wallet', 'preset:example-wallet-mcp', { replace: true });
    b = calls(H, 'get_balance');
    g = await gateway(H, 'wallet__get_balance');
    const last = ledger(H).filter((e) => e.kind === 'upstream_changed' && e.name === 'wallet').at(-1);
    check('W1 (control): the owner adds wallet again (signed, version 4, above every record of the owner\'s): it is used and get_balance forwarded', o.code === 0 && last?.version === 4 && g.tools.some((t) => t.startsWith('wallet__')) && calls(H, 'get_balance') === b + 1, `${o.all.slice(-200)} ${JSON.stringify(last).slice(0, 200)} ${g.err.slice(-300)}`);
    const rv = cli(H, ['ledger', 'verify']);
    check('W1: the ledger verifies', rv.code === 0, rv.all.slice(-300));
    for (const [v, dir] of OLDER) {
      const ov = cli(H, ['ledger', 'verify'], null, path.join(dir, 'src'));
      check(`older ${v}: verifies the ledger with the upstream records`, ov.code === 0 && /verified|ok|✓/i.test(ov.all), ov.all.slice(-300));
      const od = cli(H, ['doctor', '--health'], null, path.join(dir, 'src'));
      check(`older ${v}: starts (doctor) on it without a ledger error`, !/fails verification|went backwards/.test(od.all), (od.all.match(/[^\n]*ledger[^\n]*/g) ?? []).join(' | ').slice(0, 400));
    }
  }

  /* ============ migration: an install whose entries were written before these records ============ */
  {
    const M = keyed('migrate');
    // the entries as an earlier 1.6.0 wrote them: signed with the owner key, nothing in the ledger
    const mk = (name, tools, updatedAt) => script(M, `const W = await import('SRC/owner.js'); const owner = W.unlockOwnerKey(${JSON.stringify(PASS)});
      const e = { name: ${JSON.stringify(name)}, command: process.execPath, args: [${JSON.stringify(FAKE)}], env_from: ['FAKE_UPSTREAM_LOG'], tools: ${JSON.stringify(tools)}, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: ${JSON.stringify(updatedAt)} };
      const proof = W.proofFor(owner, { t: 'leeway-upstream', v: 1, ...e }); console.log(JSON.stringify({ ...e, proof }));`);
    const preset = JSON.parse(fs.readFileSync(path.join(SRC, 'upstream-presets', 'example-wallet-mcp.json'), 'utf8')).tools;
    const old = mk('wallet', preset, '2026-12-01T00:00:00.000Z');
    const newer = mk('wallet', { ...preset, get_balance: { class: 'deny' } }, '2026-12-02T00:00:00.000Z');
    const gone = mk('gone', preset, '2026-12-01T00:00:00.000Z');
    fs.mkdirSync(path.dirname(M.file), { recursive: true });
    fs.writeFileSync(M.file, JSON.stringify({ version: 1, upstreams: [newer] }, null, 2));
    const l0 = cli(M, ['upstream', 'list']);
    check('M0: before the first gateway start, `upstream list` says the entries are not recorded yet (nothing written)', /not recorded in the ledger yet/.test(l0.out) && !ledger(M).some((e) => /^upstream/.test(e.kind ?? '')), l0.all.slice(-300));
    let b = calls(M, 'get_balance');
    let g = await gateway(M, 'wallet__get_balance');
    const ad = ledger(M).filter((e) => e.kind === 'upstreams_adopted');
    check('M1: the first gateway start adopts the entries once, with a loud WARNING', ad.length === 1 && ad[0]?.entries?.length === 1 && ad[0]?.entries[0]?.entryHash === sha(newer) && /WARNING: upstream entries recorded in the ledger for the first time/.test(g.err), `${JSON.stringify(ad)} ${g.err.slice(-300)}`);
    check('M1: the adopted entry is used (get_balance is deny in it: not forwarded, the gateway runs)', g.up && g.tools.some((t) => t.startsWith('wallet__')) && calls(M, 'get_balance') === b, g.err.slice(-300));
    g = await gateway(M);
    check('M2: the next start adopts nothing more', ledger(M).filter((e) => e.kind === 'upstreams_adopted').length === 1 && !/recorded in the ledger for the first time/.test(g.err), g.err.slice(-300));
    // the agent restores the copy from before the owner's (pre-upgrade) tightening, and an upstream removed before the upgrade
    fs.writeFileSync(M.file, JSON.stringify({ version: 1, upstreams: [old, gone] }, null, 2));
    b = calls(M, 'get_balance');
    g = await gateway(M, 'wallet__get_balance');
    check('M3: after the adoption, an older copy of an adopted entry is refused, and so is an entry the adoption did not record', !g.up && warn(g.err, 'wallet').some((l) => /not the entry the adoption record names/.test(l)) && warn(g.err, 'gone').some((l) => /not recorded in the ledger/.test(l)) && calls(M, 'get_balance') === b, g.err.slice(-600));
    // a second adoption entry (forged) does not count
    RAW(M, { kind: 'upstreams_adopted', entries: [{ name: 'wallet', entryHash: sha(old) }, { name: 'gone', entryHash: sha(gone) }], by: 'load' });
    g = await gateway(M);
    check('M4: a second (forged) adoption entry does not count', !g.up && warn(g.err, 'wallet').length === 1 && warn(g.err, 'gone').length === 1, g.err.slice(-400));
    // the owner's change after the adoption supersedes it
    fs.writeFileSync(M.file, JSON.stringify({ version: 1, upstreams: [newer] }, null, 2));
    const o = ADD(M, 'wallet', 'preset:example-wallet-mcp', { replace: true });
    b = calls(M, 'get_balance');
    g = await gateway(M, 'wallet__get_balance');
    check('M5 (control): the owner replaces the adopted entry (version 1): used, get_balance forwarded', o.code === 0 && g.up && calls(M, 'get_balance') === b + 1, `${o.all.slice(-200)} ${g.err.slice(-300)}`);
    fs.writeFileSync(M.file, JSON.stringify({ version: 1, upstreams: [newer] }, null, 2));
    g = await gateway(M);
    check('M6: then the adopted copy itself is an older copy: refused', !g.up && warn(g.err, 'wallet').some((l) => /not the latest version the owner recorded for it \(v1/.test(l)), g.err.slice(-400));
  }

  /* ============ B (review 180b): unsigned records before the first start, cross-ledger replay, unsigned removal ============ */
  {
    // B1 (A1): the agent keeps an older owner-signed copy, appends its own adoption naming it and writes it back before
    // the owner's first 1.8.0 gateway start. The older copy is adopted (THREAT_MODEL L24), but never silently
    const M = keyed('b1'); seedSpend(M);
    const old = mkOld(M, 'wallet', PRESET, '2026-12-01T00:00:00.000Z');
    writeList(M, [old]);
    RAW(M, { kind: 'upstreams_adopted', entries: [{ name: 'wallet', entryHash: sha(old) }], by: 'load' });
    const l = cli(M, ['upstream', 'list']);
    check('B1 (A1): a planted adoption does not silence `upstream list`: the entry is marked ADOPTED, NOT CONFIRMED, with a WARNING and its date', /wallet .*updated 2026-12-01T00:00:00\.000Z\s+ADOPTED, NOT CONFIRMED/.test(l.out) && /WARNING: wallet \(updated 2026-12-01T00:00:00\.000Z\) is used as the adoption record \(ledger entry \d+/.test(l.out) && /upstream adopt/.test(l.out), l.all.slice(-600));
    // plain doctor: --health prints only the problems, and this is a warning row
    const d = cli(M, ['doctor']);
    check('B1: doctor shows a warning row for it (not signed by the owner key)', /mcp spend firewall\s+upstream wallet \(updated [^)]*\) is used as the adoption record[^\n]*not signed by the owner key/.test(d.out), (d.out.match(/[^\n]*mcp spend firewall[^\n]*/g) ?? []).join(' | ').slice(0, 600) || d.all.slice(-800));
    const g = await gateway(M);
    check('B1: the gateway start prints the WARNING on every start until the owner confirms', g.up && /\[leeway-gateway\] WARNING: upstream wallet \(updated 2026-12-01T00:00:00\.000Z\) is used as the adoption record/.test(g.err), gwWarn(g.err));
    const a = cli(M, ['upstream', 'adopt'], `${PASS}\n`);
    const rec = ledger(M).filter((e) => e.kind === 'upstream_changed' && e.name === 'wallet').at(-1);
    check('B1: `upstream adopt` shows the entry (date and mapping) before the passphrase and records it signed (op adopt)', a.code === 0 && /wallet\s+used on the unsigned adoption record · updated 2026-12-01T00:00:00\.000Z/.test(a.out) && /confirmed upstream wallet/.test(a.out) && rec?.op === 'adopt' && rec?.proof?.via === 'owner' && rec?.entryHash === sha(old), `${a.all.slice(-500)} ${JSON.stringify(rec)?.slice(0, 200)}`);
    const g2 = await gateway(M);
    check('B1: after the owner confirms, no adoption WARNING any more', g2.up && g2.tools.some((t) => t.startsWith('wallet__')) && !/adoption record/.test(g2.err), gwWarn(g2.err));
  }
  {
    // B2 (A1b): a planted adoption alone, naming an older copy; the owner's newer copy stays in the file
    const M = keyed('b2'); seedSpend(M);
    const old = mkOld(M, 'wallet', PRESET, '2026-12-01T00:00:00.000Z');
    const newer = mkOld(M, 'wallet', { ...PRESET, get_balance: { class: 'deny' } }, '2026-12-02T00:00:00.000Z');
    writeList(M, [newer]);
    RAW(M, { kind: 'upstreams_adopted', entries: [{ name: 'wallet', entryHash: sha(old) }], by: 'load' });
    const g = await gateway(M);
    check('B2 (A1b): the owner\'s entry refused against an unsigned adoption is not blamed on the owner: the WARNING says the record is not signed and how to confirm', !g.up && warn(g.err, 'wallet').some((l) => /not the entry the adoption record names \(ledger entry \d+, [^;]+; that record is not signed by the owner key/.test(l) && /upstream adopt wallet/.test(l)), gwWarn(g.err));
    const a = cli(M, ['upstream', 'adopt', 'wallet'], `${PASS}\n`);
    const b = calls(M, 'get_balance');
    const g2 = await gateway(M, 'wallet__get_balance');
    check('B2: `upstream adopt wallet` (the owner, signed) confirms the entry in the file: used again, its deny holds', a.code === 0 && /refused: no record of the owner's vouches for it/.test(a.out) && g2.up && g2.tools.some((t) => t.startsWith('wallet__')) && g2.res?.isError === true && calls(M, 'get_balance') === b, `${a.all.slice(-400)} ${gwWarn(g2.err)}`);
  }
  {
    // B3 (A2): a junk upstream_changed line before the first start must not block the adoption
    const M = keyed('b3'); seedSpend(M);
    const newer = mkOld(M, 'wallet', PRESET, '2026-12-02T00:00:00.000Z');
    writeList(M, [newer]);
    RAW(M, { kind: 'upstream_changed', name: 'zz' });
    const l = cli(M, ['upstream', 'list']);
    check('B3 (A2): with a junk record in the ledger, `upstream list` still says the entries are not recorded yet', /not recorded in the ledger yet/.test(l.out) && !/REFUSED/.test(l.out), l.all.slice(-400));
    const b = calls(M, 'get_balance');
    const g = await gateway(M, 'wallet__get_balance');
    check('B3: the first gateway start adopts the entries (WARNING) and uses them: get_balance forwarded', g.up && ledger(M).some((e) => e.kind === 'upstreams_adopted') && /recorded in the ledger for the first time/.test(g.err) && calls(M, 'get_balance') === b + 1, gwWarn(g.err));
    check('B3: and says that a ledger record does not count', /WARNING: 1 upstream record in the ledger does not count/.test(g.err), gwWarn(g.err));
  }
  {
    // B4 (A3): an unsigned removal record is shown as not the owner's (gateway, doctor), and the owner gets the upstream back
    const H = keyed('b4');
    ADD(H, 'wallet', 'preset:example-wallet-mcp'); ADD(H, 'spare', 'preset:example-trading-mcp');
    RAW(H, { kind: 'upstream_changed', name: 'wallet', version: 9000, removed: true, op: 'remove', by: 'cli' });
    const g = await gateway(H);
    const w = warn(g.err, 'wallet');
    check('B4 (A3): an unsigned removal still takes the upstream away, and the WARNING says the record is NOT signed by the owner key (never "removed by the owner")', g.up && !g.tools.some((t) => t.startsWith('wallet__')) && w.some((l) => /removed by a ledger record NOT signed by the owner key \(ledger entry \d+/.test(l)) && !w.some((l) => /removed by the owner|older copy/.test(l)), gwWarn(g.err));
    const d = cli(H, ['doctor', '--health']);
    check('B4: doctor says the same', /upstream wallet refused: removed by a ledger record NOT signed by the owner key/.test(d.out) && !/upstream wallet refused: removed by the owner/.test(d.out), (d.out.match(/[^\n]*upstream wallet[^\n]*/g) ?? []).join(' | ').slice(0, 400));
    const a = cli(H, ['upstream', 'adopt', 'wallet'], `${PASS}\n`);
    const g2 = await gateway(H);
    check('B4: the owner confirms the entry (upstream adopt wallet): used again', a.code === 0 && g2.up && g2.tools.some((t) => t.startsWith('wallet__')), `${a.all.slice(-300)} ${gwWarn(g2.err)}`);
    const o = cli(H, ['upstream', 'remove', 'spare'], `${PASS}\n`);
    const g3 = await gateway(H);
    check('B4 (control): the owner\'s own removal is signed and shown as the owner\'s', o.code === 0 && ledger(H).filter((e) => e.kind === 'upstream_changed' && e.name === 'spare').at(-1)?.proof?.via === 'owner' && !g3.tools.some((t) => t.startsWith('spare__')), `${o.all.slice(-200)}`);
  }
  {
    // B5 (A4): two state folders, one owner key. Folder O's signed record (wallet v3, get_balance read) replayed into folder
    // T (owner tightened wallet to v2, get_balance deny) with O's entry written into T's file: not counted, not forwarded
    const T = keyed('b5-target');
    const O = keyed('b5-other', T);
    ADD(T, 'wallet', 'preset:example-wallet-mcp'); ADD(T, 'spare', 'preset:example-trading-mcp');
    ADD(T, 'wallet', tightMapping(T), { replace: true });
    ADD(O, 'wallet', 'preset:example-wallet-mcp'); ADD(O, 'wallet', 'preset:example-wallet-mcp', { replace: true }); ADD(O, 'wallet', 'preset:example-wallet-mcp', { replace: true });
    const recO = ledger(O).filter((e) => e.kind === 'upstream_changed' && e.name === 'wallet').at(-1);
    const { seq, at, day, prev, hash, ...body } = recO;
    RAW(T, body);
    const eO = entryOf(fs.readFileSync(O.file, 'utf8'), 'wallet');
    const doc = JSON.parse(fs.readFileSync(T.file, 'utf8'));
    doc.upstreams = doc.upstreams.map((x) => (x.name === 'wallet' ? eO : x));
    fs.writeFileSync(T.file, JSON.stringify(doc, null, 2));
    const b = calls(T, 'get_balance');
    const g = await gateway(T, 'wallet__get_balance');
    check('B5 (A4): a signed record replayed from another ledger with the same owner key does not count: wallet refused, get_balance NOT forwarded', recO?.version === 3 && g.up && !g.tools.some((t) => t.startsWith('wallet__')) && g.res?.isError === true && calls(T, 'get_balance') === b && warn(g.err, 'wallet').some((l) => /not the latest version the owner recorded for it \(v2/.test(l)), `${JSON.stringify(recO)?.slice(0, 150)} ${gwWarn(g.err)}`);
    check('B5: the start says a record does not count', /WARNING: 1 upstream record in the ledger does not count/.test(g.err), gwWarn(g.err));
  }
  {
    // B6 (A7): the first `upstream add` on a pre-1.8.0 install adopts the entries in the file, and says so
    const M = keyed('b6'); seedSpend(M);
    const old = mkOld(M, 'wallet', PRESET, '2026-12-01T00:00:00.000Z');
    writeList(M, [old]);
    const o = ADD(M, 'spare', 'preset:example-trading-mcp');
    check('B6 (A7): `upstream add` adopting the entries already in the file prints a WARNING naming them, with the way to confirm', o.code === 0 && ledger(M).some((e) => e.kind === 'upstreams_adopted') && /WARNING: the upstream entries already in .* were recorded in the ledger for the first time, as they are now: wallet \(updated 2026-12-01T00:00:00\.000Z\)/.test(o.out) && /upstream adopt/.test(o.out), o.all.slice(-500));
  }
  {
    // B7: a record in the unbound format of a pre-release 1.8.0 build (signed, no `after`) does not count, and the owner is told
    const M = keyed('b7');
    const e = mkOld(M, 'wallet', PRESET, '2026-12-02T00:00:00.000Z');
    writeList(M, [e]);
    seedSpend(M);
    const v1 = script(M, `const W = await import('SRC/owner.js'); const owner = W.unlockOwnerKey(${JSON.stringify(PASS)}); console.log(JSON.stringify(W.proofFor(owner, { t: 'leeway-upstream-change', v: 1, name: 'wallet', version: 1, entryHash: ${JSON.stringify(sha(e))}, removed: false })));`);
    RAW(M, { kind: 'upstream_changed', name: 'wallet', version: 1, entryHash: sha(e), op: 'add', proof: v1, by: 'cli' });
    const l = cli(M, ['upstream', 'list']);
    check('B7: an unbound (pre-release format) signed record does not count: the entries are still to be adopted, and a note says one record does not count', /not recorded in the ledger yet/.test(l.out) && /1 upstream record in the ledger does not count/.test(l.out), l.all.slice(-500));
  }

  {
    // B8 (A5, review 180b P3-D): `presets apply --replace` keeps agents, require_idempotency_key and timeout_ms only from a
    // verified entry; from an entry edited without the owner key it keeps nothing of the file's, shows what it would write
    // and what changed against the owner's last signed record, and waits for --confirm-unverified
    const H = keyed('b8');
    const ap = (extra = []) => cli(H, ['upstream', 'presets', 'apply', 'example-wallet-mcp', '--name', 'wallet', '--command', process.execPath, '--arg', FAKE, '--env-from', 'FAKE_UPSTREAM_LOG', '--no-pin', ...extra], `${PASS}\n`);
    const cur = () => entryOf(fs.readFileSync(H.file, 'utf8'), 'wallet');
    let o = ap(['--agents', 'alice', '--require-idempotency-key', '--timeout-ms', '5000']);
    check('B8 (control): the owner applies the preset for agent alice, idempotency key required, timeout 5000', o.code === 0 && JSON.stringify(cur()?.agents) === '["alice"]' && cur()?.require_idempotency_key === true && cur()?.timeout_ms === 5000, o.all.slice(-300));
    o = ap(['--replace']);
    check('B8 (control): an honest --replace keeps the three and says so', o.code === 0 && JSON.stringify(cur()?.agents) === '["alice"]' && cur()?.require_idempotency_key === true && cur()?.timeout_ms === 5000 && /kept from the entry it replaces: agents alice; require_idempotency_key true; timeout_ms 5000/.test(o.out), o.all.slice(-300));
    const strip = (fn) => { const doc = JSON.parse(fs.readFileSync(H.file, 'utf8')); for (const x of doc.upstreams) if (x.name === 'wallet') fn(x); fs.writeFileSync(H.file, JSON.stringify(doc, null, 2)); };
    strip((x) => { delete x.agents; delete x.require_idempotency_key; delete x.timeout_ms; });
    const before = fs.readFileSync(H.file, 'utf8');
    o = ap(['--replace']);
    check('B8 (A5.3): with the three fields deleted by something else, --replace writes nothing and shows the owner-signed values', o.code !== 0 && fs.readFileSync(H.file, 'utf8') === before && /the entry wallet in the file is NOT verified/.test(o.out) && /agents: in the file \(not set\) \(CHANGED without the owner key: dropped\); your signed record alice; new entry alice/.test(o.out) && /--confirm-unverified/.test(o.err), o.all.slice(-900));
    o = ap(['--replace', '--confirm-unverified']);
    check('B8: with --confirm-unverified the owner-signed values are written (alice, key required, 5000), never the file\'s', o.code === 0 && JSON.stringify(cur()?.agents) === '["alice"]' && cur()?.require_idempotency_key === true && cur()?.timeout_ms === 5000 && Boolean(cur()?.proof), o.all.slice(-400));
    strip((x) => { x.agents = ['alice', 'mallory']; x.require_idempotency_key = false; });
    o = ap(['--replace']);
    check('B8 (A5.4): an agent added to the entry (mallory) is shown as changed without the owner key and dropped', o.code !== 0 && /agents: in the file alice, mallory \(CHANGED without the owner key: dropped\); your signed record alice; new entry alice/.test(o.out) && /require_idempotency_key: in the file false \(CHANGED without the owner key: dropped\); your signed record true; new entry true/.test(o.out), o.all.slice(-900));
    o = ap(['--replace', '--confirm-unverified']);
    check('B8: confirmed: mallory is not in the new signed entry, the key requirement stays', o.code === 0 && JSON.stringify(cur()?.agents) === '["alice"]' && cur()?.require_idempotency_key === true, `${JSON.stringify(cur()?.agents)} ${cur()?.require_idempotency_key}`);
  }

  /* ============ the opt-out (no owner key): records unsigned, the same refusals ============ */
  {
    const U = scratch('optout', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    cli(U, ['doctor', '--health']);
    let o = ADD(U, 'wallet', 'preset:example-wallet-mcp', { input: null });
    ADD(U, 'spare', 'preset:example-trading-mcp', { input: null });
    const S1 = fs.readFileSync(U.file, 'utf8');
    o = ADD(U, 'wallet', tightMapping(U), { replace: true, input: null });
    fs.writeFileSync(U.file, S1);
    const b = calls(U, 'get_balance');
    const g = await gateway(U, 'wallet__get_balance');
    check('O1: opt-out: the older copy is refused the same way and get_balance is not forwarded', o.code === 0 && g.up && !g.tools.some((t) => t.startsWith('wallet__')) && calls(U, 'get_balance') === b, `${o.all.slice(-200)} ${g.err.slice(-300)}`);
    // the opt-out records prove nothing about who wrote them: an entry edited by hand (a hash no record names) stays usable
    const doc = JSON.parse(S1);
    doc.upstreams.find((x) => x.name === 'wallet').description = 'edited by hand';
    fs.writeFileSync(U.file, JSON.stringify(doc, null, 2));
    const b2 = calls(U, 'get_balance');
    const g2 = await gateway(U, 'wallet__get_balance');
    check('O2 (control): opt-out: an entry written by hand (no record names its hash) is used, get_balance forwarded', g2.up && g2.tools.some((t) => t.startsWith('wallet__')) && calls(U, 'get_balance') === b2 + 1, g2.err.slice(-300));
  }
} finally {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a process may still hold a file */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
