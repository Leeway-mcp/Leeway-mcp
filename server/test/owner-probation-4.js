// Owner probation (1.9.0) with the 1.8.0 gateway holds and upstream records. A spend call the gateway holds although it
// read an amount (a transfer whose mapping reads no payee, a payee Leeway cannot screen) is held because Leeway cannot see
// who is paid: its priced amount does not bound it. While approvals are bounded by probation it is unpriced
// (mcpgateway.js passes `unbounded` to execute.js gate): recorded with `unpriced: true` in approval_requested and refused
// at use when approved with the key on probation. A confirmed owner key decides it as in 1.8.0. An entry applied with the
// key on probation is recorded in the ledger (upstream_changed) and used made stricter (every tool held).
//
// In-process gateway (mcpgateway.js createGateway) with the mock wallet upstream (test/fixtures/mock-wallet-upstream.mjs),
// as test/roster-chain.js does. Offline; every install has its own scratch HOME with the default state paths.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { anchorDirs } from '../src/anchorstore.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-probation4-'));
const SRC = path.resolve('src');
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const MOCKUP = path.resolve('test/fixtures/mock-wallet-upstream.mjs');
const PASS = 'correct horse battery staple';
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE' && k !== 'MOCK_UPSTREAM_LOG'));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), log: path.join(h, 'upstream-calls.jsonl'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', TG_MOCK_STATE: path.join(h, 'tg-mock.json'), LEEWAY_UPSTREAMS_FILE: path.join(h, '.leeway-mcp', 'upstreams.json'), MOCK_UPSTREAM_LOG: path.join(h, 'upstream-calls.jsonl'), ...extra } };
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env, encoding: 'utf8', timeout: 90000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
const cli = (env, ...args) => spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', ...args], { env, encoding: 'utf8', timeout: 90000, input: '' });
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'owner-probation-4', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, budget: JSON.parse(r.content[0].text) };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
}
const makeKey = (H) => script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);
const ledgerLines = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const calls = (H, tool) => { try { return fs.readFileSync(H.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.tool === tool); } catch { return []; } };
// probation: a first start with no key and no Telegram, then a key pinned (adopted unconfirmed); confirmed: the key
// pinned before the first start
async function probationHome(name) {
  const H = scratch(name);
  await serve(H.env);
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  H.s = await serve(H.pin);
  return H;
}
async function confirmedHome(name) {
  const H = scratch(name);
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  H.s = await serve(H.pin);
  return H;
}
const APPLY = `
  const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js'); const PR = await import('SRC/probation.js');
  const W = await import('SRC/owner.js'); const P = await import('SRC/policy.js');
  T.applyOwnerStateWithTrust(O.evaluateOwnerState());
  const out = { onProbation: PR.onProbation(), label: PR.ownerTrustNow()?.label ?? null };
`;
// one gateway call held, approved with the owner key, then retried with the approval: what the gateway answered each time.
// The entry is given to the gateway as the preset maps it (not made stricter), so the gateway's own hold is what is tested.
// Its description names the preset, as `presets apply` writes it, so the preset's documented inputs count (1.9.0: every
// field of a spend tool is read or vouched for, gateway presets R5/R6).
const HELD = (preset, tool, args) => `${APPLY}
  const G = await import('SRC/mcpgateway.js'); const U = await import('SRC/upstreams.js'); const A = await import('SRC/approvals.js');
  const entry = { name: 'w', description: ${JSON.stringify(`preset ${preset}`)}, command: process.execPath, args: [${JSON.stringify(MOCKUP)}, ${JSON.stringify(preset)}], env_from: ['MOCK_UPSTREAM_LOG'], tools: U.readPreset(${JSON.stringify(preset)}).tools };
  const gw = await G.createGateway({ upstreams: [entry] });
  const dec = (x) => x?._meta?.[G.META_DECISION] ?? null;
  const txt = (x) => String(x?.content?.[0]?.text ?? '');
  const first = await gw.handleCall(${JSON.stringify(`w__${tool}`)}, ${JSON.stringify(args)});
  out.first = dec(first); out.firstText = txt(first).slice(0, 600);
  const id = out.first?.approval_id ?? null;
  out.id = id;
  if (id) {
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    try { out.decided = A.decide(id, 'approve', 'cli', { signer: key })?.status; } catch (e) { out.decided = 'ERR ' + e.message.slice(0, 200); }
    const again = await gw.handleCall(${JSON.stringify(`w__${tool}`)}, ${JSON.stringify(args)}, { [G.META_APPROVAL]: id });
    out.again = dec(again); out.againText = txt(again).slice(0, 600); out.forwarded = Boolean(again?._meta?.[G.META_FORWARDED]);
  }
  await gw.close();
  console.log(JSON.stringify(out));`;
const requestOf = (H, id) => ledgerLines(H).find((e) => e.kind === 'approval_requested' && e.approval === id) ?? null;

const X402 = { wallet_id: 'w1', endpoint_url: 'https://pay.example/item', max_price_usdc: 0.5, method: 'GET' };
const ENS = { recipient: 'alice.base.eth', amount: '0.5', asset: 'USDC', chain: 'base' };

