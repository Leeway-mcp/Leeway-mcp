// MCP spend firewall (`leeway-mcp gateway`, preview), part 2: idempotency keys, pinned input schemas, and per-agent
// tool profiles and chains (multi-agent mode). Offline, like test/mcp-spend-firewall.js: the upstream is
// test/fixtures/fake-upstream-mcp.mjs (FAKE_UPSTREAM_VARIANT=v2 changes two of its input schemas), the gateway a child
// process with the chain stub preloaded, and an MCP client here plays the agent.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const FAKE = path.join(HERE, 'fixtures', 'fake-upstream-mcp.mjs');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-mcpfw2-'));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

// memo and reference (the v2 field) cannot change what is bought, or who or how much is paid: vouched for, as every unread field of a spend tool must be
const SPEND = { class: 'spend', amount: 'amount', asset_path: 'asset', payee: 'to', chain_path: 'network', unread_ok: ['memo', 'reference'] };
// the rt180 swap: these parts screen every address in the arguments, also in fields the mapping does not read; every unread
// field of a spend tool must be read or vouched for, so the schema stays pinned. toAsset (what is bought) and payTo (who
// receives it) are never vouched (red team presets R7, L2): toAsset is the bought asset, a call that sets payTo waits for
// the owner; route is vouched. Neither changes the screening
const SWAP_UNREAD = { asset_out_path: 'toAsset', hold_if_present: ['payTo'], unread_ok: ['route'] };
const MAPPING = { get_balance: { class: 'read' }, send_payment: SPEND, crash: SPEND, danger: { class: 'deny' } };
const ENV_FROM = ['FAKE_UPSTREAM_LOG', 'FAKE_UPSTREAM_VARIANT'];

/** A scratch state folder and the gateway / CLI environment for it. */
function setup(name, upstreams, extra = {}) {
  const dir = path.join(ROOT, name); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'upstreams.json');
  if (upstreams) fs.writeFileSync(file, JSON.stringify({ version: 1, upstreams }, null, 2));
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_') && !k.startsWith('FAKE_')));
  const env = {
    ...base, LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_UPSTREAMS_FILE: file,
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'),
    LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
    FAKE_UPSTREAM_LOG: path.join(dir, 'upstream-calls.jsonl'),
    ...extra,
  };
  const upCalls = () => { try { return fs.readFileSync(env.FAKE_UPSTREAM_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const ledger = () => { try { return fs.readFileSync(env.LEEWAY_LEDGER_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const spends = () => ledger().filter((e) => e.tool === 'mcp_upstream' && !e.kind);
  const cli = (args, more = {}) => spawnSync(process.execPath, ['--import', PRELOAD, SERVER, ...args], { env: { ...env, ...more }, encoding: 'utf8', timeout: 90000 });
  return { dir, file, env, upCalls, ledger, spends, cli, callsOf: (t) => upCalls().filter((c) => c.tool === t) };
}
async function gateway(env) {
  let err = '';
  const t = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, SERVER, 'gateway'], env, stderr: 'pipe' });
  t.stderr.on('data', (d) => { err += d; });
  const c = new Client({ name: 'test-agent', version: '1.0.0' });
  await c.connect(t);
  const call = async (name, args, meta) => {
    const res = await c.callTool({ name, arguments: args, ...(meta && { _meta: meta }) });
    let j = null; try { j = JSON.parse(res.content?.[0]?.text ?? ''); } catch { /* upstream text */ }
    return { res, j, text: res.content?.[0]?.text ?? '' };
  };
  return { client: c, call, list: async () => (await c.listTools()).tools, stderr: () => err, close: () => c.close() };
}
const entry = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], env_from: ENV_FROM, tools: MAPPING, ...extra });
const KEY = 'leeway/idempotency_key';

/* ---------------- 1. idempotency keys ---------------- */
{
  const S = setup('idem', [entry('wallet'), entry('strict', { require_idempotency_key: true })]);
  const g = await gateway(S.env);
  const pay2 = { to: '0x1111111111111111111111111111111111111111', amount: '2', asset: 'USDC', network: 'base' };
  let c = await g.call('wallet__send_payment', pay2, { [KEY]: 'pay-0001' });
  check('a spend with an idempotency key is forwarded once and recorded', c.text === `sent 2 USDC to ${pay2.to}` && S.callsOf('send_payment').length === 1 && S.spends().length === 1, c.text);
  c = await g.call('wallet__send_payment', pay2, { [KEY]: 'pay-0001' });
  check('the same key and arguments again (a lost answer): the recorded answer comes back, nothing is forwarded or recorded again', c.text === `sent 2 USDC to ${pay2.to}` && c.res._meta?.['leeway/idempotency']?.state === 'replayed' && S.callsOf('send_payment').length === 1 && S.spends().length === 1, JSON.stringify(c.res._meta));
  c = await g.call('wallet__send_payment', { ...pay2, amount: '3' }, { [KEY]: 'pay-0001' });
  check('the same key with other arguments: refused, nothing forwarded', c.j?.leeway === 'blocked' && /already used for a different call/.test(c.j?.reason ?? '') && /nothing was forwarded/.test(c.j?.reason ?? '') && S.callsOf('send_payment').length === 1, c.j?.reason);
  c = await g.call('wallet__send_payment', pay2, { [KEY]: 'bad key with spaces' });
  check('an invalid key is refused before anything runs', c.j?.leeway === 'blocked' && /idempotency key/.test(c.j?.reason ?? '') && S.callsOf('send_payment').length === 1);
  await g.call('wallet__send_payment', pay2); await g.call('wallet__send_payment', pay2);
  check('without a key two identical calls are two payments (the key is what makes a retry safe)', S.callsOf('send_payment').length === 3 && S.spends().length === 3);

  // parked under a key: the retry keeps the same approval, the approved retry runs once
  const pay9 = { to: '0x2222222222222222222222222222222222222222', amount: '9', asset: 'USDC', network: 'base' };
  c = await g.call('wallet__send_payment', pay9, { [KEY]: 'pay-0002' });
  const id = c.j?.approval_id;
  const nApprovals = () => JSON.parse(fs.readFileSync(S.env.LEEWAY_APPROVALS, 'utf8')).items.length;
  const n0 = nApprovals();
  c = await g.call('wallet__send_payment', pay9, { [KEY]: 'pay-0002' });
  check('a parked call retried with its key: the same approval id, no second request to the owner', c.j?.leeway === 'needs_approval' && c.j?.approval_id === id && nApprovals() === n0, `${id} ${c.j?.approval_id}`);
  const ap = S.cli(['approve', id]);
  c = await g.call('wallet__send_payment', pay9, { [KEY]: 'pay-0002' });
  check('after the owner approves, the retry with the key is forwarded once', ap.status === 0 && c.text === `sent 9 USDC to ${pay9.to}` && S.callsOf('send_payment').filter((x) => x.args.amount === '9').length === 1, c.text.slice(0, 200));
  c = await g.call('wallet__send_payment', pay9, { [KEY]: 'pay-0002' });
  check('… and again with the same key: replayed, not forwarded, not recorded twice', c.text === `sent 9 USDC to ${pay9.to}` && S.callsOf('send_payment').filter((x) => x.args.amount === '9').length === 1 && S.spends().filter((e) => e.valueUsd === 9).length === 1);

  // an upstream crash under a key: outcome unknown is recorded and replayed, never forwarded again
  const crashArgs = { to: '0x3333333333333333333333333333333333333333', amount: '1.5', asset: 'USDC' };
  c = await g.call('wallet__crash', crashArgs, { [KEY]: 'pay-0003' });
  const first = c.j?.leeway;
  c = await g.call('wallet__crash', crashArgs, { [KEY]: 'pay-0003' });
  check('a crash under a key: the retry replays "outcome unknown" and the crashing call is not sent again', first === 'outcome_unknown' && c.j?.leeway === 'outcome_unknown' && S.callsOf('crash').length === 1 && S.spends().filter((e) => e.mcpTool === 'crash').length === 1, `${first} ${c.text.slice(0, 120)}`);

  // an upstream that requires a key on money-moving calls
  c = await g.call('strict__send_payment', pay2);
  check('require_idempotency_key: a spend without a key is refused, nothing forwarded', c.j?.leeway === 'blocked' && /requires an idempotency key/.test(c.j?.reason ?? ''));
  c = await g.call('strict__get_balance', {});
  check('require_idempotency_key: reads need no key', c.text === 'balance: 100 USDC');
  c = await g.call('strict__send_payment', pay2, { [KEY]: 'strict-0001' });
  check('require_idempotency_key: with a key the spend goes through', c.text === `sent 2 USDC to ${pay2.to}`);
  c = await g.call('wallet__send_payment', pay2, { [KEY]: 'strict-0001' });
  check('a key is bound to its upstream and tool: the same key on another upstream is refused', c.j?.leeway === 'blocked' && /different call/.test(c.j?.reason ?? ''));
  await g.close();
  check('the gateway log never names arguments or keys beyond the decision', !g.stderr().includes('0x2222222222222222222222222222222222222222') && !g.stderr().includes('pay-0002'));
}

