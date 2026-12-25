// Ledger scale (docs/LEDGER-SCALE.md): the faster entry hash, segment rotation and the parallel verifier.
//   - the entry hash and canonical JSON (ledgerhash.js) give the same bytes as the original one-liners, on generated and
//     edge-case entries;
//   - rotation (LEEWAY_LEDGER_ROTATE_MB, `ledger rotate`): the logical ledger (sealed segments, then ledger.jsonl) is one
//     continuous hash chain from entry 1, every view of it (verify_ledger, the snapshot, the day totals, a restart, a
//     restart without rotation) is the one a never-rotated ledger gives, and `ledger join` writes it back as one file;
//   - another process that had read the ledger continues after a rotation without re-reading it, and its cache is the one
//     a fresh read builds; processes appending at once while each rotates lose no entry;
//   - tamper: a segment edited, deleted, cut, extended or replaced by a rechained copy, a rotation entry changed (with the
//     chain recomputed after it), the ledger rewound to before a rotation (with and without its head marker): each fails
//     closed, in a fresh process and in one that had read the ledger, as a single-file ledger does today;
//   - a crash mid-rotation (a temporary copy, a sealed copy no entry names yet, a head marker one entry behind) leaves a
//     ledger that verifies, and the next rotation succeeds;
//   - a version before rotation (LEEWAY_TEST_OLDER_190: a folder with that version's src/index.js and its dependencies;
//     skipped with a note when unset) refuses spending on a rotated ledger and accepts the joined one; without it, the
//     structural reason (the active file alone does not start at entry 1) is checked;
//   - the parallel verifier (LEEWAY_LEDGER_VERIFY_THREADS) builds the same cache as the main thread alone, on ledgers
//     that verify and on ledgers broken in different ways and places.
//   - the 1.9.0 entries in a sealed segment, after a fresh start: a stop stays in force from the ledger itself (stop
//     status, watch, doctor, export and upstream report all find it), a resume in a later segment lifts it, a ledger
//     reservation still counts against the day; owner_trust_seen keeps a key on probation, the approval requests it
//     bounds and a spend settled from a probation claim count as before; a revoke slot, a resume announcement and the
//     circuit breaker's fold read the sealed entries too; a spend sealed in a segment keeps the ledger "used" for the
//     stop-only fresh-folder rule. A segment cut before a stop, or the stop taken out and the whole logical ledger
//     rechained, refuses every spend.
//   - a line scan of the ledger (ledgerscan.js forEachLedgerLine: the owner-state scans, the Telegram acknowledgement
//     check) that a rotation interrupts still sees every line: the rotation seals the active file it is reading, never
//     a file it has not listed.
//   - a line nested deeper than the stack allows (under the line cap; no entry Leeway writes) is a broken line at its own
//     entry: verify_ledger names it, and decisions deny for that reason (the hash and canonical checks never throw).
//   - a rotation past the last segment number a reader follows (MAX_SEGMENTS) is refused and changes nothing; it used to
//     succeed and leave a ledger that no longer verifies.
//   - the two merge hunks of the 1.9.0 carry that no other check covers: a rotated ledger whose head marker was deleted
//     gets no fresh marker at the next start (MARKER_ERA_KINDS holds ledger_rotated), and renameRetry keeps 1.9.0's
//     50 x 5 ms for the head marker and the claims file while the segment rename, the active-file swap and join wait
//     10 ms between their own number of tries.
// Offline; every scenario runs in its own process with its own HOME, APPDATA, LOCALAPPDATA and TEMP under a temp folder.
// (LEEWAY_UNKEYED_OWNER, the opt-out npm test sets, survives this suite's LEEWAY_* scrubbing, as in incremental-ledger.js.)
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..');
const srcUrl = (f) => pathToFileURL(path.join(SERVER, 'src', f)).href;
const GENESIS = '0'.repeat(64);
// the original one-liners (policy.js before ledgerhash.js), as the reference
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex'); // eslint-disable-line no-unused-vars
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function chain(bodies, prev = GENESIS, seq0 = 0) {
  return bodies.map((b, i) => { const e = { seq: seq0 + i + 1, ...b, prev }; e.hash = hashOf(e); prev = e.hash; return JSON.stringify(e); });
}
// entries from line index `from` on rechained (hashes recomputed), the rest kept
function rechainFrom(lines, from) {
  const out = lines.slice(0, from);
  let prev = from ? JSON.parse(lines[from - 1]).hash : GENESIS;
  for (let i = from; i < lines.length; i++) { const { hash, ...e } = JSON.parse(lines[i]); e.prev = prev; e.hash = hashOf(e); prev = e.hash; out.push(JSON.stringify(e)); } // eslint-disable-line no-unused-vars
  return out;
}
const scrubbed = () => { const e = { ...process.env }; for (const k of Object.keys(e)) if (k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER' && k !== 'LEEWAY_TEST_OLDER_190') delete e[k]; return e; };
const LIMITS = {
  LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off',
  LEEWAY_DAILY_LIMIT_USD: '100000', LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MICRO_DAILY_USD: '100000',
};
// a scratch home with the default state paths (so the head copies outside the state folder are kept, as in a real install)
function homeEnv(home) {
  const tmp = path.join(home, 'tmp');
  for (const d of [home, tmp, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
  return { ...scrubbed(), HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), TEMP: tmp, TMP: tmp, TMPDIR: tmp, XDG_STATE_HOME: path.join(home, '.local', 'state'), ...LIMITS };
}

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };

const scenarioArg = process.argv.indexOf('--scenario');
if (scenarioArg >= 0) await scenario(process.argv[scenarioArg + 1]);
else await main();

/* ================= the parent: the hash equivalence here, every other scenario in a process of its own ================= */

async function main() {
  const H = await import(srcUrl('ledgerhash.js'));
  const r = rng(7);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const strs = ['', 'a', 'ü', '日本', '\u2028', '"q"', 'back\\slash', '\n\t', '\ud83d\ude00', 'x'.repeat(300), '__proto__', 'constructor', '1e21'];
  const val = (d = 0) => {
    const k = Math.floor(r() * (d > 3 ? 6 : 9));
    if (k === 0) return pick(strs);
    if (k === 1) return pick([0, -0, 1, -1, 0.1, 1e21, 1e-7, 2 ** 53, Number.MAX_VALUE, 123.456, NaN, Infinity]);
    if (k === 2) return pick([true, false, null]);
    if (k === 3) return undefined;
    if (k === 4) return Math.floor(r() * 1e6);
    if (k === 5) return pick(strs) + Math.floor(r() * 100);
    if (k === 6) return Array.from({ length: Math.floor(r() * 4) }, () => val(d + 1));
    const o = {};
    for (let i = Math.floor(r() * 5); i > 0; i--) o[pick(['b', 'a', 'Z', 'é', '10', '2', 'hash', 'prev', pick(strs)])] = val(d + 1);
    return o;
  };
  let mismatches = 0, n = 0, canonMismatch = 0;
  for (let i = 0; i < 4000; i++) {
    const e = { seq: i + 1, at: new Date(1.7e12 + i * 1000).toISOString(), kind: pick(['spend', 'policy_denied', 'ledger_rotated', undefined]), hash: pick(['h', undefined, 7]), prev: GENESIS };
    for (let j = Math.floor(r() * 6); j > 0; j--) e[pick(['memo', 'valueUsd', 'z', 'A', 'nested', 'list', '__proto__', 'é'])] = val();
    n++;
    if (H.entryHash(e) !== hashOf(e)) mismatches++;
    if (H.canonicalJson(e) !== canonical(e)) canonMismatch++;
    // a parsed entry (what the ledger holds): the same
    const p = JSON.parse(JSON.stringify(e));
    if (H.entryHash(p) !== hashOf(p)) mismatches++;
  }
  check(`hash: the entry hash and canonical JSON (ledgerhash.js) equal the original one-liners on ${n * 2} generated and edge-case entries`, mismatches === 0 && canonMismatch === 0, `${mismatches} hash, ${canonMismatch} canonical mismatches`);
  const throws = (fn) => { try { fn(); return false; } catch { return true; } };
  const differ = [null, undefined, 5, 'x', [1, 2]].filter((bad) => throws(() => H.entryHash(bad)) !== throws(() => hashOf(bad)) || (!throws(() => hashOf(bad)) && H.entryHash(bad) !== hashOf(bad)));
  check('hash: on a value that is not an entry it throws (or not) exactly as the original, with the same hash', differ.length === 0, JSON.stringify(differ));

  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-ledger-scale-'));
  const names = ['rotate', 'cli', 'continue', 'concurrent', 'tamper-segment-edit', 'tamper-segment-delete', 'tamper-segment-size', 'tamper-segment-rechained', 'tamper-checkpoint', 'rewind', 'crash', 'older', 'parallel', 'stop-rotated', 'tamper-stop', 'probation-rotated', 'fresh-folder-rotated', 'scan-race', 'deep-line', 'segment-limit', 'marker-era-rotated', 'rename-retry', 'rotate-floor', 'threads-row'];
  const only = process.env.LEDGER_SCALE_ONLY ? new Set(process.env.LEDGER_SCALE_ONLY.split(',')) : null;
  const run = (name) => new Promise((res) => {
    const home = path.join(ROOT, name);
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url), '--scenario', name], { env: homeEnv(home), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => c.kill(), 10 * 60_000);
    c.on('exit', (code) => { clearTimeout(timer); res({ name, code, out, err }); });
  });
  // two at a time (each scenario starts processes of its own)
  const queue = names.filter((x) => !only || only.has(x));
  const results = [];
  const worker = async () => { while (queue.length) results.push(await run(queue.shift())); };
  await Promise.all([worker(), worker()]);
  for (const r2 of results.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name))) {
    for (const line of r2.out.split('\n')) {
      const m = /^([✓✕]) (.*)$/.exec(line);
      if (!m) { if (line.trim()) console.log(`  [${r2.name}] ${line}`); continue; }
      console.log(`${m[1]} ${r2.name}: ${m[2]}`);
      if (m[1] === '✓') passed++; else failed++;
    }
    if (r2.code !== 0 && !/^✕/m.test(r2.out)) { failed++; console.log(`✕ ${r2.name}: the scenario process exited ${r2.code}  · ${r2.err.slice(-1500)}`); }
  }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
  console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nledger scale: all ${passed} checks passed`);
  process.exit(failed ? 1 : 0);
}

/* ================= one scenario (in its own process, HOME etc. already set) ================= */

async function scenario(name) {
  const D = path.join(process.env.HOME, '.leeway-mcp'), LOG = path.join(D, 'ledger.jsonl'), SEG = path.join(D, 'ledger.segments'), HEAD = path.join(D, 'ledger.head.json');
  // __rotateBytes: a rotation threshold below the 1 MB floor of LEEWAY_LEDGER_ROTATE_MB (hands-on review 1.10, F7), set
  // through the in-process test hook policy.js _rotateBytesForTest (not a setting), right after import
  const env = (extra = {}) => { const e = { ...process.env, ...extra }; delete e.__rotateBytes; return e; };
  const pre = (extra) => (extra.__rotateBytes ? `P._rotateBytesForTest(${Number(extra.__rotateBytes)}); ` : '');
  // code run in a fresh process (P: this tree's policy.js); its last stdout line is JSON
  const fresh = (code, extra = {}, policyUrl = srcUrl('policy.js')) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(policyUrl)}); ${pre(extra)}const out = await (async () => { ${code} })(); console.log(JSON.stringify(out)); process.exit(0);`], { env: env(extra), encoding: 'utf8', timeout: 5 * 60_000 });
    try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `exit ${r.status}: ${r.stdout}${r.stderr}`.slice(-1500) }; }
  };
  const freshAsync = (code, extra = {}) => new Promise((res) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(srcUrl('policy.js'))}); ${pre(extra)}const out = await (async () => { ${code} })(); console.log(JSON.stringify(out)); process.exit(0);`], { env: env(extra), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code2) => { try { res(JSON.parse(out.trim().split('\n').at(-1))); } catch { res({ error: `exit ${code2}: ${out}${err}`.slice(-1500) }); } });
  });
  const cli = (args, extra = {}, entry = path.join(SERVER, 'src', 'index.js')) => spawnSync(process.execPath, [entry, ...args], { env: env(extra), encoding: 'utf8', timeout: 5 * 60_000 });
  // what a fresh process sees: the full verification, the snapshot count, today's spend and a small spend's decision
  const VIEW = "const v = P.verifyLedgerFull(); const d = P.evaluate({ valueUsd: 0.5, merchant: 'm1.example' }); return { ok: v.ok, chain_ok: v.chain_ok, entries: v.entries, error: v.error ?? null, rewound: !!v.rewind?.rewound, segments: v.segments ?? 0, spent: P.agentBudget().spentTodayUsd, decision: d.decision, reasons: (d.reasons ?? []).join('; ').slice(0, 300), summary: P._cacheSummaryForTest() };";
  const view = (extra = {}) => fresh(VIEW, extra);
  const segFiles = () => (fs.existsSync(SEG) ? fs.readdirSync(SEG).filter((f) => /^ledger\.\d{6}\.jsonl$/.test(f)).sort() : []);
  const logicalBytes = () => Buffer.concat([...segFiles().map((f) => fs.readFileSync(path.join(SEG, f))), fs.readFileSync(LOG)]);
  const linesOf = (buf) => buf.toString('utf8').split('\n').filter((l) => l.trim());
  // the test's own check of a chain from entry 1 (independent of policy.js)
  const chainFromOne = (lines) => { let prev = GENESIS; for (let i = 0; i < lines.length; i++) { const e = JSON.parse(lines[i]); if (e.seq !== i + 1 || e.prev !== prev || e.hash !== hashOf(e) || JSON.stringify(e) !== lines[i]) return i + 1; prev = e.hash; } return 0; };
  let P = null;
  const load = async () => (P ??= await import(srcUrl('policy.js')));
  const spend = (p, n, tag) => { for (let i = 0; i < n; i++) p.record({ valueUsd: 0.01, counterparty: `m${i % 5}.example`, memo: `${tag} ${i} ${'x'.repeat(120)}` }); };
  const denies = (v) => v.decision === 'deny';
  // a ledger rotated `k` times by this process, `per` spends before each rotation and after the last
  const build = async (k = 2, per = 60) => {
    const p = await load();
    for (let i = 0; i < k; i++) { spend(p, per, `b${i}`); p.rotateLedger({ by: 'test' }); }
    spend(p, per, 'tail');
    return p;
  };
  const S = (...xs) => JSON.stringify(xs);
  // a real server start over stdio (the owner state is anchored and 1.9.0 writes owner_trust_seen at a start), then my_budget
  const serve = async (senv) => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(SERVER, 'src', 'index.js')], env: senv, stderr: 'pipe' });
    let err = '';
    transport.stderr?.on('data', (b) => { err += b; });
    const client = new Client({ name: 'ledger-scale', version: '1' });
    try { await client.connect(transport); const r = await client.callTool({ name: 'my_budget', arguments: {} }); await sleep(300); return { err, budget: JSON.parse(r.content[0].text) }; } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
  };
  // an install with no owner key yet and owner-first limits (as test/owner-probation.js): the opt-out would make a later
  // key self-declared
  const OWNER_ENV = () => { const e = { ...process.env, LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_DAILY_USD: '5', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000' }; delete e.LEEWAY_UNKEYED_OWNER; return e; };
  const ownerRecords = () => { try { return linesOf(fs.readFileSync(path.join(D, 'ledger.owner.jsonl'))).map((l) => JSON.parse(l)); } catch { return []; } };

  switch (name) {
    case 'rotate': {
      // automatic rotation: a child process with a small threshold, writing in bursts (the rotation runs after the burst)
      const w = fresh("for (let b = 0; b < 4; b++) { for (let i = 0; i < 80; i++) P.record({ valueUsd: 0.01, counterparty: `m${i % 5}.example`, memo: `burst ${b} ${i} ${'x'.repeat(120)}` }); await new Promise((r) => setTimeout(r, 100)); } return { ok: P.verifyLedgerFull().ok };", { __rotateBytes: Math.round(0.02 * 2 ** 20) });
      const segs = segFiles();
      check('auto rotation: LEEWAY_LEDGER_ROTATE_MB seals the active file into segments after the bursts that cross it', w.ok === true && segs.length >= 2, S(w, segs));
      const lines = linesOf(logicalBytes());
      const rot = lines.map((l) => JSON.parse(l)).filter((e) => e.kind === 'ledger_rotated');
      check('the logical ledger (segments in order, then ledger.jsonl) is one hash chain from entry 1 (checked independently)', chainFromOne(lines) === 0 && lines.length === 320 + rot.length, S(chainFromOne(lines), lines.length, rot.length));
      const first = JSON.parse(fs.readFileSync(LOG, 'utf8').split('\n')[0]);
      check('ledger.jsonl starts with the rotation entry that names the newest segment (its range, size, SHA-256 and last hash)', first.kind === 'ledger_rotated' && first.segment.name === segs.at(-1) && first.segment.lastSeq === first.seq - 1 && first.segment.bytes === fs.statSync(path.join(SEG, segs.at(-1))).size && first.segment.sha256 === createHash('sha256').update(fs.readFileSync(path.join(SEG, segs.at(-1)))).digest('hex'), JSON.stringify(first.segment));
      check('every rotation entry is in the chain and every spend is in exactly one file', rot.length === segs.length && lines.filter((l) => JSON.parse(l).valueUsd === 0.01).length === 320, S(rot.length, segs.length));
      const v = view(), v2 = view({ __rotateBytes: Math.round(0.02 * 2 ** 20) });
      check('a restart (without and with rotation on) verifies it, counts every spend and allows a small spend', v.ok && v.segments === segs.length && Math.abs(v.spent - 3.2) < 1e-9 && !denies(v) && v2.ok && v2.summary === v.summary, S(v, v2.ok));
      // the same entries as one file: what a never-rotated ledger holds gives the same cache
      const flat = path.join(process.env.HOME, 'flat');
      fs.mkdirSync(path.join(flat, '.leeway-mcp'), { recursive: true });
      fs.writeFileSync(path.join(flat, '.leeway-mcp', 'ledger.jsonl'), logicalBytes());
      fs.copyFileSync(HEAD, path.join(flat, '.leeway-mcp', 'ledger.head.json'));
      const vf = view({ HOME: flat, USERPROFILE: flat, APPDATA: path.join(flat, 'r'), LOCALAPPDATA: path.join(flat, 'l') });
      check('the cache built from the segments equals the one built from the same bytes as a single file', vf.ok && vf.summary === v.summary && vf.spent === v.spent, S(vf.ok, vf.error));
      const snap = fresh('const s = P.ledgerSnapshot(); const f = P.verifyLedger(); return { ok: s.ok, n: s.entries.length, last: s.entries.at(-1)?.hash, head: s.head, vok: f.ok, ventries: f.entries, vhead: f.head };');
      check('ledgerSnapshot and verifyLedger (cache-backed) give every entry and the head of the logical ledger', snap.ok && snap.n === lines.length && snap.last === JSON.parse(lines.at(-1)).hash && snap.vok && snap.ventries === lines.length && snap.vhead === snap.head, S(snap));
      // a process that keeps rotating continues the chain after a restart
      const more = fresh("for (let i = 0; i < 200; i++) P.record({ valueUsd: 0.01, counterparty: 'm9.example', memo: `after restart ${i} ${'y'.repeat(120)}` }); await new Promise((r) => setTimeout(r, 300)); const v = P.verifyLedgerFull(); return { ok: v.ok, entries: v.entries, segments: v.segments };", { __rotateBytes: Math.round(0.02 * 2 ** 20) });
      check('after a restart, writing on goes on rotating and the chain still verifies', more.ok && more.segments > segs.length && chainFromOne(linesOf(logicalBytes())) === 0, S(more));
      check('the active file alone does not start at entry 1 (why a version without rotation refuses it: see older)', JSON.parse(fs.readFileSync(LOG, 'utf8').split('\n')[0]).seq > 1);
      break;
    }
    case 'cli': {
      const p = await build(1, 50);
      const r1 = cli(['ledger', 'rotate', '--json']);
      let j = null; try { j = JSON.parse(r1.stdout); } catch { /* below */ }
      check('`ledger rotate --json` seals the active file and says which entries', r1.status === 0 && j?.rotated === true && j.segment?.n === 2 && j.segment.lastSeq === j.entry - 1, r1.stdout + r1.stderr);
      const r2 = cli(['ledger', 'rotate']);
      check('`ledger rotate` with nothing written since: nothing to rotate (no empty segment)', r2.status === 0 && /Nothing to rotate/.test(r2.stdout) && segFiles().length === 2, r2.stdout + r2.stderr);
      spend(p, 10, 'more');
      const rv = cli(['ledger', 'verify']);
      check('`ledger verify` passes and names the sealed segments', rv.status === 0 && /ledger OK: \d+ entries, hash chain intact/.test(rv.stdout) && /2 sealed segments \(each matches its checksum\)/.test(rv.stdout), rv.stdout + rv.stderr);
      const out = path.join(process.env.HOME, 'joined.jsonl');
      const rj = cli(['ledger', 'join', '--out', out]);
      check('`ledger join --out` writes the logical ledger byte for byte as one file', rj.status === 0 && fs.readFileSync(out).equals(logicalBytes()), rj.stdout + rj.stderr);
      const rj2 = cli(['ledger', 'join', '--out', out]);
      const rj3 = cli(['ledger', 'join', '--out', LOG, '--force']);
      check('`ledger join` refuses to overwrite without --force, and never writes over a file of the ledger', rj2.status === 1 && /--force/.test(rj2.stderr) && rj3.status === 1 && /ledger itself/.test(rj3.stderr) && JSON.parse(fs.readFileSync(LOG, 'utf8').split('\n')[0]).kind === 'ledger_rotated', rj2.stderr + rj3.stderr);
      // the downgrade path: the joined file in place of ledger.jsonl, the segments moved away
      const before = view();
      fs.renameSync(SEG, `${SEG}.moved`);
      fs.copyFileSync(out, LOG);
      const after = view();
      check('the joined file in place of ledger.jsonl (segments moved away) verifies with the same cache, head marker included', after.ok && !after.rewound && after.summary === before.summary && after.spent === before.spent && after.segments === 0, S(before.ok, after));
      break;
    }
    case 'continue': {
      const p = await build(1, 40);
      const s0 = p.ledgerChainState(), gen0 = p.ledgerLive().gen;
      const b = fresh("P.rotateLedger({ by: 'other' }); for (let i = 0; i < 7; i++) P.record({ valueUsd: 0.25, counterparty: 'other.example', memo: 'from another process ' + i }); return { ok: P.verifyLedgerFull().ok };");
      const d = p.evaluate({ valueUsd: 0.5, merchant: 'm1.example' });
      const s1 = p.ledgerChainState(), live = p.ledgerLive();
      check('a process that had read the ledger continues after another process rotates and appends (no re-read)', b.ok && s1.chainOk && s1.lines === s0.lines + 8 && live.ok && live.gen === gen0 && d.decision !== 'deny', S(b, s0.lines, s1, live.gen, gen0, d.decision));
      const v = view();
      check('its cache is the one a fresh read of the ledger builds', p._cacheSummaryForTest() === v.summary && Math.abs(p.agentBudget().spentTodayUsd - v.spent) < 1e-9, S(v.ok, v.spent, p.agentBudget().spentTodayUsd));
      // this process rotates itself, the other one continues
      p.rotateLedger({ by: 'this' });
      const c2 = fresh("const s = P.ledgerChainState(); return { ok: s.chainOk, lines: s.lines, summary: P._cacheSummaryForTest() };");
      check('and the other way round: a rotation by this process, read by a fresh one', c2.ok && c2.lines === s1.lines + 1 && c2.summary === p._cacheSummaryForTest(), S(c2));
      check('background re-hash of the rotated ledger passes', (await p.reverifyLedger()).ok === true);
      break;
    }
    case 'concurrent': {
      const p = await build(1, 20);
      void p;
      // four processes append at once, each rotating whenever its writes cross 4 KiB
      const code = (k) => `for (let i = 0; i < 80; i++) { P.record({ valueUsd: 0.01, counterparty: 'w${k}.example', memo: 'writer ${k} ' + i + ' ${'z'.repeat(100)}' }); if (i % 10 === 9) await new Promise((r) => setTimeout(r, 5)); } await new Promise((r) => setTimeout(r, 300)); return { ok: P.ledgerChainState().chainOk };`;
      const rs = await Promise.all([0, 1, 2, 3].map((k) => freshAsync(code(k), { __rotateBytes: Math.round(0.004 * 2 ** 20) })));
      const lines = linesOf(logicalBytes());
      const per = [0, 1, 2, 3].map((k) => lines.filter((l) => JSON.parse(l).counterparty === `w${k}.example`).length);
      check('processes appending at once while each rotates: every process finished on a chain that verifies', rs.every((x) => x.ok === true), S(rs));
      check('no entry lost or duplicated, and the logical ledger is one chain (checked independently)', per.every((n) => n === 80) && chainFromOne(lines) === 0 && segFiles().length > 3, S(per, chainFromOne(lines), segFiles().length));
      const v = view();
      check('a fresh process verifies it (every segment checksum included) and counts every spend', v.ok && Math.abs(v.spent - (2 * 20 + 320) * 0.01) < 1e-9 && !denies(v), S(v));
      break;
    }
    case 'tamper-segment-edit': {
      const p = await build(2, 50);
      const f = path.join(SEG, 'ledger.000001.jsonl');
      const buf = fs.readFileSync(f), i = buf.indexOf('b0 7 '), j = buf.indexOf('b0 7 ') + 3;
      buf[j] = '8'.charCodeAt(0); // "b0 7" -> "b0 8": same length, the entry's hash no longer matches
      fs.writeFileSync(f, buf);
      const v = view();
      check('a segment edited (same length): a fresh process fails verification there and stops spending', i > 0 && !v.ok && !v.chain_ok && /hash does not match/.test(v.error) && denies(v), S(v));
      const lv = p.verifyLedgerFull(), d = p.evaluate({ valueUsd: 0.5, merchant: 'm1.example' });
      check('the process that had read it sees it too (verify_ledger and the next decision)', !lv.ok && d.decision === 'deny', S(lv.error, d.decision));
      break;
    }
    case 'tamper-segment-delete': {
      const p = await build(2, 50);
      fs.rmSync(path.join(SEG, 'ledger.000001.jsonl'));
      const v = view();
      check('the oldest segment deleted: fails at entry 1 (missing segment) and stops spending', !v.ok && /ledger segment ledger\.000001\.jsonl is missing/.test(v.error) && denies(v), S(v));
      const d = p.evaluate({ valueUsd: 0.5, merchant: 'm1.example' });
      check('the process that had read it stops spending too', d.decision === 'deny' && !p.verifyLedgerFull().ok, d.decision);
      // every segment deleted: the active file alone starts past entry 1
      fs.rmSync(SEG, { recursive: true });
      const v2 = view();
      check('every segment deleted: fails closed (the active file does not start at entry 1)', !v2.ok && denies(v2), S(v2));
      break;
    }
    case 'tamper-segment-size': {
      await build(2, 50);
      const f = path.join(SEG, 'ledger.000002.jsonl');
      const orig = fs.readFileSync(f);
      fs.writeFileSync(f, orig.subarray(0, orig.lastIndexOf('\n', orig.length - 2) + 1)); // its last entry cut off
      const v = view();
      check('a segment cut short by one entry: fails (its size is not the one recorded) and stops spending', !v.ok && /has \d+ bytes, but entry \d+ recorded \d+/.test(v.error) && denies(v), S(v));
      const last = JSON.parse(orig.toString().trim().split('\n').at(-1));
      const extra = chain([{ at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), valueUsd: 0.01, counterparty: 'x.example', memo: 'appended' }], last.hash, last.seq);
      fs.writeFileSync(f, Buffer.concat([orig, Buffer.from(`${extra[0]}\n`)]));
      const v2 = view();
      check('a segment extended by a chained entry: fails the same way', !v2.ok && /has \d+ bytes, but entry \d+ recorded/.test(v2.error) && denies(v2), S(v2));
      break;
    }
    case 'tamper-segment-rechained': {
      await build(2, 50);
      // segment 1 replaced by an edited copy with its own chain recomputed, padded to the same size
      const f = path.join(SEG, 'ledger.000001.jsonl');
      const lines = linesOf(fs.readFileSync(f));
      const k = 10;
      const e = JSON.parse(lines[k]); e.valueUsd = 0.02; // same length
      lines[k] = JSON.stringify(e);
      const out = rechainFrom(lines, k);
      fs.writeFileSync(f, `${out.join('\n')}\n`);
      const v = view();
      check('a segment replaced by a rechained copy of the same size: the next file\'s first entry no longer chains to it', fs.statSync(f).size === JSON.parse(fs.readFileSync(path.join(SEG, 'ledger.000002.jsonl'), 'utf8').split('\n')[0]).segment.bytes && !v.ok && /prev does not match/.test(v.error) && denies(v), S(v));
      break;
    }
    case 'tamper-checkpoint': {
      await build(2, 40);
      const head0 = fs.readFileSync(HEAD), log0 = fs.readFileSync(LOG);
      const relink = (fn) => { const ls = linesOf(log0); const e = JSON.parse(ls[0]); fn(e.segment); const { hash, ...rest } = e; void hash; ls[0] = JSON.stringify({ ...rest, hash: hashOf(rest) }); fs.writeFileSync(LOG, `${rechainFrom(ls, 1).join('\n')}\n`); };
      relink((s) => { s.bytes += 1; });
      let v = view();
      check('rotation entry: the recorded size changed (chain recomputed after it): fails at entry 1 and stops spending', !v.ok && /recorded/.test(v.error) && denies(v), S(v));
      relink((s) => { s.sha256 = createHash('sha256').update('forged').digest('hex'); });
      v = view();
      check('rotation entry: the recorded SHA-256 changed (chain recomputed): the segment checksum fails and the head marker sees the rewrite', !v.ok && (/does not match the SHA-256/.test(v.error) || v.rewound) && denies(v), S(v));
      relink((s) => { s.lastSeq -= 1; });
      v = view();
      check('rotation entry: a range that does not end at the entry before it: the chain fails there', !v.ok && /ledger_rotated entry that does not describe/.test(v.error) && denies(v), S(v));
      relink((s) => { s.n = 1; s.name = 'ledger.000001.jsonl'; });
      v = view();
      check('rotation entry: pointed at an older segment (chain recomputed): fails and stops spending', !v.ok && denies(v), S(v));
      // (each variant from the original files)
      // the rotation entry removed: the active file starts with the entry after it
      fs.writeFileSync(LOG, `${linesOf(log0).slice(1).join('\n')}\n`);
      v = view();
      check('rotation entry removed: fails closed', !v.ok && denies(v), S(v));
      fs.writeFileSync(LOG, log0); fs.writeFileSync(HEAD, head0);
      v = view();
      check('control: put back, it verifies again', v.ok && !denies(v), S(v));
      break;
    }
    case 'rewind': {
      const p = await build(1, 40);
      const bak = path.join(process.env.HOME, 'bak');
      fs.mkdirSync(bak);
      fs.copyFileSync(LOG, path.join(bak, 'ledger.jsonl')); fs.copyFileSync(HEAD, path.join(bak, 'ledger.head.json'));
      spend(p, 30, 'later'); p.rotateLedger({ by: 'test' }); spend(p, 30, 'later2');
      check('control: two segments, verifies', segFiles().length === 2 && view().ok);
      // back to before the second rotation: its segment deleted, the older active file and head marker put back
      fs.rmSync(path.join(SEG, 'ledger.000002.jsonl'));
      fs.copyFileSync(path.join(bak, 'ledger.jsonl'), LOG);
      fs.copyFileSync(path.join(bak, 'ledger.head.json'), HEAD);
      const v = view();
      check('rewound to before a rotation, head marker included: the copies outside the state folder see it, spending stops', v.chain_ok && !v.ok && v.rewound && denies(v), S(v));
      const d = p.evaluate({ valueUsd: 0.5, merchant: 'm1.example' });
      check('the process that had read the newer ledger stops spending too', d.decision === 'deny', d.decision);
      // the same without putting the head marker back (it records the newer head)
      const H2 = path.join(process.env.HOME, 'h2');
      const e2 = { HOME: H2, USERPROFILE: H2, APPDATA: path.join(H2, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(H2, 'AppData', 'Local') };
      fs.mkdirSync(path.join(H2, '.leeway-mcp'), { recursive: true });
      const w = fresh("for (let i = 0; i < 40; i++) P.record({ valueUsd: 0.01, counterparty: 'm1.example', memo: 'a ' + i }); P.rotateLedger({ by: 't' }); for (let i = 0; i < 5; i++) P.record({ valueUsd: 0.01, counterparty: 'm1.example', memo: 'b ' + i }); return { ok: P.verifyLedgerFull().ok };", e2);
      const d2 = path.join(H2, '.leeway-mcp');
      // back to before the rotation: the segment's bytes as the only file
      const seg1 = fs.readFileSync(path.join(d2, 'ledger.segments', 'ledger.000001.jsonl'));
      fs.rmSync(path.join(d2, 'ledger.segments'), { recursive: true });
      fs.writeFileSync(path.join(d2, 'ledger.jsonl'), seg1);
      const v2 = fresh(VIEW, e2);
      check('rewound to before a rotation, head marker left as it was: the head marker sees it, spending stops', w.ok && v2.chain_ok && !v2.ok && v2.rewound && denies(v2), S(w, v2));
      break;
    }
    case 'crash': {
      await build(1, 40);
      const before = view();
      // a rotation that stopped (a) while copying, (b) after the sealed copy was in place but before ledger.jsonl was
      // replaced, (c) while writing the new active file
      fs.writeFileSync(path.join(SEG, 'ledger.000002.jsonl.4242.tmp'), fs.readFileSync(LOG).subarray(0, 100));
      fs.copyFileSync(LOG, path.join(SEG, 'ledger.000002.jsonl'));
      fs.writeFileSync(`${LOG}.rotate.4242.tmp`, '{"seq":');
      const v = view();
      check('a crash mid-rotation leaves the ledger as it was: it verifies, the same cache, spending allowed', v.ok && v.summary === before.summary && !denies(v), S(v));
      const r = fresh("const e = P.rotateLedger({ by: 'after crash' }); const v = P.verifyLedgerFull(); return { n: e?.segment?.n, ok: v.ok, segments: v.segments };");
      check('the next rotation succeeds (it seals segment 2 over the stray copy) and everything verifies', r.n === 2 && r.ok && r.segments === 2, S(r));
      // (d) after the new active file was in place but before the head marker moved: the marker is one entry behind
      const m = JSON.parse(fs.readFileSync(HEAD, 'utf8'));
      const lines = linesOf(logicalBytes());
      const prevEntry = JSON.parse(lines.at(-2));
      fs.writeFileSync(HEAD, JSON.stringify({ seq: prevEntry.seq, hash: prevEntry.hash, at: prevEntry.at }));
      const v2 = fresh("const v = P.verifyLedgerFull(); const d = P.evaluate({ valueUsd: 0.5, merchant: 'm1.example' }); return { ok: v.ok, behind: v.head_marker_behind ?? 0, decision: d.decision };");
      check('a crash before the head marker moved: verifies, the marker is said to be behind, spending allowed', m.seq === prevEntry.seq + 1 && v2.ok && v2.behind === 1 && v2.decision !== 'deny', S(v2));
      break;
    }
    case 'older': {
      const older = process.env.LEEWAY_TEST_OLDER_190;
      await build(2, 30);
      if (!older) {
        console.log('older: LEEWAY_TEST_OLDER_190 is not set (a folder with a pre-rotation version\'s src/index.js and node_modules): the real older version is not run; the structural check follows');
        const first = JSON.parse(fs.readFileSync(LOG, 'utf8').split('\n')[0]);
        check('structurally: an older version reads ledger.jsonl only, whose first entry is not entry 1 (every version requires seq 1 first)', first.seq > 1 && first.kind === 'ledger_rotated', S(first.seq));
        break;
      }
      const entry = path.join(older, 'src', 'index.js'), oldPolicy = pathToFileURL(path.join(older, 'src', 'policy.js')).href;
      const rv = cli(['ledger', 'verify', '--json'], {}, entry);
      let j = null; try { j = JSON.parse(rv.stdout); } catch { /* below */ }
      check('the older version\'s `ledger verify` fails on a rotated ledger (expected seq 1)', rv.status === 1 && j && !j.ok && /expected seq 1, found \d+/.test(j.error ?? ''), rv.stdout.slice(0, 400) + rv.stderr.slice(-400));
      const d = fresh("const d = P.evaluate({ valueUsd: 0.5, merchant: 'm1.example' }); return { decision: d.decision, reasons: d.reasons };", {}, oldPolicy);
      check('the older version refuses spending on it (fails closed, never open)', d.decision === 'deny' && /ledger/.test(JSON.stringify(d.reasons)), S(d));
      const out = path.join(process.env.HOME, 'joined.jsonl');
      const rj = cli(['ledger', 'join', '--out', out]);
      fs.renameSync(SEG, `${SEG}.moved`); fs.copyFileSync(out, LOG);
      const rv2 = cli(['ledger', 'verify', '--json'], {}, entry);
      let j2 = null; try { j2 = JSON.parse(rv2.stdout); } catch { /* below */ }
      const d2 = fresh("const d = P.evaluate({ valueUsd: 0.5, merchant: 'm1.example' }); return { decision: d.decision };", {}, oldPolicy);
      check('after `ledger join` (segments moved away) the older version verifies the ledger and allows a small spend', rj.status === 0 && rv2.status === 0 && j2?.ok && d2.decision !== 'deny', S(rj.stderr, j2?.error, d2));
      break;
    }
    case 'parallel': {
      // a ledger past PARALLEL_MIN_BYTES (8 MiB), written directly (realistic entry sizes), then broken in several ways
      fs.mkdirSync(D, { recursive: true });
      const r = rng(3), t0 = Date.now() - 20 * 86_400_000;
      const bodies = Array.from({ length: 30_000 }, (_, i) => { const at = new Date(t0 + i * 50_000).toISOString(); return r() < 0.1 ? { at, day: at.slice(0, 10), kind: 'policy_denied', counterparty: `m${i % 50}.example`, reasons: ['over the per-transaction limit'], usd: 12 } : { at, day: at.slice(0, 10), valueUsd: Math.round(r() * 300) / 100, counterparty: `m${i % 50}.example`, memo: `tx 0x${createHash('sha256').update(String(i)).digest('hex')} on base-sepolia`, tool: 'tx', chain: 'base-sepolia', agentId: `agent-${i % 4}` }; });
      const lines = chain(bodies);
      const text = `${lines.join('\n')}\n`;
      const last = JSON.parse(lines.at(-1));
      const old = new Date(Date.now() - 120_000);
      const put = (t) => { fs.writeFileSync(LOG, t); fs.writeFileSync(HEAD, JSON.stringify({ seq: last.seq, hash: last.hash, at: last.at })); fs.utimesSync(LOG, old, old); };
      const STATE = "const v = P.verifyLedgerFull(); const s = P.ledgerChainState(); const l = P.ledgerLive(); return { ok: v.ok, bad: v.firstBadSeq ?? 0, error: v.error ?? null, lines: s.lines, chainOk: s.chainOk, liveBad: l.firstBadSeq ?? 0, spent: P.agentBudget().spentTodayUsd, report: JSON.stringify(P.report({ days: 30 }).days), summary: P._cacheSummaryForTest() };";
      const cmp = (label, t) => {
        put(t);
        const a = fresh(STATE, { LEEWAY_LEDGER_VERIFY_THREADS: '0' }), b = fresh(STATE, { LEEWAY_LEDGER_VERIFY_THREADS: '3' });
        const same = !a.error?.startsWith?.('exit') && a.summary && a.summary === b.summary && a.ok === b.ok && a.bad === b.bad && a.error === b.error && a.spent === b.spent && a.report === b.report && a.liveBad === b.liveBad;
        return { same, a, b };
      };
      const variants = [
        ['verifies', text, (a) => a.ok],
        ['an entry hash changed (entry 21000)', text.replace(lines[20999], lines[20999].replace(/"valueUsd":[0-9.]+/, '"valueUsd":9.99')), (a) => !a.ok && a.bad === 21000],
        ['a line reformatted, same hash (entry 15000)', text.replace(lines[14999], lines[14999].replace(',"day":', ', "day":')), (a) => !a.ok && a.bad === 15000],
        ['a line that is not JSON (entry 9000)', text.replace(lines[8999], lines[8999].slice(0, -2)), (a) => !a.ok && a.bad === 9000],
        ['a negative amount, rehashed (entry 26000)', rechainFrom(lines.map((l, i) => (i === 25999 ? l.replace(/"valueUsd":[0-9.]+/, '"valueUsd":-1') : l)), 25999).join('\n') + '\n', (a) => !a.ok],
        ['the last line cut (no line break)', text.slice(0, -40), (a) => a.lines >= 29_999],
        ['the first line broken', text.replace(lines[0], lines[0].replace('"seq":1', '"seq":2')), (a) => !a.ok && a.bad === 1],
      ];
      for (const [label, t, expect] of variants) {
        const { same, a, b } = cmp(label, t);
        check(`parallel verifier (3 threads) builds the same cache as the main thread alone: ${label}`, same && expect(a), S({ ...a, summary: a.summary?.slice(0, 12), report: undefined }, { ...b, summary: b.summary?.slice(0, 12), report: undefined }));
      }
      // rotated: the same 30 000 entries in segments (sealed by the code itself)
      put(text);
      const rot = fresh("P.rotateLedger({ by: 't' }); for (let i = 0; i < 3; i++) P.record({ valueUsd: 0.01, counterparty: 'm1.example', memo: 'r' + i }); P.rotateLedger({ by: 't' }); return { ok: P.verifyLedgerFull().ok };");
      const a = fresh(STATE, { LEEWAY_LEDGER_VERIFY_THREADS: '0' }), b = fresh(STATE, { LEEWAY_LEDGER_VERIFY_THREADS: '3' });
      check('parallel verifier on a rotated ledger (segments, then the active file): the same cache', rot.ok && a.ok && a.summary === b.summary && a.report === b.report, S(rot, a.ok, b.ok));
      break;
    }
    case 'stop-rotated': {
      // 1.9.0 entries in a sealed segment: a stop, a ledger reservation and a held request; then a resume in the next one.
      // Every reader must still find them after a fresh start (the active file alone no longer holds them).
      const p = await load();
      spend(p, 30, 'before');
      const stop = p.stopSpending({ by: 'cli', reason: 'stop sealed in a segment' });
      const res = p.openReservation({ usd: 7, counterparty: 'hold.example', ttlMs: 3 * 3600_000 });
      p.recordEvent('approval_requested', { approval: 'ABCDEF0123456789', usd: 2, counterparty: 'held.example', reasons: ['test'] });
      const REVOKE = 'base:0x' + '7'.repeat(40) + ':0x' + '8'.repeat(40);
      const slot = p.takeStopRevoke(REVOKE); // the one revoke of this allowance a stop lets through without the owner
      spend(p, 10, 'stopped');
      p.rotateLedger({ by: 'test' });
      spend(p, 10, 'after');
      const seg1 = linesOf(fs.readFileSync(path.join(SEG, 'ledger.000001.jsonl'))).map((l) => JSON.parse(l));
      const active0 = linesOf(fs.readFileSync(LOG)).map((l) => JSON.parse(l));
      check('control: the stop, the reservation and the held request are in sealed segment 1, not in ledger.jsonl', seg1.some((e) => e.kind === 'spend_stop' && e.seq === stop.seq) && seg1.some((e) => e.kind === 'reservation_opened' && e.reservation === res.reservation) && seg1.some((e) => e.kind === 'approval_requested') && !active0.some((e) => ['spend_stop', 'reservation_opened', 'approval_requested'].includes(e.kind)), S(stop.seq, res.reservation));
      const STOPVIEW = "const s = P.spendStop(); const d = P.evaluate({ valueUsd: 0.5, merchant: 'm1.example' }); const b = P.agentBudget(); return { seq: s?.seq ?? null, fromCopy: Boolean(s?.fromCopy), decision: d.decision, reasons: (d.reasons ?? []).join('; ').slice(0, 300), atRisk: b.atRiskUsd, open: b.reservations?.open ?? 0, ok: P.verifyLedgerFull().ok };";
      let v = fresh(STOPVIEW);
      check('fresh start: the stop in the sealed segment is in force from the ledger itself (not only from its copy outside the state folder), and no spend is allowed', v.ok && v.seq === stop.seq && !v.fromCopy && v.decision === 'deny' && /stop/i.test(v.reasons), S(v));
      check('fresh start: the ledger reservation in the sealed segment still holds its $7 against the day', v.atRisk === 7 && v.open === 1, S(v));
      const again = fresh(`return P.takeStopRevoke(${JSON.stringify(REVOKE)});`);
      check('fresh start: the revoke slot taken during the stop (stop_revoke, in the segment) is not given again', slot.ok === true && again.ok === false && /already revoked once during this stop/.test(again.why ?? ''), S(slot, again));
      const vb = fresh(STOPVIEW, { LEEWAY_BREAKER: 'on' });
      check('fresh start with the circuit breaker on (it folds every entry, the sealed ones too): still stopped from the ledger', vb.ok && vb.seq === stop.seq && !vb.fromCopy && vb.decision === 'deny', S(vb));
      const st = cli(['stop', '--status', '--json']);
      let sj = null; try { sj = JSON.parse(st.stdout); } catch { /* below */ }
      check('`stop --status` finds it (exit 3, stopped, the segment entry\'s seq)', st.status === 3 && sj?.stopped === true && sj.stop?.seq === stop.seq && sj.ledger_ok === true, st.stdout.slice(0, 300) + st.stderr.slice(-300));
      const w = cli(['watch', '--no-follow', '--json', '--since', 'all']);
      const ev = w.stdout.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
      const status = ev.filter((e) => e.type === 'status').at(-1);
      check('`watch` shows the stop entry from the segment and reports spending stopped, with the reservation counted', w.status === 0 && ev.some((e) => e.type === 'decision' && e.seq === stop.seq && e.status === 'stop') && status?.stopped === true && status.stop?.seq === stop.seq && status.budget?.atRiskUsd === 7, w.stdout.slice(-600) + w.stderr.slice(-300));
      const doc = cli(['doctor']);
      check('`doctor` shows the stop switch row as stopped and the ledger as intact', /stop switch\s+spending STOPPED[^\n]*stop sealed in a segment/.test(doc.stdout) && /ledger\s+\S[^\n]*chain intact/.test(doc.stdout), doc.stdout.split('\n').filter((l) => /stop switch|ledger /.test(l)).join(' | ').slice(0, 600));
      const xf = path.join(process.env.HOME, 'export.json');
      const x = cli(['ledger', 'export', '--format', 'json', '--out', xf]);
      let rows = []; try { rows = JSON.parse(fs.readFileSync(xf, 'utf8')).rows; } catch { /* below */ }
      check('`ledger export` has every entry, the stop and the reservation from the segment among them', x.status === 0 && rows.length === seg1.length + active0.length && rows.some((r) => r.seq === stop.seq && r.kind === 'spend_stop') && rows.some((r) => r.kind === 'reservation_opened' && r.usd_value === 7), x.stderr.slice(-400));
      const ur = cli(['upstream', 'report', '--json']);
      let uj = null; try { uj = JSON.parse(ur.stdout); } catch { /* below */ }
      check('`upstream report` reads the whole logical ledger: the held request in the segment is counted', ur.status === 0 && uj?.ledger?.entries === seg1.length + active0.length && uj.days?.[0]?.total?.held === 1 && uj.days[0].total.payments === 50, ur.stdout.slice(0, 300) + ur.stderr.slice(-300));
      // the resume, sealed in segment 2: the stop stays lifted after a fresh start
      const rs = fresh("const r = P.resumeSpending({ by: 'cli' }); return { resumed: r.resumed, seq: r.seq ?? null, why: r.why ?? null };");
      const p2 = fresh("for (let i = 0; i < 5; i++) P.record({ valueUsd: 0.01, counterparty: 'm2.example', memo: 'after resume ' + i }); const e = P.rotateLedger({ by: 'test' }); for (let i = 0; i < 5; i++) P.record({ valueUsd: 0.01, counterparty: 'm2.example', memo: 'tail ' + i }); return { n: e?.segment?.n ?? null };");
      const seg2 = linesOf(fs.readFileSync(path.join(SEG, 'ledger.000002.jsonl'))).map((l) => JSON.parse(l));
      check('control: the resume is in sealed segment 2', rs.resumed === true && p2.n === 2 && seg2.some((e) => e.kind === 'spend_resume' && e.seq === rs.seq), S(rs, p2));
      v = fresh(STOPVIEW);
      check('fresh start: the resume in segment 2 lifts the stop in segment 1; a small spend is allowed', v.ok && v.seq === null && v.decision !== 'deny', S(v));
      // the resume was written while no server ran: the next start announces it once (resume_announced), also when both
      // the resume and the announcement are sealed
      const an1 = fresh("const a = P.claimResumeAnnouncements(); P.rotateLedger({ by: 'test' }); P.record({ valueUsd: 0, counterparty: 'zero.example', memo: 'after the announcement' }); return { n: a.length, seq: a[0]?.seq ?? null };");
      const an2 = fresh('return { n: P.claimResumeAnnouncements().length };');
      check('the resume in a segment is announced once; the announcement, sealed in the next segment, is honoured after a fresh start', an1.n === 1 && an1.seq === rs.seq && an2.n === 0 && segFiles().length === 3, S(an1, an2, segFiles()));
      // the reservation still counts against the day: 60 settled spends of $0.01 ($0.60) + $7 held, daily limit $9
      const DAY = "const b = P.agentBudget(); return { settled: b.settledTodayUsd, atRisk: b.atRiskUsd, fits: P.evaluate({ valueUsd: 1.3, merchant: 'm1.example' }).decision, over: P.evaluate({ valueUsd: 1.5, merchant: 'm1.example' }), };";
      const dv = fresh(DAY, { LEEWAY_DAILY_LIMIT_USD: '9' });
      check('fresh start: the reservation sealed in segment 1 still counts against the day ($0.60 + $7 held: $1.30 fits $9, $1.50 is above the $1.40 left)', Math.abs(dv.settled - 0.6) < 1e-9 && dv.atRisk === 7 && dv.fits === 'allow' && dv.over?.decision !== 'allow' && /remaining daily budget \(\$1\.40 of \$9\)/.test(JSON.stringify(dv.over?.reasons ?? '')), S({ ...dv, over: { decision: dv.over?.decision, reasons: dv.over?.reasons } }));
      break;
    }
    case 'tamper-stop': {
      // a stop sealed in a segment, then the segment cut (the stop and what follows it gone) or the stop taken out with the
      // whole logical ledger rechained (every rotation record recomputed to match): spending must stay refused
      const p = await load();
      spend(p, 20, 'before');
      const stop = p.stopSpending({ by: 'cli', reason: 'stop in the cut segment' });
      spend(p, 20, 'stopped');
      p.rotateLedger({ by: 'test' });
      spend(p, 10, 'after');
      const SEG1 = path.join(SEG, 'ledger.000001.jsonl');
      const seg0 = fs.readFileSync(SEG1), log0 = fs.readFileSync(LOG), head0 = fs.readFileSync(HEAD);
      const segLines = linesOf(seg0), k = segLines.findIndex((l) => JSON.parse(l).seq === stop.seq);
      check('control: the stop entry is in sealed segment 1', k > 0 && JSON.parse(segLines[k]).kind === 'spend_stop', S(k));
      // (a) the segment cut just before the stop
      fs.writeFileSync(SEG1, `${segLines.slice(0, k).join('\n')}\n`);
      let v = view();
      check('the segment cut before the stop: verification fails and no spend is allowed', !v.ok && denies(v), S(v));
      // (b) the stop taken out, the logical ledger rechained from there, every rotation record matched to its segment
      const all = [...segLines, ...linesOf(log0)].map((l) => JSON.parse(l)).filter((e) => e.seq !== stop.seq);
      let prev = GENESIS, segBuf = [];
      const outSeg = [], outLog = [];
      for (let i = 0; i < all.length; i++) {
        const { hash, ...e } = all[i]; void hash;
        e.seq = i + 1; e.prev = prev;
        if (e.kind === 'ledger_rotated') {
          const bytes = Buffer.from(`${segBuf.join('\n')}\n`);
          e.segment = { ...e.segment, firstSeq: 1, lastSeq: i, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), lastHash: prev };
          outSeg.push(...segBuf); segBuf = null;
        }
        e.hash = hashOf(e); prev = e.hash;
        const line = JSON.stringify(e);
        if (segBuf) segBuf.push(line); else outLog.push(line);
      }
      fs.writeFileSync(SEG1, `${outSeg.join('\n')}\n`);
      fs.writeFileSync(LOG, `${outLog.join('\n')}\n`);
      const last = JSON.parse(outLog.at(-1));
      fs.writeFileSync(HEAD, JSON.stringify({ seq: last.seq, hash: last.hash, at: last.at }));
      check('control: the rechained ledger is one valid chain from entry 1 (checked independently) without the stop', chainFromOne([...outSeg, ...outLog]) === 0 && ![...outSeg, ...outLog].some((l) => JSON.parse(l).kind === 'spend_stop'));
      v = view();
      const s2 = fresh("const s = P.spendStop(); return { seq: s?.seq ?? null, fromCopy: Boolean(s?.fromCopy) };");
      check('the stop taken out and everything rechained (head marker too): the copies outside the state folder still refuse every spend', denies(v) && (v.rewound || !v.ok || s2.fromCopy), S(v, s2));
      // the process that had read the ledger before the rewrite refuses too
      const d = p.evaluate({ valueUsd: 0.5, merchant: 'm1.example' });
      check('the process that had read the ledger refuses too', d.decision === 'deny', d.decision);
      fs.writeFileSync(SEG1, seg0); fs.writeFileSync(LOG, log0); fs.writeFileSync(HEAD, head0);
      v = view();
      const s3 = fresh("const s = P.spendStop(); return { seq: s?.seq ?? null, fromCopy: Boolean(s?.fromCopy) };");
      check('control: put back, it verifies and the stop is in force from the ledger', v.ok && denies(v) && s3.seq === stop.seq && !s3.fromCopy, S(v, s3));
      break;
    }
    case 'probation-rotated': {
      // 1.9.0 probation facts in a sealed segment: owner_trust_seen (where 1.9.0 first saw the owner state; without it a key
      // reads as one from before 1.9.0, with no probation), the approval_requested records whose values probation bounds,
      // and a spend settled from a probation claim. A fresh start must keep the key on probation and the bounds as before.
      const PASS = 'correct horse battery staple';
      const E = OWNER_ENV();
      const script = (env, code) => {
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const U = (f) => ${JSON.stringify(pathToFileURL(path.join(SERVER, 'src')).href)} + '/' + f; ${code}`], { env, encoding: 'utf8', timeout: 5 * 60_000 });
        try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `exit ${r.status}: ${r.stdout}${r.stderr}`.slice(-1500) }; }
      };
      const APPLY = `const O = await import(U('ownerstate.js')); const T = await import(U('ownertrust.js')); const PR = await import(U('probation.js')); const W = await import(U('owner.js')); const P = await import(U('policy.js')); const A = await import(U('approvals.js'));
        T.applyOwnerStateWithTrust(O.evaluateOwnerState());
        const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
        const cp = '0x' + '6'.repeat(40);
        const request = (v, n) => { const params = { to: cp, value: String(v), n }; const a = A.createApproval({ kind: 'send_transaction', params, summary: 'pay $' + v, valueUsd: v, reasons: ['test'], counterparty: cp }); P.recordEvent('approval_requested', { approval: a.id, usd: Number(v), counterparty: cp, expiresAt: a.expires_at, reasons: ['test'] }); return [a.id, params]; };
        const out = { probation: PR.onProbation(), label: PR.ownerTrustNow()?.label ?? null };`;
      await serve(E); // the first start: no owner key, no Telegram; 1.9.0 writes owner_trust_seen
      const k = script(E, "const W = await import(U('owner.js')); console.log(JSON.stringify(W.initOwnerKey('correct horse battery staple')));");
      const PIN = { ...E, LEEWAY_OWNER_PUBKEY: k.publicKey };
      const s1 = await serve(PIN);
      check('control: the key added after the first start is adopted on probation', s1.budget?.owner?.probation === true, JSON.stringify(s1.budget?.owner ?? s1.err).slice(0, 300));
      // on probation: a $400 request and a $3 one recorded (not yet decided), and a $3 approval used and settled (its claim)
      const r1 = script(PIN, `${APPLY}
        const [big, pBig] = request(400, 1); const [small, pSmall] = request(3, 2);
        const [used, pUsed] = request(3, 3); A.decide(used, 'approve', 'cli', { signer: key });
        const use = { usd: 3 }; out.why = A.consume(used, pUsed, null, use); out.claim = use.claim ?? null;
        P.record({ valueUsd: 3, counterparty: cp, memo: 'paid on probation', approval: used, ...(use.claim && { claim: use.claim }) });
        for (let i = 0; i < 20; i++) P.record({ valueUsd: 0, counterparty: 'zero.example', memo: 'filler ' + i });
        P.rotateLedger({ by: 'test' });
        for (let i = 0; i < 5; i++) P.record({ valueUsd: 0, counterparty: 'zero.example', memo: 'tail ' + i });
        console.log(JSON.stringify({ ...out, big, pBig, small, pSmall, used, pUsed }));`);
      const seg1 = linesOf(fs.readFileSync(path.join(SEG, 'ledger.000001.jsonl'))).map((l) => JSON.parse(l));
      const active = linesOf(fs.readFileSync(LOG)).map((l) => JSON.parse(l));
      check('control: owner_trust_seen, the approval requests and the spend from the probation claim are in sealed segment 1 only', r1.probation === true && r1.why === null && Boolean(r1.claim) && seg1.some((e) => e.kind === 'owner_trust_seen') && seg1.filter((e) => e.kind === 'approval_requested').length === 3 && seg1.some((e) => e.valueUsd === 3 && e.approval === r1.used) && !active.some((e) => ['owner_trust_seen', 'approval_requested'].includes(e.kind) || e.valueUsd === 3), S({ ...r1, pBig: undefined, pSmall: undefined, pUsed: undefined }));
      const s2 = await serve(PIN);
      check('fresh server start: the key stays on probation (owner_trust_seen read from the segment)', s2.budget?.owner?.probation === true && s2.budget.owner.label === 'unconfirmed', JSON.stringify(s2.budget?.owner ?? s2.err).slice(0, 300));
      const r2 = script(PIN, `${APPLY}
        const big = ${JSON.stringify(r1.big)}, small = ${JSON.stringify(r1.small)}, used = ${JSON.stringify(r1.used)};
        A.decide(big, 'approve', 'cli', { signer: key }); A.decide(small, 'approve', 'cli', { signer: key });
        out.big = A.checkApproval(big, ${JSON.stringify(r1.pBig)}); out.small = A.consume(small, ${JSON.stringify(r1.pSmall)}, null, { usd: 3 });
        out.again = A.consume(used, ${JSON.stringify(r1.pUsed)}, null, { usd: 3 });
        // $3 settled in the segment + $3 just reserved + four $3.50 uses: $20; a fifth of $2.50 is refused (it would fit if the
        // $3 in the segment were not counted)
        out.uses = [];
        for (const [i, v] of [3.5, 3.5, 3.5, 3.5, 2.5].entries()) { const [id, p] = request(v, 10 + i); A.decide(id, 'approve', 'cli', { signer: key }); const why = A.consume(id, p, null, { usd: v }); out.uses.push(why ? String(why).slice(0, 160) : 'used'); }
        console.log(JSON.stringify(out));`);
      check('fresh start: probation still binds (on probation, unconfirmed)', r2.probation === true && r2.label === 'unconfirmed', S(r2));
      check('fresh start: the $400 request recorded in the segment bounds its approval (above the per-transaction limit, not "no record")', /\$400 is above the per-transaction limit/.test(String(r2.big)) && !/holds no record of its request/.test(String(r2.big)), String(r2.big).slice(0, 300));
      check('fresh start: a $3 request recorded in the segment is found and its approval can be used', r2.small === null, String(r2.small).slice(0, 300));
      check('fresh start: the approval used before the rotation cannot be used again', r2.again != null && r2.again !== '', String(r2.again).slice(0, 300));
      check('fresh start: the $3 settled from the probation claim in the segment counts against the daily limit ($3 + $3 + 4 x $3.50 = $20: a $2.50 use is refused)', r2.uses?.slice(0, 4).every((x) => x === 'used') && r2.uses[4] !== 'used' && /daily limit/.test(r2.uses[4]), S(r2.uses));
      break;
    }
    case 'fresh-folder-rotated': {
      // 1.9.0's stop-only fresh-folder rule on a rotated ledger: a ledger whose only entries are stops (and rotation
      // records) is a fresh state folder's; one with a spend sealed in a segment is not, even when the active file holds
      // only the rotation record and a stop
      const E = OWNER_ENV();
      const used = fresh("for (let i = 0; i < 5; i++) P.record({ valueUsd: 0.01, counterparty: 'm1.example', memo: 'before any start ' + i }); P.rotateLedger({ by: 'test' }); P.stopSpending({ by: 'cli', reason: 'stopped before the first start' }); return { ok: true };", E);
      const active = linesOf(fs.readFileSync(LOG)).map((l) => JSON.parse(l).kind);
      check('control: the active file holds only the rotation record and the stop; the spends are in segment 1', used.ok && JSON.stringify(active) === '["ledger_rotated","spend_stop"]' && segFiles().length === 1, S(used, active));
      const s1 = await serve(E);
      const a1 = ownerRecords()[0];
      check('the first start anchors on a used ledger (the sealed spends count), on probation', a1?.onUsedLedger === true && s1.budget?.owner?.probation === true, S(a1?.onUsedLedger, s1.budget?.owner ?? s1.err.slice(-400)));
      // the same with only stops: sealed in a segment, the rotation record and a resume in the active file
      const H2 = path.join(process.env.HOME, 'stops-only');
      const D2 = path.join(H2, '.leeway-mcp');
      const E2 = { ...E, HOME: H2, USERPROFILE: H2, APPDATA: path.join(H2, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(H2, 'AppData', 'Local') };
      fs.mkdirSync(D2, { recursive: true });
      const so = fresh("P.stopSpending({ by: 'cli', reason: 'one' }); P.stopSpending({ by: 'cli', reason: 'two' }); const e = P.rotateLedger({ by: 'test' }); return { n: e?.segment?.n ?? null };", E2);
      const s2 = await serve(E2);
      const a2 = (() => { try { return JSON.parse(fs.readFileSync(path.join(D2, 'ledger.owner.jsonl'), 'utf8').split('\n')[0]); } catch { return null; } })();
      check('control: a ledger of stops only, sealed in a segment, is still a fresh state folder\'s (no probation)', so.n === 1 && a2 && a2.onUsedLedger !== true && s2.budget?.owner?.probation !== true && Boolean(s2.budget?.stopped), S(so, a2?.onUsedLedger, s2.budget?.owner ?? s2.err.slice(-400)));
      break;
    }
    case 'scan-race': {
      // forEachLedgerLine runs outside the ledger lock (doctor, watch, the read-only owner-state evaluation of every owner
      // CLI command, the Telegram rewind-acknowledgement check). A rotation by another process may land while it reads;
      // here it runs exactly when the scan opens a sealed segment to read it (after the ledger's files were listed). The
      // scan must still see every line: the entries of the active file it reads are not skipped because they were sealed
      // into a segment meanwhile. On Windows the rotation may be refused instead (the scan holds the active file open)
      // (no opt-out: a raised limit is held, as on an install with owner-first limits)
      delete process.env.LEEWAY_UNKEYED_OWNER;
      fs.mkdirSync(D, { recursive: true });
      const p = await load();
      spend(p, 3, 'sr-early');
      p.rotateLedger({ by: 'test' });
      // a server start anchored the owner state with a $5 daily limit: its owner_state_anchored entry is in the active file
      const a = fresh(`const O = await import(${JSON.stringify(srcUrl('ownerstate.js'))}); const ev = O.evaluateOwnerState({ write: true }); P.record({ valueUsd: 0.01, counterparty: 'm1.example', memo: 'after the anchoring' }); return { anchoredNow: ev.anchoredNow, daily: ev.accepted?.limits?.dailyLimitUsd ?? null };`, { LEEWAY_DAILY_LIMIT_USD: '5' });
      const O = await import(srcUrl('ownerstate.js'));
      const { forEachLedgerLine } = await import(srcUrl('ledgerscan.js'));
      const calm = O.evaluateOwnerState();
      check('control: anchored with a $5 daily limit; this process (a $100000 limit configured) reads it as anchored and holds the raise', a.anchoredNow === true && a.daily === 5 && calm.anchoredNow === false && calm.accepted?.limits?.dailyLimitUsd === 5 && calm.held.length === 1, S(a, calm.anchoredNow, calm.accepted?.limits?.dailyLimitUsd, calm.held.length));
      const realOpen = fs.openSync;
      let armed = false, fired = null;
      fs.openSync = function (f, ...rest) {
        if (armed && fired == null && String(f).includes('ledger.segments')) {
          const st = new Error().stack;
          if (/ledgerscan\.js/.test(st) && !/ledgersegments\.js/.test(st)) { const r = cli(['ledger', 'rotate', '--json']); fired = r.status === 0 ? 'rotated' : `refused: ${(r.stderr || r.stdout).trim().slice(0, 160)}`; }
        }
        return realOpen.call(this, f, ...rest);
      };
      const during = (fn) => { armed = true; fired = null; try { return fn(); } finally { armed = false; } };
      try {
        const ev = during(() => O.evaluateOwnerState());
        check('a rotation during the read-only owner-state evaluation: the anchored owner state is still found (not "anchored now" with the configured limits)', fired != null && ev.anchoredNow === false && ev.accepted?.limits?.dailyLimitUsd === 5 && ev.held.length === 1, S(fired, ev.anchoredNow, ev.accepted?.limits?.dailyLimitUsd, ev.held.length, ev.warnings.map((w) => w.slice(0, 100))));
        spend(p, 7, 'sr-tail');
        const total = linesOf(logicalBytes()).filter((l) => l.includes('"valueUsd"')).length;
        const count = () => { let n = 0; forEachLedgerLine(LOG, '"valueUsd"', () => { n++; }); return n; };
        const n = during(count);
        check(`a rotation during a line scan: the scan sees all ${total} spend lines`, fired != null && n === total, S(fired, n, total));
      } finally { fs.openSync = realOpen; }
      const v = view();
      check('afterwards the ledger verifies and the scan sees every line', v.ok && (() => { let n = 0; forEachLedgerLine(LOG, '"valueUsd"', () => { n++; }); return n; })() === linesOf(logicalBytes()).filter((l) => l.includes('"valueUsd"')).length, S(v.ok, v.error));
      break;
    }
    case 'deep-line': {
      // a well-formed JSON line nested about 150,000 deep (under 1 MiB, so under MAX_LINE): JSON.parse takes it, but the
      // entry hash and the canonical check recurse and run out of stack. It must read as a broken line at its own entry,
      // like any line whose hash does not match: verify_ledger names it (no RangeError), and a decision denies for it
      fs.mkdirSync(D, { recursive: true });
      const at = new Date().toISOString();
      const ok3 = chain([0, 1, 2].map((i) => ({ at, day: at.slice(0, 10), kind: 'policy_denied', action: 'x402', counterparty: 'a.example', reasons: [`deep-line ${i}`] })));
      const last = JSON.parse(ok3.at(-1));
      const depth = 150_000;
      const deep = `{"seq":4,"at":"${at}","kind":"policy_denied","x":${'{"a":'.repeat(depth)}1${'}'.repeat(depth)},"prev":"${last.hash}","hash":"${GENESIS}"}`;
      fs.writeFileSync(LOG, [...ok3, deep].join('\n') + '\n');
      fs.writeFileSync(HEAD, JSON.stringify({ seq: 3, hash: last.hash, at }));
      const r = fresh("let v, d, f; try { v = P.verifyLedger(); } catch (e) { v = { threw: `${e.name}: ${e.message}`.slice(0, 120) }; } try { f = P.verifyLedgerFull(); } catch (e) { f = { threw: `${e.name}: ${e.message}`.slice(0, 120) }; } try { d = P.evaluate({ valueUsd: 0.5, merchant: 'm1.example' }); } catch (e) { d = { threw: `${e.name}: ${e.message}`.slice(0, 120) }; } return { v: { ok: v.ok, firstBadSeq: v.firstBadSeq, error: v.error, threw: v.threw }, f: { ok: f.ok, firstBadSeq: f.firstBadSeq, threw: f.threw }, d: { decision: d.decision, reasons: (d.reasons ?? []).join('; ').slice(0, 200), threw: d.threw } };");
      check('control: the deep line is under the line cap', Buffer.byteLength(deep) < (1 << 20), String(Buffer.byteLength(deep)));
      check('verifyLedger() on a line nested beyond the stack: no exception, it fails at that entry (4) as a hash mismatch', r.v && !r.v.threw && r.v.ok === false && r.v.firstBadSeq === 4 && /hash does not match/.test(String(r.v.error)), S(r.v ?? r));
      check('verify_ledger (verifyLedgerFull) names the same entry', r.f && !r.f.threw && r.f.ok === false && r.f.firstBadSeq === 4, S(r.f ?? r));
      check('a decision denies, for that entry (the cache is not left half-updated: "expected seq 5, found 1")', r.d && !r.d.threw && r.d.decision === 'deny' && /entry 4\b/.test(r.d.reasons) && !/found 1\b/.test(r.d.reasons), S(r.d ?? r));
      break;
    }
    case 'segment-limit': {
      // the walk (ledgersegments.js) follows a rotation entry only up to segment MAX_SEGMENTS (1,000,000); a rotation that
      // names a higher one leaves a ledger whose active file reads as its first file (entry 1 missing: spending stops for
      // good). rotateLedger must refuse it and change nothing. The numbers need not be contiguous, so a ledger whose first
      // rotation names segment 999,999 reaches the limit in two more rotations
      fs.mkdirSync(SEG, { recursive: true });
      const at = new Date().toISOString();
      const [l1] = chain([{ at, day: at.slice(0, 10), kind: 'policy_denied', action: 'x402', counterparty: 'a.example', reasons: ['segment-limit'], rosterCutover: true }]);
      const e1 = JSON.parse(l1), segText = l1 + '\n', nm = 'ledger.999999.jsonl';
      fs.writeFileSync(path.join(SEG, nm), segText);
      const [r2] = chain([{ at, day: at.slice(0, 10), kind: 'ledger_rotated', segment: { n: 999_999, name: nm, firstSeq: 1, lastSeq: 1, bytes: Buffer.byteLength(segText), sha256: createHash('sha256').update(segText).digest('hex'), lastHash: e1.hash }, by: 'test' }], e1.hash, 1);
      fs.writeFileSync(LOG, r2 + '\n');
      fs.writeFileSync(HEAD, JSON.stringify({ seq: 2, hash: JSON.parse(r2).hash, at }));
      const ROT = "P.recordEvent('policy_denied', { action: 'x402', counterparty: 'a.example', reasons: ['before a rotation'] }); let r = null, err = null; try { r = P.rotateLedger({ by: 'test' })?.segment?.n ?? null; } catch (e) { err = e.message; } const v = P.verifyLedgerFull(); return { r, err, ok: v.ok, entries: v.entries, segments: v.segments ?? 0, decision: P.evaluate({ valueUsd: 0.5, merchant: 'm1.example' }).decision };";
      const a = fresh(ROT);
      check('control: segment 1,000,000 (the last one followed) is written, and the ledger verifies', a.r === 1_000_000 && a.ok && a.segments === 2 && a.decision === 'allow', S(a));
      // (segment names past 999,999 have seven digits: segFiles() and logicalBytes() above take six)
      const allSegs = () => fs.readdirSync(SEG).filter((f) => /^ledger\.\d+\.jsonl$/.test(f)).sort((x, y) => Number(x.split('.')[1]) - Number(y.split('.')[1]));
      const logical = () => Buffer.concat([...allSegs().map((f) => fs.readFileSync(path.join(SEG, f))), fs.readFileSync(LOG)]);
      const before = logical(), segsBefore = allSegs();
      const b = fresh(ROT);
      check('a rotation past it is refused with a reason, and the ledger still verifies and allows spending', b.r === null && /segment/i.test(String(b.err)) && b.ok && b.segments === 2 && b.decision === 'allow', S(b));
      check('the refused rotation changed nothing but the denial appended before it (no segment 1,000,001)', JSON.stringify(allSegs()) === JSON.stringify(segsBefore) && segsBefore.length === 2 && logical().subarray(0, before.length).equals(before) && linesOf(logical()).length === linesOf(before).length + 1, S(segsBefore, allSegs()));
      break;
    }
    case 'marker-era-rotated': {
      // merge hunk 3 (MARKER_ERA_KINDS gains ledger_rotated): only a version that writes head markers rotates, and a
      // rotation writes one, so a rotated ledger whose head marker is gone had it removed. The first-start migration
      // (initHeadMarker) must not write a fresh marker for it (that would accept a ledger rebuilt and stripped of its
      // marker). The ledger here holds nothing else a marker-era version writes: three spends from before 1.0 (no
      // envDigest, no session), the last carrying the roster cut-over field, so the rotation adds no roster_cutover entry
      fs.mkdirSync(D, { recursive: true });
      const at = new Date().toISOString();
      const old = chain([0, 1, 2].map((i) => ({ at, day: at.slice(0, 10), valueUsd: 0.01, counterparty: 'old.example', memo: `pre-1.0 spend ${i}`, ...(i === 2 && { rosterCutover: true }) })));
      fs.writeFileSync(LOG, old.join('\n') + '\n');
      const last = JSON.parse(old.at(-1));
      fs.writeFileSync(HEAD, JSON.stringify({ seq: last.seq, hash: last.hash, at }));
      const r = fresh("const e = P.rotateLedger({ by: 'test' }); return { seq: e?.seq ?? null, ok: P.verifyLedgerFull().ok, rewound: P.ledgerRewind().rewound };");
      const kinds = linesOf(logicalBytes()).map((l) => JSON.parse(l).kind ?? 'spend');
      check('control: the rotated ledger verifies, did not go backwards, and holds no marker-era entry but the rotation record', r.seq === 4 && r.ok && !r.rewound && JSON.stringify(kinds) === '["spend","spend","spend","ledger_rotated"]', S(r, kinds));
      fs.rmSync(HEAD);
      const v = fresh('const rw = P.ledgerRewind(); return { rewound: rw.rewound, kind: rw.kind ?? null, decision: P.evaluate({ valueUsd: 0.5, merchant: "m1.example" }).decision };');
      check('head marker deleted on a rotated ledger: the next start writes no fresh marker for it', !fs.existsSync(HEAD), fs.existsSync(HEAD) ? fs.readFileSync(HEAD, 'utf8') : '');
      check('head marker deleted on a rotated ledger: it reads as went backwards (no-marker) and spending is refused', v.rewound === true && v.kind === 'no-marker' && v.decision === 'deny', S(v));
      break;
    }
    case 'rename-retry': {
      // merge hunk 4 (one renameRetry(from, to, tries = 50, waitMs = 5)): the head marker and the claims file keep 1.9.0's
      // 50 retries 5 ms apart; the segment rename and `ledger join` retry 100 times 10 ms apart; the active-file swap retries
      // swapTries times 10 ms apart. Renames are refused here (EPERM, as Windows does while a reader holds the target) and
      // the waits recorded instead of slept
      const p = await load();
      spend(p, 5, 'rr');
      const realRename = fs.renameSync, realWait = Atomics.wait;
      let plan = null, log = [];
      fs.renameSync = function (from, to) {
        if (plan && plan.match(String(to)) && plan.fail > 0) { plan.fail--; log.push({ t: 'fail' }); throw Object.assign(new Error('EPERM: refused by the test'), { code: 'EPERM' }); }
        return realRename.call(this, from, to);
      };
      Atomics.wait = function (a, i, v, ms) { if (log.at(-1)?.t === 'fail') { log.push({ t: 'wait', ms }); return 'timed-out'; } return realWait.call(this, a, i, v, ms); };
      const run = (match, fail, fn) => {
        plan = { match, fail }; log = [];
        let r = null, err = null;
        try { r = fn(); } catch (e) { err = e.message; }
        plan = null;
        const waits = log.filter((x) => x.t === 'wait').map((x) => x.ms);
        return { tries: log.filter((x) => x.t === 'fail').length, waits: [...new Set(waits)], nwaits: waits.length, err, r };
      };
      try {
        const n0 = linesOf(fs.readFileSync(LOG)).length;
        const h = run((t) => t === HEAD, Infinity, () => p.recordEvent('policy_denied', { action: 'x402', counterparty: 'a.example', reasons: ['rename-retry'] }));
        check('head marker: 51 attempts 5 ms apart, then given up (the entry is written, the marker lags)', h.tries === 51 && JSON.stringify(h.waits) === '[5]' && h.nwaits === 50 && !h.err && linesOf(fs.readFileSync(LOG)).length === n0 + 1 && JSON.parse(fs.readFileSync(HEAD, 'utf8')).seq === n0, S({ ...h, r: h.r?.seq }));
        const c = run((t) => t.endsWith('.claims.json'), Infinity, () => p.reserveSpend(p.evaluate({ valueUsd: 0.5, merchant: 'm1.example' }), 0.5));
        check('claims file: 51 attempts 5 ms apart, then the reservation fails', c.tries === 51 && JSON.stringify(c.waits) === '[5]' && c.nwaits === 50 && Boolean(c.err), S({ ...c, r: undefined }));
        const s = run((t) => path.dirname(t) === SEG, 60, () => p.rotateLedger({ by: 'test' }));
        check('segment rename: 100 retries 10 ms apart (60 refusals are waited out and the rotation succeeds)', s.tries === 60 && JSON.stringify(s.waits) === '[10]' && s.nwaits === 60 && !s.err && s.r?.segment?.n === 1 && segFiles().length === 1, S({ ...s, r: s.r?.segment ?? null }));
        spend(p, 3, 'rr2');
        const before = fs.readFileSync(LOG);
        const w = run((t) => t === LOG, Infinity, () => p.rotateLedger({ by: 'test', swapTries: 7 }));
        check('active-file swap: swapTries retries 10 ms apart (7: 8 attempts), then nothing is rotated: the ledger is as it was', w.tries === 8 && JSON.stringify(w.waits) === '[10]' && w.nwaits === 7 && /could not be replaced/.test(String(w.err)) && fs.readFileSync(LOG).equals(before) && segFiles().length === 1 && p.verifyLedgerFull().ok, S({ ...w, r: undefined, segs: segFiles() }));
        const out = path.join(process.env.HOME, 'joined.jsonl');
        const j = run((t) => t === out, 60, () => p.joinLedger(out));
        check('ledger join: 100 retries 10 ms apart (60 refusals are waited out and the joined file is written)', j.tries === 60 && JSON.stringify(j.waits) === '[10]' && j.nwaits === 60 && !j.err && fs.existsSync(out) && fs.readFileSync(out).equals(logicalBytes()), S({ ...j, r: j.r?.entries }));
      } finally { fs.renameSync = realRename; Atomics.wait = realWait; }
      break;
    }
    case 'rotate-floor': {
      // hands-on review 1.10, F7: LEEWAY_LEDGER_ROTATE_MB=0.0001 (105 bytes) turned 300 appends into 194 segments. Below
      // 1 MB the setting is ignored (no rotation, the default), with a warning at start and a doctor row; also from config.env
      const t = fresh("for (let i = 0; i < 300; i++) P.record({ valueUsd: 0.01, counterparty: 'tiny.example', memo: `tiny ${i}` }); await new Promise((r) => setTimeout(r, 300)); const v = P.verifyLedgerFull(); return { ok: v.ok, bytes: P.ledgerRotateBytes(), segments: v.segments ?? 0 };", { LEEWAY_LEDGER_ROTATE_MB: '0.0001' });
      check('F7: LEEWAY_LEDGER_ROTATE_MB=0.0001 is ignored: 300 appends, no segment, no rotation entry', t.ok === true && t.bytes === 0 && segFiles().length === 0 && !linesOf(logicalBytes()).some((l) => JSON.parse(l).kind === 'ledger_rotated'), S(t, segFiles().length));
      const C = await import(srcUrl('config.js'));
      const vals = ['0.0001', '0.5', '0.999', '1', '1.5', '0', ''].map((x) => [x, C.ledgerRotateSetting({ LEEWAY_LEDGER_ROTATE_MB: x })]);
      check('F7: below 1 MB (and above 0) a warning and 0; 1 MB and more as set; 0 or empty: off without a word', vals.slice(0, 3).every(([, r]) => r.mb === 0 && /below the minimum of 1 MB/.test(r.warning ?? '') && !r.error) && vals[3][1].mb === 1 && vals[4][1].mb === 1.5 && vals.slice(3).every(([, r]) => !r.warning && !r.error) && vals[5][1].mb === 0, S(vals));
      check('F7: an invalid value is still a configuration error (abc, -1)', ['abc', '-1', '0x10'].every((x) => C.ledgerRotateSetting({ LEEWAY_LEDGER_ROTATE_MB: x }).error));
      // the full doctor (--health prints only problems), every RPC pointed at a closed local port (offline)
      const OFF = { LEEWAY_RPC_BASE: 'http://127.0.0.1:9', LEEWAY_RPC_BASE_SEPOLIA: 'http://127.0.0.1:9', LEEWAY_RPC_ETHEREUM: 'http://127.0.0.1:9' };
      const d = cli(['doctor'], { ...OFF, LEEWAY_LEDGER_ROTATE_MB: '0.0001' });
      check('F7: doctor shows the ignored value as a warning row with the fix', /! ledger rotation\s+LEEWAY_LEDGER_ROTATE_MB=0\.0001 is below the minimum of 1 MB: ignored, the ledger is not rotated/.test(d.stdout) && /set LEEWAY_LEDGER_ROTATE_MB to 1 or more/.test(d.stdout), d.stdout.split('\n').filter((l) => /rotat/.test(l)).join(' | ') || d.stdout.slice(-600));
      const d1 = cli(['doctor'], { ...OFF, LEEWAY_LEDGER_ROTATE_MB: '2' }), d0 = cli(['doctor'], OFF);
      check('F7: doctor: a ✓ row at 2 MB, and no row when unset', /✓ ledger rotation\s+the active ledger file is rotated into a segment at 2 MB/.test(d1.stdout) && !/ledger rotation/.test(d0.stdout), d1.stdout.split('\n').filter((l) => /rotat/.test(l)).join(' | '));
      const cfg = path.join(process.env.HOME, 'tiny.env');
      fs.writeFileSync(cfg, 'LEEWAY_LEDGER_ROTATE_MB=0.5\n');
      const fc = fresh('return { bytes: P.ledgerRotateBytes() };', { LEEWAY_CONFIG: cfg });
      const dc = cli(['doctor'], { ...OFF, LEEWAY_CONFIG: cfg });
      // an untrusted config.env cannot set it at all (configfile.js: client env or a trusted file only); a trusted file
      // hands the value to the same setting, so the floor holds there too
      check('F7: from an untrusted config.env: not applied (no rotation)', fc.bytes === 0 && !/! ledger rotation/.test(dc.stdout), S(fc, dc.stdout.split('\n').filter((l) => /rotat/.test(l)).join(' | ')));
      const CF = await import(srcUrl('configfile.js'));
      const m = {};
      CF.mergeConfig(m, { LEEWAY_LEDGER_ROTATE_MB: '0.5' }, { trusted: true });
      const tr = C.ledgerRotateSetting(m);
      check('F7: from a trusted config file: the floor holds (ignored, the warning)', m.LEEWAY_LEDGER_ROTATE_MB === '0.5' && tr.mb === 0 && /below the minimum of 1 MB/.test(tr.warning ?? ''), S(m, tr));
      // the server says it at start (stdio, closed at once: the startup warnings are written before it reads stdin)
      const st = spawnSync(process.execPath, [path.join(SERVER, 'src', 'index.js')], { env: env({ LEEWAY_LEDGER_ROTATE_MB: '0.0001' }), input: '', encoding: 'utf8', timeout: 60_000 });
      check('F7: the server warns at start', /WARNING: LEEWAY_LEDGER_ROTATE_MB=0\.0001 is below the minimum of 1 MB: ignored, the ledger is not rotated \(the default\)\. Fix: set LEEWAY_LEDGER_ROTATE_MB to 1 or more/.test(st.stderr), st.stderr.slice(-800));
      break;
    }
    case 'threads-row': {
      // hands-on review 1.10, F8: LEEWAY_LEDGER_VERIFY_THREADS that is none of 0 to 16 or auto means off (documented), and
      // doctor now says so; the values that work are read as before
      const V = await import(srcUrl('ledgerverify.js'));
      const bad = ['17', '1.5', '-1', 'max', 'atuo'].map((x) => [x, V.verifyThreadsSetting({ LEEWAY_LEDGER_VERIFY_THREADS: x })]);
      const good = ['0', '1', '16', ' 4 ', 'AUTO', 'auto', ''].map((x) => [x, V.verifyThreadsSetting({ LEEWAY_LEDGER_VERIFY_THREADS: x })]);
      check('F8: 17, 1.5, -1, max and atuo: 0 threads, marked as ignored', bad.every(([, r]) => r.threads === 0 && r.ignored), S(bad));
      check('F8: 0 to 16, " 4 ", auto in any case and empty: read as before, not ignored', good.every(([, r]) => !r.ignored) && good[2][1].threads === 16 && good[3][1].threads === 4 && V.verifyThreads({ LEEWAY_LEDGER_VERIFY_THREADS: ' 4 ' }) === 4 && V.verifyThreads({ LEEWAY_LEDGER_VERIFY_THREADS: '17' }) === 0, S(good));
      const OFF = { LEEWAY_RPC_BASE: 'http://127.0.0.1:9', LEEWAY_RPC_BASE_SEPOLIA: 'http://127.0.0.1:9', LEEWAY_RPC_ETHEREUM: 'http://127.0.0.1:9' };
      const d = cli(['doctor'], { ...OFF, LEEWAY_LEDGER_VERIFY_THREADS: 'atuo' }), d4 = cli(['doctor'], { ...OFF, LEEWAY_LEDGER_VERIFY_THREADS: '4' }), d0 = cli(['doctor'], OFF);
      check('F8: doctor shows a row when the setting is set but treated as off, with the fix', /! ledger verify threads\s+LEEWAY_LEDGER_VERIFY_THREADS=atuo is not 0 to 16 or auto: treated as 0/.test(d.stdout) && /set a whole number from 1 to 16, or auto/.test(d.stdout), d.stdout.split('\n').filter((l) => /thread/.test(l)).join(' | ') || d.stdout.slice(-400));
      check('F8: no row for a value that works, nor when unset', !/ledger verify threads/.test(d4.stdout) && !/ledger verify threads/.test(d0.stdout));
      break;
    }
    default: throw new Error(`unknown scenario ${name}`);
  }
  process.exit(failed ? 1 : 0);
}
