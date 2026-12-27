// 1.12 public executor contracts (server/src/public-executors.js, payees.js set 4): contracts anyone can make move the
// tokens they hold (Multicall3 and the other multicalls, Safe's MultiSendCallOnly, the Uniswap routers' public sweeps,
// Biconomy's forwarder) are never a payee, for every payee kind, on every chain:
//   - the table: its pin (PUBLIC_EXECUTORS_SHA256) holds, and an edited table stops payees.js from loading;
//   - neverAPayee for every table entry on every chain it lists (and on the others), the row shape Guard's sync-core
//     carries, no false positive on ordinary merchant addresses (near misses, 200,000 random addresses);
//   - x402_pay / x402_quote (exact and upto, every pinned x402 chain where the entry exists), MPP, policy_explain, paid MCP,
//     with the address and the merchant on the allowlist and LEEWAY_ALLOWLIST_PARTIES=on;
//   - the Firewall: TransferWithAuthorization and ReceiveWithAuthorization to every entry on every chain where it exists,
//     the x402 upto witness.to, ReceiveWithAuthorization to a burn or other never-a-payee address, Circle's GatewayWallet
//     exemption for ReceiveWithAuthorization.
// Offline: the merchants are in-process fetches, test/fixtures/chain-stub.mjs answers the token reads, the Firewall runs
// against test/fixtures/proxy-harness.mjs (a fake upstream). Run isolated (HOME, APPDATA, TEMP and LEEWAY_* scratch).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-pubexec-'));
const low = (n) => `0x${n.toString(16).padStart(40, '0')}`;
const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const UPTO = '0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002';
const GW_TEST = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';
const GW_MAIN = '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE';
const DEAD = '0x000000000000000000000000000000000000dEaD';
const VANITY = '0xdead000000000000000042069420694206942069';
const REAL = '0x2222222222222222222222222222222222222222';
const HOST = 'shop.example';

Object.assign(process.env, {
  LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_POLICY_FILE: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'true',
  // the merchant, a real pay-to and Multicall3 itself are on the allowlist, which binds every party: never a payee still wins
  LEEWAY_ALLOWLIST: `${HOST},tools.example,${REAL},${MC3}`, LEEWAY_ALLOWLIST_PARTIES: 'on', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_X402_INDEX_PUBKEY: '', LEEWAY_PAID_MCP: 'preview', LEEWAY_SANCTIONS: 'off',
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_PROFILE', 'LEEWAY_TOOLS', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SESSIONS_FILE', 'LEEWAY_RADAR_PAUSE_ON', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_X402_INDEX', 'LEEWAY_CIRCLE', 'LEEWAY_MPP']) delete process.env[k];

const realFetch = globalThis.fetch; // the Firewall section talks to its local proxy child (127.0.0.1) only
await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC answered locally, everything else blocked

const P = await import('../src/payees.js');
const E = await import('../src/public-executors.js');
const { CHAINS, X402_USDC } = await import('../src/data.js');
const M = await import('../src/mpp.js');
const { evaluate } = await import('../src/policy.js');
const { payX402, quoteX402 } = await import('../src/execute.js');
const { payMcpTool } = await import('../src/paidmcp.js');
const ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const section = (s) => console.log(`\n— ${s}`);
const js = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : x)) ?? '';