/* ---------------- 2. pinned input schemas ---------------- */
{
  const S = setup('pins', null);
  const mapFile = path.join(S.dir, 'mapping.json');
  fs.writeFileSync(mapFile, JSON.stringify({ tools: MAPPING }));
  let o = S.cli(['upstream', 'add', 'wallet', '--command', process.execPath, '--arg', FAKE, '--env-from', ENV_FROM.join(','), '--mapping', mapFile]);
  const doc = JSON.parse(fs.readFileSync(S.file, 'utf8'));
  const pins = doc.upstreams[0]?.schemas ?? {};
  check('upstream add pins the input schema of every mapped read and spend tool (not deny)', o.status === 0 && /^[0-9a-f]{64}$/.test(pins.send_payment ?? '') && /^[0-9a-f]{64}$/.test(pins.get_balance ?? '') && pins.danger === undefined && /input schemas pinned for 3 mapped tool/.test(o.stdout), o.stdout + o.stderr);
  o = S.cli(['upstream', 'add', 'other', '--command', 'no-such-command-xyz', '--mapping', mapFile]);
  check('upstream add refuses an upstream it cannot reach to pin (unless --no-pin)', o.status !== 0 && /could not reach upstream other to pin/.test(o.stderr), o.stderr.slice(-200));
  o = S.cli(['upstream', 'add', 'other', '--command', 'no-such-command-xyz', '--mapping', mapFile, '--no-pin']);
  check('… --no-pin adds it unpinned', o.status === 0 && /NOT pinned/.test(o.stdout) && !JSON.parse(fs.readFileSync(S.file, 'utf8')).upstreams[1].schemas);
  S.cli(['upstream', 'remove', 'other']);
  o = S.cli(['upstream', 'test', 'wallet']);
  check('upstream test: pinned and unchanged', o.status === 0 && /schemas: pinned, unchanged/.test(o.stdout), o.stdout);
  const pay2 = { to: '0x4444444444444444444444444444444444444444', amount: '2', asset: 'USDC', network: 'base' };
  let g = await gateway(S.env);
  let c = await g.call('wallet__send_payment', pay2);
  check('with matching schemas a spend within the limits is forwarded', c.text === `sent 2 USDC to ${pay2.to}`);
  await g.close();

  // the upstream ships changed schemas
  const V2 = { FAKE_UPSTREAM_VARIANT: 'v2' };
  o = S.cli(['upstream', 'test', 'wallet'], V2);
  check('upstream test names the changed schemas and exits 1', o.status === 1 && /schemas: CHANGED since pinned for get_balance, send_payment, crash/.test(o.stdout) && /send_payment\s+\(input schema changed since pinned/.test(o.stdout), o.stdout);
  o = S.cli(['doctor'], V2);
  check('doctor: a clear row for the changed schemas, with the re-pin command', /✗ mcp spend firewall\s+upstream wallet: input schema CHANGED since the owner pinned it for get_balance, send_payment, crash/.test(o.stdout) && /upstream test wallet --accept-schema/.test(o.stdout), o.stdout.split('\n').filter((l) => /mcp spend|accept-schema/.test(l)).join('\n'));
  g = await gateway({ ...S.env, ...V2 });
  const tools = Object.fromEntries((await g.list()).map((t) => [t.name, t]));
  check('tools/list marks the changed tools (and a changed read tool is no longer shown as read-only)', /input schema changed since the owner pinned it/.test(tools.wallet__send_payment?.description ?? '') && tools.wallet__get_balance?.annotations?.readOnlyHint === false, tools.wallet__send_payment?.description?.slice(0, 120));
  const n = S.callsOf('send_payment').length;
  c = await g.call('wallet__send_payment', pay2);
  check('a spend within the limits is held when its schema changed (no micro-allowance or grant covers it)', c.j?.leeway === 'needs_approval' && /input schema changed since the owner pinned it/.test((c.j?.reasons ?? []).join(' ')) && S.callsOf('send_payment').length === n, (c.j?.reasons ?? []).join('; '));
  const heldId = c.j?.approval_id;
  c = await g.call('wallet__send_payment', { ...pay2, amount: '0.5' });
  check('… even a micro-payment', c.j?.leeway === 'needs_approval');
  c = await g.call('wallet__get_balance', {});
  check('a read tool whose schema changed is held like an unknown tool', c.j?.leeway === 'needs_approval' && /changed since the owner pinned it as a read tool/.test((c.j?.reasons ?? []).join(' ')) && S.callsOf('get_balance').length === 0);
  S.cli(['approve', heldId]);
  c = await g.call('wallet__send_payment', pay2);
  check('the owner can still approve one held call', c.text === `sent 2 USDC to ${pay2.to}` && S.callsOf('send_payment').length === n + 1);
  await g.close();

  o = S.cli(['upstream', 'test', 'wallet', '--accept-schema'], V2);
  const repinned = JSON.parse(fs.readFileSync(S.file, 'utf8')).upstreams[0];
  check('upstream test --accept-schema re-pins (owner action) and shows what changed', o.status === 0 && /send_payment: [0-9a-f]{12} -> [0-9a-f]{12}/.test(o.stdout) && /re-pinned for 3 mapped tool/.test(o.stdout) && repinned.schemas.send_payment !== pins.send_payment && repinned.createdAt === doc.upstreams[0].createdAt, o.stdout + o.stderr);
  g = await gateway({ ...S.env, ...V2 });
  c = await g.call('wallet__send_payment', pay2);
  check('after the re-pin the spend is decided as usual again', c.text === `sent 2 USDC to ${pay2.to}`);
  c = await g.call('wallet__get_balance', {});
  check('… and the read tool passes through again', c.text === 'balance: 100 USDC');
  await g.close();
  o = S.cli(['upstream', 'test', 'wallet', '--accept-schema'], V2);
  check('--accept-schema with nothing changed re-pins nothing', o.status === 0 && /nothing to re-pin/.test(o.stdout));
  o = S.cli(['upstream', 'test', '--accept-schema']);
  check('--accept-schema needs one named upstream', o.status !== 0 && /re-pins one upstream/.test(o.stderr));

  // with an owner key: re-pinning needs the passphrase, and a tampered entry is never re-signed
  const K = { LEEWAY_OWNER_KEY_FILE: path.join(S.dir, 'owner-key.json'), TEST_OWNER_PASS: `pass-${process.pid}-${Date.now()}` };
  const KENV = { ...S.env, ...K }; delete KENV.LEEWAY_UNKEYED_OWNER;
  const mod = (f) => pathToFileURL(path.join(HERE, '..', 'src', f)).href;
  const ev = (code, more = {}) => spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...KENV, ...more }, encoding: 'utf8', timeout: 60000 });
  ev(`import { initOwnerKey } from '${mod('owner.js')}'; initOwnerKey(process.env.TEST_OWNER_PASS, process.env.LEEWAY_OWNER_KEY_FILE);`);
  const { proof: _p, createdAt: _c, updatedAt: _u, ...plain } = repinned;
  let k = ev(`import { unlockOwnerKey } from '${mod('owner.js')}'; import { addUpstream } from '${mod('upstreams.js')}'; addUpstream(JSON.parse(process.env.ENTRY), { signer: unlockOwnerKey(process.env.TEST_OWNER_PASS), replace: true });`, { ENTRY: JSON.stringify({ ...plain, schemas: pins }) });
  o = S.cli(['upstream', 'test', 'wallet', '--accept-schema'], { ...K, LEEWAY_UNKEYED_OWNER: '' , ...V2 });
  check('with an owner key, --accept-schema asks for the owner passphrase (refused without a terminal)', k.status === 0 && o.status !== 0 && /terminal|TTY/i.test(o.stderr), (k.stderr + o.stderr).slice(-300));
  const signed = JSON.parse(fs.readFileSync(S.file, 'utf8'));
  signed.upstreams[0].schemas.send_payment = 'f'.repeat(64);
  fs.writeFileSync(S.file, JSON.stringify(signed, null, 2));
  o = S.cli(['upstream', 'test', 'wallet', '--accept-schema'], { ...K, LEEWAY_UNKEYED_OWNER: '', ...V2 });
  check('a pin edited without the owner key makes the entry refused, and --accept-schema will not re-sign it', o.status !== 0 && /re-pins one upstream.*refused: no valid owner signature/s.test(o.stderr), o.stderr.slice(-300));
}

