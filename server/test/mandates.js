// Portable owner-signed mandates (mandates.js, LEEWAY_MANDATES=preview; docs/specs/leeway-mandate-v1.md): the owner
// signs a mandate with the owner key, the server registers it in the ledger, and a payment that would wait for the
// owner passes without approval only when it fits an active mandate exactly; its ledger entry then carries the mandate
// digest, the rail and the payee. Exercised: issue (ledger + signed document), list / show, coverage on the x402 and
// on-chain rails, the per-payment cap and the period budget, unnamed payees, revoke, expiry, a policy change, every way
// the agent could try to widen one (edit the store, re-sign with another key, an unregistered document, the read-only
// tool), the flag off, tool visibility, and the CLI (list, show, revoke, verify, issue without a terminal).
// Offline: test/fixtures/chain-stub.mjs answers RPC and APIs in-process and refuses every broadcast; a local mock x402
// merchant takes the payments.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock merchants are on 127.0.0.1; child processes inherit it
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, createHash, sign as edSign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-mandates-'));
const log = path.join(dir, 'ledger.jsonl');
const store = path.join(dir, 'mandates.json');
const { publicKey, privateKey: ownerKey } = generateKeyPairSync('ed25519');
const { privateKey: otherKey, publicKey: otherPub } = generateKeyPairSync('ed25519');
const PUB = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const R1 = '0x1212121212121212121212121212121212121212', R2 = '0x3434343434343434343434343434343434343434';
const ENV = {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idem.json'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'), LEEWAY_MANDATES_FILE: store, LEEWAY_MANDATES: 'preview',
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: PUB,
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: 'bad.example', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_SESSION_HTTP_LOOPBACK: 'on', // the mock merchant is plain http on 127.0.0.1: only then is it a host a mandate may name
  LEEWAY_CONFIG: 'none', LEEWAY_PROFILE: '', LEEWAY_TOOLS: '',
};
Object.assign(process.env, ENV);
for (const k of ['LEEWAY_INTENT_MAX_HOURS', 'LEEWAY_INTENT_MAX_USD', 'LEEWAY_INTENT_DAILY_CAP_USD', 'LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_POLICY_FILE', 'LEEWAY_NEW_RECIPIENT', 'LEEWAY_PAID_MCP', 'LEEWAY_MPP', 'LEEWAY_TEAM_GRANTS', 'LEEWAY_UNATTENDED']) delete process.env[k];

const realFetch = globalThis.fetch;
const { A } = await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC and APIs answered locally, broadcasts refused

const P = await import('../src/policy.js');
const { evaluate, verifyLedger, mandateUsage } = P;
const M = await import('../src/mandates.js');
const MC = await import('../src/mandate-core.js');
const { payX402, executeTx } = await import('../src/execute.js');
const { resolveTools, catalogue } = await import('../src/profiles.js');
const data = await import('../src/data.js');
const { signingBytes } = await import('../src/verified-core.js');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const rejects = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(e.message); } };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const lines = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const readStore = () => JSON.parse(fs.readFileSync(store, 'utf8')).mandates;
const writeStore = (m) => fs.writeFileSync(store, JSON.stringify({ mandates: m }, null, 2));
const sha = (p) => createHash('sha256').update(Buffer.from(signingBytes(p))).digest('hex');
const cli = (args, env = {}) => spawnSync(process.execPath, ['src/index.js', ...args], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60000 });