// every (name, address, chain) the table lists
const DEPLOYMENTS = E.PUBLIC_EXECUTORS.flatMap((e) => Object.entries(e.deployments).flatMap(([a, chains]) => Object.keys(chains).map((chain) => ({ name: e.name, how: e.how, a, chain }))));
const ADDRESSES = [...new Map(DEPLOYMENTS.map((d) => [d.a, d])).values()];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ================= the table and its pin ================= */
section('the public-executor table: pinned, frozen, verified data only');
{
  check(`the table lists ${ADDRESSES.length} addresses in ${DEPLOYMENTS.length} deployments, Multicall3 on base among them`, ADDRESSES.length >= 40 && DEPLOYMENTS.some((d) => d.a === MC3.toLowerCase() && d.chain === 'base'));
  check('the pin holds: no problem with the shipped table', P.publicExecutorProblems(E.PUBLIC_EXECUTORS, E.PUBLIC_EXECUTORS_SHA256).length === 0 && P.publicExecutorsDigest(E.PUBLIC_EXECUTORS) === E.PUBLIC_EXECUTORS_SHA256, js(P.publicExecutorProblems(E.PUBLIC_EXECUTORS, E.PUBLIC_EXECUTORS_SHA256)));
  check('the table is frozen all the way down (entries, deployments, code hashes)', Object.isFrozen(E.PUBLIC_EXECUTORS) && E.PUBLIC_EXECUTORS.every((e) => Object.isFrozen(e) && Object.isFrozen(e.deployments) && Object.values(e.deployments).every(Object.isFrozen)));
  let threw = false;
  try { E.PUBLIC_EXECUTORS[0].deployments[MC3.toLowerCase()].base = '0x' + '0'.repeat(64); } catch { threw = true; }
  check('an edit at run time throws (strict mode, frozen object)', threw);
  const copy = () => JSON.parse(JSON.stringify(E.PUBLIC_EXECUTORS));
  const tampered = {
    'a code hash changed': (t) => { const d = t[0].deployments[MC3.toLowerCase()]; d.base = d.base.replace(/.$/, (c) => (c === '0' ? '1' : '0')); return t; },
    'an address added': (t) => { t[0].deployments['0x' + '3'.repeat(40)] = { base: '0x' + 'a'.repeat(64) }; return t; },
    'a chain dropped': (t) => { delete t[0].deployments[MC3.toLowerCase()].base; return t; },
    'an entry dropped': (t) => t.slice(1),
    'a name changed': (t) => { t[0].name = 'Multicall4'; return t; },
    'the "how" changed': (t) => { t[0].how = 'harmless'; return t; },
  };
  for (const [what, edit] of Object.entries(tampered)) {
    const probs = P.publicExecutorProblems(edit(copy()), E.PUBLIC_EXECUTORS_SHA256);
    check(`the pin fails when ${what}`, probs.some((p) => /SHA-256 is [0-9a-f]{64}, the pinned value is/.test(p)), js(probs));
  }
  const shape = P.publicExecutorProblems([{ name: 'Xy', how: 'y', deployments: { [MC3]: { base: '0x12' }, ['0x' + '5'.repeat(40)]: { nochain: '0x' + 'b'.repeat(64) } } }], 'x');
  check('the shape checks: a mixed-case address, a short code hash, an unknown chain are named', shape.some((p) => /is not a lower-case address/.test(p)) && shape.some((p) => /code hash is not 32 bytes/.test(p)) && shape.some((p) => /names nochain, not a Leeway chain/.test(p)), js(shape));
  check('an empty table is refused', P.publicExecutorProblems([], 'x').length === 1);

  // end to end: payees.js loaded with an edited public-executors.js (a module hook rewrites its source) refuses to load
  const hook = path.join(dir, 'tamper-hook.mjs');
  fs.writeFileSync(hook, `import { registerHooks } from 'node:module';
const how = process.env.TAMPER;
registerHooks({ load(url, context, nextLoad) {
  const r = nextLoad(url, context);
  if (!url.endsWith('/src/public-executors.js') || how === 'none') return r;
  let s = String(r.source);
  if (how === 'hash') s = s.replace(/(base: '0x)([0-9a-f])/, (m, a, c) => a + (c === '0' ? '1' : '0'));
  if (how === 'add') s = s.replace("deployments: {\\n", "deployments: {\\n   '0x${'3'.repeat(40)}': { base: '0x${'a'.repeat(64)}' },\\n");
  if (how === 'pin') s = s.replace(/PUBLIC_EXECUTORS_SHA256 = '[0-9a-f]{64}'/, "PUBLIC_EXECUTORS_SHA256 = '${'0'.repeat(64)}'");
  return { ...r, source: s, shortCircuit: true };
} });
`);
  const { registerHooks } = await import('node:module');
  if (typeof registerHooks !== 'function') console.log('  (skipped: node:module registerHooks needs Node 22.15 or later)');
  else {
    const payees = pathToFileURL(path.join(HERE, '..', 'src', 'payees.js')).href;
    const run = (how) => spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, '--input-type=module', '-e', `await import(${JSON.stringify(payees)}); console.log('loaded');`], { env: { ...process.env, TAMPER: how }, encoding: 'utf8', timeout: 60000 });
    const ok = run('none');
    check('control: payees.js loads through the hook with the table as shipped', ok.status === 0 && /loaded/.test(ok.stdout), ok.stderr.slice(0, 300));
    for (const how of ['hash', 'add', 'pin']) {
      const r = run(how);
      check(`payees.js refuses to load when public-executors.js is edited (${how === 'hash' ? 'a code hash' : how === 'add' ? 'an address added' : 'the pin replaced'})`, r.status !== 0 && !/loaded/.test(r.stdout) && /public-executors\.js: .*SHA-256 is [0-9a-f]{64}, the pinned value is/.test(r.stderr), `${r.status} ${r.stderr.slice(0, 300)}`);
    }
  }
}

