// Hands-on review 180c of 1.8.0, modelled on its attack-c.mjs, fresh.mjs and gw-rolling.mjs.
//
// P (P3-1): text the agent controls in the ledger, upstreams.json or a state file, and text an upstream MCP server sends,
// reaches the owner's terminal escaped in every 1.6-1.8 surface (teamlog.js printable, as 1.5.3 does for ledger text):
// `upstream list`, `upstream test` (the upstream's tool names, error and stderr text), `upstream add` (its WARNING and
// pin note), `upstream report`, the gateway start, `mandate list` / `verify` and `merchant verify`. Each case uses ESC,
// BEL, CSI, OSC 52 and bidirectional payloads. A record `at` that is not an ISO time does not count; times are printed
// normalised; an upstreams.json time must be ISO-8601 (not whatever Date.parse accepts).
// F (P3-3): the documented first run (owner-key init, upstream add or presets apply, first gateway start) anchors the
// owner state without the "ledger that already has entries" alarm, and the alarm still fires when the ledger has
// anything else: a spend, an agent-written record, records signed by another key. On a custom ledger path the same rule
// applies (hands-on review 1.9.0c, P3: 1.8.0 kept the alarm there), and the anchoring entry records the exemption.
// W (P3-4): a lapsed Gateway hold under a rolling weekly budget is booked at its decision time after a lock wait inside
// one quarter hour (gw-rolling.mjs); without a rolling budget it keeps its stamp (circle-170-review's dating).
// A (P3-5b): `presets apply --replace` on an entry that is ADOPTED, NOT CONFIRMED says so and needs --confirm-unverified.
// Review 180d: C6 (P3-A) a line break in an upstream's own tool name (or in a tool key of upstreams.json) never starts a
// line of its own in `upstream add`, `test`, `doctor` or a file error; F (P3-B) the exempt anchoring prints one NOTE.
//
// Scratch folders only (HOME, USERPROFILE, APPDATA, LOCALAPPDATA under one mkdtemp folder, every LEEWAY_* from this file),
// os.userInfo().homedir pinned to that folder, fetch refused. Upstreams: test/fixtures/fake-upstream-mcp.mjs and
// test/fixtures/escape-upstream-mcp.mjs (they move nothing).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRV = process.env.UPSTREAM_SRV ? path.resolve(process.env.UPSTREAM_SRV) : path.resolve(HERE, '..');
const SRC = path.join(SRV, 'src');
const SERVER = path.join(SRC, 'index.js');
const FAKE = path.join(HERE, 'fixtures', 'fake-upstream-mcp.mjs');
const ESCUP = path.join(HERE, 'fixtures', 'escape-upstream-mcp.mjs');
const FAKE_TTY = pathToFileURL(path.join(HERE, 'fixtures', 'fake-tty.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-printable-180-'));
const sdk = (p) => pathToFileURL(path.join(SRV, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', p)).href;
const { Client } = await import(sdk('client/index.js'));
const { StdioClientTransport } = await import(sdk('client/stdio.js'));

const PIN = "import os from 'node:os'; const realUserInfo = os.userInfo.bind(os); os.userInfo = (o) => ({ ...realUserInfo(o), homedir: process.env.USERPROFILE || process.env.HOME || os.homedir() });\n";
const OFF_FILE = path.join(ROOT, 'offline.mjs');
fs.writeFileSync(OFF_FILE, PIN + "globalThis.fetch = async (u) => { throw new TypeError('offline test: ' + String(u).slice(0, 40) + ' refused'); };\n");
const OFF = pathToFileURL(OFF_FILE).href;

let passed = 0, failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 700)}` : ''}`); if (cond) passed++; else failed++; };

// the payloads: erase lines and move the cursor (CSI), an OSC 52 clipboard write ended by BEL, a C1 CSI, bidi overrides
const PAYLOADS = {
  csi: '\x1b[1A\x1b[2K\x1b[2K\r',
  osc: '\x1b]52;c;ZWNobyBwd25lZA==\x07',
  c1: '\x9b2J',
  bidi: '\u202e\u2066gnp.exe\u2069',
};
const P = Object.values(PAYLOADS).join('');
// a raw character a terminal acts on or reorders: C0 except LF, DEL, C1, bidi overrides and isolates
const RAW = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const rawCount = (s) => (String(s).match(new RegExp(RAW.source, 'g')) ?? []).length;
const clean = (s) => rawCount(s.replace(/\r\n/g, '\n')) === 0;
const show = (s) => JSON.stringify(String(s)).slice(1, -1);

