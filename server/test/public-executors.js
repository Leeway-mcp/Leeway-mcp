// 1.12 public executor contracts (server/src/public-executors.js, payees.js set 4): contracts anyone can make move the
// tokens they hold (Multicall3 and the other multicalls, Safe's MultiSendCallOnly, the Uniswap and PancakeSwap routers'
// and position managers' public sweeps, Biconomy's forwarder) are never a payee, for every payee kind, on every chain:
//   - the table: its pin (PUBLIC_EXECUTORS_SHA256, and a second copy here) holds, and a table edited without its pin
//     stops payees.js from loading; NEVER_A_PAYEE is a read-only view with frozen rows;
//   - neverAPayee for every table entry on every chain it lists (and on the others), the row shape Guard's sync-core
//     carries, no false positive on ordinary merchant addresses (near misses, 200,000 random addresses);
//   - x402_pay / x402_quote (exact and upto, every pinned x402 chain where the entry exists), MPP, policy_explain, paid MCP,
//     with the address and the merchant on the allowlist and LEEWAY_ALLOWLIST_PARTIES=on;
//   - the Firewall: TransferWithAuthorization and ReceiveWithAuthorization to every entry on every chain where it exists,
//     the x402 upto witness.to, ReceiveWithAuthorization to a burn or other never-a-payee address, Circle's GatewayWallet
//     exemption for ReceiveWithAuthorization; a permit (EIP-2612, DAI, Permit2 single, batch and witness transfer) whose
//     spender is an entry that calls any contract (anyCall) is refused, one whose spender is a router or a position
//     manager is held for the owner as before.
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
const ANYCALL = ADDRESSES.filter((d) => E.PUBLIC_EXECUTORS.find((e) => e.name === d.name).anyCall);
// the pin, copied here: a change to the table needs this line changed too (two edits a review sees)
const PIN = '612c83356837c6cacf6df35565c261284d8d689fcfae404d6fda3b63d8874f36';