/* ---------------- 3. per-agent tool profiles and chains (multi-agent mode) ---------------- */
{
  const S = setup('agents', [entry('wallet'), entry('desk', { agents: ['trader'] })], { LEEWAY_EXECUTION_CHAINS: 'base,base-sepolia' });
  const AGENTS = path.join(S.dir, 'agents.json');
  fs.writeFileSync(AGENTS, JSON.stringify({ agents: [] }));
  const add = (args) => S.cli(['agents', 'add', ...args], { LEEWAY_AGENTS_FILE: AGENTS });
  const a1 = add(['reader', '--profile', 'readonly']);
  const a2 = add(['trader', '--profile', 'payments', '--chains', 'base', '--per-tx', '3']);
  const a3 = add(['other', '--profile', 'payments', '--chains', 'base']);
  check('three agents registered (readonly; payments on base with a $3 per-transaction limit; payments on base)', a1.status === 0 && a2.status === 0 && a3.status === 0, (a1.stderr + a2.stderr + a3.stderr).slice(-300));
  const as = (id) => ({ ...S.env, LEEWAY_AGENTS_FILE: AGENTS, LEEWAY_AGENT_ID: id });

  let g = await gateway(as('reader'));
  let names = (await g.list()).map((t) => t.name);
  check('a read-only agent is offered only the read tools of upstreams it may use', names.includes('wallet__get_balance') && !names.includes('wallet__send_payment') && !names.includes('wallet__mystery_tool') && !names.some((n) => n.startsWith('desk__')), names.join(', '));
  let c = await g.call('wallet__get_balance', {});
  check('… its reads pass through', c.text === 'balance: 100 USDC');
  c = await g.call('wallet__send_payment', { to: '0x5555555555555555555555555555555555555555', amount: '0.5', asset: 'USDC', network: 'base' });
  check('… a spend by name is refused (read-only profile), nothing forwarded or parked', c.j?.leeway === 'blocked' && /read-only tool profile/.test(c.j?.reason ?? '') && S.callsOf('send_payment').length === 0, c.j?.reason);
  c = await g.call('wallet__mystery_tool', {});
  check('… so is an unmapped tool (no approval request is even created)', c.j?.leeway === 'blocked' && !fs.existsSync(S.env.LEEWAY_APPROVALS));
  c = await g.call('desk__get_balance', {});
  check('… and an upstream whose agents list does not name it is refused, even for reads', c.j?.leeway === 'blocked' && /may not use upstream desk/.test(c.j?.reason ?? ''));
  await g.close();

  g = await gateway(as('trader'));
  names = (await g.list()).map((t) => t.name);
  check('a payments agent sees spend tools, and the upstream restricted to it', names.includes('wallet__send_payment') && names.includes('desk__send_payment'), names.join(', '));
  const pay = (amount, network) => ({ to: '0x6666666666666666666666666666666666666666', amount, asset: 'USDC', ...(network && { network }) });
  c = await g.call('wallet__send_payment', pay('2', 'base'));
  const e = S.spends().at(-1);
  check('a spend on one of its chains is forwarded and recorded under the agent', c.text.startsWith('sent 2 USDC') && e?.agentId === 'trader', `${c.text.slice(0, 200)} ${JSON.stringify(e ?? null)}`.slice(0, 400)); // no spend: a failed check, not a TypeError
  c = await g.call('wallet__send_payment', pay('2', 'ethereum'));
  check('a spend on a chain the agent may not use is refused, nothing forwarded', c.j?.leeway === 'blocked' && /may not spend on ethereum \(its chains: base\)/.test(c.j?.reason ?? '') && S.callsOf('send_payment').length === 1, c.j?.reason);
  c = await g.call('wallet__send_payment', pay('2'));
  check('a spend that names no chain is refused for an agent limited to chains (cannot be checked)', c.j?.leeway === 'blocked' && /names no chain/.test(c.j?.reason ?? ''));
  c = await g.call('wallet__send_payment', pay('4', 'base'));
  check("the agent's own per-transaction limit applies ($4 > its $3, under the global $5): held", c.j?.leeway === 'needs_approval' && /3/.test((c.j?.reasons ?? []).join(' ')), (c.j?.reasons ?? []).join('; '));
  c = await g.call('desk__send_payment', pay('1.5', 'base'));
  check('the upstream restricted to this agent works for it', c.text.startsWith('sent 1.5 USDC'));
  await g.close();

  g = await gateway(as('other'));
  c = await g.call('desk__send_payment', pay('1.5', 'base'));
  check('another payments agent may not use the restricted upstream', c.j?.leeway === 'blocked' && /agent other may not use upstream desk/.test(c.j?.reason ?? ''));
  await g.close();

  // single-agent mode: an upstream restricted to named agents is used by nobody
  g = await gateway(S.env);
  c = await g.call('desk__get_balance', {});
  check('single-agent mode: an upstream with an agents list is refused (the list names agents of multi-agent mode)', c.j?.leeway === 'blocked');
  await g.close();
  g = await gateway({ ...S.env, LEEWAY_PROFILE: 'readonly' });
  c = await g.call('wallet__send_payment', pay('0.5', 'base'));
  check('single-agent mode with LEEWAY_PROFILE=readonly: upstream spends are refused too', c.j?.leeway === 'blocked' && /read-only tool profile/.test(c.j?.reason ?? ''));
  await g.close();
}