/* ---------- probation: a payee-less transfer is held and unpriced; the key's approval does not count ---------- */
{
  const H = await probationHome('p-nopayee');
  check('setup: the pinned key is on probation', H.s.budget?.owner?.probation === true, JSON.stringify(H.s.budget?.owner ?? H.s.err.slice(-300)));
  const r = script(H.pin, HELD('circle-agent-stack-mcp', 'circle_x402_pay', X402));
  const req = requestOf(H, r.id);
  check('probation: circle_x402_pay of 0.5 USDC (no payee read) waits for the owner (the 1.8.0 hold), nothing forwarded at first', r.onProbation === true && r.first?.leeway === 'needs_approval' && /reads no payee for this tool/.test(r.firstText), JSON.stringify(r).slice(0, 400));
  check('probation: its approval request is recorded unpriced in the ledger (approval_requested unpriced: true), with the amount it read', req?.unpriced === true && req?.usd === 0.5, JSON.stringify(req));
  check('probation: approved with the key on probation and retried: blocked (its value has no bound), nothing reached the upstream', r.decided === 'approved' && r.again?.leeway === 'blocked' && /could not be priced[^]*who is paid/.test(r.againText) && !r.forwarded && calls(H, 'circle_x402_pay').length === 0, JSON.stringify({ decided: r.decided, again: r.again, t: r.againText.slice(0, 300), n: calls(H, 'circle_x402_pay').length }));
}

/* ---------- probation: a payee Leeway cannot screen (a name) is held and unpriced too ---------- */
{
  const H = await probationHome('p-name');
  const r = script(H.pin, HELD('coinbase-wallet-mcp', 'send', ENS));
  const req = requestOf(H, r.id);
  check('probation: Coinbase send of 0.5 USDC to a name waits (the payee is a name), requested unpriced', r.first?.leeway === 'needs_approval' && /the payee is a name; Leeway cannot screen it/.test(r.firstText) && req?.unpriced === true, JSON.stringify({ first: r.first, req }).slice(0, 400));
  check('probation: approved with the key and retried: blocked, nothing forwarded', r.decided === 'approved' && r.again?.leeway === 'blocked' && !r.forwarded && calls(H, 'send').length === 0, JSON.stringify({ decided: r.decided, again: r.again, n: calls(H, 'send').length }));
}

/* ---------- probation: a spend the 1.8.0 gateway reads only in part keeps a dollar figure, but it bounds nothing ---------- */
// The 1.8.0 red-team fixes hold a spend whose payee could not be read (re-test N1: its stablecoin value kept for the limits)
// and one whose asset is a token address Leeway does not know (round 3, R3-4: counted at one dollar a unit). Neither figure
// bounds what leaves, so on probation both are unpriced like every other gateway hold
for (const [tag, what, args, re, usd] of [
  ['p-nopayee-read', 'no payee read', { amount: '0.5', asset: 'USDC', chain: 'base' }, /the payee \(recipient\) could not be read; a human decides/, 0.5],
  ['p-assumed', 'an unknown token address, counted at $1 a unit', { recipient: '0x1111111111111111111111111111111111111111', amount: '3', asset: '0x2222222222222222222222222222222222222222', chain: 'base' }, /counted as US dollars, one per unit[^]*a human decides/, 3],
]) {
  const H = await probationHome(tag);
  const r = script(H.pin, HELD('coinbase-wallet-mcp', 'send', args));
  const req = requestOf(H, r.id);
  check(`probation: Coinbase send read in part (${what}) waits for the owner, requested unpriced with the figure it counted`, r.onProbation === true && r.first?.leeway === 'needs_approval' && re.test(r.firstText) && req?.unpriced === true && req?.usd === usd, JSON.stringify({ first: r.first, t: r.firstText.slice(0, 300), req }).slice(0, 500));
  check(`probation: ... approved with the key on probation and retried: blocked, nothing forwarded`, r.decided === 'approved' && r.again?.leeway === 'blocked' && !r.forwarded && calls(H, 'send').length === 0, JSON.stringify({ decided: r.decided, again: r.again, n: calls(H, 'send').length }));
}

/* ---------- probation control: a priced transfer to an address under the limits is not held and passes ---------- */
{
  const H = await probationHome('p-control');
  const r = script(H.pin, `${APPLY}
    const G = await import('SRC/mcpgateway.js'); const U = await import('SRC/upstreams.js');
    const entry = { name: 'w', description: 'preset coinbase-wallet-mcp', command: process.execPath, args: [${JSON.stringify(MOCKUP)}, 'coinbase-wallet-mcp'], env_from: ['MOCK_UPSTREAM_LOG'], tools: U.readPreset('coinbase-wallet-mcp').tools };
    const gw = await G.createGateway({ upstreams: [entry] });
    const res = await gw.handleCall('w__send', { recipient: '0x1111111111111111111111111111111111111111', amount: '3', asset: 'USDC', chain: 'base' });
    out.forwarded = Boolean(res?._meta?.[G.META_FORWARDED]); out.text = String(res?.content?.[0]?.text ?? '').slice(0, 200);
    await gw.close(); console.log(JSON.stringify(out));`);
  check('probation control: Coinbase send of 3 USDC to an address (under $5): forwarded, nothing requested', r.onProbation === true && r.forwarded === true && calls(H, 'send').length === 1 && !ledgerLines(H).some((e) => e.kind === 'approval_requested'), JSON.stringify(r).slice(0, 300));
}

