// Recipient screening (sanctions.js, LEEWAY_SANCTIONS): the bundled OFAC SDN list and a custom list, a denied direct
// transfer, a denied recipient that only the simulation sees inside a batch, a plain revoke left alone, no override by
// an owner approval, a grant, a budget session or an intent mandate, every signer path (local, smart, Privy, Turnkey, Safe
// AllowanceModule, Safe proposals) refusing before it signs, the Leeway Firewall refusing calls, batches and signatures,
// the spend radar alert, the config file rules, doctor's stale-list warning, malformed lists failing closed, and the SDN.XML
// extractor and download guard. Offline: the chain is mocked, the firewall runs as a child process with the chain stub.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-screening-'));
const DAY = 24 * 60 * 60 * 1000;
const dateAgo = (days) => new Date(Date.now() - days * DAY).toISOString().slice(0, 10);

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const lc = (s) => String(s ?? '').toLowerCase();
const u6 = (usd) => BigInt(Math.round(usd * 1e6));
const pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const approveData = (spender, amount) => '0x095ea7b3' + lc(spender).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const LISTED_A = '0x5aac0000000000000000000000000000000000a1';
const LISTED_B = '0x5aac0000000000000000000000000000000000b2';
const VENDOR = '0x2222222222222222222222222222222222222222';
const ROUTER = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const FROM = '0x9999999999999999999999999999999999999999';
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const LIST_DATE = dateAgo(3);

/* ---------------- lists on disk ---------------- */
// the list's own digest (sanctions.js addressesDigest), computed here so that no module is loaded before the env is set
const { createHash: hashFn } = await import('node:crypto');
const addressesDigest = (xs) => hashFn('sha256').update([...new Set(xs.map(lc))].sort().join('\n')).digest('hex');
const listDoc = (addresses, o = {}) => ({ format: 'leeway-sanctions/v1', list: 'OFAC SDN', list_date: LIST_DATE, url: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML', count: addresses.length, addresses_sha256: addressesDigest(addresses), addresses, ...o });
const write = (name, doc) => { const f = path.join(dir, name); fs.writeFileSync(f, typeof doc === 'string' ? doc : JSON.stringify(doc)); return f; };
const CUSTOM = write('custom.json', listDoc([LISTED_A, LISTED_B]));
const STALE = write('stale.json', listDoc([LISTED_A], { list_date: dateAgo(45) }));

Object.keys(process.env).filter((k) => k.startsWith('LEEWAY_')).forEach((k) => delete process.env[k]);
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '500', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_SANCTIONS_FILE: CUSTOM, LEEWAY_RADAR: 'off',
});
const BASE_ENV = { ...process.env };