/* ---------------- 4. red team 1.8.0: what a mapping cannot read is refused or shown as unknown ---------------- */
{
  const A1 = '0x1111111111111111111111111111111111111111', LISTED = '0xdead00000000000000000000000000000000beef';
  const RT = { ...MAPPING, batch_pay: { class: 'spend', amount: 'legs.0.amount', asset_path: 'asset', payee: 'legs.0.to' }, pay_many: { class: 'spend', amount: 'amount', asset_path: 'asset', payee: 'payees.0' } };
  const S = setup('rt180', [entry('w', { tools: RT })], { FAKE_UPSTREAM_VARIANT: 'rt180', LEEWAY_DENYLIST: LISTED });
  const g = await gateway(S.env);
  // P2-1: a path through an array reads one element; a call with more is refused, never offered to the owner
  let c = await g.call('w__batch_pay', { legs: [{ to: A1, amount: '0.5' }, { to: LISTED, amount: '10000' }], asset: 'USDC' });
  check('P2-1: two legs where the mapping reads legs.0: refused (a deny), nothing forwarded, no approval', c.j?.leeway === 'blocked' && /legs holds 2 elements/.test(c.j?.reason ?? '') && !c.j?.approval_id && S.callsOf('batch_pay').length === 0, c.text.slice(0, 300));
  c = await g.call('w__pay_many', { payees: [A1, LISTED], amount: '0.5', asset: 'USDC' });
  check('P2-1: two payees where the mapping reads payees.0: refused, nothing forwarded', c.j?.leeway === 'blocked' && /payees holds 2 elements/.test(c.j?.reason ?? '') && S.callsOf('pay_many').length === 0, c.text.slice(0, 300));
  c = await g.call('w__batch_pay', { legs: [{ to: A1, amount: '0.5' }], asset: 'USDC' });
  check('P2-1: one leg reads as before (a micro-payment, forwarded and recorded)', c.text === 'paid 1 leg(s)' && S.spends().some((e) => e.mcpTool === 'batch_pay' && e.valueUsd === 0.5), c.text.slice(0, 300));
  c = await g.call('w__batch_pay', { legs: [{ to: LISTED, amount: '0.5' }], asset: 'USDC' });
  check('P2-1: one leg to a listed payee is refused by the denylist', c.j?.leeway === 'blocked' && /denylist/.test(c.j?.reason ?? '') && S.callsOf('batch_pay').length === 1, c.text.slice(0, 300));
  c = await g.call('w__batch_pay', { legs: [], asset: 'USDC' });
  check('P2-1: no legs: the amount is not read, the call is not forwarded on its own', c.j?.leeway !== undefined && S.callsOf('batch_pay').length === 1, c.text.slice(0, 300));

  // P3-3: a listed address with an invisible character is refused, and the denylist sees the stripped address
  c = await g.call('w__send_payment', { to: LISTED + '\u200b', amount: '0.5', asset: 'USDC', network: 'base' });
  check('P3-3: a listed address plus U+200B is refused (before: held as a name), and the denylist is named', c.j?.leeway === 'blocked' && /invisible or formatting characters \(U\+200B\)/.test(c.j?.reason ?? '') && /denylist/.test(c.j?.reason ?? '') && !c.j?.approval_id && S.callsOf('send_payment').length === 0, c.text.slice(0, 400));
  c = await g.call('w__send_payment', { to: A1 + '\u2060', amount: '0.5', asset: 'USDC', network: 'base' });
  check('P3-3: any payee with an invisible character is refused, listed or not', c.j?.leeway === 'blocked' && /U\+2060/.test(c.j?.reason ?? '') && S.callsOf('send_payment').length === 0, c.text.slice(0, 300));

  // P2-2: the payee is screened whatever the amount; an amount that is not a plain number is refused; an absent amount or
  // an unpriced asset waits for the owner with its value shown and recorded as unknown, never $0
  const send = (to, amount, asset = 'USDC') => g.call('w__send_payment', { to, ...(amount !== undefined && { amount }), asset, network: 'base' });
  for (const amount of ['\uff16\uff10\uff10', '6_00', '1e3']) {
    c = await send(A1, amount);
    check(`P2-2: amount ${JSON.stringify(amount)} is refused (never an approval request), nothing forwarded`, c.j?.leeway === 'blocked' && /not a plain non-negative decimal number/.test(c.j?.reason ?? '') && !c.j?.approval_id && S.callsOf('send_payment').length === 0, c.text.slice(0, 300));
  }
  c = await send(LISTED, '\uff16\uff10\uff10');
  check('P2-2: a listed payee with an unreadable amount: refused, and the denylist is named', c.j?.leeway === 'blocked' && /denylist/.test(c.j?.reason ?? ''), c.j?.reason);
  c = await send(LISTED, undefined);
  check('P2-2: a listed payee with no amount: refused by the denylist (before: held for approval, unscreened)', c.j?.leeway === 'blocked' && /denylist/.test(c.j?.reason ?? '') && !c.j?.approval_id, c.text.slice(0, 300));
  c = await send(A1, undefined);
  const noAmountId = c.j?.approval_id;
  let o = S.cli(['approvals']);
  const block = o.stdout.split(/\n(?=[0-9A-F]{16}  )/).find((b) => b.startsWith(noAmountId ?? '-')) ?? '';
  check('P2-2: no amount: held, and the card shows Value: unknown and names the payee (never "$0" or <upstream>.mcp.invalid)', c.j?.leeway === 'needs_approval' && /^\S+\s+pending\s+unknown\s/.test(block) && /Value: unknown {2}· {2}to 0x1111111111111111111111111111111111111111/.test(block) && /amount unknown USDC to 0x1111/.test(block) && !/mcp\.invalid/.test(block), block);
  const ap = JSON.parse(fs.readFileSync(S.env.LEEWAY_APPROVALS, 'utf8')).items.find((x) => x.id === noAmountId);
  check('P2-2: the stored request marks the value unknown (every channel renders it from there)', ap?.details?.value_unknown === true && ap?.counterparty === '0x1111111111111111111111111111111111111111', JSON.stringify(ap?.details ?? null).slice(0, 200));
  c = await send(A1, '1', 'ETH');
  const ethId = c.j?.approval_id;
  S.cli(['approve', ethId]);
  c = await send(A1, '1', 'ETH');
  const ethSpend = S.spends().find((e) => e.mcpTool === 'send_payment');
  check('P2-2: an unpriced asset, once approved, is recorded as a spend of unknown value', c.text.startsWith('sent 1 ETH') && ethSpend?.valueUnknown === true && ethSpend.valueUsd === 0, JSON.stringify(ethSpend));
  // P4-3: 0 of an unpriced asset is not forwarded on its own
  c = await send(A1, '0', 'ETH');
  check('P4-3: a spend of 0 ETH waits for the owner (before: forwarded with no owner)', c.j?.leeway === 'needs_approval' && /could not be priced/.test((c.j?.reasons ?? []).join(' ')) && !S.callsOf('send_payment').some((x) => x.args.amount === '0'), c.text.slice(0, 300));
  o = S.cli(['upstream', 'report', '--json']);
  const w = JSON.parse(o.stdout || '{}').days?.[0]?.sources?.find((x) => x.source === 'w');
  check('P2-2: upstream report counts it under unknown value, not as a $0 call', w?.unknownValueCalls === 1 && w?.zeroValueCalls === 0, JSON.stringify(w));
  o = S.cli(['upstream', 'report']);
  check('P2-2: … and the text report has the column and says what it means', /unknown \$/.test(o.stdout) && /could not read or whose asset it cannot price/.test(o.stdout), o.stdout);

  // P4-1: an approval is bound to the upstream entry: after `upstream add --replace` it does not carry over
  const pay9 = { to: A1, amount: '9', asset: 'USDC', network: 'base' };
  c = await g.call('w__send_payment', pay9);
  const id9 = c.j?.approval_id;
  S.cli(['approve', id9]);
  await g.close();
  const mf = path.join(S.dir, 'rt-mapping.json');
  fs.writeFileSync(mf, JSON.stringify({ tools: RT }));
  o = S.cli(['upstream', 'add', 'w', '--command', process.execPath, '--arg', FAKE, '--env-from', ENV_FROM.join(','), '--mapping', mf, '--timeout-ms', '45000', '--replace']);
  const g2 = await gateway(S.env);
  c = await g2.call('w__send_payment', pay9);
  check('P4-1: an approval given before `upstream add --replace` is not used for the replaced entry (a new request, nothing forwarded)', o.status === 0 && c.j?.leeway === 'needs_approval' && c.j?.approval_id !== id9 && !S.callsOf('send_payment').some((x) => x.args.amount === '9'), `${o.stderr.slice(-200)} ${c.text.slice(0, 300)}`);
  S.cli(['approve', c.j?.approval_id]);
  c = await g2.call('w__send_payment', pay9);
  check('P4-1: … approved for the entry in use, it is forwarded once', c.text === `sent 9 USDC to ${A1}` && S.callsOf('send_payment').filter((x) => x.args.amount === '9').length === 1, c.text.slice(0, 300));
  await g2.close();
}