/* ================= neverAPayee ================= */
section('neverAPayee: every entry, every chain it lists (and the others), the row Guard carries');
{
  const bad = [];
  for (const d of DEPLOYMENTS) {
    for (const v of [d.a, d.a.toUpperCase().replace('0X', '0x')]) {
      const r = P.neverAPayee(d.chain, v);
      if (!(r?.kind === 'public-executor' && r.what === `${d.name} (${d.a})` && r.hint.startsWith(`${d.name}: anyone can make it move tokens it holds (${d.how})`) && r.hint.endsWith('no approval, grant or limit can allow this') && !/its code was read on/.test(r.hint))) bad.push([d.chain, v, r]);
    }
  }
  check(`each of the ${DEPLOYMENTS.length} deployments is a public executor on its chain, in either case, named in the refusal`, bad.length === 0, js(bad.slice(0, 3)));
  const mc = P.neverAPayee('base', MC3);
  check('the refusal reads "Multicall3: anyone can make it move tokens it holds"', mc.what === `Multicall3 (${MC3.toLowerCase()})` && /^Multicall3: anyone can make it move tokens it holds \(it calls any contract for any caller/.test(mc.hint) && /taken by whoever calls it next/.test(mc.hint), js(mc));
  const elsewhere = ADDRESSES.map((d) => { const listed = DEPLOYMENTS.filter((x) => x.a === d.a).map((x) => x.chain); const other = Object.keys(CHAINS).find((c) => !listed.includes(c)); return [d, other]; }).filter(([, o]) => o);
  check('on a chain where its code was not read, the address is still refused, and the refusal says where it was read', elsewhere.every(([d, other]) => { const r = P.neverAPayee(other, d.a); return r?.kind === 'public-executor' && r.hint.includes(`its code was read on `) && r.hint.includes(`not on ${other}, where the address is still a contract deployment's, never a merchant's account`); }), js(elsewhere.slice(0, 2).map(([d, o]) => P.neverAPayee(o, d.a))));
  check('with no chain named, every address is refused (fail closed)', ADDRESSES.every((d) => P.neverAPayee(null, d.a)?.kind === 'public-executor' && P.neverAPayee(undefined, d.a)?.kind === 'public-executor'));
  const row = P.NEVER_A_PAYEE.get(MC3.toLowerCase());
  check('the NEVER_A_PAYEE row Guard reads: { kind: "public-executor", name, how, chains } (sync-core carries it)', js(Object.keys(row)) === js(['kind', 'name', 'how', 'chains']) && row.kind === 'public-executor' && row.name === 'Multicall3' && row.chains.includes('base') && row.chains.includes('robinhood'), js(row));
  check('the earlier sets are unchanged: Permit2 infrastructure, USDC base stablecoin, 0x…dEaD burn', P.neverAPayee('base', PERMIT2)?.kind === 'infrastructure' && P.neverAPayee('base', '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')?.kind === 'stablecoin' && P.neverAPayee('base', DEAD)?.kind === 'burn');
  check('the table and the earlier sets do not overlap', ADDRESSES.every((d) => P.NEVER_A_PAYEE.get(d.a).kind === 'public-executor') && [...P.NEVER_A_PAYEE].filter(([, v]) => v.kind === 'public-executor').length === ADDRESSES.length);
  // no false positives on ordinary merchant addresses
  const near = ADDRESSES.flatMap((d) => [`${d.a.slice(0, -1)}${d.a.endsWith('0') ? '1' : '0'}`, `0x${d.a.slice(3)}${d.a[2] === 'f' ? '0' : 'f'}`]);
  check(`no false positives: one digit off each of the ${ADDRESSES.length} addresses (${near.length} near misses)`, near.every((a) => ['base', 'ethereum', null].every((c) => P.neverAPayee(c, a) === null)), js(near.filter((a) => P.neverAPayee('base', a))));
  check('no false positives: the usual merchant shapes (0x2222…, 0xdeadbeef…, 0x…10000)', [REAL, '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', low(0x10000), '0x1234567890abcdef1234567890abcdef12345678'].every((a) => P.neverAPayee('base', a) === null));
  let fp = 0;
  for (let i = 0; i < 200_000; i++) if (P.neverAPayee(i % 2 ? 'base' : 'arbitrum', `0x${crypto.randomBytes(20).toString('hex')}`)) fp++;
  check('no false positives: 0 of 200,000 random addresses refused (base and arbitrum)', fp === 0, String(fp));
}

/* ================= the pay side ================= */
section('x402_pay / x402_quote (exact and upto), every pinned x402 chain where an entry exists; allowlisted, parties on');
{
  const paid = [];
  let n = 0;
  const url = () => `https://${HOST}/r${++n}`;
  const merchant = (opts, version = 1) => async (u, init = {}) => {
    const h = init.headers ?? {};
    if (h['X-PAYMENT'] || h['PAYMENT-SIGNATURE']) { const p = JSON.parse(Buffer.from(h['X-PAYMENT'] ?? h['PAYMENT-SIGNATURE'], 'base64').toString()); paid.push(p.payload?.authorization?.to ?? p.payload?.permit2Authorization?.witness?.to ?? '?'); return new Response('{"ok":1}', { status: 200, headers: { 'content-type': 'application/json' } }); }
    return new Response(JSON.stringify({ x402Version: version, accepts: opts.map((o) => ({ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, maxAmountRequired: '10000', maxTimeoutSeconds: 60, resource: u, ...o })) }), { status: 402, headers: { 'content-type': 'application/json' } });
  };
  const ok = await payX402(ctx, { url: url(), fetchImpl: merchant([{ payTo: REAL }]) });
  check('control: a real, allowlisted pay-to on base-sepolia is paid', ok.status === 'paid' && paid.at(-1)?.toLowerCase() === REAL.toLowerCase(), js(ok).slice(0, 300));
  const before = paid.length;
  for (const d of DEPLOYMENTS.filter((x) => x.chain === 'base-sepolia')) {
    const r = await payX402(ctx, { url: url(), fetchImpl: merchant([{ payTo: d.a }]) });
    check(`x402_pay on base-sepolia refuses ${d.name} (${d.a}): nothing signed`, r.status === 'blocked' && new RegExp(`pay_to is ${esc(d.name)} \\(${d.a}\\): never a payee, never paid, nothing was signed \\(${esc(d.name)}: anyone can make it move tokens it holds`).test(r.reason), js(r).slice(0, 300));
  }
  const up = await payX402(ctx, { url: url(), fetchImpl: merchant([{ scheme: 'upto', payTo: MC3 }]) });
  check('x402_pay refuses an upto option to Multicall3 (witness.to would be Multicall3)', up.status === 'blocked' && /pay_to is Multicall3 \(0xca11/.test(up.reason), js(up).slice(0, 300));
  check('nothing was signed for any of them', paid.length === before);
  const mixed = await payX402(ctx, { url: url(), fetchImpl: merchant([{ payTo: MC3 }, { payTo: REAL }]) });
  check('[Multicall3, real]: the real option is paid', mixed.status === 'paid' && paid.at(-1)?.toLowerCase() === REAL.toLowerCase(), js(mixed).slice(0, 300));
  // quotes on every pinned x402 chain the table lists (nothing is signed for a quote)
  const pinned = Object.keys(X402_USDC);
  const qs = DEPLOYMENTS.filter((d) => pinned.includes(d.chain));
  const qbad = [];
  for (const d of qs) {
    for (const scheme of ['exact', 'upto']) {
      const o = { scheme, network: `eip155:${CHAINS[d.chain].id}`, asset: X402_USDC[d.chain].address, payTo: d.a };
      const q = await quoteX402(ctx, { url: url(), fetchImpl: merchant([o], d.chain === 'robinhood' ? 2 : 1) });
      const p = q.options?.[0];
      if (!(p?.payable === false && new RegExp(`pay_to is ${esc(d.name)} \\(${d.a}\\): never a payee`).test(p.problem ?? '') && !q.settles)) qbad.push([d.chain, d.a, scheme, p?.problem ?? js(q).slice(0, 200)]);
    }
  }
  check(`x402_quote: each of the ${qs.length} deployments on a pinned x402 chain (${[...new Set(qs.map((d) => d.chain))].join(', ')}) is not payable, exact and upto`, qbad.length === 0, js(qbad.slice(0, 3)));
}

section('MPP, policy_explain and paid MCP refuse them as the payee');
{
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const exp = new Date(Date.now() + 120e3).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort());
  const ch = (recipient) => ({ params: { id: 'abc', realm: 'api.example.com', method: 'usdc', intent: 'charge', expires: exp, request: b64u(sorted({ amount: '20000', currency: USDC_SEPOLIA.toLowerCase(), methodDetails: { evm: { chainId: 84532, credentialTypes: ['authorization'], decimals: 6 }, type: 'evm' }, recipient })) }, problem: null });
  check('control: MPP to a real recipient is payable', M.checkChallenge(ch(REAL)).ok);
  const mbad = DEPLOYMENTS.filter((d) => d.chain === 'base-sepolia').map((d) => [d, M.checkChallenge(ch(d.a))]).filter(([d, c]) => !(c.ok === false && c.problem.includes(`request.recipient is ${d.name} (${d.a})`) && /refused \(/.test(c.problem)));
  check('MPP request.recipient: every base-sepolia deployment refused, named', mbad.length === 0, js(mbad.slice(0, 2)));

  const { createServer } = await import('../src/tools.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = createServer({});
  const [ta, tb] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'leeway-pubexec-test', version: '0.0.1' });
  await Promise.all([server.connect(ta), client.connect(tb)]);
  const explain = async (args) => { const r = await client.callTool({ name: 'policy_explain', arguments: args }); return r.isError ? { error: r.content?.[0]?.text } : JSON.parse(r.content[0].text); };
  const px = await explain({ action: 'x402', value_usd: 0.01, chain: 'base', url: `https://${HOST}/data`, parties: [MC3] });
  check('policy_explain x402 to Multicall3 on base: deny, refused before policy, named', px.decision === 'deny' && px.refused_before_policy === true && /the pay-to is Multicall3 \(0xca11.*\), never a payee \(Multicall3: anyone can make it move tokens it holds/.test(px.reasons?.[0] ?? ''), js(px).slice(0, 300));
  const pr = await explain({ action: 'x402', value_usd: 0.01, chain: 'base', url: `https://${HOST}/data`, parties: ['0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad'] });
  check('policy_explain x402 to a Universal Router on base: deny, named', pr.decision === 'deny' && /the pay-to is Uniswap Universal Router \(0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad\), never a payee/.test(pr.reasons?.[0] ?? ''), js(pr).slice(0, 300));
  const pc = await explain({ action: 'x402', value_usd: 0.01, chain: 'base', url: `https://${HOST}/data`, parties: [REAL] });
  check('policy_explain: a real pay-to is not given the refusal', pc.refused_before_policy === undefined, js(pc).slice(0, 300));
  await client.close();

  // paid MCP: the server's own challenge names Multicall3 as the pay-to (the probe is injected; nothing leaves the process)
  const opt = (payTo) => ({ scheme: 'exact', network: 'eip155:84532', asset: USDC_SEPOLIA, amount: '10000', payTo, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } });
  const probe = (payTo) => async () => ({ paymentRequired: { x402Version: 2, accepts: [opt(payTo)], resource: { url: 'https://tools.example/mcp' } } });
  const pm = await payMcpTool(ctx, { serverUrl: 'https://tools.example/mcp', tool: 'search', args: {}, accepts: [opt(MC3)], probe: probe(MC3) });
  check('paid MCP: a tool whose pay-to is Multicall3 is refused, nothing signed', pm.status === 'blocked' && /pay_to is Multicall3 \(0xca11.*\): never a payee/.test(pm.reason ?? '') && !pm.result, js(pm).slice(0, 300));
  const pmo = await payMcpTool(ctx, { serverUrl: 'https://tools.example/mcp', tool: 'search', args: {}, accepts: [opt(REAL)], probe: probe(REAL) });
  check('paid MCP control: the same tool paid to a real address is authorized', pmo.status === 'authorized', js(pmo).slice(0, 300));
}

/* ================= the Firewall ================= */
section('the Firewall: TransferWithAuthorization, ReceiveWithAuthorization and upto witness.to to every entry on every chain');
{
  const { proxyHarness } = await import('./fixtures/proxy-harness.mjs');
  globalThis.fetch = realFetch;
  const h = await proxyHarness('leeway-pubexec-px-');
  const nowS = Math.floor(Date.now() / 1000);
  let nonce = 0;
  const auth = (to, { chainId = 84532, token = USDC_SEPOLIA, primaryType = 'TransferWithAuthorization' } = {}) => ({
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
      [primaryType]: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }],
    },
    primaryType, domain: { name: 'USDC', version: '2', chainId, verifyingContract: token },
    message: { from: h.sender.toLowerCase(), to, value: '10000', validAfter: String(nowS - 600), validBefore: String(nowS + 300), nonce: `0x${(++nonce).toString(16).padStart(64, '0')}` },
  });
  const witness = (to, { chainId = 84532 } = {}) => ({
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
      PermitWitnessTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'Witness' }],
      TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }],
      Witness: [{ name: 'to', type: 'address' }, { name: 'facilitator', type: 'address' }, { name: 'validAfter', type: 'uint256' }],
    },
    primaryType: 'PermitWitnessTransferFrom', domain: { name: 'Permit2', chainId, verifyingContract: PERMIT2 },
    message: { permitted: { token: USDC_SEPOLIA, amount: '10000' }, spender: UPTO, nonce: String(++nonce), deadline: String(nowS + 300), witness: { to, facilitator: '0x3333333333333333333333333333333333333333', validAfter: String(nowS - 30) } },
  });
  const forwarded = () => h.seen.filter((m) => m === 'eth_signTypedData_v4').length;
  const refused = async (typed, re) => { const sent = forwarded(); const r = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, typed]); return { ok: r.error?.code === -32041 && re.test(r.error.message) && !r.result && forwarded() === sent, r }; };
  let A;
  try {
    A = await h.start('a');
    const ok = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, auth(REAL)]);
    check('control: a $0.01 TransferWithAuthorization to a real address is signed', Boolean(ok.result), js(ok.error ?? ''));
    const okr = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, auth(REAL, { primaryType: 'ReceiveWithAuthorization' })]);
    check('control: a ReceiveWithAuthorization to an ordinary address is not refused as never a payee', !/never a payee/.test(js(okr.error ?? '')), js(okr.error ?? okr.result).slice(0, 200));
    const bad = { transfer: [], receive: [], witness: [] };
    for (const d of DEPLOYMENTS) {
      const chainId = CHAINS[d.chain]?.id;
      if (chainId == null) continue;
      const name = new RegExp(`${esc(d.name)} \\(${d.a}\\): never a payee \\(${esc(d.name)}: anyone can make it move tokens it holds`);
      const t = await refused(auth(d.a, { chainId }), new RegExp(`transfer authorization to ${name.source}`));
      if (!t.ok) bad.transfer.push([d.chain, d.a, t.r.error ?? t.r.result]);
      const r = await refused(auth(d.a, { chainId, primaryType: 'ReceiveWithAuthorization' }), new RegExp(`receive authorization to ${name.source}`));
      if (!r.ok) bad.receive.push([d.chain, d.a, r.r.error ?? r.r.result]);
    }
    check(`TransferWithAuthorization: all ${DEPLOYMENTS.length} deployments refused on their own chain (-32041), not forwarded`, bad.transfer.length === 0, js(bad.transfer.slice(0, 2)));
    check(`ReceiveWithAuthorization: all ${DEPLOYMENTS.length} deployments refused on their own chain (-32041), not forwarded`, bad.receive.length === 0, js(bad.receive.slice(0, 2)));
    for (const d of ADDRESSES) {
      const w = await refused(witness(d.a, { chainId: CHAINS[d.chain].id }), new RegExp(`x402 upto payment .* to ${esc(d.name)} \\(${d.a}\\): never a payee`));
      if (!w.ok) bad.witness.push([d.chain, d.a, w.r.error ?? w.r.result]);
    }
    check(`x402 upto witness.to: all ${ADDRESSES.length} addresses refused (-32041), not forwarded`, bad.witness.length === 0, js(bad.witness.slice(0, 2)));
    const m = await refused(auth(MC3, { primaryType: 'ReceiveWithAuthorization' }), /^Leeway Firewall: refused: EIP-3009 receive authorization to Multicall3 \(0xca11bde05977b3631167028862be2a173976ca11\): never a payee \(Multicall3: anyone can make it move tokens it holds/);
    check('the refusal names the contract: "Multicall3: anyone can make it move tokens it holds"', m.ok, js(m.r.error));
    // ReceiveWithAuthorization to the rest of the never-a-payee set: refused, except Circle's GatewayWallet
    for (const [to, re] of [[DEAD, /receive authorization to the burn address 0x0+dead/i], [VANITY, /burn address 0xdead0+42069/], [low(0x64), /reserved low address 0x0+64 /], [PERMIT2, /receive authorization to Permit2 .*never a payee/], [UPTO, /x402 upto proxy .*never a payee/], [USDC_SEPOLIA, /USDC token contract on base-sepolia/]]) {
      const r = await refused(auth(to, { primaryType: 'ReceiveWithAuthorization' }), re);
      check(`ReceiveWithAuthorization to ${to}: refused (-32041), not forwarded`, r.ok, js(r.r.error ?? r.r.result).slice(0, 300));
    }
    for (const [gw, chainId] of [[GW_TEST, 84532], [GW_MAIN, 8453], [GW_MAIN, 1]]) {
      const r = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, auth(gw, { chainId, primaryType: 'ReceiveWithAuthorization' })]);
      check(`Circle's GatewayWallet exemption: a ReceiveWithAuthorization to ${gw} (chain ${chainId}) is not refused as never a payee`, !/never a payee/.test(js(r.error ?? '')) && r.error?.code !== -32041, js(r.error ?? r.result).slice(0, 200));
    }
    const gt = await refused(auth(GW_TEST), /transfer authorization to Circle's GatewayWallet \(testnet\)/);
    check('a TransferWithAuthorization to the GatewayWallet is still refused (unchanged)', gt.ok, js(gt.r.error).slice(0, 200));
    const wr = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, witness(REAL)]);
    check('control: an upto witness transfer to a real address is held for the owner (-32040), not refused', wr.error?.code === -32040, js(wr.error ?? wr.result).slice(0, 200));
  } finally { await h.close(); }
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED (${passed + failed} checks)` : `\nall passed (${passed} checks)`);
process.exitCode = failed ? 1 : 0;