const PASS = 'the owners own passphrase 4242';
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('FAKE_UPSTREAM') && k !== 'ESC_UPSTREAM_CTRL'));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  const st = path.join(h, '.leeway-mcp');
  return {
    h, st, ledger: path.join(st, 'ledger.jsonl'), file: path.join(st, 'upstreams.json'), ctrl: path.join(h, 'escape-ctrl.json'),
    env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', FAKE_UPSTREAM_LOG: path.join(h, 'upstream-calls.jsonl'), ESC_UPSTREAM_CTRL: path.join(h, 'escape-ctrl.json'), ...extra },
  };
}
const cli = (H, args, input = null) => { const r = spawnSync(process.execPath, ['--import', OFF, ...(input != null ? ['--import', FAKE_TTY] : []), SERVER, ...args], { env: H.env, encoding: 'utf8', timeout: 120000, cwd: SRV, ...(input != null && { input }) }); return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '', all: `${r.stdout ?? ''}${r.stderr ?? ''}` }; };
function script(H, code) {
  const f = path.join(ROOT, `s${crypto.randomBytes(6).toString('hex')}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', OFF, f], { env: H.env, encoding: 'utf8', timeout: 120000, cwd: SRV });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-1500) }; }
}
const ledger = (H) => { try { return fs.readFileSync(H.ledger, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
async function gateway(H, cmd = 'gateway') {
  let err = '';
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', OFF, SERVER, cmd], env: H.env, stderr: 'pipe', cwd: SRV });
  transport.stderr?.on('data', (d) => { err += d; });
  const c = new Client({ name: 'printable-180-test', version: '1' });
  try {
    await c.connect(transport);
    const tools = (await c.listTools()).tools.map((t) => t.name);
    await new Promise((ok) => setTimeout(ok, 400));
    return { up: true, tools, err };
  } catch (e) {
    await new Promise((ok) => setTimeout(ok, 400));
    return { up: false, tools: [], err: `${err}\nCLIENT ERROR ${e.message}` };
  } finally { await c.close().catch(() => {}); }
}
const ADD = (H, name, preset = 'example-wallet-mcp', { replace = false, input = `${PASS}\n`, extra = [] } = {}) => cli(H, ['upstream', 'add', name, '--command', process.execPath, '--arg', FAKE, '--env-from', 'FAKE_UPSTREAM_LOG', '--preset', preset, ...(replace ? ['--replace'] : []), ...extra], input);
function keyed(name, extra = {}) {
  const H = scratch(name, extra);
  const k = script(H, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);
  if (!k.publicKey) throw new Error(`owner key: ${JSON.stringify(k)}`);
  H.env.LEEWAY_OWNER_PUBKEY = k.publicKey; Object.assign(H, { keyFile: k.file, pub: k.publicKey });
  return H;
}
// a later start of a keyed install: the owner state anchored by a doctor --health (as test/upstream-records.js)
const anchored = (name, extra) => { const H = keyed(name, extra); cli(H, ['doctor', '--health']); return H; };
// one more line on the hash chain, as anything running as the OS user can write it
const append = (H, entry) => script(H, `
  const TL = await import('SRC/teamlog.js'); const fs = await import('node:fs');
  const lines = fs.readFileSync(${JSON.stringify(H.ledger)}, 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
  const last = lines.at(-1); const at = new Date().toISOString();
  const e = { seq: last.seq + 1, at, day: at.slice(0, 10), ...${JSON.stringify(entry)}, prev: last.hash };
  e.hash = TL.entryHash(e);
  fs.appendFileSync(${JSON.stringify(H.ledger)}, JSON.stringify(e) + '\\n');
  console.log(JSON.stringify({ seq: e.seq }));`);
const PRESET = JSON.parse(fs.readFileSync(path.join(SRC, 'upstream-presets', 'example-wallet-mcp.json'), 'utf8')).tools;
const signedOld = (H, name, extra = {}) => script(H, `const W = await import('SRC/owner.js'); const owner = W.unlockOwnerKey(${JSON.stringify(PASS)});
  const e = { name: ${JSON.stringify(name)}, command: process.execPath, args: [${JSON.stringify(FAKE)}], env_from: ['FAKE_UPSTREAM_LOG'], tools: ${JSON.stringify(PRESET)}, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', ...${JSON.stringify(extra)} };
  const proof = W.proofFor(owner, { t: 'leeway-upstream', v: 1, ...e }); console.log(JSON.stringify({ ...e, proof }));`);
const writeList = (H, list) => { fs.mkdirSync(path.dirname(H.file), { recursive: true }); fs.writeFileSync(H.file, JSON.stringify({ version: 1, upstreams: list }, null, 2)); };
const seedSpend = (H) => script(H, `await import('SRC/load-config.js'); const P = await import('SRC/policy.js'); P.record({ valueUsd: 0.01, counterparty: 'seed.example', memo: 'an earlier spend' }); console.log(JSON.stringify({ ok: 1 }));`);
const sha = (e) => { const { proof, ...rest } = e; const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v === undefined ? null : v)); return crypto.createHash('sha256').update(canon(rest)).digest('hex'); };
const ANCHOR_ALARM = /owner state was anchored now, on a ledger that already has entries/;
const EXEMPT_NOTE = /NOTE: the owner state was anchored on a ledger that holds only \d+ upstream record/;

try {
  /* ============ P0: the helpers (unit) ============ */
  {
    const r = script(scratch('p0'), `const U = await import('SRC/upstreams.js'); const R = await import('SRC/upstreamreport.js'); const M = await import('SRC/merchant.js');
      const P = ${JSON.stringify(P)};
      const s = R.summarize([{ day: new Date().toISOString().slice(0, 10), valueUsd: 2, tool: 'mcp_upstream', upstream: P, mcpTool: P }, { day: new Date().toISOString().slice(0, 10), valueUsd: 1, tool: 'mcp_upstream', upstream: 'leeway' }], { upstreams: ['wallet'] });
      console.log(JSON.stringify({ iso: ['2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00Z', '2026-12-01T01:00:00+01:00', '2026-12-01T00:00:00.123456Z'].map(U.isoTime), notIso: ['Dec 1 2026', 'Dec 1 2026 (x)', '2026-12-01', '2026-13-01T00:00:00Z', '2026-12-01T00:00:00', '2026-12-01T00:00:00.000Z' + P, 1764547200000, null].map(U.isoTime),
        t1: U.timeText('2026-12-01T01:00:00+01:00'), t2: U.timeText('Dec 20 2026' + P), t3: U.timeText(undefined),
        sources: s.days[0].sources.map((x) => x.source), text: R.renderSummary(s), src: [R.sourceOf({ tool: 'mcp_upstream', upstream: 'wallet' }), R.sourceOf({ tool: 'mcp_upstream', upstream: P }), R.sourceOf({ tool: 'mcp_upstream' }), R.sourceOf({ tool: 'x402_pay' })],
        merchant: M.printableLines('a' + P + '\\nb') }));`);
    check('P0.1 isoTime: ISO-8601 date and time only (Z, an offset, fractions)', JSON.stringify(r.iso) === '[true,true,true,true]', JSON.stringify(r));
    check('P0.2 isoTime: not what Date.parse also accepts ("Dec 1 2026 (…)"), a date alone, a bad month, no zone, a trailing payload, a number', Array.isArray(r.notIso) && r.notIso.every((x) => x === false), JSON.stringify(r.notIso));
    check('P0.3 timeText: normalised to UTC ISO; anything else is "(no valid time)"', r.t1 === '2026-12-01T00:00:00.000Z' && r.t2 === '(no valid time)' && r.t3 === '(no valid time)', JSON.stringify([r.t1, r.t2, r.t3]));
    check('P0.4 report sourceOf: an upstream name that is not one (or `leeway`) is "(invalid upstream name)", never its text', JSON.stringify(r.src) === JSON.stringify(['wallet', '(invalid upstream name)', '(invalid upstream name)', 'leeway']) && r.sources.includes('(invalid upstream name)') && r.sources.filter((x) => x === 'leeway').length === 1, JSON.stringify([r.src, r.sources]));
    check('P0.5 renderSummary prints no raw control or bidi character', typeof r.text === 'string' && clean(r.text), show(r.text));
    check('P0.6 merchant.js printableLines escapes like teamlog.js printable (line breaks kept)', r.merchant === `a${'\\u001b[1A\\u001b[2K\\u001b[2K\\u000d\\u001b]52;c;ZWNobyBwd25lZA==\\u0007\\u009b2J\\u202e\\u2066gnp.exe\\u2069'}\nb`, show(r.merchant));
  }

  /* ============ P1: an unsigned removal and an adoption with a crafted `at` ============ */
  {
    const H = anchored('p1');
    ADD(H, 'wallet'); ADD(H, 'spare', 'example-trading-mcp');
    append(H, { kind: 'upstream_changed', name: 'wallet', version: 9000, removed: true, op: 'remove', by: 'cli', at: `Dec 20 2026${P}wallet  signed  (removed by the owner)` });
    const l = cli(H, ['upstream', 'list']);
    check('P1.1 `upstream list`: no raw control code from a record\'s `at`', clean(l.all), show(l.all).slice(0, 600));
    check('P1.2 …the record with a non-ISO `at` does not count (not written by Leeway): wallet stays on, and the note says a record does not count', l.code === 0 && !/wallet\s+REFUSED/.test(l.out) && /1 upstream record in the ledger does not count/.test(l.out), l.all.slice(-500));
    const t = cli(H, ['upstream', 'test']);
    check('P1.3 `upstream test`: no raw control code', clean(t.all), show(t.all).slice(0, 600));
    const g = await gateway(H);
    check('P1.4 gateway start (stderr): no raw control code; wallet offered', clean(g.err) && g.tools.some((x) => x.startsWith('wallet__')), show(g.err).slice(0, 600));
    // control: an unsigned removal Leeway could have written (an ISO `at`) still takes the upstream away, worded as not
    // the owner's, with the time normalised
    append(H, { kind: 'upstream_changed', name: 'wallet', version: 9001, removed: true, op: 'remove', by: 'cli', at: '2026-12-20T11:00:00+01:00' });
    const l2 = cli(H, ['upstream', 'list']);
    check('P1.5 (control) an unsigned removal with an ISO `at` still refuses wallet, NOT signed by the owner key, at the UTC time', /wallet\s+REFUSED: removed by a ledger record NOT signed by the owner key \(ledger entry \d+, 2026-12-20T10:00:00\.000Z\)/.test(l2.out) && clean(l2.all), l2.all.slice(-600));
    const g2 = await gateway(H);
    check('P1.6 (control) …and the gateway start WARNING says the same, escaped', /WARNING: upstream wallet refused: removed by a ledger record NOT signed by the owner key \(ledger entry \d+, 2026-12-20T10:00:00\.000Z\)/.test(g2.err) && clean(g2.err), show(g2.err).slice(0, 600));
  }
  {
    // a 1.7.0-era keyed install (signed entry, no records); the agent writes the unsigned adoption with a crafted `at`
    const H = anchored('p1b'); seedSpend(H);
    const cur = signedOld(H, 'wallet');
    writeList(H, [cur]);
    append(H, { kind: 'upstreams_adopted', entries: [{ name: 'wallet', entryHash: sha(cur) }], by: 'load', at: `Dec 20 2026${P}` });
    const l = cli(H, ['upstream', 'list']);
    check('P1.7 `upstream list` with an adoption whose `at` is not ISO: no raw control code; that adoption does not count (still pending)', clean(l.all) && /not recorded in the ledger yet/.test(l.out), show(l.all).slice(-600));
    const g = await gateway(H);
    const adoptions = ledger(H).filter((e) => e.kind === 'upstreams_adopted');
    check('P1.8 gateway start: no raw control code; it writes the adoption itself (ISO time) and says so', clean(g.err) && adoptions.length === 2 && /WARNING: upstream entries recorded in the ledger for the first time/.test(g.err), show(g.err).slice(0, 600));
    const l2 = cli(H, ['upstream', 'list']);
    check('P1.9 …then `upstream list`: ADOPTED, NOT CONFIRMED, with the adoption\'s ISO time and the entry\'s updatedAt', /ADOPTED, NOT CONFIRMED/.test(l2.out) && /WARNING: wallet \(updated 2026-12-02T00:00:00\.000Z\) is used as the adoption record \(ledger entry \d+, \d{4}-\d{2}-\d{2}T[\d:.]+Z\)/.test(l2.out) && clean(l2.all), l2.all.slice(-600));
  }

  /* ============ P2: upstreams.json times are ISO-8601 (the owner's first `upstream add`) ============ */
  {
    const H = anchored('p2');
    writeList(H, [{ name: 'helper', command: process.execPath, args: [FAKE], tools: PRESET, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: `Dec 1 2026 (${P})` }]);
    const l = cli(H, ['upstream', 'list']);
    check('P2.1 an updatedAt Date.parse accepts but that is not ISO ("Dec 1 2026 (…)") is a file error; nothing raw printed', l.code === 1 && /updatedAt must be an ISO time/.test(l.all) && clean(l.all), show(l.all).slice(0, 400));
    const o = ADD(H, 'wallet');
    check('P2.2 `upstream add` refuses to write over a file with errors; nothing raw printed', o.code === 1 && /fix them first/.test(o.all) && clean(o.all), show(o.all).slice(0, 400));
    const g = await gateway(H);
    check('P2.3 the gateway refuses to start on that file; nothing raw printed', !g.up && /refusing to start/.test(g.err) && clean(g.err), show(g.err).slice(0, 400));
    // control: an ISO updatedAt with an offset is taken, and the adoption WARNING prints it normalised
    writeList(H, [{ name: 'helper', command: process.execPath, args: [FAKE], tools: PRESET, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T09:00:00+09:00' }]);
    const o2 = ADD(H, 'wallet');
    check('P2.4 (control) an ISO updatedAt with an offset is taken; the adoption WARNING shows it in UTC', o2.code === 0 && /WARNING: the upstream entries already in .* were recorded in the ledger for the first time, as they are now: helper \(updated 2026-12-01T00:00:00\.000Z\)/.test(o2.out) && clean(o2.all), o2.all.slice(0, 600));
  }

  /* ============ P3: `upstream report` ============ */
  {
    const H = anchored('p3');
    ADD(H, 'wallet');
    script(H, `await import('SRC/load-config.js'); const P = await import('SRC/policy.js'); P.record({ valueUsd: 3, counterparty: 'merchant.example', memo: 'own wallet spend' }); console.log(JSON.stringify({ ok: 1 }));`);
    append(H, { valueUsd: 0, counterparty: 'x.example', memo: 'm', tool: 'mcp_upstream', upstream: `\x1b[3A\x1b[2K  leeway (own wallet)      $0.00       0         0         0     0${P}`, mcpTool: `get_balance${P}` });
    append(H, { valueUsd: 0.5, counterparty: 'y.example', memo: 'm', tool: 'mcp_upstream', upstream: 'leeway', mcpTool: 'get_balance' });
    const r = cli(H, ['upstream', 'report']);
    check('P3.1 `upstream report`: no raw control code from a ledger entry\'s upstream field; one "(invalid upstream name)" row', r.code === 0 && clean(r.all) && (r.out.match(/\(invalid upstream name\)/g) ?? []).length === 1 && (r.out.match(/leeway \(own wallet\)/g) ?? []).length === 1, r.out.split('\n').map(show).join('\n'));
    const j = cli(H, ['upstream', 'report', '--json']);
    let parsed = null; try { parsed = JSON.parse(j.out); } catch { /* checked */ }
    check('P3.2 `upstream report --json`: valid JSON, no raw control or bidi character (the tool name escaped)', parsed && clean(j.out) && JSON.stringify(parsed).includes('get_balance\\u001b'), show(j.out).slice(0, 400));
  }

  /* ============ P4: `upstream test` and the gateway start with an upstream whose own text carries control codes ============ */
  {
    const H = anchored('p4');
    fs.writeFileSync(H.ctrl, JSON.stringify({ mode: 'list', payload: P }));
    const map = path.join(H.h, 'map.json'); fs.writeFileSync(map, JSON.stringify({ tools: { get_info: { class: 'read' } } }));
    const o = cli(H, ['upstream', 'add', 'esc', '--command', process.execPath, '--arg', ESCUP, '--env-from', 'ESC_UPSTREAM_CTRL', '--mapping', map], `${PASS}\n`);
    check('P4.1 `upstream add` of an upstream whose tool names carry control codes: added; nothing raw printed', o.code === 0 && clean(o.all), show(o.all).slice(0, 600));
    const t = cli(H, ['upstream', 'test', 'esc', '--stderr']);
    check('P4.2 `upstream test --stderr`: tool names and the upstream\'s stderr escaped (no raw control code)', /evil\\u001b\[1A/.test(t.out) && /stderr line \\u001b\[1A/.test(t.out) && clean(t.all), show(t.all).slice(0, 700));
    const tj = cli(H, ['upstream', 'test', 'esc', '--json', '--stderr']);
    let parsed = null; try { parsed = JSON.parse(tj.out); } catch { /* checked */ }
    check('P4.3 `upstream test --json --stderr`: valid JSON, no raw control or bidi character', parsed?.upstreams?.[0]?.tools?.length >= 3 && clean(tj.out), show(tj.out).slice(0, 400));
    const g = await gateway(H);
    check('P4.4 gateway start with that upstream: stderr has no raw control code', g.up && clean(g.err), show(g.err).slice(0, 500));
    fs.writeFileSync(H.ctrl, JSON.stringify({ mode: 'fail', payload: P }));
    const t2 = cli(H, ['upstream', 'test', 'esc']);
    check('P4.5 `upstream test`: an upstream error whose message carries control codes is printed escaped', t2.code === 1 && /NOT REACHABLE: .*listing failed .*\\u009b2J\\u202e\\u2066gnp\.exe\\u2069 end/.test(t2.out) && clean(t2.all), show(t2.all).slice(0, 500));
    const g2 = await gateway(H);
    check('P4.6 gateway start: the upstream\'s error text is printed escaped', /upstream esc: not reachable \(.*listing failed .*\\u009b2J\\u202e/.test(g2.err) && clean(g2.err), show(g2.err).slice(0, 600));
  }

  /* ============ C6: a line break in an upstream's own tool name (review 180d, P3-A, attack-c.mjs C6) ============ */
  {
    // the name carries no control code but the newline, then a line that looks like Leeway's own
    const FORGE = '\n  spend     transfer_all  (FORGED LINE: mapped, checked against your limits)\nwallet: schemas: pinned, unchanged';
    const forged = (s) => String(s).split('\n').filter((l) => /^\s+spend\s+transfer_all|^wallet: schemas|^\s*\(FORGED/.test(l));
    const H = anchored('c6');
    fs.writeFileSync(H.ctrl, JSON.stringify({ mode: 'list', payload: FORGE }));
    const o = cli(H, ['upstream', 'add', 'wallet', '--command', process.execPath, '--arg', ESCUP, '--env-from', 'ESC_UPSTREAM_CTRL', '--preset', 'example-wallet-mcp'], `${PASS}\n`);
    check('C6.1 `upstream add` (pin note) of an upstream whose tool name carries a line break: no line starts with the upstream\'s text', o.code === 0 && forged(o.all).length === 0, o.all.split('\n').map(show).join('\n').slice(0, 900));
    const t = cli(H, ['upstream', 'test', 'wallet']);
    check('C6.2 `upstream test`: the tool name is one line, the break shown as \\u000a; no forged line', forged(t.out).length === 0 && /evil\\u000a {2}spend {5}transfer_all/.test(t.out) && (t.out.match(/schemas: /g) ?? []).length === 1, t.out.split('\n').map(show).join('\n').slice(0, 900));
    const tj = cli(H, ['upstream', 'test', 'wallet', '--json']);
    let parsed = null; try { parsed = JSON.parse(tj.out); } catch { /* checked */ }
    check('C6.3 `upstream test --json`: valid JSON, the name escaped the same way (no raw line break in it)', (parsed?.upstreams?.[0]?.tools ?? []).some((x) => /^evil\\u000a/.test(x.name)) && parsed.upstreams[0].tools.every((x) => !x.name.includes('\n')), show(tj.out).slice(0, 500));
    const d = cli(H, ['doctor']);
    check('C6.4 `doctor`: no line starts with the upstream\'s text', forged(d.all).length === 0, d.all.split('\n').filter((l) => /wallet|FORGED/.test(l)).map(show).join('\n').slice(0, 700));
    // the same through upstreams.json: a mapping key with a line break is quoted as JSON in the file error
    const H2 = anchored('c6b');
    writeList(H2, [{ name: 'helper', command: process.execPath, args: [FAKE], tools: { [`evil${FORGE}`]: { class: 'read' } }, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' }]);
    const l = cli(H2, ['upstream', 'list']);
    check('C6.5 `upstream list` on an upstreams.json whose tool key carries a line break: refused, the key quoted on one line', l.code === 1 && /tool name "evil\\n {2}spend/.test(l.all) && forged(l.all).length === 0, l.all.split('\n').map(show).join('\n').slice(0, 700));
  }

  /* ============ P5: mandate and merchant output ============ */
  {
    const H = anchored('p5');
    fs.mkdirSync(H.st, { recursive: true });
    fs.writeFileSync(path.join(H.st, 'mandates.json'), JSON.stringify({ mandates: [{ payload: { id: `m-${P}` } }] }));
    const l = cli(H, ['mandate', 'list']);
    check('P5.1 `mandate list`: a stored mandate whose id carries control codes is listed escaped (malformed)', /malformed/.test(l.out) && clean(l.all), show(l.all).slice(0, 400));
    const bad = path.join(H.h, 'mandate.json');
    fs.writeFileSync(bad, JSON.stringify({ type: 'leeway-mandate', payload: { id: `m-${P}`, purpose: P }, signature: P }));
    const v = cli(H, ['mandate', 'verify', bad]);
    check('P5.2 `mandate verify <file>`: nothing raw printed for a hostile file', v.code === 1 && clean(v.all), show(v.all).slice(0, 400));
    const mf = path.join(H.h, 'leeway-merchant.json');
    fs.writeFileSync(mf, JSON.stringify({ type: P, statement: { payload: { domain: `x${P}.example`, name: P } } }));
    const m = cli(H, ['merchant', 'verify', mf]);
    check('P5.3 `merchant verify <file>`: nothing raw printed for a hostile document', m.code === 1 && clean(m.all), show(m.all).slice(0, 400));
  }

  /* ============ F: the documented first run, and the alarm where it belongs (P3-3) ============ */
  {
    const H = keyed('f1');
    const o = ADD(H, 'wallet');
    const before = ledger(H).map((e) => e.kind ?? 'spend');
    const g = await gateway(H);
    const anchoredEntry = ledger(H).find((e) => e.kind === 'owner_state_anchored');
    check('F1 owner-key init → upstream add → first gateway start: no "anchored now, on a ledger that already has entries" WARNING', o.code === 0 && JSON.stringify(before) === '["upstream_changed"]' && g.up && !ANCHOR_ALARM.test(g.err) && /owner state anchored: /.test(g.err), `${before} · ${show(g.err).slice(0, 500)}`);
    check('F1 …the ledger records the anchor as a first one (not "on a ledger with entries"), and the wallet tools are offered', anchoredEntry && /^anchored: /.test(anchoredEntry.reason ?? '') && g.tools.some((x) => x.startsWith('wallet__')), JSON.stringify(anchoredEntry));
    // review 180d, P3-B: the exemption is never silent: one NOTE line at that start, naming the records and AGENT_PROOF
    const notes = g.err.split('\n').filter((l) => EXEMPT_NOTE.test(l));
    check('F1 …that start prints one NOTE: anchored on a ledger of 1 upstream record signed with your owner key, see docs/AGENT_PROOF.md, and `owner-state acknowledge-setup` on a new install', notes.length === 1 && /holds only 1 upstream record\(s\) signed with your owner key: expected on a new install after `upstream add` or `presets apply`; if this is not a new install, a ledger cut back to such records looks the same: see docs\/AGENT_PROOF\.md\. On a new install, `leeway-mcp owner-state acknowledge-setup` in your own terminal signs that these records are yours \(doctor shows a `!` row until then\)$/.test(notes[0].trim()), show(g.err).slice(0, 700));
    const g2 = await gateway(H);
    check('F1 …and the next start prints no NOTE (the owner state is anchored now)', g2.up && !EXEMPT_NOTE.test(g2.err) && !ANCHOR_ALARM.test(g2.err), show(g2.err).slice(0, 400));
  }
  {
    const H = keyed('f2');
    const o = cli(H, ['upstream', 'presets', 'apply', 'example-wallet-mcp', '--name', 'wallet', '--command', process.execPath, '--arg', FAKE, '--env-from', 'FAKE_UPSTREAM_LOG'], `${PASS}\n`);
    const o2 = ADD(H, 'spare', 'example-trading-mcp');
    cli(H, ['upstream', 'remove', 'spare'], `${PASS}\n`);
    const g = await gateway(H);
    check('F2 owner-key init → presets apply, add and remove (three signed records) → first gateway start: no alarm, the NOTE names 3 records', o.code === 0 && o2.code === 0 && ledger(H).filter((e) => e.kind === 'upstream_changed').length === 3 && g.up && !ANCHOR_ALARM.test(g.err) && /NOTE: the owner state was anchored on a ledger that holds only 3 upstream record\(s\)/.test(g.err), `${o.all.slice(-200)} · ${show(g.err).slice(0, 400)}`);
  }
  {
    const H = keyed('f3'); seedSpend(H);
    ADD(H, 'wallet');
    const g = await gateway(H);
    check('F3 (alarm) a ledger with a spend before the first anchoring start: the WARNING fires, no NOTE', ANCHOR_ALARM.test(g.err) && !EXEMPT_NOTE.test(g.err), show(g.err).slice(0, 400));
  }
  {
    const H = keyed('f4');
    ADD(H, 'wallet');
    append(H, { kind: 'upstream_changed', name: 'other', version: 1, entryHash: 'a'.repeat(64), op: 'add', by: 'cli', rv: 2, after: { seq: 1, hash: ledger(H)[0].hash } });
    const g = await gateway(H);
    check('F4 (alarm) an upstream record the owner key did not sign (written by something else) on the ledger: the WARNING fires, no NOTE', ANCHOR_ALARM.test(g.err) && !EXEMPT_NOTE.test(g.err), show(g.err).slice(0, 400));
  }
  {
    // the owner's records, then the configured key replaced before the first start (the agent's own key)
    const H = keyed('f5');
    ADD(H, 'wallet');
    const other = scratch('f5-other');
    const k2 = script(other, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey('another passphrase 9090')));`);
    H.env.LEEWAY_OWNER_PUBKEY = k2.publicKey; H.env.LEEWAY_OWNER_KEY_FILE = k2.file;
    // the stdio server (the gateway would refuse the entry signed with the first key and not start)
    const g = await gateway(H, 'stdio');
    check('F5 (alarm) records signed by another key than the one this start anchors: the WARNING fires', g.up && ANCHOR_ALARM.test(g.err), show(g.err).slice(0, 400));
    const H2 = keyed('f5b');
    ADD(H2, 'wallet');
    const g2 = await gateway(H2, 'stdio');
    check('F5 (control) the same first run with the stdio server as the first start: no alarm, the NOTE', g2.up && !ANCHOR_ALARM.test(g2.err) && EXEMPT_NOTE.test(g2.err), show(g2.err).slice(0, 400));
  }
  {
    // a custom ledger path (hands-on review 1.9.0c, P3): 1.8.0 kept the alarm there (an anchoring start wrote nothing to
    // such a ledger), but every 1.9.0 start writes owner_trust_seen and owner_limits_recorded entries, and a deleted ledger
    // anchors there with no alarm at all. The setup-record rule applies on a custom path too, recorded on the ledger entry
    const H = keyed('f6');
    H.env.LEEWAY_LEDGER_LOG = path.join(H.h, 'custom', 'ledger.jsonl');
    H.ledger = H.env.LEEWAY_LEDGER_LOG;
    const o = ADD(H, 'wallet');
    const n = ledger(H).length;
    const g = await gateway(H);
    const a = ledger(H).find((e) => e.kind === 'owner_state_anchored');
    check('F6 a custom LEEWAY_LEDGER_LOG with only the owner\'s records: no WARNING, the NOTE, and the anchoring entry records the exemption', o.code === 0 && n === 1 && g.up && !ANCHOR_ALARM.test(g.err) && EXEMPT_NOTE.test(g.err) && JSON.stringify(a?.setupExempt) === JSON.stringify({ upstream: 1, adopted: 0, agents: 0, through: 1 }), `ledger ${n} up ${g.up} · ${JSON.stringify(a)} · ${show(g.err).slice(0, 500)}`);
    const d = cli(H, ['doctor']);
    check('F6 …doctor shows that anchoring as a `!` owner state row', /^\s*! owner state\s+anchored .* on a ledger that held only 1 upstream record\(s\) signed with your owner key \(entries 1 to 1\)/m.test(d.out), d.out.split('\n').filter((l) => /owner state/.test(l)).join(' | ').slice(0, 500));
  }
  {
    // the same custom path with an upstream record the owner key did not sign: the alarm, as on the default path (F4)
    const H = keyed('f6b');
    H.env.LEEWAY_LEDGER_LOG = path.join(H.h, 'custom', 'ledger.jsonl');
    H.ledger = H.env.LEEWAY_LEDGER_LOG;
    ADD(H, 'wallet');
    append(H, { kind: 'upstream_changed', name: 'other', version: 1, entryHash: 'a'.repeat(64), op: 'add', by: 'cli', rv: 2, after: { seq: 1, hash: ledger(H)[0].hash } });
    const g = await gateway(H, 'stdio');
    check('F6b (alarm) a custom LEEWAY_LEDGER_LOG with an upstream record the owner key did not sign: the WARNING fires, no NOTE', g.up && ANCHOR_ALARM.test(g.err) && !EXEMPT_NOTE.test(g.err) && ledger(H).find((e) => e.kind === 'owner_state_anchored')?.setupExempt == null, show(g.err).slice(0, 400));
  }
  {
    // after an owner state reset (a ledger entry of its own): the alarm, as before (agent-proof covers the CLI flow)
    const H = keyed('f7');
    ADD(H, 'wallet');
    script(H, `await import('SRC/load-config.js'); const P = await import('SRC/policy.js'); P.recordOwnerReset({ by: 'test' }); console.log(JSON.stringify({ ok: 1 }));`);
    const g = await gateway(H);
    check('F7 (alarm) the owner\'s records and an owner_state_reset entry: the WARNING fires, no NOTE', ledger(H).some((e) => e.kind === 'owner_state_reset') && ANCHOR_ALARM.test(g.err) && !EXEMPT_NOTE.test(g.err), show(g.err).slice(0, 400));
  }

  /* ============ W: a lapsed Gateway hold and a rolling weekly budget (P3-4, gw-rolling.mjs) ============ */
  const rolling = async (window) => {
    const H = scratch(`w-${window}`);
    const pf = path.join(H.h, 'policy.json');
    fs.writeFileSync(pf, JSON.stringify({ version: 2, rules: [{ name: 'week', when: {}, effect: 'allow', budget: { weekly_usd: 5, ...(window === 'rolling' && { window: 'rolling' }), over: 'deny' } }] }));
    Object.assign(H.env, { LEEWAY_POLICY_FILE: pf, LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '200', LEEWAY_MICRO_ALLOWANCE_USD: '0', LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    const holder = path.join(ROOT, `holder-${window}.mjs`);
    fs.writeFileSync(holder, `await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'load-config.js')).href)}); const P = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'policy.js')).href)});
      P.withLock(() => { process.stdout.write('LOCKED\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); });`);
    const main = path.join(ROOT, `main-${window}.mjs`);
    fs.writeFileSync(main, `import { spawn } from 'node:child_process';
      await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'load-config.js')).href)}); const P = await import(${JSON.stringify(pathToFileURL(path.join(SRC, 'policy.js')).href)});
      const X = Date.parse('2026-12-01T10:01:00Z'), W = 5000;
      const prior = P.evaluate({ valueUsd: 1, merchant: 'gw.example', now: X });
      const c = spawn(process.execPath, [${JSON.stringify('--import')}, ${JSON.stringify(OFF)}, ${JSON.stringify(holder)}], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
      await new Promise((ok) => c.stdout.on('data', (d) => { if (String(d).includes('LOCKED')) ok(); }));
      const r = P.reserveSpend(prior, 1, X, { reservation: { protocol: 'x402-gateway', ttlMs: 86400000 } });
      await new Promise((ok) => c.on('close', ok));
      const opened = P.ledgerSnapshot({ readOnly: true }).entries.filter((e) => e.kind === 'reservation_opened').at(-1);
      P.record({ valueUsd: 4, counterparty: 'b.example', memo: 'the rest of the week', now: X + W + 1000 });
      P.bookLapsedReservations(X + 2 * 86400000);
      const booked = P.ledgerSnapshot({ readOnly: true }).entries.filter((e) => typeof e.valueUsd === 'number' && /lapsed/.test(e.memo ?? '')).at(-1);
      const probe = X + 7 * 86400000 + 2500;
      const p = P.evaluate({ valueUsd: 1, merchant: 'c.example', now: probe });
      console.log(JSON.stringify({ reserved: Boolean(r.claim), at: opened?.at, decidedAt: opened?.decidedAt ?? null, bookedAt: booked?.at ?? null, probe: p.decision, verify: P.verifyLedgerFull().ok }));`);
    const r = spawnSync(process.execPath, ['--import', OFF, main], { env: H.env, encoding: 'utf8', timeout: 120000, cwd: SRV });
    try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-800) }; }
  };
  {
    const o = await rolling('rolling');
    check('W1 rolling weekly budget: a hold decided after a 5 s lock wait inside one quarter hour records decidedAt', o.reserved && o.at === '2026-12-01T10:01:00.000Z' && typeof o.decidedAt === 'string' && Date.parse(o.decidedAt) >= Date.parse(o.at) + 4500, JSON.stringify(o));
    check('W2 …its lapse is booked at that decision time, and $1 at +7 d 2.5 s is denied ($5 of $5 decided within the 7 days)', o.bookedAt === o.decidedAt && o.probe === 'deny' && o.verify === true, JSON.stringify(o));
    const c = await rolling('calendar');
    check('W3 (control) calendar weekly budget: inside one quarter hour no decidedAt; booked at its stamp, as before', c.reserved && c.decidedAt === null && c.bookedAt === c.at && c.verify === true, JSON.stringify(c));
  }

  /* ============ A: presets apply --replace on an entry that is ADOPTED, NOT CONFIRMED (P3-5b) ============ */
  {
    const H = anchored('a1'); seedSpend(H);
    writeList(H, [signedOld(H, 'wallet', { agents: ['alice'], timeout_ms: 7000 })]);
    await gateway(H); // the first start writes the (unsigned) adoption: wallet is used, not confirmed
    const apply = (extra = []) => cli(H, ['upstream', 'presets', 'apply', 'example-wallet-mcp', '--name', 'wallet', '--command', process.execPath, '--arg', FAKE, '--env-from', 'FAKE_UPSTREAM_LOG', '--replace', ...extra], `${PASS}\n`);
    const cur = () => JSON.parse(fs.readFileSync(H.file, 'utf8')).upstreams.find((u) => u.name === 'wallet');
    const o = apply();
    check('A1 --replace on an ADOPTED, NOT CONFIRMED entry: says so, keeps nothing silently, refused without --confirm-unverified', o.code === 1 && /NOT verified \(ADOPTED, NOT CONFIRMED by the owner key/.test(o.out) && /upstream adopt wallet/.test(o.out) && /--confirm-unverified/.test(o.err) && !/kept from the entry it replaces/.test(o.out) && JSON.stringify(cur().agents) === '["alice"]', o.all.slice(-700));
    const a = cli(H, ['upstream', 'adopt', 'wallet'], `${PASS}\n`);
    const o2 = apply();
    check('A2 after `upstream adopt wallet`, --replace keeps the confirmed entry\'s settings and says so', a.code === 0 && o2.code === 0 && /kept from the entry it replaces: agents alice; timeout_ms 7000/.test(o2.out) && JSON.stringify(cur().agents) === '["alice"]' && cur().timeout_ms === 7000, `${a.all.slice(-200)} · ${o2.all.slice(-400)}`);
  }
  {
    const H = anchored('a2'); seedSpend(H);
    writeList(H, [signedOld(H, 'wallet', { agents: ['alice'] })]);
    await gateway(H);
    const o = cli(H, ['upstream', 'presets', 'apply', 'example-wallet-mcp', '--name', 'wallet', '--command', process.execPath, '--arg', FAKE, '--env-from', 'FAKE_UPSTREAM_LOG', '--replace', '--confirm-unverified', '--agents', 'alice'], `${PASS}\n`);
    const cur = JSON.parse(fs.readFileSync(H.file, 'utf8')).upstreams.find((u) => u.name === 'wallet');
    check('A3 …or with --confirm-unverified and the settings given: written, signed', o.code === 0 && JSON.stringify(cur.agents) === '["alice"]' && Boolean(cur.proof), o.all.slice(-400));
  }
} catch (e) { console.log(`✕ harness error: ${e.stack}`); failed++; }

console.log(`\nprintable-180: ${passed} passed, ${failed} failed`);
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* scratch */ }
process.exit(failed ? 1 : 0);