/* ---------- a confirmed owner key: the payee-less transfer is held and the owner's approval counts (1.8.0) ---------- */
{
  const H = await confirmedHome('c-nopayee');
  const r = script(H.pin, HELD('circle-agent-stack-mcp', 'circle_x402_pay', X402));
  const req = requestOf(H, r.id);
  check('confirmed key: circle_x402_pay (no payee read) still waits for the owner', r.onProbation === false && r.label === 'confirmed' && r.first?.leeway === 'needs_approval' && /reads no payee for this tool/.test(r.firstText), JSON.stringify(r).slice(0, 400));
  check('confirmed key: requested priced (no unpriced mark), at the amount it read', req && req.unpriced !== true && req.usd === 0.5, JSON.stringify(req));
  check('confirmed key: approved and retried: forwarded once with the exact arguments', r.decided === 'approved' && r.forwarded === true && calls(H, 'circle_x402_pay').length === 1 && JSON.stringify(calls(H, 'circle_x402_pay')[0].args) === JSON.stringify(X402), JSON.stringify({ decided: r.decided, again: r.again, t: String(r.againText).slice(0, 200), n: calls(H, 'circle_x402_pay').length }));
}

/* ---------- probation with the upstream records: a preset applied with the key is recorded and used stricter ---------- */
{
  const H = await probationHome('p-preset');
  const ap = cli(H.pin, 'upstream', 'presets', 'apply', 'circle-agent-stack-mcp', '--name', 'circle', '--command', process.execPath, '--arg', MOCKUP, '--arg', 'circle-agent-stack-mcp', '--env-from', 'MOCK_UPSTREAM_LOG');
  // the CLI asks for the passphrase on a terminal; when it cannot, the entry is signed in a script as `upstream add` does
  let signedVia = 'cli';
  if (ap.status !== 0) {
    signedVia = 'script';
    const s = script(H.pin, `${APPLY}
      const U = await import('SRC/upstreams.js');
      const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
      const e = U.addUpstream({ name: 'circle', command: process.execPath, args: [${JSON.stringify(MOCKUP)}, 'circle-agent-stack-mcp'], env_from: ['MOCK_UPSTREAM_LOG'], tools: U.readPreset('circle-agent-stack-mcp').tools }, { signer: key });
      out.signed = Boolean(e.entry.proof); console.log(JSON.stringify(out));`);
    check('setup: the circle entry is signed with the key on probation', s.signed === true, JSON.stringify(s).slice(0, 300));
  }
  const rec = ledgerLines(H).filter((e) => e.kind === 'upstream_changed' && e.name === 'circle');
  check(`probation: applying the entry with the key records it in the ledger (upstream_changed v1, signed via ${signedVia})`, rec.length === 1 && rec[0].version === 1 && /^[0-9a-f]{64}$/.test(rec[0].entryHash), JSON.stringify(rec).slice(0, 300));
  const r = script(H.pin, `${APPLY}
    const U = await import('SRC/upstreams.js');
    const L = U.loadUpstreams(process.env);
    const e = L.upstreams.find((x) => x.name === 'circle');
    out.refused = L.refused; out.probation = e?.probation === true; out.classes = e ? Object.fromEntries(Object.entries(e.tools).map(([n, s]) => [n, s.class])) : null;
    console.log(JSON.stringify(out));`);
  check('probation: the recorded entry is usable (the ledger record matches) and made stricter: every mapped tool holds, deny stays deny', r.probation === true && (r.refused ?? []).length === 0 && r.classes?.circle_x402_pay === 'hold' && r.classes?.circle_transfer_usdc === 'hold' && Object.values(r.classes).every((c) => c === 'hold' || c === 'deny'), JSON.stringify(r).slice(0, 400));
  // hands-on review 1.9.0c, P3: doctor reports the mapping the gateway enforces on probation (every mapped tool hold,
  // deny stays deny), with the signed counts beside it and a `!` row, never the signed mapping alone
  const hold = Object.values(r.classes ?? {}).filter((c) => c === 'hold').length, deny = Object.values(r.classes ?? {}).filter((c) => c === 'deny').length;
  {
    const d = cli(H.pin, 'doctor');
    const row = d.stdout.split('\n').find((l) => /mcp spend firewall\s+upstream circle \(/.test(l)) ?? '';
    check(`probation: doctor shows the mapping in force (0 spend, 0 read, ${hold} hold, ${deny} deny), the signed one only beside it, and a \`!\` row`, hold > 0 && row.includes(`mapping: 0 spend, 0 read, ${hold} hold, ${deny} deny (on probation; as signed: `) && /^\s*! mcp spend firewall\s+upstream circle: the owner key that signed this mapping is on probation, so the gateway forwards no call of it/m.test(d.stdout), row || d.stdout.slice(-600));
  }
}

/* ---------- setup before the first start: agents and upstreams recorded first do not make the ledger "used" ---------- */
// 1.8.0 records upstream changes in the ledger, and `agents add` records agents there; an owner who sets them up before
// Leeway's first start (the documented gateway quickstart) wrote ledger entries before the owner state was anchored. 1.9.0
// treats an anchor on a used ledger as an owner state started over (on probation, bounded by the defaults), so these
// setup records must not count (found through mcp-spend-firewall-hardening).
const ownerLines = (H) => { try { return fs.readFileSync(path.join(H.d, 'ledger.owner.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
{
  const H = scratch('setup-first');
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s = script(H.pin, `
    const W = await import('SRC/owner.js'); const U = await import('SRC/upstreams.js'); const AG = await import('SRC/agents.js');
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    const e = U.addUpstream({ name: 'circle', command: process.execPath, args: [${JSON.stringify(MOCKUP)}, 'circle-agent-stack-mcp'], env_from: ['MOCK_UPSTREAM_LOG'], tools: U.readPreset('circle-agent-stack-mcp').tools }, { signer: key });
    let agent = null; try { agent = Boolean(AG.addAgent('bot', { profile: 'payments' }, { signer: key })); } catch (x) { agent = 'ERR ' + String(x.message).slice(0, 160); }
    console.log(JSON.stringify({ signed: Boolean(e.entry.proof), agent }));`);
  const before = ledgerLines(H).map((e) => e.kind);
  H.s = await serve(H.pin);
  const anchor = ownerLines(H).find((r) => r.kind === 'anchor');
  check('setup first: the owner key, an upstream and an agent recorded before the first start', s.signed === true && s.agent === true && before.includes('upstream_changed') && before.includes('agent_added'), JSON.stringify({ s, before }).slice(0, 300));
  check('setup first: the first start anchors a fresh state folder (not "on a ledger that already had entries"), the key confirmed (first start), no probation', anchor && anchor.onUsedLedger !== true && H.s.budget?.owner?.label === 'confirmed' && H.s.budget?.owner?.via === 'first-start' && H.s.budget?.owner?.probation !== true, JSON.stringify({ onUsed: anchor?.onUsedLedger, owner: H.s.budget?.owner ?? H.s.err.slice(-300) }).slice(0, 400));
  // 1.8.0's first-start rule with an owner key (review 180d P3-B): that start says so in one NOTE line, naming both kinds
  const notes = (H.s.err ?? '').split('\n').filter((l) => /NOTE: the owner state was anchored on a ledger that holds only/.test(l));
  check('setup first: one NOTE names the signed upstream record and the agent record', notes.length === 1 && /holds only 1 upstream record\(s\) signed with your owner key and 1 agent setup record\(s\): expected on a new install after `upstream add` or `presets apply`, and `agents add`;/.test(notes[0]), JSON.stringify(notes).slice(0, 400));
  // hands-on review 1.9.0c, P3: the exemption leaves a lasting trace, the anchoring ledger entry, and doctor shows it as a
  // `!` row (a new install and a ledger cut back to its setup records look the same)
  const ae = ledgerLines(H).find((e) => e.kind === 'owner_state_anchored');
  check('setup first: the owner_state_anchored entry records the exemption (1 upstream, 1 agent, 0 adoptions, through entry 2)', JSON.stringify(ae?.setupExempt) === JSON.stringify({ upstream: 1, adopted: 0, agents: 1, through: 2 }) && /^[0-9a-f]{64}$/.test(ae?.target ?? ''), JSON.stringify(ae));
  const d = cli(H.pin, 'doctor');
  check('setup first: doctor shows the exempt anchoring as a `!` owner state row', /^\s*! owner state\s+anchored .* on a ledger that held only 1 upstream record\(s\) signed with your owner key and 1 agent setup record\(s\) \(entries 1 to 2\), so it counted as a new install's first start/m.test(d.stdout), d.stdout.split('\n').filter((l) => /owner state/.test(l)).join(' | ').slice(0, 500));
}
{
  // hands-on review 1.9.0c, P3 (drv/s4 c): a custom LEEWAY_LEDGER_LOG with an owner key: `owner-key init`, `agents add`,
  // first start. 1.8.0 kept the alarm on a custom path, which put this documented order on probation for good while a
  // deleted ledger anchored with no alarm at all; the setup-record rule applies there too now, and is recorded the same
  const H = scratch('custom-setup-first');
  const L = path.join(H.h, 'custom', 'ledger.jsonl');
  H.env.LEEWAY_LEDGER_LOG = L;
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s = script(H.pin, `const W = await import('SRC/owner.js'); const AG = await import('SRC/agents.js'); let agent = null; try { agent = Boolean(AG.addAgent('bot', { profile: 'payments' }, { signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) })); } catch (x) { agent = 'ERR ' + String(x.message).slice(0, 160); } console.log(JSON.stringify({ agent }));`);
  const lines = () => { try { return fs.readFileSync(L, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const before = lines().map((e) => e.kind);
  H.s = await serve(H.pin);
  const owner = (() => { try { return fs.readFileSync(path.join(H.h, 'custom', 'ledger.owner.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } })();
  const anchor = owner.find((r) => r.kind === 'anchor');
  check('custom path: `agents add` before the first start records only an agent', s.agent === true && JSON.stringify(before) === '["agent_added"]', JSON.stringify({ s, before }));
  check('custom path: the first start anchors a fresh state folder, the key confirmed (first start), no probation, no "already has entries" WARNING', anchor && anchor.onUsedLedger !== true && H.s.budget?.owner?.label === 'confirmed' && H.s.budget?.owner?.probation !== true && !/anchored now, on a ledger that already has entries/.test(H.s.err), JSON.stringify({ onUsed: anchor?.onUsedLedger, owner: H.s.budget?.owner ?? null, err: H.s.err.slice(-300) }).slice(0, 500));
  check('custom path: that start prints the one NOTE', (H.s.err.match(/NOTE: the owner state was anchored on a ledger that holds only 1 agent setup record\(s\): expected on a new install after `agents add`;/g) ?? []).length === 1, H.s.err.slice(-500));
  const ae = lines().find((e) => e.kind === 'owner_state_anchored');
  check('custom path: the ledger records the exempt anchoring (no head on a custom path)', JSON.stringify(ae?.setupExempt) === JSON.stringify({ upstream: 0, adopted: 0, agents: 1, through: 1 }) && ae.target == null, JSON.stringify(ae));
  const d = cli(H.pin, 'doctor');
  check('custom path: doctor shows the `!` row for it', /^\s*! owner state\s+anchored .* on a ledger that held only 1 agent setup record\(s\) \(entries 1 to 1\)/m.test(d.stdout), d.stdout.split('\n').filter((l) => /owner state/.test(l)).join(' | ').slice(0, 500));
  const s2 = await serve(H.pin);
  check('custom path: the next start prints no NOTE and no WARNING about the anchor', s2.budget?.owner?.label === 'confirmed' && !/NOTE: the owner state was anchored on a ledger/.test(s2.err) && !/anchored now, on a ledger/.test(s2.err), s2.err.slice(-300));
}
{
  // control: a custom path whose ledger has another entry before the first start is still a used ledger
  const H = scratch('custom-used');
  H.env.LEEWAY_LEDGER_LOG = path.join(H.h, 'custom', 'ledger.jsonl');
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const r = script(H.pin, `const W = await import('SRC/owner.js'); const AG = await import('SRC/agents.js'); AG.addAgent('bot', { profile: 'payments' }, { signer: W.unlockOwnerKey(${JSON.stringify(PASS)}) }); const P = await import('SRC/policy.js'); P.recordEvent('policy_denied', { tool: 'pay', reasons: ['test'], usd: 1 }); console.log(JSON.stringify({ ok: true }));`);
  H.s = await serve(H.pin);
  check('control: custom path, an agent record and a decision entry before the first start: the WARNING, the key on probation, no NOTE', r.ok === true && /anchored now, on a ledger that already has entries/.test(H.s.err) && H.s.budget?.owner?.probation === true && !/NOTE: the owner state was anchored on a ledger that holds only/.test(H.s.err), JSON.stringify({ r, owner: H.s.budget?.owner ?? null, err: H.s.err.slice(-300) }).slice(0, 500));
}
{
  // control: a ledger with any other entry before the first start is still a used ledger
  const H = scratch('used-ledger');
  const r = script(H.env, `const P = await import('SRC/policy.js'); P.recordEvent('policy_denied', { tool: 'pay', reasons: ['test'], usd: 1 }); console.log(JSON.stringify({ ok: true }));`);
  const k = makeKey(H);
  H.pin = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  H.s = await serve(H.pin);
  const anchor = ownerLines(H).find((r2) => r2.kind === 'anchor');
  check('control: a ledger with a decision entry before the first start: anchored on a used ledger, the key unconfirmed and on probation', r.ok === true && anchor?.onUsedLedger === true && H.s.budget?.owner?.label === 'unconfirmed' && H.s.budget?.owner?.probation === true, JSON.stringify({ r, onUsed: anchor?.onUsedLedger, owner: H.s.budget?.owner ?? H.s.err.slice(-300) }).slice(0, 400));
  const ae = ledgerLines(H).find((e) => e.kind === 'owner_state_anchored');
  const d = cli(H.pin, 'doctor');
  check('control: that anchoring entry records no exemption, and doctor has no "held only" row', ae && ae.setupExempt == null && !/on a ledger that held only/.test(d.stdout), JSON.stringify(ae));
  // the same anchor on a ledger stripped of its owner_trust_seen entry reads as a key from before 1.9.0 (Q1: no probation);
  // its label says only that, and that a ledger that lost the entry looks the same (hands-on review 1.9.0c, P3 nit)
  const t = script(H.pin, `const T = await import('SRC/ownertrust.js'); const O = await import('SRC/ownerstate.js');
    const t = T.ownerTrust({ records: O.readRecords().records, trust: [], ledger: {} }); console.log(JSON.stringify({ legacy: t.legacy, probation: t.probation, origin: t.origin, text: t.text }));`);
  check('legacy label: a tainted anchor with no owner_trust_seen entry is not on probation, and the label claims no legitimacy', t.legacy === true && t.probation === false && t.origin === 'anchor-used' && /before the first 1\.9\.0 start this ledger records/.test(t.text) && /the ledger lost that entry/.test(t.text) && !/keys that appeared before 1\.9\.0 are not put on probation/.test(t.text), JSON.stringify(t).slice(0, 500));
}

{
  // hands-on review of the release head, P3-3 (H1): the state folder moved away and a new key anchored on a fresh one is
  // "confirmed (first start)", but the ledger head copies outside the state folder say the ledger went backwards: doctor
  // does not show the trust as ✓ while the ledger head check is ✗
  const H = await confirmedHome('h1-moved');
  const d0 = cli(H.pin, 'doctor');
  check('control: a confirmed first start shows ✓ owner trust confirmed (first start)', /^\s*✓ owner trust\s+confirmed \(first start\)/m.test(d0.stdout), d0.stdout.split('\n').filter((l) => /owner trust/.test(l)).join(' | ').slice(0, 300));
  fs.renameSync(H.d, `${H.d}.moved`);
  const k2 = makeKey(H);
  const pin2 = { ...H.env, LEEWAY_OWNER_PUBKEY: k2.publicKey };
  const s2 = await serve(pin2);
  const d = cli(pin2, 'doctor');
  const rows = d.stdout.split('\n').filter((l) => /owner trust|ledger head /.test(l)).join(' | ');
  check('release P3-3 (H1): moved state folder, new key: every start warns LEDGER WENT BACKWARDS, doctor shows ✗ ledger head', /LEDGER WENT BACKWARDS/.test(s2.err) && /^\s*✗ ledger head\s/m.test(d.stdout), rows.slice(0, 400));
  check('release P3-3 (H1): ... and the owner trust row is a warning, not ✓ confirmed', /^\s*! owner trust\s+confirmed \(first start\)[^\n]*But the ledger head check fails/m.test(d.stdout) && !/^\s*✓ owner trust/m.test(d.stdout), rows.slice(0, 500));
}

{
  // full-suite fix (1.9.0): a state anchored on a ledger that already had entries is bounded by Leeway's defaults, where
  // execution is off. With LEEWAY_EXECUTION=on the refusal, the ready line and doctor said "LEEWAY_EXECUTION=off"; they
  // now name the owner state. A state anchored first (a fresh folder's first start) and used after keeps execution on.
  const X = { LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_AGENT_KEY: `0x${'59'.repeat(32)}` };
  const seed = (H) => script(H.env, `const P = await import('SRC/policy.js'); P.record({ valueUsd: 2, counterparty: 'api.paid.example', memo: 'paid before' }); console.log('{}');`);
  const gate = (H) => script(H.env, `const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js'); const W = await import('SRC/wallet.js');
    T.applyOwnerStateWithTrust(O.evaluateOwnerState()); let msg = null; try { W.assertCanExecute('base-sepolia'); } catch (e) { msg = e.message; }
    console.log(JSON.stringify({ on: W.execution.enabled, msg }));`);
  const execRow = (d) => d.stdout.split('\n').filter((l) => /^\s*\S\s+execution\s/.test(l)).join(' | ');
  const U = scratch('exec-used-ledger', X);
  const s0 = seed(U);
  const su = await serve(U.env);
  const gu = gate(U);
  const du = cli(U.env, 'doctor');
  check('used ledger, LEEWAY_EXECUTION=on: the probation bound keeps execution off (as documented)', s0.error === undefined && gu.on === false && su.budget?.owner?.probation === true, JSON.stringify(gu));
  check('... the signing refusal names the owner state on probation, not LEEWAY_EXECUTION=off', /^execution is off: LEEWAY_EXECUTION is on here, but the owner state is on probation/.test(gu.msg ?? '') && !/LEEWAY_EXECUTION=off/.test(gu.msg ?? ''), gu.msg);
  check('... the ready line says why execution is off', /execution off \(LEEWAY_EXECUTION is on, the owner state in force keeps it off: doctor says why\)/.test(su.err), su.err.split('\n').find((l) => /ready over/.test(l)));
  check('... doctor: the execution row is a warning naming the probation bound, not ✓ on', /^\s*! execution\s+off: no tool can sign · LEEWAY_EXECUTION is on here, but the owner state is on probation/m.test(du.stdout), execRow(du));
  const F = scratch('exec-anchored-first', X);
  await serve(F.env);
  const s1 = seed(F);
  const gf = gate(F);
  const df = cli(F.env, 'doctor');
  check('control: anchored at the first start, then a spend recorded: execution stays on and the gate passes', s1.error === undefined && gf.on === true && gf.msg === null, JSON.stringify(gf));
  check('control: ... and doctor shows execution on base-sepolia', /^\s*✓ execution\s+base-sepolia/m.test(df.stdout) && !/^\s*! execution\s+off/m.test(df.stdout), execRow(df));
  const Off = scratch('exec-env-off', { ...X, LEEWAY_EXECUTION: 'off' });
  const go = gate(Off);
  check('control: LEEWAY_EXECUTION=off still says so, and what turns signing on', go.on === false && go.msg.startsWith('execution is turned off (LEEWAY_EXECUTION=off): nothing can sign.') && /removes LEEWAY_EXECUTION=off from the env block/.test(go.msg), go.msg);
}

{
  // 1.9.0 upgrade path (option A): the first 1.9.0 start on a state folder only leeway-mcp 1.5.1 or earlier used (no owner
  // state, no owner_* entry, no roster cut-over, no head copy outside the state folder) is anchored as an upgraded
  // install, like the 1.5.3 hop: not bounded, a key unconfirmed but not on probation, a WARNING once and a doctor row.
  // What it does not recognise stays bounded and says so with the ways out (option B's notice).
  const X = { LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_AGENT_KEY: `0x${'59'.repeat(32)}` };
  const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
  // what 1.5.1 and 1.4.0 leave: hash-chained spend entries with no kind and no rosterCutover, ledger.head.json in the
  // state folder, nothing outside it, no owner state
  const pre152 = (H, n = 3) => {
    fs.mkdirSync(H.d, { recursive: true });
    let prev = '0'.repeat(64), at = '';
    const lines = [];
    for (let i = 1; i <= n; i++) {
      at = new Date(Date.now() - (n - i + 1) * 3_600_000).toISOString();
      const e = { seq: i, at, day: at.slice(0, 10), valueUsd: 0.05, counterparty: 'pay.stub', memo: 'x402 pay.stub', approvedBy: 'policy', tool: 'x402', prev };
      e.hash = createHash('sha256').update(canon(e)).digest('hex');
      prev = e.hash;
      lines.push(JSON.stringify(e));
    }
    fs.writeFileSync(path.join(H.d, 'ledger.jsonl'), lines.join('\n') + '\n');
    fs.writeFileSync(path.join(H.d, 'ledger.head.json'), JSON.stringify({ seq: n, hash: prev, at }));
    return { seq: n, hash: prev, at };
  };
  const gate = (env) => script(env, `const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js'); const W = await import('SRC/wallet.js');
    T.applyOwnerStateWithTrust(O.evaluateOwnerState()); let msg = null; try { W.assertCanExecute('base-sepolia'); } catch (e) { msg = e.message; }
    console.log(JSON.stringify({ on: W.execution.enabled, msg }));`);
  const rows = (d, re) => d.stdout.split('\n').filter((l) => re.test(l)).join(' | ');
  const UPG = /at what looks like the first start after an upgrade from leeway-mcp 1\.5\.1 or earlier/;

  // no owner key (1.5.1 and 1.4.0 without one)
  const A = scratch('upg-151-nokey', X);
  pre152(A);
  const a1 = await serve(A.env);
  const aAnchor = ownerLines(A).find((r) => r.kind === 'anchor');
  const aEntry = ledgerLines(A).find((e) => e.kind === 'owner_state_anchored');
  check('upgrade from 1.5.1, no key: anchored as upgraded (onUsedLedger and upgradedFromPre152), recorded so in the ledger', aAnchor?.onUsedLedger === true && aAnchor?.upgradedFromPre152 === true && aEntry?.upgradedFromPre152 === true, JSON.stringify({ aAnchor: aAnchor && { ...aAnchor, state: undefined }, aEntry }));
  check('... one WARNING names the upgrade, not "the owner state file was deleted", and no probation bound', UPG.test(a1.err) && !/owner state file was deleted/.test(a1.err) && a1.budget?.owner?.probation === false, a1.err.split('\n').filter((l) => /WARNING/.test(l)).join(' | ').slice(0, 600));
  const ga = gate(A.env);
  check('... execution stays on (LEEWAY_EXECUTION=on) and the gate passes, as after the 1.5.3 hop', ga.on === true && ga.msg === null, JSON.stringify(ga));
  const da = cli(A.env, 'doctor');
  check('... doctor: a `!` owner state row names the upgrade, no probation rows, approval rule as set', /^\s*! owner state\s+anchored .* at what looked like the first start after an upgrade from leeway-mcp 1\.5\.1 or earlier/m.test(da.stdout) && !/not applied: the owner key is on probation/.test(da.stdout) && /^\s*! approval rule\s+off: non-micro spends/m.test(da.stdout), rows(da, /owner state|approval rule|execution/));
  const a2 = await serve(A.env);
  check('... the next start: no anchoring WARNING, still not bounded', !UPG.test(a2.err) && !/anchored now/.test(a2.err) && a2.budget?.owner?.probation === false, a2.err.split('\n').filter((l) => /WARNING/.test(l)).join(' | ').slice(0, 400));

  // with an owner key (1.5.1 with `owner-key init`): unconfirmed, adopted before 1.9.0, not on probation
  const B = scratch('upg-151-key', X);
  pre152(B);
  const kb = makeKey(B);
  B.pin = { ...B.env, LEEWAY_OWNER_PUBKEY: kb.publicKey };
  const b1 = await serve(B.pin);
  const tb = b1.budget?.owner ?? {};
  check('upgrade from 1.5.1 with a key: the key is unconfirmed, adopted before 1.9.0, not on probation', UPG.test(b1.err) && tb.label === 'unconfirmed' && tb.probation === false && tb.adopted_before_190 === true, JSON.stringify(tb).slice(0, 400));
  const db = cli(B.pin, 'doctor');
  check('... doctor: the owner trust row says it was there at the upgrade from 1.5.1 or earlier, no probation', /^\s*! owner trust\s+unconfirmed: owner key \S+ was there at the first start after an upgrade from leeway-mcp 1\.5\.1 or earlier/m.test(db.stdout) && !/unconfirmed \(probation\)/.test(rows(db, /owner trust/)), rows(db, /owner trust/));
  check('... execution stays on', gate(B.pin).on === true);

  // the attack it must not open: a deleted owner state on a ledger 1.9.0 already started on. Default path: refused (no
  // copy left), never anchored again as an upgrade
  // the copies outside the state folder, where this platform keeps them (anchorstore.js: AppData on Windows, ~/.local/state
  // and ~/.config on Linux, Library on macOS)
  for (const d of anchorDirs(A.h)) fs.rmSync(d, { recursive: true, force: true });
  fs.rmSync(path.join(A.d, 'ledger.owner.jsonl'), { force: true });
  const a3 = await serve(A.env);
  check('attack, default path: owner state and its copies deleted after the upgrade: refuses to start, not re-anchored as upgraded', a3.budget == null && /refusing to start/.test(a3.err) && !ownerLines(A).some((r) => r.upgradedFromPre152), a3.err.slice(-300));
  // custom ledger path (nothing outside the state folder): the owner state file deleted on a ledger with owner entries
  const C = scratch('upg-custom-deleted', X);
  C.env.LEEWAY_LEDGER_LOG = path.join(C.h, 'custom', 'ledger.jsonl');
  await serve(C.env);
  script(C.env, `const P = await import('SRC/policy.js'); P.record({ valueUsd: 2, counterparty: 'api.paid.example', memo: 'paid' }); console.log('{}');`);
  // with a custom ledger path the owner state file sits next to the ledger
  const cOwner = path.join(C.h, 'custom', 'ledger.owner.jsonl');
  const had = fs.existsSync(cOwner);
  fs.rmSync(cOwner, { force: true });
  const c1 = await serve(C.env);
  let cAnchor = null;
  try { cAnchor = fs.readFileSync(cOwner, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((r) => r.kind === 'anchor'); } catch { /* none */ }
  check('attack, custom path: owner state deleted on a ledger with owner entries: anchored on a used ledger, NOT as upgraded, bounded', had && cAnchor?.onUsedLedger === true && cAnchor?.upgradedFromPre152 !== true && c1.budget?.owner?.probation === true && gate(C.env).on === false, JSON.stringify({ cAnchor: cAnchor && { ...cAnchor, state: undefined }, owner: c1.budget?.owner }).slice(0, 400));
  check('... its WARNING says what is bounded and the ways out, and does not call it an upgrade', /anchored now, on a ledger that already has entries: an owner reset, or the owner state file was deleted\. until an owner is confirmed, Leeway bounds/.test(c1.err) && /Ways out: .*LEEWAY_OWNER=self.*leeway-mcp setup/.test(c1.err) && !/upgrade from leeway-mcp 1\.5\.1/.test(c1.err), c1.err.split('\n').filter((l) => /WARNING/.test(l)).join(' | ').slice(0, 600));

  // what option A does not recognise (here: a head copy outside the state folder exists): bounded, and the WARNING and
  // doctor name the upgrade case and the ways out; the approval rule row shows the rule in force (upgrade-path review)
  const D = scratch('upg-headcopy', X);
  const tip = pre152(D);
  script(D.env, `const S = await import('SRC/anchorstore.js'); S.writeHwm(${JSON.stringify(path.join(D.d, 'ledger.jsonl'))}, ${JSON.stringify(tip)}); console.log('{}');`);
  const d1 = await serve(D.env);
  const dAnchor = ownerLines(D).find((r) => r.kind === 'anchor');
  check('not recognised (a head copy exists): bounded, the WARNING names the upgrade case, why, and the ways out', dAnchor?.onUsedLedger === true && dAnchor?.upgradedFromPre152 !== true && d1.budget?.owner?.probation === true && /an upgrade from leeway-mcp 1\.5\.1 or earlier that Leeway could not tell apart from those \(a copy of its head outside the state folder exists\)/.test(d1.err) && /Ways out: /.test(d1.err), d1.err.split('\n').filter((l) => /WARNING/.test(l)).join(' | ').slice(0, 600));
  const dd = cli(D.env, 'doctor');
  check('... doctor: a `!` owner state row with the bound and the ways out', /^\s*! owner state\s+anchored on a ledger that already had entries \(an owner reset, a deleted owner state file, or an upgrade Leeway could not recognise\): until an owner is confirmed, Leeway bounds/m.test(dd.stdout) && /start over on a fresh state folder with `leeway-mcp setup`/.test(dd.stdout), rows(dd, /owner state/).slice(0, 500));
  check('... doctor: the approval rule row shows the rule in force (approval required), the value set beside it', /^\s*! approval rule\s+every non-micro spend asks you first · set: off \(LEEWAY_REQUIRE_APPROVAL=false\), not applied: the owner key is on probation/m.test(dd.stdout), rows(dd, /approval rule/));
}

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