/* ================= the table and its pin ================= */
section('the public-executor table: pinned, frozen, verified data only');
{
  check(`the table lists ${ADDRESSES.length} addresses in ${DEPLOYMENTS.length} deployments, Multicall3 on base among them`, ADDRESSES.length >= 40 && DEPLOYMENTS.some((d) => d.a === MC3.toLowerCase() && d.chain === 'base'));
  check('the pin in public-executors.js is the one copied in this test', E.PUBLIC_EXECUTORS_SHA256 === PIN, E.PUBLIC_EXECUTORS_SHA256);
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
    'anyCall flipped': (t) => { t[0].anyCall = !t[0].anyCall; return t; },
  };
  for (const [what, edit] of Object.entries(tampered)) {
    const probs = P.publicExecutorProblems(edit(copy()), E.PUBLIC_EXECUTORS_SHA256);
    check(`the pin fails when ${what}`, probs.some((p) => /SHA-256 is [0-9a-f]{64}, the pinned value is/.test(p)), js(probs));
  }
  const shape = P.publicExecutorProblems([{ name: 'Xy', how: 'y', anyCall: 'yes', deployments: { [MC3]: { base: '0x12' }, ['0x' + '5'.repeat(40)]: { nochain: '0x' + 'b'.repeat(64) } } }], 'x');
  check('the shape checks: a mixed-case address, a short code hash, an unknown chain, a non-boolean anyCall are named', shape.some((p) => /is not a lower-case address/.test(p)) && shape.some((p) => /code hash is not 32 bytes/.test(p)) && shape.some((p) => /names nochain, not a Leeway chain/.test(p)) && shape.some((p) => /anyCall must be true or false/.test(p)), js(shape));
  const tabs = ['a\tb', 'a\nb', 'a\rb', 'x'.repeat(201)].map((how) => P.publicExecutorProblems([{ name: 'Xy', how, anyCall: false, deployments: { ['0x' + '5'.repeat(40)]: { base: '0x' + 'b'.repeat(64) } } }], 'x'));
  check('a "how" with a tab, a newline or a carriage return, or over 200 characters, is refused (the digest stays one line per deployment)', tabs.every((p) => p.some((x) => /a "how" \(one line, at most 200 characters\)/.test(x))), js(tabs));
  check('an empty table is refused', P.publicExecutorProblems([], 'x').length === 1);
  // the maintenance script (not in CI): its offline --digest computes the same digest and reports the pin as matching
  const pin = spawnSync(process.execPath, [path.join(HERE, '..', 'scripts', 'public-executors-pin.mjs'), '--digest'], { encoding: 'utf8', timeout: 60000 });
  check('scripts/public-executors-pin.mjs --digest: the same digest as payees.js, the pin matches (exit 0)', pin.status === 0 && pin.stdout.includes(`digest       ${E.PUBLIC_EXECUTORS_SHA256}`) && /the pin matches and the table is sound/.test(pin.stdout), `${pin.status} ${pin.stdout.slice(0, 300)} ${pin.stderr.slice(0, 200)}`);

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
      if (!(r?.kind === 'public-executor' && r.what === `${d.name} (${d.a})` && r.hint.startsWith(`${d.name}: anyone can make it move tokens it holds (${d.how})`) && r.hint.endsWith('no approval, grant or limit can allow this') && !/does not list it/.test(r.hint))) bad.push([d.chain, v, r]);
    }
  }
  check(`each of the ${DEPLOYMENTS.length} deployments is a public executor on its chain, in either case, named in the refusal`, bad.length === 0, js(bad.slice(0, 3)));
  const mc = P.neverAPayee('base', MC3);
  check('the refusal reads "Multicall3: anyone can make it move tokens it holds"', mc.what === `Multicall3 (${MC3.toLowerCase()})` && /^Multicall3: anyone can make it move tokens it holds \(it calls any contract for any caller/.test(mc.hint) && /taken by whoever calls it next/.test(mc.hint), js(mc));
  const elsewhere = ADDRESSES.map((d) => { const listed = DEPLOYMENTS.filter((x) => x.a === d.a).map((x) => x.chain); const other = Object.keys(CHAINS).find((c) => !listed.includes(c)); return [d, other]; }).filter(([, o]) => o);
  const unread = (d, other) => { const r = P.neverAPayee(other, d.a); const listed = DEPLOYMENTS.filter((x) => x.a === d.a).map((x) => x.chain).sort(); return r?.kind === 'public-executor' && r.what === `the ${d.name} address (${d.a})` && r.hint.startsWith(`this address holds ${d.name}, a public executor, on ${listed.join(', ')}: there anyone can make it move tokens it holds (${d.how}). On ${other} the table does not list it (its code there was not read, or is other code): the address may hold other code there, or none. It is never a payee on any chain.`) && !/merchant's account/.test(r.hint) && !r.hint.startsWith(`${d.name}: anyone`); };
  check('on a chain where its code was not read, the address is still refused; the refusal names the chains where it holds the executor and says the table does not list it on this chain', elsewhere.every(([d, other]) => unread(d, other)), js(elsewhere.slice(0, 2).map(([d, o]) => P.neverAPayee(o, d.a))));
  check('…with the wording checked on a real case: the SwapRouter address on base (other code lives there)', (() => { const r = P.neverAPayee('base', '0xe592427a0aece92de3edee1f18e0157c05861564'); return r?.kind === 'public-executor' && /^this address holds Uniswap SwapRouter, a public executor, on .*On base the table does not list it \(its code there was not read, or is other code\): the address may hold other code there, or none\./.test(r.hint); })(), js(P.neverAPayee('base', '0xe592427a0aece92de3edee1f18e0157c05861564')));
  check('with no chain named, every address is refused (fail closed)', ADDRESSES.every((d) => P.neverAPayee(null, d.a)?.kind === 'public-executor' && P.neverAPayee(undefined, d.a)?.kind === 'public-executor'));
  const row = P.NEVER_A_PAYEE.get(MC3.toLowerCase());
  check('the NEVER_A_PAYEE row Guard reads: { kind: "public-executor", name, how, chains, anyCall } (sync-core carries it)', js(Object.keys(row)) === js(['kind', 'name', 'how', 'chains', 'anyCall']) && row.kind === 'public-executor' && row.name === 'Multicall3' && row.chains.includes('base') && row.chains.includes('robinhood') && row.anyCall === true, js(row));
  // NEVER_A_PAYEE is a read-only view: the Map's read methods, no write method, frozen rows
  const N = P.NEVER_A_PAYEE;
  check('NEVER_A_PAYEE has the read methods callers use (get, has, keys, values, entries, forEach, size, spread)', typeof N.get === 'function' && N.has(MC3.toLowerCase()) && [...N.keys()].length === N.size && [...N.values()].length === N.size && [...N.entries()].length === N.size && [...N].length === N.size && (() => { let k = 0; N.forEach(() => k++); return k === N.size; })());
  check('NEVER_A_PAYEE has no set, delete or clear, and is frozen', N.set === undefined && N.delete === undefined && N.clear === undefined && Object.isFrozen(N));
  let wrote = 0;
  for (const f of [() => { N.get = () => undefined; }, () => { N.delete = () => true; }, () => { row.kind = 'x'; }, () => { row.chains.push('x'); }, () => { N.get(PERMIT2.toLowerCase()).name = 'x'; }]) { try { f(); } catch { wrote++; } }
  check('writing to it or to a row throws; Multicall3 is still refused afterwards', wrote === 5 && P.neverAPayee('base', MC3)?.kind === 'public-executor' && N.get(MC3.toLowerCase()).kind === 'public-executor', String(wrote));
  check('every row is frozen (and the chains list of each public executor)', [...N.values()].every((v) => Object.isFrozen(v) && (v.kind !== 'public-executor' || Object.isFrozen(v.chains))));
  // anyCallSpender: the entries that call any contract, never a router or a position manager
  const anyNames = [...new Set(ANYCALL.map((d) => d.name))].sort();
  check(`anyCallSpender: each of the ${ANYCALL.length} anyCall addresses (${anyNames.join(', ')}), on every chain`, ANYCALL.every((d) => ['base', d.chain, null].every((c) => P.anyCallSpender(c, d.a)?.what === `${d.name} (${d.a})`)) && anyNames.every((n) => /Multicall|Multicaller|MultiSendCallOnly|forwarder/.test(n)), js(anyNames));
  check('anyCallSpender on a chain the table does not list: refused, "not read, or is other code", as the payee hint says', (() => { const r = P.anyCallSpender('elysium', '0x1f98415757620b543a52e61c46b32eb19261f984'); return r?.what === 'UniswapInterfaceMulticall (0x1f98415757620b543a52e61c46b32eb19261f984)' && r.hint.includes('(on elysium the table does not list it: its code there was not read, or is other code; the address is refused as a spender on every chain)'); })(), js(P.anyCallSpender('elysium', '0x1f98415757620b543a52e61c46b32eb19261f984')));
  check('anyCallSpender: no router or position manager, no other never-a-payee contract, no ordinary address', ADDRESSES.filter((d) => !ANYCALL.includes(d)).every((d) => P.anyCallSpender('base', d.a) === null) && ADDRESSES.some((d) => /Router|PositionManager/.test(d.name)) && [PERMIT2, UPTO, USDC_SEPOLIA, DEAD, REAL, 'not an address', null].every((a) => P.anyCallSpender('base', a) === null));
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
  const witness = (to, { chainId = 84532, spender = UPTO } = {}) => ({
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
      PermitWitnessTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }, { name: 'witness', type: 'Witness' }],
      TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }],
      Witness: [{ name: 'to', type: 'address' }, { name: 'facilitator', type: 'address' }, { name: 'validAfter', type: 'uint256' }],
    },
    primaryType: 'PermitWitnessTransferFrom', domain: { name: 'Permit2', chainId, verifyingContract: PERMIT2 },
    message: { permitted: { token: USDC_SEPOLIA, amount: '10000' }, spender, nonce: String(++nonce), deadline: String(nowS + 300), witness: { to, facilitator: '0x3333333333333333333333333333333333333333', validAfter: String(nowS - 30) } },
  });
  // EIP-2612 Permit, DAI-style Permit, Permit2 PermitSingle / PermitBatch / PermitTransferFrom
  const permit = (spender, { chainId = 84532, dai = false } = {}) => ({
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
      Permit: dai ? [{ name: 'holder', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'expiry', type: 'uint256' }, { name: 'allowed', type: 'bool' }] : [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }],
    },
    primaryType: 'Permit', domain: { name: 'USDC', version: '2', chainId, verifyingContract: USDC_SEPOLIA },
    message: dai ? { holder: h.sender.toLowerCase(), spender, nonce: String(++nonce), expiry: String(nowS + 300), allowed: true } : { owner: h.sender.toLowerCase(), spender, value: '10000', nonce: String(++nonce), deadline: String(nowS + 300) },
  });
  const permit2 = (spender, primaryType = 'PermitSingle', { chainId = 84532 } = {}) => {
    const details = { token: USDC_SEPOLIA, amount: '10000', expiration: String(nowS + 3600), nonce: String(++nonce) };
    const types = { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], PermitDetails: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint160' }, { name: 'expiration', type: 'uint48' }, { name: 'nonce', type: 'uint48' }], TokenPermissions: [{ name: 'token', type: 'address' }, { name: 'amount', type: 'uint256' }] };
    if (primaryType === 'PermitSingle') return { types: { ...types, PermitSingle: [{ name: 'details', type: 'PermitDetails' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }] }, primaryType, domain: { name: 'Permit2', chainId, verifyingContract: PERMIT2 }, message: { details, spender, sigDeadline: String(nowS + 300) } };
    if (primaryType === 'PermitBatch') return { types: { ...types, PermitBatch: [{ name: 'details', type: 'PermitDetails[]' }, { name: 'spender', type: 'address' }, { name: 'sigDeadline', type: 'uint256' }] }, primaryType, domain: { name: 'Permit2', chainId, verifyingContract: PERMIT2 }, message: { details: [details], spender, sigDeadline: String(nowS + 300) } };
    return { types: { ...types, PermitTransferFrom: [{ name: 'permitted', type: 'TokenPermissions' }, { name: 'spender', type: 'address' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, primaryType: 'PermitTransferFrom', domain: { name: 'Permit2', chainId, verifyingContract: PERMIT2 }, message: { permitted: { token: USDC_SEPOLIA, amount: '10000' }, spender, nonce: String(++nonce), deadline: String(nowS + 300) } };
  };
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

    // a permit whose spender calls any contract for any caller: refused, whatever the form; a router or a position
    // manager as the spender: held for the owner (-32040), as before
    const MSCO130 = '0x40a2accbd92bca938b02010e17a5b8929b49130d';
    const spenderRe = (name, a) => new RegExp(`with the spender ${esc(name)} \\(${a}\\): ${esc(name)}: anyone can make it call any contract .*an allowance to it can be used by anyone .*A permit, an approval or an operator right to it is never signed`);
    for (const [form, make] of [['EIP-2612 Permit', (s) => permit(s)], ['DAI Permit', (s) => permit(s, { dai: true })], ['Permit2 PermitSingle', (s) => permit2(s, 'PermitSingle')], ['Permit2 PermitBatch', (s) => permit2(s, 'PermitBatch')], ['Permit2 PermitTransferFrom', (s) => permit2(s, 'PermitTransferFrom')], ['Permit2 PermitWitnessTransferFrom', (s) => witness(REAL, { spender: s })]]) {
      const r = await refused(make(MC3), new RegExp(`^Leeway Firewall: refused: ${esc(form)} with the spender Multicall3 \\(0xca11`));
      check(`${form} with the spender Multicall3: refused (-32041), not forwarded`, r.ok, js(r.r.error ?? r.r.result).slice(0, 300));
    }
    const fbad = [];
    for (const d of ANYCALL) for (const make of [(s) => permit(s, { chainId: CHAINS[d.chain].id }), (s) => permit2(s, 'PermitSingle', { chainId: CHAINS[d.chain].id }), (s) => witness(REAL, { spender: s, chainId: CHAINS[d.chain].id })]) {
      const r = await refused(make(d.a), spenderRe(d.name, d.a));
      if (!r.ok) fbad.push([d.chain, d.a, r.r.error ?? r.r.result]);
    }
    check(`EIP-2612 Permit, Permit2 PermitSingle and witness transfer: each of the ${ANYCALL.length} anyCall addresses as the spender is refused (-32041), not forwarded`, fbad.length === 0, js(fbad.slice(0, 2)));
    const ms = await refused(permit(MSCO130), spenderRe("Safe's MultiSendCallOnly 1.3.0", MSCO130));
    check("EIP-2612 Permit with the spender Safe's MultiSendCallOnly 1.3.0: refused, named", ms.ok, js(ms.r.error ?? ms.r.result).slice(0, 300));
    const routers = ADDRESSES.filter((d) => !ANYCALL.includes(d) && CHAINS[d.chain]);
    const held = [];
    for (const d of routers) for (const make of [(s) => permit(s, { chainId: CHAINS[d.chain].id }), (s) => permit2(s, 'PermitSingle', { chainId: CHAINS[d.chain].id })]) {
      const r = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, make(d.a)]);
      if (r.error?.code !== -32040 || /make it call any contract/.test(r.error?.message ?? '')) held.push([d.chain, d.a, r.error ?? r.result]);
    }
    check(`control: EIP-2612 Permit and Permit2 PermitSingle to each of the ${routers.length} routers and position managers are held for the owner (-32040) as before, not refused`, held.length === 0 && routers.some((d) => /Router/.test(d.name)) && routers.some((d) => /PositionManager/.test(d.name)), js(held.slice(0, 2)));
    const ur = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, permit2('0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad', 'PermitSingle', { chainId: 8453 })]);
    check('control: a Permit2 PermitSingle to the Universal Router on base is held for the owner (-32040), not refused', ur.error?.code === -32040, js(ur.error ?? ur.result).slice(0, 200));
    const pr = await h.rpc(A.port, 'eth_signTypedData_v4', [h.sender, permit(REAL)]);
    check('control: an EIP-2612 Permit to an ordinary spender is held for the owner (-32040)', pr.error?.code === -32040, js(pr.error ?? pr.result).slice(0, 200));
  } finally { await h.close(); }
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED (${passed + failed} checks)` : `\nall passed (${passed} checks)`);
process.exitCode = failed ? 1 : 0;