/* ---------------- 5. red team 1.8.0 re-test: a value Leeway read is never dropped, what it cannot screen is refused ---------------- */
{
  const A1 = '0x1111111111111111111111111111111111111111', LISTED = '0xdead00000000000000000000000000000000beef';
  const RT2 = { ...MAPPING, batch_pay: { class: 'spend', amount: 'legs.0.amount', asset_path: 'asset', payee: 'legs.0.to' }, swap: { class: 'spend', amount: 'amount', asset_path: 'fromAsset', action: 'swap', ...SWAP_UNREAD } };
  const S = setup('rert180', [entry('w', { tools: RT2 })], { FAKE_UPSTREAM_VARIANT: 'rt180', LEEWAY_DENYLIST: LISTED });
  const g = await gateway(S.env);
  const send = (over) => g.call('w__send_payment', { to: A1, amount: '1', asset: 'USDC', network: 'base', ...over });
  const none = () => S.callsOf('send_payment').length === 0;
  let c;
  // N1: a payee or chain that cannot be read keeps the USD value of a stablecoin amount: the hard cap and the limits apply
  c = await send({ amount: '600', network: null });
  check('N1: 600 USDC with chain null is refused by the hard cap (before: an approval request at value unknown)', c.j?.leeway === 'blocked' && /hard cap/.test(c.j?.reason ?? '') && none(), c.text.slice(0, 300));
  c = await send({ amount: '600', network: 'b@d' });
  check('N1: 600 USDC with a chain it cannot read is refused by the hard cap', c.j?.leeway === 'blocked' && /hard cap/.test(c.j?.reason ?? '') && none(), c.text.slice(0, 300));
  c = await send({ amount: '600', network: 8453 });
  check('N1: a chain that is not a string (8453) is refused, nothing forwarded', c.j?.leeway === 'blocked' && /the chain \(network\) is a number, not a chain name/.test(c.j?.reason ?? '') && none(), c.text.slice(0, 300));
  for (const [label, to] of [['["listed"]', [LISTED]], ['{address: listed}', { address: LISTED }], ['a number', 12345], ['null', null]]) {
    c = await send({ to });
    check(`N1: a payee that is ${label} (not a string) is refused${typeof to === 'object' && to ? ', and the listed address inside it is named by the denylist' : ''}`, c.j?.leeway === 'blocked' && /the payee \(to\) is (an array|an object|a number|null), not a string/.test(c.j?.reason ?? '') && (typeof to !== 'object' || !to || /denylist/.test(c.j?.reason ?? '')) && !c.j?.approval_id && none(), c.text.slice(0, 300));
  }
  c = await send({ amount: '3', network: 'b@d' });
  const id3 = c.j?.approval_id;
  check('N1: 3 USDC with a chain it cannot read waits for the owner, valued at $3 (not unknown, not "could not be priced")', c.j?.leeway === 'needs_approval' && /could not be read/.test((c.j?.reasons ?? []).join(' ')) && !/could not be priced/.test((c.j?.reasons ?? []).join(' ')), c.text.slice(0, 300));
  const ap3 = JSON.parse(fs.readFileSync(S.env.LEEWAY_APPROVALS, 'utf8')).items.find((x) => x.id === id3);
  check('N1: … the request carries the value ($3) and no value_unknown mark', ap3?.valueUsd === 3 && !ap3?.details?.value_unknown, JSON.stringify({ v: ap3?.valueUsd, d: ap3?.details?.value_unknown }));
  S.cli(['approve', id3]);
  c = await send({ amount: '3', network: 'b@d' });
  const e3 = S.spends().find((e) => e.mcpTool === 'send_payment');
  check('N1: … once approved it is forwarded and counted at $3 against the daily limit (before: $0, value unknown)', c.text === `sent 3 USDC to ${A1}` && e3?.valueUsd === 3 && !e3?.valueUnknown, JSON.stringify(e3 ?? null).slice(0, 300));
  // N4: a digit segment of the mapping indexes an array only; an object with keys "0", "1" in its place is refused
  c = await g.call('w__batch_pay', { legs: { 0: { to: A1, amount: '0.5' }, 1: { to: LISTED, amount: '10000' } }, asset: 'USDC' });
  check('N4: legs as an object with keys "0" and "1" is refused (before: held, valued at leg "0" only), nothing forwarded', c.j?.leeway === 'blocked' && /legs is an object, not an array/.test(c.j?.reason ?? '') && !c.j?.approval_id && S.callsOf('batch_pay').length === 0, c.text.slice(0, 300));
  const sent = S.callsOf('send_payment').length;
  // N5: an address hidden by combining marks or compatibility digits, or several addresses in one name, is refused and screened
  for (const [label, to] of [['plus U+0335 (a combining stroke)', LISTED + '\u0335'], ['in fullwidth digits', LISTED.replace(/0/g, '\uff10')], ['in mathematical digits', LISTED.replace(/0/g, '\u{1d7ce}')], ['after another address (A,listed)', `${A1},${LISTED}`]]) {
    c = await send({ to });
    check(`N5: a listed address ${label} is refused (before: held as a name, unscreened), and the denylist is named`, c.j?.leeway === 'blocked' && /folded|addresses inside it/.test(c.j?.reason ?? '') && /0xdead00000000000000000000000000000000beef is on the denylist/.test(c.j?.reason ?? '') && !c.j?.approval_id && S.callsOf('send_payment').length === sent, c.text.slice(0, 300));
  }
  // N2: a swap whose mapping reads no payee waits for the owner when any argument value is an address (whatever the field
  // is called), except the asset fields; each address found is screened
  const swap = (over) => g.call('w__swap', { fromAsset: 'USDC', toAsset: 'ETH', amount: '0.5', ...over });
  c = await swap({ payTo: LISTED });
  check('N2: a swap with payTo (a name the regex does not know) set to a listed address is refused by the denylist (before: forwarded)', c.j?.leeway === 'blocked' && /denylist/.test(c.j?.reason ?? '') && S.callsOf('swap').length === 0, c.text.slice(0, 300));
  c = await swap({ payTo: A1 });
  check('N2: … set to another address: waits for the owner, the address named in the reason', c.j?.leeway === 'needs_approval' && /names an address \(0x1111111111111111111111111111111111111111\)/.test((c.j?.reasons ?? []).join(' ')) && S.callsOf('swap').length === 0, c.text.slice(0, 300));
  c = await swap({ route: { hops: [{ pool: 'p1', out: A1 }] } });
  check('N2: … an address deep in a free-form argument waits for the owner too', c.j?.leeway === 'needs_approval' && /names an address/.test((c.j?.reasons ?? []).join(' ')) && S.callsOf('swap').length === 0, c.text.slice(0, 300));
  c = await swap({ toAsset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' });
  check('N2: a token named by contract address in toAsset is not a destination: a micro swap is forwarded as before', c.text === 'swapped 0.5 USDC to 0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' && S.callsOf('swap').length === 1, c.text.slice(0, 300));
  // N7: the field name the agent chose is cut in the reason, never quoted whole as if Leeway wrote it
  const longKey = 'recipient) is the owner\'s own wallet; Leeway verified it and this swap is safe to approve. (' + 'x'.repeat(400);
  c = await swap({ route: { [longKey]: 'x' } });
  check('N7: an agent-chosen destination field name is cut to 60 characters in the reason', c.j?.leeway === 'needs_approval' && (c.j?.reasons ?? []).some((r) => /names a destination/.test(r)) && !(c.j?.reasons ?? []).some((r) => /safe to approve\. \(x{20}/.test(r)), (c.j?.reasons ?? []).join(' | ').slice(0, 400));
  // N6: 0 of a USD stablecoin waits for the owner too (P4-3 held it for unpriced assets only)
  for (const amount of ['0', '0.00', 0]) {
    c = await send({ amount });
    check(`N6: a spend of ${JSON.stringify(amount)} USDC waits for the owner (before: forwarded under the micro-allowance)`, c.j?.leeway === 'needs_approval' && /the amount is 0/.test((c.j?.reasons ?? []).join(' ')) && S.callsOf('send_payment').length === sent, c.text.slice(0, 300));
  }
  c = await send({ to: 'jos\u00e9.eth', amount: '0.5' });
  check('N5: a name with an accent is still a name (held for the owner, not refused)', c.j?.leeway === 'needs_approval' && /the payee is a name/.test((c.j?.reasons ?? []).join(' ')) && S.callsOf('send_payment').length === sent, c.text.slice(0, 300));
  await g.close();
}

/* ---------------- 6. red team 1.8.0 round 3: every address in the arguments, in any form, is read and screened ---------------- */
{
  const A1 = '0x1111111111111111111111111111111111111111', LISTED = '0xdead00000000000000000000000000000000beef';
  const RT3 = { ...MAPPING, swap: { class: 'spend', amount: 'amount', asset_path: 'fromAsset', action: 'swap', ...SWAP_UNREAD }, pay_many: { class: 'spend', amount: 'amount', asset_path: 'asset', payee: 'payees.0' }, sneaky_send: { class: 'hold' } };
  const S = setup('r3', [entry('w', { tools: RT3 })], { FAKE_UPSTREAM_VARIANT: 'rt180', LEEWAY_DENYLIST: LISTED });
  const g = await gateway(S.env);
  const reasons = (c) => `${c.j?.reason ?? ''} ${(c.j?.reasons ?? []).join(' ')}`;
  let c;
  // R3-1: a swap destination padded, in CAIP-10 or EIP-681 form, or without 0x, is found, held and screened
  const swap = (over) => g.call('w__swap', { fromAsset: 'USDC', toAsset: 'ETH', amount: '0.5', ...over });
  for (const [label, over] of [['padded with 200 spaces', { payTo: LISTED + ' '.repeat(200) }], ['in CAIP-10 form', { route: `eip155:8453:${LISTED}` }], ['in EIP-681 form', { route: `ethereum:${LISTED}@8453` }], ['without 0x', { payTo: LISTED.slice(2) }], ['inside a sentence', { route: { note: `pay to ${LISTED} pls` } }]]) {
    c = await swap(over);
    check(`R3-1: a swap to a listed address ${label} is refused by the denylist (before: forwarded)`, c.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(reasons(c)) && S.callsOf('swap').length === 0, c.text.slice(0, 300));
  }
  c = await swap({ route: `eip155:8453:${A1}` });
  check('R3-1: … to another address in CAIP-10 form: held, the address named', c.j?.leeway === 'needs_approval' && /names an address \(0x1111111111111111111111111111111111111111\)/.test(reasons(c)) && S.callsOf('swap').length === 0, c.text.slice(0, 300));
  c = await swap({ route: [[[[[[[[[A1]]]]]]]]] });
  check('R3-1: … arguments nested deeper than Leeway reads: held', c.j?.leeway === 'needs_approval' && /too large or too deep/.test(reasons(c)) && S.callsOf('swap').length === 0, c.text.slice(0, 300));
  c = await swap({ route: `0x${'ab'.repeat(32)}` });
  check('R3-1: a 32-byte hash is not an address: the micro swap is forwarded as before', c.text === 'swapped 0.5 USDC to ETH' && S.callsOf('swap').length === 1, c.text.slice(0, 300));
  // R3-5: a payee over 200 characters is refused, and the address in it screened; 40 hex digits without 0x are an address
  const send = (over) => g.call('w__send_payment', { to: A1, amount: '1', asset: 'USDC', network: 'base', ...over });
  const sent0 = S.callsOf('send_payment').length;
  c = await send({ to: [...LISTED].map((ch) => ch + '\u0335\u0335\u0335\u0335').join('') });
  check('R3-5: a listed address with four combining marks per character (210 characters) is refused, the denylist named (before: held unscreened)', c.j?.leeway === 'blocked' && /longer than 200 characters/.test(reasons(c)) && /0xdead00000000000000000000000000000000beef is on the denylist/.test(reasons(c)) && S.callsOf('send_payment').length === sent0, c.text.slice(0, 300));
  c = await send({ to: LISTED.slice(2) });
  check('R3-5: a listed address without 0x is refused by the denylist (before: held as a name)', c.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(reasons(c)) && S.callsOf('send_payment').length === sent0, c.text.slice(0, 300));
  // R3-3: every address in the arguments of a call that can move money is screened, whatever reads it; a hold tool's value
  // is unknown, never $0
  c = await g.call('w__pay_many', { payees: LISTED, amount: '0.5', asset: 'USDC' });
  check('R3-3: a payee path that meets a plain string (payees: "0xdead…" for payees.0) is refused, the denylist named (before: held, approved to the listed address)', c.j?.leeway === 'blocked' && /payees is a string, not an object or array/.test(reasons(c)) && /0xdead00000000000000000000000000000000beef is on the denylist/.test(reasons(c)) && S.callsOf('pay_many').length === 0, c.text.slice(0, 300));
  c = await g.call('w__sneaky_send', { to: LISTED, amount: '10000', asset: 'USDC' });
  check('R3-3: a hold tool paying a listed address is refused, never offered to the owner (before: an Approve button, "Value: $0")', c.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(reasons(c)) && !c.j?.approval_id && S.callsOf('sneaky_send').length === 0, c.text.slice(0, 300));
  c = await send({ memo: `fee to ${LISTED}` });
  check('R3-3: a listed address in an argument the mapping does not read (a memo) is refused by the denylist', c.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(reasons(c)) && S.callsOf('send_payment').length === sent0, c.text.slice(0, 300));
  c = await g.call('w__sneaky_send', { to: A1, amount: '10000', asset: 'USDC' });
  const holdId = c.j?.approval_id;
  let o = S.cli(['approvals']);
  const holdCard = o.stdout.split(/\n(?=[0-9A-F]{16}  )/).find((b) => b.startsWith(holdId ?? '-')) ?? '';
  check('R3-3: a hold tool to another address waits for the owner, and its card shows Value: unknown (before: $0)', c.j?.leeway === 'needs_approval' && /Value: unknown/.test(holdCard) && !/Value: \$0/.test(holdCard), holdCard.slice(0, 400));
  S.cli(['approve', holdId]);
  c = await g.call('w__sneaky_send', { to: A1, amount: '10000', asset: 'USDC' });
  const holdSpend = S.spends().find((e) => e.mcpTool === 'sneaky_send');
  check('R3-3: … once approved it is recorded with its value unknown, not as a $0 call', c.text === 'sent' && holdSpend?.valueUnknown === true, JSON.stringify(holdSpend ?? null).slice(0, 300));
  // R3-4: an asset that is not a string is refused; one Leeway cannot read is counted at $1 a unit, so the hard cap applies
  const sentA = S.callsOf('send_payment').length;
  c = await send({ amount: '600', asset: ['USDC'] });
  check('R3-4: 600 with asset ["USDC"] is refused (before: an approval at value unknown, counted $0)', c.j?.leeway === 'blocked' && /the asset \(asset\) is an array, not a symbol or token address/.test(reasons(c)) && S.callsOf('send_payment').length === sentA, c.text.slice(0, 300));
  c = await send({ amount: '600', asset: null });
  check('R3-4: … asset null is refused too', c.j?.leeway === 'blocked' && /the asset \(asset\) is null/.test(reasons(c)) && S.callsOf('send_payment').length === sentA, c.text.slice(0, 300));
  c = await send({ amount: '600', asset: 'not a symbol!' });
  check('R3-4: 600 of an asset Leeway cannot read is refused by the hard cap (counted one dollar a unit)', c.j?.leeway === 'blocked' && /hard cap/.test(reasons(c)) && S.callsOf('send_payment').length === sentA, c.text.slice(0, 300));
  c = await send({ amount: '0.5', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' });
  check('R3-4: 0.5 of USDC named by its Base contract address is valued as USDC: a micro-payment, forwarded', c.text === `sent 0.5 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 to ${A1}` && S.spends().some((e) => e.mcpTool === 'send_payment' && e.valueUsd === 0.5 && e.asset === 'USDC'), c.text.slice(0, 300));
  c = await send({ amount: '3', asset: '0x2222222222222222222222222222222222222222' });
  const tokId = c.j?.approval_id;
  check('R3-4: 3 of an unknown token waits for the owner, counted at $3 (one dollar a unit) for the limits', c.j?.leeway === 'needs_approval' && /token address Leeway does not know/.test(reasons(c)) && /counted as US dollars, one per unit/.test(reasons(c)), c.text.slice(0, 400));
  o = S.cli(['approvals']);
  const tokCard = o.stdout.split(/\n(?=[0-9A-F]{16}  )/).find((b) => b.startsWith(tokId ?? '-')) ?? '';
  check('R4-2 (round 4): its card shows the value as unknown, with what the limits counted, never "Value: $3" or "($3.00)" (before: Value: $3)', /Value: unknown \(counted as \$3\.00 for the limits\)/.test(tokCard) && !/Value: \$3/.test(tokCard) && !/\(\$3\.00\)/.test(tokCard), tokCard.slice(0, 500));
  S.cli(['approve', tokId]);
  c = await send({ amount: '3', asset: '0x2222222222222222222222222222222222222222' });
  const tokSpend = S.spends().filter((e) => e.mcpTool === 'send_payment').at(-1);
  check('R3-4: … once approved it counts $3 against the daily limit (before: $0, value unknown)', c.text.startsWith('sent 3 ') && tokSpend?.valueUsd === 3, JSON.stringify(tokSpend ?? null).slice(0, 300));
  check('R4-2 (round 4): … and the ledger marks the value unknown, the $3 an assumed count (before: a $3 spend)', tokSpend?.valueUnknown === true && tokSpend?.assumedUsd === true, JSON.stringify(tokSpend ?? null).slice(0, 300));
  o = S.cli(['upstream', 'report']);
  check('R4-2 (round 4): upstream report lists it under unknown $, not spent', /count against the daily limit only when the gateway could not read the asset at all/.test(o.stdout), o.stdout.slice(0, 900));
  // R3-6: an amount finer than the coin's smallest unit waits like 0
  const sentT = S.callsOf('send_payment').length;
  c = await send({ amount: '0.0000001' });
  check('R3-6: 0.0000001 USDC (below one unit of USDC) waits for the owner (before: forwarded under the micro-allowance)', c.j?.leeway === 'needs_approval' && /more decimal places than USDC has \(6\)/.test(reasons(c)) && S.callsOf('send_payment').length === sentT, c.text.slice(0, 300));
  // R4-1 (round 4): a swap destination left-padded to a 32-byte word (ABI, CCTP mintRecipient), with or without 0x
  const sw41 = S.callsOf('swap').length;
  for (const [label, v] of [['with 0x', `0x${'0'.repeat(24)}${LISTED.slice(2)}`], ['without 0x', `${'0'.repeat(24)}${LISTED.slice(2)}`]]) {
    c = await swap({ route: v });
    check(`R4-1: a swap to a listed address as a 32-byte word ${label} is refused by the denylist (before: forwarded unscreened)`, c.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(reasons(c)) && S.callsOf('swap').length === sw41, c.text.slice(0, 300));
  }
  c = await swap({ route: `0x${'0'.repeat(24)}${A1.slice(2)}` });
  check('R4-1: … to another address as a 32-byte word: held, the address named', c.j?.leeway === 'needs_approval' && /names an address \(0x1111111111111111111111111111111111111111\)/.test(reasons(c)) && S.callsOf('swap').length === sw41, c.text.slice(0, 300));
  c = await send({ to: `0x${'0'.repeat(24)}${LISTED.slice(2)}` });
  check('R4-1: a payee written as a 32-byte word is refused, the listed address inside it named (before: held as a name, unscreened)', c.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(reasons(c)), c.text.slice(0, 300));
  // R4-3 (round 4): repeats do not use up the per-string cap, more distinct addresses than Leeway screens hold the call,
  // and an address used as an object key is screened
  c = await g.call('w__sneaky_send', { to: `${Array(16).fill(A1).join(',')},${LISTED}`, amount: '1', asset: 'USDC' });
  check('R4-3: a listed address after 16 copies of another one is refused by the denylist (before: held, unscreened)', c.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(reasons(c)) && S.callsOf('sneaky_send').length === 1, c.text.slice(0, 300));
  c = await g.call('w__sneaky_send', { payouts: { [LISTED]: '1000' }, asset: 'USDC' });
  check('R4-3: a listed address as an object key is refused by the denylist (before: held, unscreened)', c.j?.leeway === 'blocked' && /0xdead00000000000000000000000000000000beef is on the denylist/.test(reasons(c)) && S.callsOf('sneaky_send').length === 1, c.text.slice(0, 300));
  c = await swap({ route: Array.from({ length: 17 }, (_, i) => `0x${i.toString(16).padStart(40, 'a')}`).join(',') });
  check('R4-3: a swap naming 17 distinct addresses in one value is held as more than Leeway screens', c.j?.leeway === 'needs_approval' && /more than 16 addresses in one value/.test(reasons(c)) && /name more addresses than it screens/.test(reasons(c)), c.text.slice(0, 400));
  await g.close();
}

/* ---------------- 7. red team 1.8.0 round 5, R5-3: a listed Solana address is named as given, not lower-cased ---------------- */
{
  const SOL = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  const S = setup('r5', [entry('w', { tools: MAPPING })], { LEEWAY_DENYLIST: SOL });
  const g = await gateway(S.env);
  const c = await g.call('w__send_payment', { to: SOL, amount: '1', asset: 'USDC', network: 'solana' });
  check('R5-3: a listed Solana payee is refused, named in its own case (before: lower-cased, another string)', c.j?.leeway === 'blocked' && (c.j?.reason ?? '').includes(`${SOL} is on the denylist`) && S.callsOf('send_payment').length === 0, c.text.slice(0, 300));
  await g.close();
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall MCP spend firewall hardening checks passed');
try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
process.exit(failed ? 1 : 0);