const S = await import('../src/sanctions.js');
const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const I = await import('../src/intents.js');
const A = await import('../src/approvals.js');
const R = await import('../src/radar.js');
const C = await import('../src/configfile.js');
const SG = await import('../src/signers/index.js');
const W = await import('../src/wallet.js');
const U = await import('../src/sanctions-update.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { CHAINS } = await import('../src/data.js');
const { chainMock, prices, privyMock, turnkeyMock, NATIVE } = await import('./fixtures/signer-mocks.mjs');
const { simulateV1Answer } = await import('./fixtures/sim-v1.mjs');

const reasonsOf = (r) => JSON.stringify([r.reason, r.reasons, r.policy?.reasons, r.simulation?.policy?.reasons, r.error]);
const isSanctionDeny = (r, addr) => new RegExp(`sanctioned address \\(OFAC SDN, list dated ${LIST_DATE}\\): ${addr}`).test(reasonsOf(r));

/* ================= the lists ================= */
const st = S.sanctionsStatus();
const bundled = st.lists.find((l) => l.label === 'the bundled sanctions list');
const bundledDoc = JSON.parse(fs.readFileSync(S.BUNDLED_FILE, 'utf8'));
check('bundled list: OFAC SDN, the official SDN.XML URL, its SHA-256 and publish date, at least 50 0x addresses', bundled && bundled.list === 'OFAC SDN' && bundled.url === U.OFAC_SDN_URL && /^[0-9a-f]{64}$/.test(bundled.sha256) && /^\d{4}-\d{2}-\d{2}$/.test(bundled.list_date) && bundled.count >= 50, JSON.stringify(bundled));
check('bundled list: count and addresses_sha256 match its addresses (pinned, not hand-edited)', bundledDoc.count === bundledDoc.addresses.length && bundledDoc.addresses_sha256 === S.addressesDigest(bundledDoc.addresses.map((a) => a.address)) && bundledDoc.record_count > 0);
check('screening is on by default with the bundled list, and LEEWAY_SANCTIONS_FILE adds its addresses', st.enabled && !st.broken && st.lists.length === 2 && S.sanctionedEntry(LISTED_A)?.list_date === LIST_DATE && S.sanctionedEntry(bundledDoc.addresses[0].address)?.list === 'OFAC SDN', JSON.stringify(st.lists.map((l) => l.label)));
check('loadSanctions: no data file and no setting: off; LEEWAY_SANCTIONS=off: off', !S.loadSanctions({}, { bundledFile: path.join(dir, 'none.json') }).enabled && !S.loadSanctions({ LEEWAY_SANCTIONS: 'off' }).enabled);
const firstBundled = bundledDoc.addresses[0].address;
const eb = P.evaluate({ valueUsd: 5, recipient: firstBundled });
check('an address from the bundled OFAC list is denied, and the reason names the list and its date', eb.decision === 'deny' && eb.reasons.some((r) => r.startsWith(`sanctioned address (OFAC SDN, list dated ${bundledDoc.list_date}): ${firstBundled}`)), eb.reasons.join('; '));
check('isRevoke: approve(x, 0) and setApprovalForAll(x, false) only', S.isRevoke(approveData(LISTED_A, 0n)) && !S.isRevoke(approveData(LISTED_A, 1n)) && S.isRevoke('0xa22cb465' + pad(LISTED_A).slice(2) + '0'.repeat(64)) && !S.isRevoke(approveData(LISTED_A, 0n) + '00'));

/* ================= policy: a direct transfer ================= */
const chain = chainMock({ usdc: USDC });
const sent = [];
const stub = { name: 'stub', capabilities: { sendTransaction: true, swaps: true, x402: true }, getAddress: async () => FROM, sendTransaction: async (c, x) => { sent.push(x); return { hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' }; }, sendCalls: async (c, xs) => { sent.push(...xs); return xs.map(() => ({ hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' })); }, signTypedData: async () => '0x' + '11'.repeat(65) };
const ctx = { CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer: stub };
const ETH_3USD = 10n ** 15n; // $3 at the mock's ETH price
const d1 = await X.executeTx(ctx, { chain: 'base-sepolia', to: LISTED_A, valueWei: ETH_3USD });
check('direct native transfer to a listed address: blocked, nothing sent, reason "sanctioned address (OFAC SDN, list dated …)"', d1.status === 'blocked' && sent.length === 0 && /^DO_NOT_SIGN: policy denied: sanctioned address \(OFAC SDN, list dated /.test(d1.reason) && isSanctionDeny(d1, LISTED_A), reasonsOf(d1));
const d2 = await X.executeTx(ctx, { chain: 'base-sepolia', to: USDC, data: transferData(LISTED_A, u6(2)) });
check('USDC transfer to a listed address (decoded recipient): blocked', d2.status === 'blocked' && sent.length === 0 && isSanctionDeny(d2, LISTED_A), reasonsOf(d2));
const d3 = await X.executeTx(ctx, { chain: 'base-sepolia', to: LISTED_A, valueWei: ETH_3USD / 10n });
check('a $0.30 micro-payment to a listed address: still blocked (the micro-allowance never covers it)', d3.status === 'blocked' && sent.length === 0 && isSanctionDeny(d3, LISTED_A), reasonsOf(d3));
check('policy_check at $0 to a listed address: deny', P.evaluate({ valueUsd: 0, recipient: LISTED_A }).decision === 'deny');
const c1 = await X.executeTx(ctx, { chain: 'base-sepolia', to: VENDOR, valueWei: ETH_3USD / 10n });
check('control: a $0.30 micro-payment to a clean address is sent', c1.status === 'sent' && sent.length === 1, reasonsOf(c1));
const deniedEntries = P.ledgerSnapshot().entries.filter((e) => e.kind === 'policy_denied' && (e.reasons || []).some((r) => r.includes('sanctioned address')));
check('every refusal is a policy_denied ledger entry naming the list', deniedEntries.length >= 3 && deniedEntries.every((e) => e.counterparty === LISTED_A || e.counterparty === lc(LISTED_A)), String(deniedEntries.length));
const alerts = R.detect({ hours: 1 }).filter((a) => a.rule === 'sanctioned_address');
check('spend radar: rule sanctioned_address raises a high alert per refusal, naming the address and the list date', alerts.length >= 3 && alerts.every((a) => a.severity === 'high' && a.subject === LISTED_A && a.detail.includes(`list dated ${LIST_DATE}`)), alerts[0]?.detail);

/* ================= policy: a recipient only the simulation sees, inside a batch ================= */
const xfer = (token, from, to, v) => ({ address: token, topics: [T_TRANSFER, pad(from), pad(to)], data: word(v) });
const logsFor = (x) => {
  const to = lc(x.to), d = lc(x.data || x.input || '0x');
  if (to === ROUTER) return [xfer(USDC, x.from, LISTED_B, u6(3))]; // the router forwards the agent's USDC to a hidden recipient
  if (to === USDC && d.startsWith('0xa9059cbb')) return [xfer(USDC, x.from, '0x' + d.slice(34, 74), BigInt('0x' + d.slice(74, 138)))];
  if (to === USDC && d.startsWith('0x095ea7b3')) return [{ address: USDC, topics: [T_APPROVAL, pad(x.from), '0x' + d.slice(10, 74)], data: '0x' + d.slice(74, 138) }];
  if (d === '0x' && BigInt(x.value ?? 0) > 0n) return [xfer(NATIVE, x.from, to, BigInt(x.value))];
  return [];
};
const batchCtx = { ...ctx, rpc: async (c, m, p) => (m === 'eth_simulateV1' ? simulateV1Answer(p, logsFor) : m === 'eth_getCode' && lc(p[0]) === ROUTER ? '0x6080' : chain.rpc(c, m, p)) };
const calls = [{ to: USDC, data: transferData(VENDOR, u6(1)), valueWei: 0n }, { to: ROUTER, data: '0x12345678' + '00'.repeat(32), valueWei: 0n }];
check('the hidden recipient is not in any calldata', !calls.some((c) => lc(c.data).includes(LISTED_B.slice(2))));
const b1 = await X.guardCalls(batchCtx, { chain: 'base-sepolia', from: FROM, calls, kind: 'proxy_tx', params: { kind: 'proxy_tx', calls: calls.map((c) => ({ to: c.to, data: c.data })) }, next: () => '', summaryOf: () => 'screening test' });
check('batch: a USDC transfer the simulation traces to a listed address (call 2 of 2) blocks the whole batch', !b1.ok && b1.out.status === 'blocked' && isSanctionDeny(b1.out, LISTED_B), reasonsOf(b1.out));
const rv = await X.guardCalls(batchCtx, { chain: 'base-sepolia', from: FROM, calls: [{ to: USDC, data: approveData(LISTED_B, 0n), valueWei: 0n }], kind: 'proxy_tx', params: { kind: 'proxy_tx', revoke: true }, next: () => '', summaryOf: () => 'screening test' });
check('a plain revoke of a listed spender\'s allowance is not refused by screening (it takes rights away)', !isSanctionDeny(rv.ok ? { reasons: rv.policy?.reasons } : rv.out, LISTED_B) && (rv.ok || rv.out.status !== 'blocked'), rv.ok ? 'ok' : reasonsOf(rv.out));
const gr = await X.guardCalls(batchCtx, { chain: 'base-sepolia', from: FROM, calls: [{ to: USDC, data: approveData(LISTED_B, u6(5)), valueWei: 0n }], kind: 'proxy_tx', params: { kind: 'proxy_tx', grant: true }, next: () => '', summaryOf: () => 'screening test' });
check('an allowance granted to a listed spender is refused', !gr.ok && gr.out.status === 'blocked' && isSanctionDeny(gr.out, LISTED_B), gr.ok ? 'ok' : reasonsOf(gr.out));

/* ================= no override: owner approval, grant, session, intent mandate ================= */
const off = () => S._reloadSanctions({ ...BASE_ENV, LEEWAY_SANCTIONS: 'off' });
const on = () => S._reloadSanctions(BASE_ENV);
off();
// owner approval: parked while screening was off, approved, then the list names the recipient
const pa = await X.executeTx(ctx, { chain: 'base-sepolia', to: LISTED_A, valueWei: 10n * ETH_3USD }); // $30: above the per-tx limit
check('(screening off) a $30 transfer is parked for the owner', pa.status === 'pending_approval' && /^[0-9A-F]{16}$/.test(pa.approval_id), reasonsOf(pa));
A.decide(pa.approval_id, 'approve', 'cli');
// grant
const g = P.createGrant({ counterparty: LISTED_A, maxUsdTotal: 50, hours: 1 });
const gs = await X.executeTx(ctx, { chain: 'base-sepolia', to: LISTED_A, valueWei: ETH_3USD });
check('(screening off) control: a grant for the address covers a $3 transfer', gs.status === 'sent' && gs.approved_by === `grant:${g.id}`, reasonsOf(gs));
// session (x402)
P.createSession({ merchants: ['api.shop.example'], budgetUsd: 20, perPaymentUsd: 5, hours: 1 });
const sx = (o = {}) => P.evaluate({ valueUsd: 3, merchant: 'api.shop.example', parties: [LISTED_A], x402: true, x402Host: 'api.shop.example', ...o });
check('(screening off) control: a budget session covers a $3 x402 payment whose pay-to is the address', sx().decision === 'allow' && sx().session, JSON.stringify(sx().reasons));
// intent mandate
const XFER = { action: 'transfer', chain: 'base-sepolia', assets: ['native'], counterparties: [LISTED_B], max_total_usd: 40, max_per_tx_usd: 20, hours: 2, max_transactions: 3, purpose: 'pay the contractor' };
const m = I.decideIntent(I.proposeIntent(XFER).id, 'approve', 'test');
const ms = await X.executeTx(ctx, { chain: 'base-sepolia', to: LISTED_B, valueWei: ETH_3USD });
check('(screening off) control: an intent mandate covers a $3 transfer to its counterparty', ms.status === 'sent' && /^mandate:/.test(ms.approved_by), reasonsOf(ms));
on();
const before = sent.length;
const pa2 = await X.executeTx(ctx, { chain: 'base-sepolia', to: LISTED_A, valueWei: 10n * ETH_3USD, approvalId: pa.approval_id });
check('no override by an owner approval: the approved $30 transfer is blocked once the address is listed', pa2.status === 'blocked' && sent.length === before && isSanctionDeny(pa2, LISTED_A), reasonsOf(pa2));
check('the approval was not used up by the refusal', !P.approvalUsedInLedger(pa.approval_id));
const gs2 = await X.executeTx(ctx, { chain: 'base-sepolia', to: LISTED_A, valueWei: ETH_3USD });
check('no override by a spend grant: blocked although the grant has room', gs2.status === 'blocked' && sent.length === before && isSanctionDeny(gs2, LISTED_A) && P.listGrants().some((x) => x.id === g.id && x.status === 'active'), reasonsOf(gs2));
const sx2 = sx();
check('no override by a budget session: the x402 payment is denied, no session in the decision', sx2.decision === 'deny' && !sx2.session && sx2.reasons.some((r) => r.startsWith('sanctioned address (OFAC SDN')), JSON.stringify(sx2.reasons));
const ms2 = await X.executeTx(ctx, { chain: 'base-sepolia', to: LISTED_B, valueWei: ETH_3USD });
check('no override by an intent mandate: blocked although the mandate covers the transfer', ms2.status === 'blocked' && sent.length === before && isSanctionDeny(ms2, LISTED_B), reasonsOf(ms2));
const thrown = (fn) => { try { fn(); return ''; } catch (e) { return e.message; } };
check('a new grant for a listed address is refused', /^no grant: sanctioned address/.test(thrown(() => P.createGrant({ counterparty: LISTED_A, maxUsdTotal: 5, hours: 1 }))));
check('a new intent naming a listed address is refused', /^no intent: sanctioned address/.test(thrown(() => I.proposeIntent(XFER))));
check('mandate still listed as active (screening refuses the spend, not the owner\'s record)', I.getIntent(m.id).status === 'active');

/* ================= every signer path refuses before it signs ================= */
const refusedListed = async (p) => p.then(() => false, (e) => e.broadcast === 'not_sent' && e.kind === 'sanctioned' && /refused before signing: sanctioned address \(OFAC SDN/.test(e.message));
const wrapped = SG.screened(stub);
const n0 = sent.length;
check('signer: a transaction to a listed address is refused (not_sent), the signer is never called', await refusedListed(wrapped.sendTransaction('base-sepolia', { to: LISTED_A, data: '0x', valueWei: 1n })) && sent.length === n0);
const nested = '0x12345678' + '00'.repeat(3) + LISTED_B.slice(2) + '00'.repeat(9); // the address at an unaligned offset
check('signer: a batch whose calldata names a listed address anywhere is refused', await refusedListed(wrapped.sendCalls('base-sepolia', [{ to: VENDOR, data: '0x' }, { to: ROUTER, data: nested }])) && sent.length === n0);
check('signer: a plain revoke (approve(listed, 0)) is signed', await wrapped.sendTransaction('base-sepolia', { to: USDC, data: approveData(LISTED_A, 0n) }).then(() => sent.length === n0 + 1, () => false));
check('signer: typed data naming a listed address is refused', await refusedListed(wrapped.signTypedData('base-sepolia', { domain: { name: 'USDC' }, types: {}, primaryType: 'TransferWithAuthorization', message: { to: LISTED_A, value: 1n } })));
const payer = await SG.payerFor({ ...stub, payer: async () => ({ address: FROM, signTypedData: async () => '0x' + '22'.repeat(65) }) }, 'base-sepolia');
check('signer: the x402 payer refuses an authorization to a listed pay-to', await refusedListed(payer.signTypedData({ message: { to: LISTED_A } })));
check('signer: signerFor(ctx) wraps a context signer, the same wrapper every time', SG.signerFor(ctx) === SG.signerFor(ctx) && SG.signerFor(ctx) !== stub);
const privy = await privyMock(), tk = await turnkeyMock();
const noNet = { rpc: async () => { throw new Error('no RPC in this test'); }, fetch: async () => { throw new Error('no network in this test'); } };
const SAFE = '0x5afe00000000000000000000000000000000cafe', MODULE = '0xa11a000000000000000000000000000000000a11';
const cfgs = {
  local: {}, smart: { LEEWAY_SIGNER: 'smart', LEEWAY_BUNDLER_URL: 'https://bundler.example/rpc' },
  privy: { LEEWAY_SIGNER: 'privy', ...privy.env }, turnkey: { LEEWAY_SIGNER: 'turnkey', ...tk.env },
  'safe-allowance': { LEEWAY_SIGNER: 'safe-allowance', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_ALLOWANCE_MODULE: MODULE },
  'safe-propose': { LEEWAY_SIGNER: 'safe-propose', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_TX_SERVICE_URL: 'https://safe-tx.example/api', LEEWAY_SAFE_API_KEY: 'safe-api-key-0123456789abcdef' },
};
for (const [name, env] of Object.entries(cfgs)) {
  const cfg = SG.signerConfig({ ...env });
  const s = SG.createSigner(cfg, noNet);
  const results = [];
  for (const m2 of ['sendTransaction', 'signTransaction', 'sendCalls', 'plan', 'propose']) {
    if (typeof s[m2] !== 'function') continue;
    const call = { to: LISTED_A, data: '0x', valueWei: 1n };
    const p = m2 === 'sendCalls' ? s.sendCalls('base-sepolia', [call]) : m2 === 'plan' || m2 === 'propose' ? s[m2](ctx, 'base-sepolia', call) : s[m2]('base-sepolia', call);
    results.push([m2, await refusedListed(p)]);
  }
  check(`signer ${name}: every signing method refuses a listed recipient before contacting anything (${results.map(([k]) => k).join(', ')})`, cfg.errors.length === 0 && results.length > 0 && results.every(([, ok]) => ok), `${cfg.errors.join('; ')} ${JSON.stringify(results)}`);
}
check('signers: the Privy and Turnkey APIs were never called', privy.rpcCalls() === 0 && tk.st.requests.length === 0);
await privy.close(); await tk.close();
check('wallet.js (local key, on-chain limits path): sendCalls to a listed address is refused before signing', await W.sendCalls('base-sepolia', [{ to: LISTED_A, data: '0x', valueWei: 1n }]).then(() => false, (e) => e.broadcast === 'not_sent' && /sanctioned address/.test(e.message)));
check('wallet.js: sendTransaction with a listed address in the calldata is refused before signing', await W.sendTransaction('base-sepolia', { to: USDC, data: transferData(LISTED_B, 1n) }).then(() => false, (e) => e.broadcast === 'not_sent' && /sanctioned address/.test(e.message)));

/* ================= malformed lists fail closed ================= */
const bad = {
  'not JSON': '{ nope',
  'wrong format tag': JSON.stringify(listDoc([LISTED_A], { format: 'something/v9' })),
  'missing list date': JSON.stringify({ ...listDoc([LISTED_A]), list_date: undefined }),
  'impossible date': JSON.stringify(listDoc([LISTED_A], { list_date: '2026-02-30' })),
  'date in the future': JSON.stringify(listDoc([LISTED_A], { list_date: new Date(Date.now() + 10 * DAY).toISOString().slice(0, 10) })),
  'not an address': JSON.stringify({ ...listDoc([LISTED_A]), addresses: [LISTED_A, '0x1234'], count: undefined, addresses_sha256: undefined }),
  'count mismatch': JSON.stringify({ ...listDoc([LISTED_A, LISTED_B]), count: 3 }),
  'edited addresses (digest mismatch)': JSON.stringify({ ...listDoc([LISTED_A, LISTED_B]), addresses: [LISTED_A], count: 1 }),
  'no addresses': JSON.stringify({ ...listDoc([LISTED_A]), addresses: [], count: 0, addresses_sha256: undefined }),
};
for (const [label, text] of Object.entries(bad)) check(`malformed list refused: ${label}`, S.parseList(text, 'f').errors.length > 0, S.parseList(text, 'f').errors[0]);
const BROKEN = write('broken.json', bad['edited addresses (digest mismatch)']);
const br = S.loadSanctions({ LEEWAY_SANCTIONS_FILE: BROKEN });
check('a malformed custom list: screening stays on and is broken (fail closed), with the reason', br.enabled && br.broken && /does not match/.test(br.errors[0]), br.errors[0]);
check('LEEWAY_SANCTIONS=on with no list at all: broken; an unknown value: an error and screening stays on', S.loadSanctions({ LEEWAY_SANCTIONS: 'on' }, { bundledFile: path.join(dir, 'gone.json') }).broken && S.loadSanctions({ LEEWAY_SANCTIONS: 'maybe' }).errors.length === 1 && S.loadSanctions({ LEEWAY_SANCTIONS: 'maybe' }).enabled);
check('a missing LEEWAY_SANCTIONS_FILE: broken', S.loadSanctions({ LEEWAY_SANCTIONS_FILE: path.join(dir, 'missing.json') }).broken);
S._reloadSanctions({ ...BASE_ENV, LEEWAY_SANCTIONS_FILE: BROKEN });
const fc = P.evaluate({ valueUsd: 0.5, recipient: VENDOR });
check('fail closed: with a broken list even a clean micro-payment is denied, and says why', fc.decision === 'deny' && fc.reasons.some((r) => /recipient screening is on but its list cannot be used/.test(r)), JSON.stringify(fc.reasons));
check('fail closed: every signer refuses while the list is broken', await wrapped.sendTransaction('base-sepolia', { to: VENDOR, data: '0x' }).then(() => false, (e) => e.broadcast === 'not_sent' && /cannot be used/.test(e.message)));
on();
const env0 = { ...BASE_ENV };
// one retry when the child did not finish (status null: killed by the timeout on a stalled machine), never on an answer
const runCli = (args, extra = {}) => {
  const go = () => spawnSync(process.execPath, [SERVER, ...args], { env: { ...env0, ...extra }, encoding: 'utf8', timeout: 90000 });
  const r = go();
  return r.status === null || r.error ? go() : r;
};
const diag = (r) => `status ${r.status} ${r.signal ?? ''} ${r.error?.message ?? ''} · ${String(r.stdout ?? '').slice(0, 200)} · ${String(r.stderr ?? '').slice(0, 200)}`;
const boot1 = runCli([], { LEEWAY_SANCTIONS_FILE: BROKEN });
check('fail closed: the MCP server refuses to start with a malformed list, naming it', boot1.status === 1 && /refusing to start: invalid configuration/.test(boot1.stderr) && /recipient screening: LEEWAY_SANCTIONS_FILE .*does not match/.test(boot1.stderr), boot1.stderr.slice(0, 300));
const boot2 = runCli(['proxy', '--upstream', 'http://127.0.0.1:9'], { LEEWAY_SANCTIONS: 'maybe' });
check('fail closed: the firewall refuses to start with LEEWAY_SANCTIONS=maybe', boot2.status === 1 && /LEEWAY_SANCTIONS="maybe" is invalid/.test(boot2.stderr), boot2.stderr.slice(0, 300));
const boot3 = runCli(['ledger', 'export'], { LEEWAY_SANCTIONS_FILE: path.join(dir, 'missing.json') });
check('fail closed: other commands refuse to start with a missing LEEWAY_SANCTIONS_FILE', boot3.status === 1 && /cannot be read/.test(boot3.stderr), boot3.stderr.slice(0, 300));
const stBroken = runCli(['sanctions', 'status'], { LEEWAY_SANCTIONS_FILE: BROKEN });
check('`leeway-mcp sanctions status` still runs with a broken list, says FAILING CLOSED, exits 1', stBroken.status === 1 && /FAILING CLOSED/.test(stBroken.stdout), diag(stBroken));
const stOff = runCli(['sanctions', 'status'], { LEEWAY_SANCTIONS: 'off' });
check('`leeway-mcp sanctions status` with LEEWAY_SANCTIONS=off says off', stOff.status === 0 && /recipient screening: off \(LEEWAY_SANCTIONS=off\)/.test(stOff.stdout), stOff.stdout);
const chk = runCli(['sanctions', 'check', LISTED_A.toUpperCase().replace('0X', '0x')]);
check('`leeway-mcp sanctions check <address>`: listed exits 3, clean exits 0', chk.status === 3 && /LISTED/.test(chk.stdout) && runCli(['sanctions', 'check', VENDOR]).status === 0, chk.stdout);

/* ================= stale list: doctor warns ================= */
const ss = S.sanctionsStatus(Date.now(), S.loadSanctions({}, { bundledFile: STALE }));
check('a list dated 45 days ago is stale (more than 30 days)', ss.stale && ss.ageDays >= 45 && ss.staleDays === 30, JSON.stringify(ss));
check('a list dated 3 days ago is not stale', !S.sanctionsStatus().stale && S.sanctionsStatus().newest === [bundledDoc.list_date, LIST_DATE].sort().at(-1));
const { doctor } = await import('../src/console.js');
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('offline test'); };
const doctorOut = async () => { const lines = []; await doctor({ out: (s) => lines.push(String(s)) }); return lines.join('\n'); };
S._reloadSanctions({ ...BASE_ENV, LEEWAY_SANCTIONS_FILE: '' }, { bundledFile: STALE });
const dStale = await doctorOut();
check('doctor: a stale list is a warning with the list date and how to refresh', /! recipient screening +on · OFAC SDN list dated \d{4}-\d{2}-\d{2} \(1 addresses\) · the newest list is \d+ days old/.test(dStale) && /older than 30 days/.test(dStale) && /sanctions update/.test(dStale), dStale.split('\n').filter((l) => /screening|older than/.test(l)).join(' | '));
on();
const dFresh = await doctorOut();
check('doctor: a fresh list shows its date and the hard-deny rule', new RegExp(`✓ recipient screening +on · OFAC SDN list dated ${bundledDoc.list_date}`).test(dFresh) && /hard deny/.test(dFresh), dFresh.split('\n').filter((l) => /screening/.test(l)).join(' | '));
S._reloadSanctions({ ...BASE_ENV, LEEWAY_SANCTIONS_FILE: BROKEN });
const dBroken = await doctorOut();
check('doctor: a broken list is ✗ (every spend refused)', /✗ recipient screening +on, but the list cannot be used/.test(dBroken), dBroken.split('\n').filter((l) => /screening/.test(l)).join(' | '));
S._reloadSanctions({ ...BASE_ENV, LEEWAY_SANCTIONS: 'off' });
check('doctor: screening off is a warning', /! recipient screening +off \(LEEWAY_SANCTIONS=off\)/.test(await doctorOut()));
on();
globalThis.fetch = realFetch;

/* ================= the config file can only turn screening on ================= */
const merge = (env, values, trusted = false) => { const e = { ...env }; const st2 = C.mergeConfig(e, values, { trusted }); return { e, st: st2 }; };
const m1 = merge({}, { LEEWAY_SANCTIONS: 'off' });
check('config file: LEEWAY_SANCTIONS=off is ignored (untrusted file)', m1.e.LEEWAY_SANCTIONS === undefined && m1.st.ignored.some((x) => x.key === 'LEEWAY_SANCTIONS'));
const m2 = merge({}, { LEEWAY_SANCTIONS: 'off' }, true);
check('config file: LEEWAY_SANCTIONS=off is ignored in a trusted file too', m2.e.LEEWAY_SANCTIONS === undefined && m2.st.ignored.some((x) => x.key === 'LEEWAY_SANCTIONS'));
const m3 = merge({ LEEWAY_SANCTIONS: 'off' }, { LEEWAY_SANCTIONS: 'on' });
check('config file: LEEWAY_SANCTIONS=on turns it on over an env "off"', m3.e.LEEWAY_SANCTIONS === 'on' && m3.st.tightened.includes('LEEWAY_SANCTIONS'));
const m4 = merge({}, { LEEWAY_SANCTIONS_FILE: '/tmp/empty-list.json' }, true);
check('config file: LEEWAY_SANCTIONS_FILE is environment only (ignored even in a trusted file)', m4.e.LEEWAY_SANCTIONS_FILE === undefined && m4.st.ignored.some((x) => x.key === 'LEEWAY_SANCTIONS_FILE'));
check('both settings are known keys', C.KNOWN_KEYS.has('LEEWAY_SANCTIONS') && C.KNOWN_KEYS.has('LEEWAY_SANCTIONS_FILE'));

/* ================= the Leeway Firewall ================= */
const seen = [];
const up = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b); seen.push(j);
    const result = { eth_chainId: '0x14a34', eth_sendTransaction: '0x' + 'aa'.repeat(32), wallet_sendCalls: { id: '0xbatch1' }, eth_signTypedData_v4: '0x' + 'bb'.repeat(65), personal_sign: '0x' + 'cc'.repeat(65) }[j.method];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...(result !== undefined ? { result } : { error: { code: -32601, message: 'not found' } }) }));
  });
});
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const fdir = fs.mkdtempSync(path.join(dir, 'fw-'));
const fenv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_'))), LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(fdir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(fdir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(fdir, 'approvals.json'), LEEWAY_GRANTS: path.join(fdir, 'grants.json'), LEEWAY_SESSIONS: path.join(fdir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(fdir, 'owner.json'), LEEWAY_AGENT_KEY_FILE: path.join(fdir, 'none.json'), LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_SANCTIONS_FILE: CUSTOM };
const proxy = await new Promise((ok, no) => {
  const child = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', '--upstream', `http://127.0.0.1:${up.address().port}`, '--port', String(port)], { env: fenv, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  const t = setTimeout(() => no(new Error(`proxy did not start: ${err}`)), 30000);
  child.stderr.on('data', (d) => { err += d; if (/listening on/.test(err)) { clearTimeout(t); ok(child); } });
  child.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${err}`)); });
});
let id = 1;
const rpcCall = async (method, params) => (await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) })).json();
const forwarded = (method, n) => seen.slice(n).some((x) => x.method === method);
const SENDER = '0x1234567890123456789012345678901234567890';
const wei = (usd) => '0x' + (BigInt(Math.round(usd * 1e6)) * 10n ** 12n / 3000n).toString(16);
const listedMsg = (r, addr) => r.error?.code === -32041 && new RegExp(`sanctioned address \\(OFAC SDN, list dated ${LIST_DATE}\\): ${addr}`).test(r.error.message);
let n = seen.length;
const f1 = await rpcCall('eth_sendTransaction', [{ from: SENDER, to: LISTED_A, value: wei(0.5) }]);
check('firewall: eth_sendTransaction to a listed address is refused (-32041, the list and its date), not forwarded', listedMsg(f1, LISTED_A) && !forwarded('eth_sendTransaction', n), JSON.stringify(f1.error ?? f1.result));
n = seen.length;
const f2 = await rpcCall('wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, calls: [{ to: VENDOR, value: wei(0.1) }, { to: USDC, data: transferData(LISTED_B, u6(1)) }] }]);
check('firewall: a wallet_sendCalls batch with a transfer to a listed address in call 2 is refused, not forwarded', listedMsg(f2, LISTED_B) && !forwarded('wallet_sendCalls', n), JSON.stringify(f2.error ?? f2.result));
n = seen.length;
const typed = { types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }, primaryType: 'TransferWithAuthorization', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC }, message: { from: SENDER, to: LISTED_A, value: '100000', validAfter: '0', validBefore: '9999999999', nonce: '0x' + '01'.repeat(32) } };
const f3 = await rpcCall('eth_signTypedData_v4', [SENDER, JSON.stringify(typed)]);
check('firewall: an EIP-3009 transfer authorization to a listed address is refused, not forwarded', listedMsg(f3, LISTED_A) && !forwarded('eth_signTypedData_v4', n), JSON.stringify(f3.error ?? f3.result));
n = seen.length;
const f4 = await rpcCall('personal_sign', [`pay ${LISTED_A} now`, SENDER]);
check('firewall: personal_sign naming a listed address is refused, not forwarded', listedMsg(f4, LISTED_A) && !forwarded('personal_sign', n), JSON.stringify(f4.error ?? f4.result));
n = seen.length;
const f5 = await rpcCall('eth_sendTransaction', [{ from: SENDER, to: VENDOR, value: wei(0.5) }]);
check('firewall: control: a $0.50 transfer to a clean address is forwarded', f5.result === '0x' + 'aa'.repeat(32) && forwarded('eth_sendTransaction', n), JSON.stringify(f5.error ?? ''));
const flog = fs.readFileSync(path.join(fdir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
check('firewall: each refusal is a policy_denied ledger entry with the reason', flog.filter((e) => e.kind === 'policy_denied' && (e.reasons || []).some((r) => /sanctioned address \(OFAC SDN/.test(r))).length === 4, String(flog.length));
proxy.kill(); up.close();

/* ================= the SDN.XML extractor and the download guard ================= */
const entry = (uid, name, ids) => `  <sdnEntry>\n    <uid>${uid}</uid>\n    <lastName>${name}</lastName>\n    <sdnType>Entity</sdnType>\n    <programList><program>CYBER2</program></programList>\n    <idList>\n${ids.map(([t, v], i) => `      <id>\n        <uid>${uid * 10 + i}</uid>\n        <idType>${t}</idType>\n        <idNumber>${v}</idNumber>\n      </id>`).join('\n')}\n    </idList>\n  </sdnEntry>`;
const addr = (i) => '0x' + (0xabc000 + i).toString(16).padStart(40, '0');
const entriesXml = [entry(1, 'ACME &amp; SONS', [['Digital Currency Address - ETH', addr(1).toUpperCase().replace('0X', '0x')], ['Digital Currency Address - USDT', addr(1)], ['Digital Currency Address - TRX', 'TXyz1234567890abcdefghijklmnopqrstu']]),
  ...Array.from({ length: 11 }, (_, i) => entry(i + 2, `ENTITY ${i + 2}`, [['Digital Currency Address - ETH', addr(i + 2)]])), entry(99, 'NO CRYPTO', [['Passport', 'X123']])];
const sdnXml = (count, body = entriesXml) => `<?xml version="1.0" standalone="yes"?>\n<sdnList xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns="${U.OFAC_NAMESPACE}">\n  <publshInformation>\n    <Publish_Date>11/20/2026</Publish_Date>\n    <Record_Count>${count}</Record_Count>\n  </publshInformation>\n${body.join('\n')}\n</sdnList>\n`;
const xo = U.extractOfac(sdnXml(13));
check('extractor: 0x addresses from every "Digital Currency Address - *" id (ETH, USDT …), TRX skipped, entities decoded', xo.addresses.length === 12 && xo.publishDate === '2026-11-20' && xo.addresses.find((a) => a.address === addr(1))?.types.join() === 'ETH,USDT' && xo.addresses.find((a) => a.address === addr(1))?.name === 'ACME & SONS' && xo.idTypes.TRX === 1 && xo.namespace === U.OFAC_NAMESPACE, JSON.stringify(xo.addresses[0]));
check('extractor: a Record_Count that does not match the entries (truncated download) is refused', /Record_Count says 14/.test(thrown(() => U.extractOfac(sdnXml(14)))));
check('extractor: no publish information is refused', /publshInformation/.test(thrown(() => U.extractOfac('<sdnList></sdnList>'))));
check('extractor: fewer than 10 addresses is refused (format change), nothing written', /only 1 0x addresses/.test(thrown(() => U.extractOfac(sdnXml(1, [entriesXml[0]])))));
const xmlFile = write('SDN.XML', sdnXml(13));
const outFile = path.join(dir, 'refreshed.json');
const ur = await U.updateSanctions({ out: outFile, from: xmlFile });
const refreshed = S.parseList(fs.readFileSync(outFile, 'utf8'), 'refreshed');
check('updateSanctions --from: writes a pinned list (source URL, list date, SHA-256 of SDN.XML) that parses back', ur.count === 12 && ur.list_date === '2026-11-20' && refreshed.errors.length === 0 && refreshed.list.sha256 === ur.sha256 && refreshed.list.url === U.OFAC_SDN_URL, JSON.stringify(ur));
const sdnBuf = Buffer.from(sdnXml(13));
const fake = (routes) => async (url, opts = {}) => { const r = routes(String(url), opts); return new Response(r.body ?? null, { status: r.status ?? 200, headers: r.headers ?? {} }); };
const S3 = 'https://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/Published/x/SDN.XML?sig=1';
const { createHash } = await import('node:crypto');
const sha = createHash('sha256').update(sdnBuf).digest('hex');
const okDl = await U.downloadSdn({ fetchImpl: fake((u, o) => (o.method === 'HEAD' ? { headers: { digest: `sha-256${sha}` } } : u.startsWith(U.OFAC_SDN_URL) ? { status: 302, headers: { location: S3 } } : u === S3 ? { body: sdnBuf } : { status: 404 })) });
check('download: follows the redirect to the GovCloud bucket and checks the Digest header', okDl.sha256 === sha && okDl.digest === sha && okDl.finalHost.endsWith('.s3.us-gov-west-1.amazonaws.com'));
const evil = await U.downloadSdn({ fetchImpl: fake((u) => (u.startsWith(U.OFAC_SDN_URL) ? { status: 302, headers: { location: 'https://evil.example/SDN.XML' } } : { body: sdnBuf })) }).then(() => '', (e) => e.message);
check('download: a redirect to any other host is refused', /refusing to download from https:\/\/evil\.example/.test(evil), evil);
const mismatch = await U.downloadSdn({ fetchImpl: fake((u, o) => (o.method === 'HEAD' ? { headers: { digest: `sha-256${'0'.repeat(64)}` } } : { body: sdnBuf })) }).then(() => '', (e) => e.message);
check('download: a body that does not hash to the Digest header is refused', /Digest header says/.test(mismatch), mismatch);
const plainHttp = await U.downloadSdn({ url: 'http://sanctionslistservice.ofac.treas.gov/x', fetchImpl: fake(() => ({ body: sdnBuf })) }).then(() => '', (e) => e.message);
check('download: plain http is refused', /refusing to download/.test(plainHttp));

console.log(failed ? `\n${failed} of ${passed + failed} screening checks FAILED` : `\nall ${passed} screening checks passed`);
process.exitCode = failed ? 1 : 0;