/* ---------- mock x402 merchant: /p/<atomic USDC> answers 402 (v1), 200 once X-PAYMENT is sent ---------- */
// Every answer closes its connection (as merchantFetch makes a fresh connection per request). With keep-alive, the CLI
// checks below (spawnSync, several seconds) block this process's event loop past the server's 5 s keepAliveTimeout: the
// next payment then reused the pooled socket while the server's overdue keep-alive timer closed it, and fetch failed
// with ECONNRESET (N8). A test-harness race, not a payX402 bug: payX402 passes a transport error on, as it should.
const PAY_TO = '0x2222222222222222222222222222222222222222';
const merchantServer = () => http.createServer((req, res) => {
  res.setHeader('Connection', 'close');
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: A.USDC_BS, payTo: PAY_TO, maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
const m1 = merchantServer(), m2 = merchantServer();
await new Promise((r) => m1.listen(0, '127.0.0.1', r));
await new Promise((r) => m2.listen(0, '127.0.0.1', r));
const HOST1 = `127.0.0.1:${m1.address().port}`, HOST2 = `127.0.0.1:${m2.address().port}`;
const x402ctx = { evaluate, addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (host, usd) => payX402(x402ctx, { url: `http://${host}/p/${Math.round(usd * 1e6)}`, fetchImpl: realFetch });
const ctxTool = { CHAINS: data.CHAINS, rpc: data.rpc, getJSON: data.getJSON, tokenSecurity: data.tokenSecurity, addressSecurity: data.addressSecurity, evaluate, contractCallCheck: (await import('../src/contracts.js')).contractCallCheck };
const ETH = 3000; // stub price
const wei = (usd) => BigInt(Math.round(usd / ETH * 1e18));
const issue = (terms = {}) => M.issueMandate({ signer: ownerKey, amount: 5, period: 'day', maxPerPayment: 3, payees: [HOST1], rails: ['x402'], chains: ['base-sepolia'], expires: '7d', purpose: 'test data feed', ...terms });

/* ================= baseline: without a mandate a payment waits for the owner ================= */
console.log('— baseline');
const p0 = await pay(HOST1, 2);
check('without a mandate, a $2 x402 payment waits for approval (behaviour as before)', p0.status === 'pending_approval', p0.status);

/* ================= issue ================= */
console.log('— issue');
check('issuing needs the owner key (a signer)', await rejects(() => M.issueMandate({ amount: 5, period: 'day', maxPerPayment: 3, payees: [HOST1], rails: ['x402'] }), /owner key/));
check('a budget above the server\'s mandate cap is refused', await rejects(() => issue({ amount: 51 }), /above what this server allows/));
check('a per-payment cap above the budget is refused', await rejects(() => issue({ amount: 2, maxPerPayment: 3 }), /at most --budget/));
check('a wildcard payee is refused', await rejects(() => issue({ payees: ['*.example.com'] }), /no wildcards/));
check('an unknown rail is refused', await rejects(() => issue({ rails: ['card'] }), /--rail/));
check('an unknown chain is refused', await rejects(() => issue({ chains: ['nochain'] }), /unknown chain/));
check('an expiry above 90 days is refused', await rejects(() => issue({ expires: '91d' }), /between 1h and 90d/));
check('another key than the pinned owner key is refused', await rejects(() => M.issueMandate({ signer: otherKey, amount: 5, period: 'day', maxPerPayment: 3, payees: [HOST1], rails: ['x402'] }), /does not match/));
check('nothing was registered or stored by the refused attempts', !lines().some((e) => e.kind === 'mandate_issued') && !fs.existsSync(store));
const r1 = await issue();
const id1 = r1.envelope.payload.id;
const reg = lines().find((e) => e.kind === 'mandate_issued' && e.mandate === id1);
check('issue: an lm_ id, the owner-signed document and its sha256 digest', MC.MANDATE_ID_RE.test(id1) && r1.digest === sha(r1.envelope.payload) && r1.envelope.signature.public_key === PUB, id1);
check('issue: the ledger registers it first (mandate_issued with digest, validity, issuer and the signed document)', reg && reg.mandateDigest === r1.digest && reg.validUntil === r1.envelope.payload.expires_at && reg.envelope?.signature?.value === r1.envelope.signature.value && reg.seq === r1.ledgerEntry);
check('issue: the ledger still verifies', verifyLedger().ok);
check('issue: the store holds the signed document', readStore().some((e) => e.payload.id === id1));
check('issue: the mandate binds the policy in force (limits digest)', r1.envelope.payload.policy.env_digest === M.policyNow().env_digest);
const vCore = await MC.verifyMandate(r1.envelope, { pinnedKey: PUB, verifyEd25519: (await import('../src/verified-verify.js')).nodeVerifyEd25519, sha256Hex: (await import('../src/verified-verify.js')).nodeSha256Hex, ledger: fs.readFileSync(log, 'utf8') });
check('issue: the document verifies (signature, pinned key, ledger registration)', vCore.ok && vCore.verdict === 'valid', vCore.checks.filter((c) => c.status !== 'pass').map((c) => `${c.id}:${c.detail}`).join(' | '));

/* ================= list / show / tool ================= */
console.log('— list and show');
const l1 = M.listMandates();
check('list: the mandate is active, with $5 left today', l1[0]?.id === id1 && l1[0].status === 'active' && l1[0].period.remaining_usd === 5, JSON.stringify(l1[0]?.status));
const s1 = M.getMandate(id1);
check('show: the view and the signed document', s1?.digest === r1.digest && s1.mandate?.signature?.value === r1.envelope.signature.value);
const tool = M.mandatesForTool({ agent: null });
check('the read-only tool: enabled, the mandate, the ledger state', tool.enabled === true && tool.mandates.some((x) => x.id === id1) && tool.ledger.rewound === false);

/* ================= coverage ================= */
console.log('— coverage');
const a1 = await pay(HOST1, 2);
check('an x402 payment that fits the mandate passes without approval (approved_by mandate:<id>)', a1.status === 'paid' && a1.approved_by === `mandate:${id1}`, `${a1.status} ${a1.approved_by ?? a1.reason ?? ''}`);
const used = lines().filter((e) => e.kind === 'mandate_used' && e.mandate === id1);
check('the spend entry records the mandate digest, the rail and the payee', used.length === 1 && used[0].mandateDigest === r1.digest && used[0].rail === 'x402' && used[0].payee === HOST1, JSON.stringify(used[0] ?? {}).slice(0, 200));
check('the ledger still verifies with the mandate fields in the chain', verifyLedger().ok);
const a2 = await pay(HOST1, 3.5);
check('above the per-payment cap ($3.50 > $3): the normal approval path', a2.status === 'pending_approval', a2.status);
const a3 = await pay(HOST2, 2);
check('a payee the mandate does not name: the normal approval path', a3.status === 'pending_approval', a3.status);
const a4 = await pay(HOST1, 2.5);
check('$2.50 more fits ($3 left of $5 today)', a4.approved_by === `mandate:${id1}`, `${a4.status} ${a4.approved_by ?? ''}`);
const a5 = await pay(HOST1, 1.5);
check('over the period budget ($1.50 > $0.50 left): the normal approval path', a5.status === 'pending_approval' && M.getMandate(id1).period.remaining_usd === 0.5, `${a5.status} left ${M.getMandate(id1).period.remaining_usd}`);
check('usage: two payments, $4.50, from the ledger', mandateUsage(id1).transactions === 2 && mandateUsage(id1).spentUsd === 4.5);
check('next day the budget renews (period day)', M.getMandate(id1, { now: Date.now() + 86400e3 }).period.remaining_usd === 5);
{ // a hold still open when the period turns counts in the new period: its spend is recorded at or after the decision (review r2, F1)
  const e1 = readStore().find((e) => e.payload.id === id1), u1 = mandateUsage(id1), tNext = Date.now() + 86400e3;
  const held = M.statusOf(e1, { ...u1, uses: [...u1.uses, [Date.now(), 4, true]] }, tNext), done = M.statusOf(e1, { ...u1, uses: [...u1.uses, [Date.now(), 4]] }, tNext);
  check('a hold opened in the previous period and still open counts in the new one ($4 of $5 spent); a recorded spend of that period does not', held.status === 'active' && held.spent === 4 && done.spent === 0, `${held.status} ${held.spent} / ${done.spent}`);
}

// on-chain rail: a plain transfer to a named address
const r2 = await issue({ payees: [R1], rails: ['onchain'], amount: 20, maxPerPayment: 12, period: 'total' });
const t1 = await executeTx(ctxTool, { chain: 'base-sepolia', to: R1, valueWei: wei(10) });
check('onchain rail: a transfer to the named address within the cap passes (mandate)', t1.approved_by === `mandate:${r2.envelope.payload.id}`, `${t1.status} ${t1.approved_by ?? t1.reason ?? ''}`);
// the chain stub refuses every broadcast: nothing is spent, so nothing is recorded and the claim is released
const u2 = mandateUsage(r2.envelope.payload.id);
check('onchain rail: a refused broadcast records nothing and releases the claim', /STUB REFUSED/.test(JSON.stringify(t1)) && u2.transactions === 0 && u2.inFlight === 0 && !lines().some((e) => e.kind === 'mandate_used' && e.mandate === r2.envelope.payload.id), `tx ${u2.transactions} in flight ${u2.inFlight}`);
const t2 = await executeTx(ctxTool, { chain: 'base-sepolia', to: R2, valueWei: wei(10) });
check('onchain rail: another recipient waits for approval', t2.status === 'pending_approval', t2.status);
const t3 = await executeTx(ctxTool, { chain: 'base-sepolia', to: R1, valueWei: wei(10), data: '0xdeadbeef' });
check('onchain rail: a contract call is never covered', t3.approved_by !== `mandate:${r2.envelope.payload.id}`, `${t3.status} ${t3.approved_by ?? ''}`);
check('rail mapping: x402 / mpp / paid-mcp / onchain from the executor facts', M.paymentOf({ action: 'x402', scheme: 'exact', chain: 'base', host: 'a.example', via: 'mcp' }).rail === 'paid-mcp' && M.paymentOf({ action: 'x402', scheme: 'exact', chain: 'base', host: 'a.example', protocol: 'mpp' }).rail === 'mpp' && M.paymentOf({ action: 'x402', scheme: 'exact', chain: 'base', host: 'a.example', via: 'http' }).rail === 'x402' && Boolean(M.paymentOf({ action: 'x402', scheme: 'upto', chain: 'base' }).none) && Boolean(M.paymentOf({ action: 'swap' }).none));

/* ================= the agent cannot widen a mandate ================= */
console.log('— the agent cannot create or widen one');
{
  const before = readStore();
  // 1. edit the cached document: a bigger budget, another payee
  const edited = before.map((e) => (e.payload.id === id1 ? { ...e, payload: { ...e.payload, budget: { ...e.payload.budget, amount: 50, max_per_payment: 25 }, payees: [HOST1, HOST2].sort() } } : e)); // sorted: a document lists its payees in order, and the ports may sort either way
  writeStore(edited);
  check('an edited document is unsigned and covers nothing', M.getMandate(id1).status === 'unsigned' && (await pay(HOST2, 2)).status === 'pending_approval');
  // 2. re-sign the widened document with a key the agent holds
  const opub = otherPub.export({ format: 'der', type: 'spki' }).toString('base64');
  const { ownerKeyFingerprint } = await import('../src/owner.js');
  const fp0 = edited.find((e) => e.payload.id === id1).payload;
  const fpay = { ...fp0, issuer: { ...fp0.issuer, public_key: opub, fingerprint: ownerKeyFingerprint(opub) } };
  const forged = { payload: fpay, signature: { alg: 'Ed25519', public_key: opub, value: edSign(null, Buffer.from(signingBytes(fpay)), otherKey).toString('base64') } };
  writeStore([forged]);
  check('a widened document re-signed with another key is foreign_key and covers nothing', M.getMandate(id1).status === 'foreign_key' && (await pay(HOST2, 2)).status === 'pending_approval', M.getMandate(id1).status);
  // 3. a new, owner-signed document the ledger never registered (the agent cannot write the ledger's chain without breaking it)
  const fresh = { ...r1.envelope.payload, id: 'lm_00000000000000aa', nonce: 'ff'.repeat(16), payees: [HOST2] };
  writeStore([{ payload: fresh, signature: { alg: 'Ed25519', public_key: PUB, value: edSign(null, Buffer.from(signingBytes(fresh)), ownerKey).toString('base64') } }]);
  check('a signed document with no ledger registration is unrecorded and covers nothing', M.getMandate(fresh.id).status === 'unrecorded' && (await pay(HOST2, 2)).status === 'pending_approval');
  writeStore(before);
  check('the restored store covers again (nothing else changed)', M.getMandate(id1).status === 'active');
  // 1.6.0 with 1.5.2: while an owner key change is held in this process (ownerstate.js applyOwnerState, a swapped or
  // removed key in this process's settings), no key-signed record counts, mandates included (like grants and sessions)
  {
    const { applyOwnerState } = await import('../src/ownerstate.js');
    const { setTrustedOwner, ownerKeyRefusedWhy } = await import('../src/owner.js');
    const st = { v: 1, owner: { mode: 'key', key: PUB }, telegram: null, limits: {}, execution: { enabled: true, chains: [] } };
    applyOwnerState({ effective: st, configured: st, held: [{ change: 'C0123456789ABCDEF', items: ['the owner key changed from AA:BB to CC:DD'] }], file: 'test', recorded: null }, { limits: false });
    const idOn = r2.envelope.payload.id;
    const h1 = M.getMandate(id1), h2 = M.getMandate(idOn);
    const th = await executeTx(ctxTool, { chain: 'base-sepolia', to: R1, valueWei: wei(10) });
    const listed = M.listMandates().find((x) => x.id === id1);
    check('B3: while an owner key change is held here, a valid mandate is not active and says why (list_mandates note)', Boolean(ownerKeyRefusedWhy()) && h1.status === 'unsigned' && h2.status === 'unsigned' && /owner key change is held/.test(listed?.note ?? '') && /C0123456789ABCDEF/.test(listed?.note ?? ''), `${h1.status} · ${String(listed?.note).slice(0, 160)}`);
    check('B3: ... and a payment it would cover waits for the owner (no mandate approval)', th.status === 'pending_approval' && th.approved_by !== `mandate:${idOn}`, `${th.status} ${th.approved_by ?? ''}`);
    setTrustedOwner({ key: PUB });
    const ta = await executeTx(ctxTool, { chain: 'base-sepolia', to: R1, valueWei: wei(10) });
    check('B3: once the held change is gone, the same mandate covers again', !ownerKeyRefusedWhy() && M.getMandate(idOn).status === 'active' && ta.approved_by === `mandate:${idOn}`, `${M.getMandate(idOn).status} ${ta.status} ${ta.approved_by ?? ''}`);
  }
  // 4. the MCP surface: one read-only tool, no input, nothing that issues, widens or revokes
  const { createServer } = await import('../src/tools.js');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = createServer();
  const [ca, cb] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'mandates-test', version: '0.0.1' });
  await Promise.all([server.connect(ca), client.connect(cb)]);
  const tools = (await client.listTools()).tools;
  const mt = tools.filter((t) => /mandate/.test(t.name));
  check('the only mandate tool is list_mandates: read-only, no input', mt.length === 1 && mt[0].name === 'list_mandates' && mt[0].annotations?.readOnlyHint === true && Object.keys(mt[0].inputSchema?.properties ?? {}).length === 0, mt.map((t) => t.name).join(','));
  const storeBefore = fs.readFileSync(store, 'utf8'), ledgerBefore = fs.readFileSync(log, 'utf8');
  const res = await client.callTool({ name: 'list_mandates', arguments: { budget: 1000 } });
  const body = JSON.parse(res.content[0].text);
  check('list_mandates lists the active mandates and ignores any argument; nothing is written', body.mandates?.some((x) => x.id === id1 && x.status === 'active') && fs.readFileSync(store, 'utf8') === storeBefore && fs.readFileSync(log, 'utf8') === ledgerBefore);
  await client.close(); await server.close();
}

/* ================= visibility and the flag ================= */
console.log('— the preview flag');
check('list_mandates is in every profile with LEEWAY_MANDATES=preview', ['readonly', 'payments', 'full'].every((p) => catalogue({ LEEWAY_MANDATES: 'preview' }).profiles[p].includes('list_mandates')));
check('without the flag no profile holds it, and naming it fails closed', Object.values(catalogue({}).profiles).every((p) => !p.includes('list_mandates')) && /only with LEEWAY_MANDATES=preview/.test(resolveTools({ LEEWAY_TOOLS: 'list_mandates' }).errors.join()));
const { mergeConfig } = await import('../src/configfile.js');
{
  const ce = {};
  const mc = mergeConfig(ce, { LEEWAY_MANDATES: 'preview', LEEWAY_MANDATES_FILE: path.join(dir, 'x.json') }, { trusted: true });
  const ce2 = {};
  mergeConfig(ce2, { LEEWAY_MANDATES: 'off' });
  check('a config file (even trusted) cannot turn mandates on or move their store; it can turn them off', !ce.LEEWAY_MANDATES && !ce.LEEWAY_MANDATES_FILE && ce2.LEEWAY_MANDATES === 'off', JSON.stringify(mc.ignored).slice(0, 200));
}
process.env.LEEWAY_MANDATES = 'off';
const off = await pay(HOST1, 1.25);
check('flag off: an active mandate covers nothing (the normal approval path)', off.status === 'pending_approval', `${off.status} ${off.approved_by ?? ''}`);
check('flag off: the tool says so', M.mandatesForTool().enabled === false && /LEEWAY_MANDATES/.test(M.mandatesForTool().note));
process.env.LEEWAY_MANDATES = 'preview';

/* ================= expiry, policy change, revoke ================= */
console.log('— expiry, policy change, revoke');
const later = Date.parse(r1.envelope.payload.expires_at) + 1000;
check('expired: status expired, and coverage refuses it', M.getMandate(id1, { now: later }).status === 'expired' && M.coverByPortableMandate({ action: 'x402', scheme: 'exact', chain: 'base-sepolia', host: HOST1, asset: A.USDC_BS, valueUsd: 0.25, via: 'http' }, { decision: 'needs_approval', reasons: ['x'], counterparty: HOST1 }, later).refused?.some((x) => x.mandate === id1 && /expired/.test(x.why)));
// a process with other limits computes another limits digest: the mandate covers nothing there
const lp = cli(['mandate', 'list', '--json'], { LEEWAY_PER_TX_LIMIT_USD: '20' });
const lj = (() => { try { return JSON.parse(lp.stdout); } catch { return null; } })();
check('policy change (another per-transaction limit): the mandate is policy_changed', lj?.mandates?.find((x) => x.id === id1)?.status === 'policy_changed', lp.stderr.trim().split('\n').at(-1));
const same = cli(['mandate', 'list', '--json']);
check('same policy in another process: still active (CLI list)', JSON.parse(same.stdout).mandates.find((x) => x.id === id1)?.status === 'active', same.stderr.trim().split('\n').at(-1));
const sh = cli(['mandate', 'show', id1]);
check('CLI show prints the summary, digest and period', sh.status === 0 && sh.stdout.includes(r1.digest) && /authorizes agent/.test(sh.stdout), sh.stderr.trim());
const rv = cli(['mandate', 'revoke', id1]);
check('CLI revoke records mandate_revoked in the ledger', rv.status === 0 && lines().some((e) => e.kind === 'mandate_revoked' && e.mandate === id1), rv.stderr.trim());
check('revoked: status revoked, and the next payment waits for approval', M.getMandate(id1).status === 'revoked' && (await pay(HOST1, 2)).status === 'pending_approval', M.getMandate(id1).status);
check('revoking twice is refused', throws(() => M.revokeMandate(id1), /already revoked/));
check('revoking an unknown id is refused', throws(() => M.revokeMandate('lm_0000000000000000'), /holds no mandate/));
check('the ledger verifies after all of it', verifyLedger().ok);

/* ================= CLI verify and issue ================= */
console.log('— CLI verify and issue');
const f1 = path.join(dir, 'm1.json');
fs.writeFileSync(f1, JSON.stringify(r2.envelope, null, 2));
const fp = r2.envelope.payload.issuer.fingerprint.replace(/:/g, '');
const v1 = cli(['mandate', 'verify', f1, '--key', fp, '--ledger', log], { LEEWAY_OWNER_PUBKEY: '', LEEWAY_MANDATES: '' });
check('mandate verify: VALID with the pinned key and the ledger (needs no configuration)', v1.status === 0 && /^VALID/m.test(v1.stdout), (v1.stdout + v1.stderr).trim().split('\n').slice(0, 3).join(' / '));
const bad = { ...r2.envelope, payload: { ...r2.envelope.payload, budget: { ...r2.envelope.payload.budget, amount: 400 } } };
const f2 = path.join(dir, 'm2.json');
fs.writeFileSync(f2, JSON.stringify(bad));
const v2 = cli(['mandate', 'verify', f2, '--key', fp]);
check('mandate verify: a tampered budget is INVALID (exit 1)', v2.status === 1 && /^INVALID/m.test(v2.stdout), v2.stdout.trim().split('\n')[0]);
const v3 = cli(['mandate', 'verify', f1, '--key', 'AA'.repeat(32)]);
check('mandate verify: another pinned key is INVALID', v3.status === 1, v3.stdout.trim().split('\n')[0]);
const iss = cli(['mandate', 'issue', '--budget', '5', '--period', 'day', '--per-payment', '1', '--payee', HOST1, '--rail', 'x402']);
check('mandate issue without a terminal: refused before anything is signed or written', iss.status === 1 && /terminal/.test(iss.stderr) && readStore().length === 2, iss.stderr.trim().split('\n').at(-1));

m1.close(); m2.close();
console.log(failed ? `\n${failed} check(s) failed` : '\nmandate checks passed');
process.exit(failed ? 1 : 0);
