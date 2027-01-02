// Red team I1 and I2 (0.9 candidate, money paths, channels, config and ops) and the hands-on review of the same
// candidate: regression tests, fully offline. Each section runs in its own process (the modules read their
// environment once), with HOME / TEMP as the caller set them; nothing leaves this machine. Run:
//   node test/redteam-09i.js            every section
//   node test/redteam-09i.js <section>  one section (see SECTIONS)
// (1.3.0) LEEWAY_UNKEYED_OWNER, the opt-out npm test sets for suites written before owner actions needed an owner key,
// survives this suite's LEEWAY_* scrubbing; test/owner-key.js tests the default.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const SERVER = path.join(ROOT, 'src', 'index.js');
const FIX = path.join(ROOT, 'test', 'fixtures');
const PRELOAD = pathToFileURL(path.join(FIX, 'chain-stub.mjs')).href;

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };
const lc = (s) => String(s ?? '').toLowerCase();
const u6 = (usd) => BigInt(Math.round(usd * 1e6));
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const transferFromData = (from, to, amount) => '0x23b872dd' + lc(from).slice(2).padStart(64, '0') + lc(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const SAFE = '0x5afe00000000000000000000000000000000cafe';
const MODULE = '0xa11a000000000000000000000000000000000a11';
const VENDOR = '0x2222222222222222222222222222222222222222';
const STRANGER = '0x3333333333333333333333333333333333333333';
const BAD = '0xbad000000000000000000000000000000000dead';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const linesOf = (dir) => { try { return fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

/** A fresh state dir and the base env of the signer tests (every channel off, limits small). */
function base(name, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-rt09i-${name}-`));
  Object.assign(process.env, {
    LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
    LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_DISCORD_WEBHOOK_URL: '', LEEWAY_SMTP_HOST: '',
    LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DECISION_SECRET_FILE: path.join(dir, 'decision-link.key'),
    LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_SIGNER: '', LEEWAY_ACCOUNT: '',
    LEEWAY_POLICY_FILE: '', LEEWAY_APPROVERS: '', LEEWAY_APPROVERS_FILE: '', LEEWAY_QUORUM: '', LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '', LEEWAY_ONCHAIN_LIMITS: 'off',
    ...extra,
  });
  return dir;
}
const mocks = () => import(pathToFileURL(path.join(FIX, 'signer-mocks.mjs')).href);
async function core() {
  const [{ createSigner, signerConfig }, X, P, { contractCallCheck }, D] = await Promise.all([import('../src/signers/index.js'), import('../src/execute.js'), import('../src/policy.js'), import('../src/contracts.js'), import('../src/data.js')]);
  return { createSigner, signerConfig, X, P, contractCallCheck, CHAINS: D.CHAINS };
}
// an offline signer that records what it was asked to send
function stubSigner(address = '0x9999999999999999999999999999999999999999') {
  const sent = [];
  return { sent, s: { name: 'stub', capabilities: { sendTransaction: true, swaps: true, x402: true }, getAddress: async () => address, sendTransaction: async (c, x) => { sent.push(x); return { hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' }; }, sendCalls: async (c, xs) => { sent.push(...xs); return xs.map(() => ({ hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' })); } } };
}
const why = (r) => `${r.status} ${r.reason ?? ''} ${((r.policy ?? r.simulation?.policy)?.reasons ?? r.reasons ?? []).join('; ')}`;

const SECTIONS = {
  /* I1-8 (pre-existing in 0.7.5): for a plain ERC-20 transfer / transferFrom of a curated or known token, the allowlist,
     counterparty budgets and grants are evaluated against the decoded recipient, not the token contract */
  async 'i1-8'() {
    const V2 = '0x4444444444444444444444444444444444444444', UNKNOWN = '0x7777777777777777777777777777777777777777';
    base('i18', { LEEWAY_DAILY_LIMIT_USD: '500', LEEWAY_COUNTERPARTY_LIMITS: `${V2}=5`, LEEWAY_GRANT_MAX_USD: '200' });
    const { X, P, contractCallCheck, CHAINS } = await core();
    const { simulateTx } = await import('../src/onchain.js');
    const { knownTokenList } = await import('../src/contracts.js');
    const { chainMock, prices } = await mocks();
    const chain = chainMock({ usdc: USDC });
    const { s, sent } = stubSigner();
    const ctx = { CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer: s };
    const send = (to, data) => X.executeTx(ctx, { chain: 'base-sepolia', to, data });
    P.policy.allowlist.splice(0, Infinity, VENDOR);
    const a = await send(USDC, transferData(VENDOR, u6(10)));
    check('allowlist = vendor: a $10 USDC payment to the allowlisted vendor is sent (counterparty = the recipient)', a.status === 'sent' && P.ledgerEntries({ days: 1 }).some((e) => e.counterparty === VENDOR && e.valueUsd === 10), why(a));
    P.policy.allowlist.splice(0, Infinity, VENDOR, USDC);
    const n = sent.length;
    const b = await send(USDC, transferData(STRANGER, u6(10)));
    check('allowlist = vendor + the USDC contract: a $10 USDC payment to a stranger is denied (the token is not the counterparty)', b.status === 'blocked' && sent.length === n && JSON.stringify(b).includes(`${STRANGER} is not on the allowlist`), why(b));
    P.policy.allowlist.splice(0, Infinity, VENDOR);
    const sim = (to, data) => simulateTx({ ...ctx, knownTokens: knownTokenList }, { chain: 'base-sepolia', from: '0x9999999999999999999999999999999999999999', to, data });
    const tf = await sim(USDC, transferFromData(STRANGER, VENDOR, u6(10)));
    check('transferFrom(owner, vendor, x) on USDC: the counterparty is the recipient', tf.policy.counterparty === VENDOR, tf.policy.counterparty);
    const unk = await sim(UNKNOWN, transferData(VENDOR, u6(10)));
    check('a transfer() on a token that is neither curated nor known keeps the token contract as the counterparty', unk.policy.counterparty === UNKNOWN, unk.policy.counterparty);
    const trailing = await sim(USDC, transferData(VENDOR, u6(10)) + '00');
    check('a transfer() with trailing bytes is not decoded (counterparty stays the token)', trailing.policy.counterparty === USDC, trailing.policy.counterparty);
    P.policy.allowlist.splice(0, Infinity);
    const c = await send(USDC, transferData(V2, u6(10)));
    check('counterparty budget of $5 for the recipient: a $10 USDC payment to it needs a human', c.status === 'pending_approval' && c.reasons.some((r) => r.includes(`above daily budget for ${V2}`)), why(c));
    P.createGrant({ counterparty: USDC, maxUsdTotal: 100, hours: 1 });
    const d = await send(USDC, transferData(STRANGER, u6(30)));
    check('a grant made for the USDC contract no longer covers a $30 USDC payment to anyone', d.status === 'pending_approval', why(d));
    P.createGrant({ counterparty: VENDOR, maxUsdTotal: 100, hours: 1 });
    const e = await send(USDC, transferData(VENDOR, u6(30)));
    check('a grant made for the vendor covers a $30 USDC payment to the vendor', e.status === 'sent' && /^grant:/.test(e.approved_by), why(e));
  },

  /* I1-5: safe-allowance evaluates the transfer (action transfer, token contract and transfer method, assets), not the
     AllowanceModule call */
  async 'i1-5'() {
    const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt09i-i15pol-'));
    const file = path.join(dir0, 'leeway.policy.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, rules: [
      { name: 'stablecoins-only', when: { action: 'transfer', asset: ['native'] }, effect: 'deny' },
      { name: 'usdc-transfers-over-3', when: { action: 'transfer', asset: ['usdc'], usd: { min: 3.01 } }, effect: 'needs_approval' },
    ] }));
    await safeAllowanceCase('i15', file, async ({ X, P, ctx, chain, sa }) => {
      const nat = await X.executeTx(ctx(sa), { chain: 'base-sepolia', to: VENDOR, valueWei: 10n ** 15n });
      check('safe-allowance: a native Safe transfer is denied by a transfer-scoped deny rule', nat.status === 'blocked' && JSON.stringify(nat).includes('stablecoins-only') && chain.state.raw.length === 0, why(nat));
      const big = await X.executeTx(ctx(sa), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(9)) });
      check('safe-allowance: a $9 USDC Safe transfer is parked by a transfer-scoped needs_approval rule', big.status === 'pending_approval' && JSON.stringify(big).includes('usdc-transfers-over-3') && chain.state.raw.length === 0, why(big));
      const small = await X.executeTx(ctx(sa), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(2)) });
      const last = P.ledgerEntries({ days: 1 }).filter((e) => typeof e.valueUsd === 'number').at(-1);
      check('safe-allowance: a $2 USDC Safe transfer is sent and its ledger action is the transfer (token contract, transfer method)', small.status === 'sent' && last?.action?.type === 'transfer' && last.action.contract === USDC && last.action.method === '0xa9059cbb' && last.action.assets?.includes('usdc') && last.counterparty === VENDOR, `${why(small)} · ${JSON.stringify(last?.action)} ${last?.counterparty}`);
    });
  },
  async 'i1-5b'() {
    const doc = JSON.parse(fs.readFileSync(path.join(ROOT, '..', 'examples', 'policies', 'team-treasury.json'), 'utf8'));
    doc.rules = doc.rules.filter((r) => !['off-hours', 'weekend'].includes(r.name)); // the time rules would make the result depend on when the test runs
    const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt09i-i15b-'));
    const file = path.join(dir0, 'team-treasury.json');
    fs.writeFileSync(file, JSON.stringify(doc));
    const V1 = '0x1111111111111111111111111111111111111111';
    await safeAllowanceCase('i15b', file, async ({ X, P, ctx, sa }) => {
      const ok = await X.executeTx(ctx(sa), { chain: 'base-sepolia', to: USDC, data: transferData(V1, u6(5)) });
      const last = P.ledgerEntries({ days: 1 }).filter((e) => typeof e.valueUsd === 'number').at(-1);
      check('team-treasury.json: a $5 USDC Safe transfer to a known vendor is allowed (rule "vendors"), not denied as a contract call', ok.status === 'sent' && last?.rules?.matched?.includes('vendors') && !JSON.stringify(ok).includes('contract-calls'), `${why(ok)} · ${JSON.stringify(last?.rules)}`);
      const nat = await X.executeTx(ctx(sa), { chain: 'base-sepolia', to: V1, valueWei: 10n ** 15n });
      check('team-treasury.json: a native Safe transfer is denied (rule "stablecoins-only")', nat.status === 'blocked' && JSON.stringify(nat).includes('stablecoins-only'), why(nat));
    });
  },

  /* I1-2: reconcile settles "replaced" only on evidence; a lagging Transaction Service leaves the proposal open */
  async 'i1-2'() {
    await safeProposeCase('i12', {}, async ({ X, P, ctx, chain, svc, sp, dir, createSigner, cfg, EXEC_OK }) => {
      const spent = () => P.report({}).spentUsd;
      const p1 = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(40)) });
      const exec1 = '0x' + 'e1'.repeat(32);
      chain.state.safeNonce = 8n;
      chain.state.blockNumber = 0x50n; // the chain moved on after the proposal (made at block 0x40)
      chain.state.logs.push({ address: SAFE, topics: [EXEC_OK], data: p1.safe_tx_hash + '0'.repeat(64), blockNumber: '0x45', transactionHash: exec1 });
      chain.state.receipts.set(exec1, { status: '0x1', blockNumber: '0x45', gasUsed: '0x9000', logs: [{ address: SAFE, topics: [EXEC_OK], data: p1.safe_tx_hash + '0'.repeat(64) }] });
      const r1 = await sp.reconcile(ctx(sp));
      const settled = () => linesOf(dir).filter((e) => e.kind === 'safe_settled');
      check('service lags, the chain shows ExecutionSuccess for the proposal: settled as executed and counted, never "replaced"', p1.status === 'proposed' && r1.length === 1 && r1[0].safeTx?.hash === p1.safe_tx_hash && spent() === 40 && !settled().some((e) => e.outcome === 'replaced'), `${JSON.stringify(r1.map((e) => e.outcome ?? e.valueUsd))} · $${spent()}`);
      const p2 = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(1)) });
      chain.state.safeNonce = 9n; // executed on chain; neither the service nor the logs show it yet
      const r2 = await sp.reconcile(ctx(sp));
      check('service lags and the logs show nothing yet: the proposal stays open (not settled as replaced)', p2.nonce === 8 && r2.length === 0 && P.openSafeProposals().some((p) => p.safeTxHash === p2.safe_tx_hash), JSON.stringify(r2));
      const exec2 = '0x' + 'e2'.repeat(32);
      Object.assign(svc.st.txs.get(p2.safe_tx_hash), { isExecuted: true, isSuccessful: true, transactionHash: exec2 });
      chain.state.receipts.set(exec2, { status: '0x1', blockNumber: '0x31', gasUsed: '0x9000', logs: [{ address: SAFE, topics: [EXEC_OK], data: p2.safe_tx_hash + '0'.repeat(64) }] });
      const r2b = await sp.reconcile(ctx(sp));
      check('once the service catches up, the open proposal is settled as executed and counted', r2b.length === 1 && r2b[0].safeTx?.hash === p2.safe_tx_hash && spent() === 41, `$${spent()}`);
      const p3 = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(2)) });
      chain.state.safeNonce = 10n;
      const other = '0x' + 'ab'.repeat(32);
      svc.st.txs.set(other, { safe: SAFE, to: VENDOR, value: '0', data: '0x', operation: 0, nonce: String(p3.nonce), safeTxHash: other, isExecuted: true, isSuccessful: true, transactionHash: '0x' + 'cd'.repeat(32) });
      const r3 = await sp.reconcile(ctx(sp));
      check('the service lists another executed transaction at the nonce: settled as replaced, not spent', r3.length === 1 && r3[0].outcome === 'replaced' && spent() === 41, JSON.stringify(r3));
      const p4 = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(3)) });
      chain.state.safeNonce = 11n;
      chain.state.logsFail = true;
      const quick = createSigner(cfg, { rpc: chain.rpc, safeReplaceGraceMs: 0 });
      const r4a = await quick.reconcile(ctx(quick));
      chain.state.logsFail = false;
      const r4b = await quick.reconcile(ctx(quick));
      check('no evidence: open while the logs cannot be read; replaced only after the grace time with no ExecutionSuccess since the proposal', r4a.length === 0 && r4b.length === 1 && r4b[0].outcome === 'replaced' && spent() === 41, `${JSON.stringify(r4a)} ${JSON.stringify(r4b)}`);
      check('the proposal records the block it was made at (the log search starts there)', linesOf(dir).filter((e) => e.kind === 'safe_proposed').every((e) => Number.isInteger(e.block)), JSON.stringify(linesOf(dir).filter((e) => e.kind === 'safe_proposed').map((e) => e.block)));
      void p4;
    });
  },

  /* I1-3: the proposal slot and the nonce are reserved under the ledger lock */
  async 'i1-3'() {
    await safeProposeCase('i13', { LEEWAY_MAX_TX_PER_HOUR: '2' }, async ({ X, P, ctx, svc, sp, dir }) => {
      const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => X.executeTx(ctx(sp), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(1 + i)) })));
      const proposed = rs.filter((r) => r.status === 'proposed');
      check('8 parallel proposals with LEEWAY_MAX_TX_PER_HOUR=2: exactly 2 reach the Safe owners, the others are refused', proposed.length === 2 && svc.proposals().length === 2 && rs.filter((r) => r.status === 'blocked' && /Safe proposals in the last hour/.test(r.reason)).length === 6, rs.map((r) => r.status).join(','));
      check('parallel proposals get distinct Safe nonces', new Set(proposed.map((r) => r.nonce)).size === proposed.length, proposed.map((r) => r.nonce).join(','));
      P.policy.maxTxPerHour = 100;
      svc.st.lagPending = true; // the service does not list pending proposals yet
      const a = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(1)) });
      check('nonce allocation counts the proposals in flight / recorded even when the service does not list them', a.status === 'proposed' && !proposed.some((r) => r.nonce === a.nonce) && a.nonce === Math.max(...proposed.map((r) => r.nonce)) + 1, `${a.status} nonce ${a.nonce}`);
      svc.st.lagPending = false;
      svc.st.mode = 'down';
      const f = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(1)) });
      svc.st.mode = 'ok';
      const slots = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'ledger.safe-slots.json'), 'utf8')).slots ?? []; } catch { return []; } })();
      const g = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(1)) });
      check('a failed proposal drops its provisional slot (no leaked nonce, nothing recorded)', f.status === 'failed' && slots.length === 0 && g.status === 'proposed' && g.nonce === a.nonce + 1, `${f.status} slots ${slots.length} next nonce ${g.nonce}`);
    });
  },

  /* I1-1: the provider-signed transaction must be exactly the unsigned one requested (type, access list, 7702, blobs) */
  async 'i1-1'() {
    base('i11');
    const { createSigner, signerConfig, X, P, contractCallCheck, CHAINS } = await core();
    const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts');
    const { parseTransaction } = await import('viem');
    const { chainMock, prices } = await mocks();
    const chain = chainMock({ usdc: USDC });
    const ctxFor = (signer) => ({ CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer });
    const DRAINER = '0xbabababababababababababababababababababa';
    const resign = async (wallet, tx, variant) => {
      if (variant === '7702') return wallet.signTransaction({ ...tx, type: 'eip7702', authorizationList: [await wallet.signAuthorization({ contractAddress: DRAINER, chainId: tx.chainId, nonce: tx.nonce + 1 })] });
      if (variant === 'accessList') return wallet.signTransaction({ ...tx, accessList: [{ address: DRAINER, storageKeys: ['0x' + '00'.repeat(32)] }] });
      return wallet.signTransaction(tx);
    };
    const privy = async (variant) => {
      const wallet = privateKeyToAccount(generatePrivateKey());
      const fetch = async (url, init = {}) => {
        if ((init.method ?? 'GET') === 'GET') return json({ id: 'wallet0test0001', address: wallet.address, chain_type: 'ethereum' });
        const t = JSON.parse(init.body).params.transaction;
        const tx = { type: 'eip1559', chainId: Number(t.chain_id), nonce: Number(BigInt(t.nonce)), gas: BigInt(t.gas_limit), maxFeePerGas: BigInt(t.max_fee_per_gas), maxPriorityFeePerGas: BigInt(t.max_priority_fee_per_gas), to: t.to, value: BigInt(t.value), data: t.data };
        return json({ method: 'eth_signTransaction', data: { signed_transaction: await resign(wallet, tx, variant), encoding: 'rlp' } });
      };
      const s = createSigner(signerConfig({ LEEWAY_SIGNER: 'privy', LEEWAY_PRIVY_APP_ID: 'app-test-0001', LEEWAY_PRIVY_APP_SECRET: 'privy-app-secret-0123456789abcdef', LEEWAY_PRIVY_WALLET_ID: 'wallet0test0001', LEEWAY_PRIVY_API_URL: 'http://127.0.0.1:9' }), { rpc: chain.rpc, fetch, receipt: { timeoutMs: 300, intervalMs: 20 } });
      const before = chain.state.raw.length;
      const r = await X.executeTx(ctxFor(s), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(2)) });
      return { r, broadcast: chain.state.raw.length - before };
    };
    const a = await privy('7702');
    check('Privy returns a type-4 (EIP-7702) transaction with the requested fields: refused, nothing broadcast', a.r.status === 'failed' && a.r.broadcast === 'not_sent' && a.broadcast === 0, `${why(a.r)} · broadcast ${a.broadcast}`);
    const b = await privy('accessList');
    check('Privy adds an access list nobody asked for: refused, nothing broadcast', b.r.status === 'failed' && b.broadcast === 0, `${why(b.r)} · broadcast ${b.broadcast}`);
    const c = await privy('same');
    check('control: the exact requested transaction is broadcast', c.r.status === 'sent' && c.broadcast === 1, why(c.r));
    const wallet = privateKeyToAccount(generatePrivateKey());
    const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
    const tfetch = async (url, init = {}) => {
      if (url.endsWith('/submit/sign_transaction')) {
        const tx = parseTransaction('0x' + JSON.parse(init.body).parameters.unsignedTransaction);
        return json({ activity: { id: 'act-1', status: 'ACTIVITY_STATUS_COMPLETED', result: { signTransactionResult: { signedTransaction: (await resign(wallet, { ...tx, type: 'eip1559' }, '7702')).slice(2) } } } });
      }
      return json({ activity: null });
    };
    const tk = createSigner(signerConfig({ LEEWAY_SIGNER: 'turnkey', LEEWAY_TURNKEY_ORGANIZATION_ID: '4a1f3c2e-0000-4000-8000-00000000abcd', LEEWAY_TURNKEY_API_PUBLIC_KEY: ecdh.getPublicKey('hex', 'compressed'), LEEWAY_TURNKEY_API_PRIVATE_KEY: ecdh.getPrivateKey('hex').padStart(64, '0'), LEEWAY_TURNKEY_SIGN_WITH: wallet.address, LEEWAY_TURNKEY_API_URL: 'http://127.0.0.1:9' }), { rpc: chain.rpc, fetch: tfetch, turnkeyPollMs: 5 });
    const before = chain.state.raw.length;
    const t = await X.executeTx(ctxFor(tk), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(2)) });
    check('Turnkey sign_transaction returns a type-4 transaction: refused, nothing broadcast', t.status === 'failed' && chain.state.raw.length === before, why(t));
    const { verifySignedTransaction } = await import('../src/signers/common.js');
    const req = { type: 'eip1559', chainId: 84532, nonce: 5, gas: 36000n, maxFeePerGas: 2_100_000_000n, maxPriorityFeePerGas: 100_000_000n, to: VENDOR, value: 0n, data: '0x' };
    const legacyReq = { type: 'legacy', chainId: 84532, nonce: 5, gas: 36000n, gasPrice: 2_000_000_000n, to: VENDOR, value: 0n, data: '0x' };
    const okLegacy = await verifySignedTransaction(await wallet.signTransaction(legacyReq), legacyReq, wallet.address).then(() => true, () => false);
    const asLegacy = await verifySignedTransaction(await wallet.signTransaction({ ...legacyReq, type: 'eip2930', accessList: [] }), legacyReq, wallet.address).then(() => true, (e) => e.broadcast !== 'not_sent');
    check('a legacy request signed back as legacy passes; signed back as another type (EIP-2930) is refused', okLegacy && !asLegacy);
    const ok1559 = await verifySignedTransaction(await wallet.signTransaction(req), req, wallet.address).then(() => true, () => false);
    check('an EIP-1559 request signed back unchanged passes', ok1559);
  },

  /* I1-4: firewall eth_sendTransaction values the fee the client sets (gas x maxFeePerGas | gasPrice); also P1-1 and P2-1
     on the firewall: a refusal is recorded for spend radar, and the error carries the real policy reason */
  async 'i1-4'() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt09i-i14-'));
    const SENDER = '0x1234567890abcdef1234567890abcdef12345678', PAYEE = '0x5555555555555555555555555555555555555555';
    const seen = [];
    const up = http.createServer((req, res) => {
      let b = ''; req.on('data', (c) => { b += c; });
      req.on('end', () => {
        const j = JSON.parse(b); seen.push(j);
        const out = j.method === 'eth_chainId' ? { result: '0x14a34' } : j.method === 'eth_sendTransaction' ? { result: '0x' + 'aa'.repeat(32) } : j.method === 'eth_signTransaction' ? { result: '0x02f8' + '00'.repeat(40) } : { error: { code: -32601, message: 'nf' } };
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id ?? null, ...out }));
      });
    });
    await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
    const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => (!k.startsWith('LEEWAY_') || k === 'LEEWAY_UNKEYED_OWNER') && !k.startsWith('STUB_'))), LEEWAY_CONFIG: 'none',
      LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
      LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_INTENTS: path.join(dir, 'intents.json'),
      LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'true',
      LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_DENYLIST: BAD,
    };
    const child = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', '--upstream', `http://127.0.0.1:${up.address().port}`, '--port', String(port)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      await new Promise((ok, no) => { let e = ''; const t = setTimeout(() => no(new Error(e)), 30000); child.stderr.on('data', (d) => { e += d; if (/listening on/.test(e)) { clearTimeout(t); ok(); } }); });
      const post = async (obj) => (await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) })).json();
      const fee = (2n * 10n ** 16n) / 21000n;
      const n = seen.length;
      const r = await post({ jsonrpc: '2.0', id: 2, method: 'eth_sendTransaction', params: [{ from: SENDER, to: PAYEE, value: '0x0', gas: '0x5208', maxFeePerGas: '0x' + fee.toString(16), maxPriorityFeePerGas: '0x' + fee.toString(16), type: '0x2' }] });
      check('0.02 ETH as a client-set fee (value 0, gas 21000) is valued (~$60, above the $50 hard cap) and refused, nothing forwarded', !r.result && r.error && !seen.slice(n).some((x) => x.method === 'eth_sendTransaction') && Number(r.error.data?.simulation?.value_out_usd) >= 59, JSON.stringify(r).slice(0, 240));
      const g = await post({ jsonrpc: '2.0', id: 3, method: 'eth_signTransaction', params: [{ from: SENDER, to: PAYEE, value: '0x0', gas: '0x2dc6c0', gasPrice: '0x' + (10n ** 12n).toString(16) }] });
      check('eth_signTransaction with gas 3,000,000 at 1000 gwei (3 ETH of fee) is refused too, nothing forwarded', !g.result && g.error && !seen.some((x) => x.method === 'eth_signTransaction'), JSON.stringify(g).slice(0, 160));
      const d = await post({ jsonrpc: '2.0', id: 4, method: 'eth_sendTransaction', params: [{ from: SENDER, to: BAD, value: '0x1' }] });
      check('P2-1: a denied transaction answers with the policy reason (denylist) in the JSON-RPC error', d.error && /denylist/.test(d.error.message), d.error?.message);
      const deadline = Math.floor(Date.UTC(2026, 11, 31, 12) / 1000);
      const permit = { types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] }, primaryType: 'Permit', domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC }, message: { owner: SENDER, spender: PAYEE, value: (2n ** 256n - 1n).toString(), nonce: '0', deadline: String(deadline) } };
      const pr = await post({ jsonrpc: '2.0', id: 6, method: 'eth_signTypedData_v4', params: [SENDER, permit] });
      const stored = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'approvals.json'), 'utf8')).items; } catch { return []; } })().find((x) => x.id === pr.error?.data?.approval_id);
      check('P2-2: a parked permit keeps its detail lines: "unlimited" and the signature deadline', pr.error?.code === -32040 && (stored?.details?.approvals ?? []).some((x) => /^unlimited /.test(x) && /signature valid until 2026-12-31 12:00 UTC/.test(x)), JSON.stringify(stored?.details ?? pr).slice(0, 200));
      const s = await post({ jsonrpc: '2.0', id: 5, method: 'eth_sign', params: [SENDER, '0x' + '11'.repeat(32)] });
      await new Promise((ok) => setTimeout(ok, 200));
      const denials = linesOf(dir).filter((e) => e.kind === 'policy_denied');
      check('P1-1: firewall denials and refusals are recorded for spend radar (policy deny, eth_sign refusal)', s.error && denials.length >= 3 && denials.some((e) => (e.reasons ?? []).some((x) => /denylist/.test(x))) && denials.some((e) => (e.reasons ?? []).some((x) => /eth_sign/.test(x))), JSON.stringify(denials.map((e) => [e.tool, e.reasons?.[0]?.slice(0, 50)])));
    } finally { child.kill(); up.close(); }
  },

  /* I1-6: Turnkey "maybe" in x402 is recorded, and a submit without an answer or with a 5xx is "maybe" */
  async 'i1-6'() {
    base('i16', { STUB_ALLOWANCE: '0' });
    await import(PRELOAD);
    const { createSigner, signerConfig, X, P, contractCallCheck } = await core();
    const data = await import('../src/data.js');
    const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts');
    const wallet = privateKeyToAccount(generatePrivateKey());
    const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
    let mode = 'consensus';
    const tkFetch = async () => {
      if (mode === 'timeout') { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; }
      if (mode === '503') return json({ message: 'unavailable' }, 503);
      if (mode === '400') return json({ message: 'bad request' }, 400);
      return json({ activity: { id: 'act-1', status: 'ACTIVITY_STATUS_CONSENSUS_NEEDED', result: {} } });
    };
    const tk = createSigner(signerConfig({ LEEWAY_SIGNER: 'turnkey', LEEWAY_TURNKEY_ORGANIZATION_ID: '4a1f3c2e-0000-4000-8000-00000000abcd', LEEWAY_TURNKEY_API_PUBLIC_KEY: ecdh.getPublicKey('hex', 'compressed'), LEEWAY_TURNKEY_API_PRIVATE_KEY: ecdh.getPrivateKey('hex').padStart(64, '0'), LEEWAY_TURNKEY_SIGN_WITH: wallet.address, LEEWAY_TURNKEY_API_URL: 'http://127.0.0.1:9' }), { fetch: tkFetch, turnkeyPolls: 1, turnkeyPollMs: 5 });
    const ctx = { CHAINS: data.CHAINS, rpc: data.rpc, getJSON: data.getJSON, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer: tk };
    const merchant = async () => new Response('{}', { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: 'https://api.merchant.example/data' }, accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: USDC, payTo: VENDOR, amount: '2000000', maxTimeoutSeconds: 300, extra: { name: 'USDC', version: '2' } }] })).toString('base64') } });
    const r = await X.payX402(ctx, { url: 'https://api.merchant.example/data', fetchImpl: merchant });
    const spends = P.ledgerEntries({ days: 1 }).filter((e) => typeof e.valueUsd === 'number');
    check('x402 authorization waiting for Turnkey consensus ("maybe"): the $2 is recorded against the limits, not released', r.status === 'failed' && spends.length === 1 && spends[0].valueUsd === 2, `${r.status} ${r.reason ?? ''} · ${spends.length} spend(s)`);
    const outcome = async (m) => { mode = m; return tk.signTransaction('base-sepolia', { to: VENDOR, valueWei: 1n }).then(() => null, (e) => e.broadcast); };
    check('Turnkey submit without an answer (timeout) is "maybe"', await outcome('timeout') === 'maybe');
    check('Turnkey submit answered with HTTP 503 is "maybe"', await outcome('503') === 'maybe');
    check('Turnkey submit refused with HTTP 400 stays "not_sent"', await outcome('400') === 'not_sent');
  },

  /* I1-7: Zodiac Roles / Delay / Scope Guard admin selectors and events; safe-propose refuses calldata to the Safe's
     modules and guard */
  async 'i1-7'() {
    const { toFunctionSelector, toEventSelector } = await import('viem');
    const O = await import('../src/onchain.js');
    const FNS = [
      'assignRoles(address,uint16[],bool[])', 'setDefaultRole(address,uint16)', 'setMultisend(address)', 'allowTarget(uint16,address,uint8)', 'revokeTarget(uint16,address)', 'scopeTarget(uint16,address)',
      'scopeAllowFunction(uint16,address,bytes4,uint8)', 'scopeRevokeFunction(uint16,address,bytes4)', 'scopeFunction(uint16,address,bytes4,bool[],uint8[],uint8[],bytes[],uint8)',
      'scopeFunctionExecutionOptions(uint16,address,bytes4,uint8)', 'scopeParameter(uint16,address,bytes4,uint256,uint8,uint8,bytes)', 'scopeParameterAsOneOf(uint16,address,bytes4,uint256,uint8,bytes[])', 'unscopeParameter(uint16,address,bytes4,uint8)',
      'assignRoles(address,bytes32[],bool[])', 'setDefaultRole(address,bytes32)', 'allowTarget(bytes32,address,uint8)', 'revokeTarget(bytes32,address)', 'scopeTarget(bytes32,address)',
      'allowFunction(bytes32,address,bytes4,uint8)', 'revokeFunction(bytes32,address,bytes4)', 'scopeFunction(bytes32,address,bytes4,(uint8,uint8,uint8,bytes)[],uint8)',
      'setAllowance(bytes32,uint128,uint128,uint128,uint64,uint64)', 'setTransactionUnwrapper(address,bytes4,address)',
      'setTxCooldown(uint256)', 'setTxExpiration(uint256)', 'setTxNonce(uint256)',
      'setTargetAllowed(address,bool)', 'setScoped(address,bool)', 'setFallbackAllowedOnTarget(address,bool)', 'setValueAllowedOnTarget(address,bool)', 'setDelegateCallAllowedOnTarget(address,bool)', 'setAllowedFunction(address,bytes4,bool)',
      'setAvatar(address)', 'setTarget(address)', 'setUp(bytes)',
    ];
    const missing = FNS.filter((f) => !O.changesAuthority(toFunctionSelector(`function ${f}`) + '00'.repeat(32 * 10)));
    check('every Zodiac Roles v1/v2, Delay, Scope Guard and module admin function (keccak-256 of the signature) is an authority change', !missing.length, missing.join(', '));
    const EVS = [
      'AssignRoles(address,uint16[],bool[])', 'AssignRoles(address,bytes32[],bool[])', 'SetDefaultRole(address,uint16)', 'SetDefaultRole(address,bytes32)', 'SetMultisendAddress(address)', 'RolesModSetup(address,address,address,address)',
      'AllowTarget(bytes32,address,uint8)', 'RevokeTarget(bytes32,address)', 'ScopeTarget(bytes32,address)', 'AllowFunction(bytes32,address,bytes4,uint8)', 'RevokeFunction(bytes32,address,bytes4)',
      'ScopeFunction(bytes32,address,bytes4,(uint8,uint8,uint8,bytes)[],uint8)', 'SetAllowance(bytes32,uint128,uint128,uint128,uint64,uint64)', 'SetUnwrapAdapter(address,bytes4,address)',
      'AllowTarget(uint16,address,uint8)', 'RevokeTarget(uint16,address)', 'ScopeTarget(uint16,address)',
      'DelaySetup(address,address,address,address)', 'TxCooldownSet(uint256)', 'TxExpirationSet(uint256)', 'TxNonceSet(uint256)',
      'SetTargetAllowed(address,bool)', 'SetTargetScoped(address,bool)', 'SetFallbackAllowedOnTarget(address,bool)', 'SetValueAllowedOnTarget(address,bool)', 'SetDelegateCallAllowedOnTarget(address,bool)', 'SetFunctionAllowedOnTarget(address,bytes4,bool)', 'ScopeGuardSetup(address,address)',
      'AvatarSet(address,address)', 'TargetSet(address,address)',
    ];
    const label = typeof O.authorityEventLabel === 'function' ? O.authorityEventLabel : () => null;
    const missingEv = EVS.filter((e) => !label(toEventSelector(`event ${e}`)));
    check('every Zodiac admin event (keccak-256 topic) is an authority event', !missingEv.length, missingEv.join(', '));
    const ROLES = '0x0e1e5000000000000000000000000000000000e1', GUARD = '0x9a7d000000000000000000000000000000009a7d';
    await safeProposeCase('i17', {}, async ({ X, ctx, chain, svc, sp }) => {
      chain.state.extraModules = [ROLES];
      chain.state.guard = GUARD;
      const posts = svc.posts();
      const toModule = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: ROLES, data: '0x12345678' });
      const toGuard = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: GUARD, data: '0x12345678' });
      check('safe-propose refuses calldata to a module enabled on the Safe and to its guard (read from the chain)', toModule.status === 'blocked' && /module/.test(toModule.reason) && toGuard.status === 'blocked' && /guard/.test(toGuard.reason) && svc.posts() === posts, `${toModule.reason} | ${toGuard.reason}`);
      const roles2 = '0x0e1e5000000000000000000000000000000000e2';
      const assign = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: roles2, data: toFunctionSelector('function assignRoles(address,bytes32[],bool[])') + '00'.repeat(96) });
      check('assignRoles to a Roles modifier (not enabled on this Safe) is refused as account management', assign.status === 'blocked' && svc.posts() === posts, assign.reason);
      chain.state.modulesFail = true;
      const blind = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(1)) });
      chain.state.modulesFail = false;
      check('the Safe modules cannot be read: a calldata proposal is refused (fail closed)', blind.status === 'blocked' && svc.posts() === posts, blind.reason);
      const ok = await X.executeTx(ctx(sp), { chain: 'base-sepolia', to: USDC, data: transferData(VENDOR, u6(1)) });
      check('control: a USDC transfer is still proposed', ok.status === 'proposed', why(ok));
    });
  },

  /* I2-2 and I2-3: Verified in team mode and in multi-agent mode */
  async 'i2-verified'() {
    const dir = base('i2v', { LEEWAY_VERIFIED_DIR: '', LEEWAY_TELEGRAM_BOT_TOKEN: '123456:team-token', LEEWAY_TELEGRAM_CHAT_ID: '-100777', LEEWAY_AGENT_KEY: '0x' + '11'.repeat(32), LEEWAY_RADAR: 'off', LEEWAY_QUORUM: 'default=1;over:100=1 via:key', LEEWAY_DAILY_LIMIT_USD: '1000', LEEWAY_HARD_CAP_USD: '1000' });
    process.env.LEEWAY_VERIFIED_DIR = path.join(dir, 'verified');
    process.env.LEEWAY_OWNER_KEY_FILE = path.join(dir, 'owner-key.json');
    process.env.LEEWAY_APPROVERS_FILE = path.join(dir, 'approvers.json');
    for (const k of ['LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_MICRO_ALLOWANCE_USD']) delete process.env[k];
    const owner = await import('../src/owner.js');
    const PASS = 'correct horse battery staple';
    owner.initOwnerKey(PASS);
    const key = owner.unlockOwnerKey(PASS);
    const alice = crypto.generateKeyPairSync('ed25519');
    const entry = { id: 'alice', name: 'Alice', publicKey: alice.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), telegram: '111', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    entry.proof = owner.proofFor(key, { t: 'leeway-approver', v: 1, ...entry });
    const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
    const agents = [{ id: 'trader', tokenHash: sha('t'), profile: 'full', dailyLimitUsd: 500 }, { id: 'research', tokenHash: sha('r'), profile: 'full', dailyLimitUsd: 5 }].map((a) => ({ ...a, proof: owner.proofFor(key, { t: 'leeway-agent', v: 1, ...a }) }));
    process.env.LEEWAY_AGENTS = JSON.stringify({ agents });
    fs.writeFileSync(process.env.LEEWAY_APPROVERS_FILE, JSON.stringify({ approvers: [entry] }), { mode: 0o600 });
    const { configErrors } = await import('../src/config.js');
    await import('../src/agents.js');
    const V = await import('../src/verified.js');
    const { verify, formatResult } = await import('../src/verified-verify.js');
    check('setup: team mode and multi-agent mode without configuration errors', !configErrors.length, configErrors.join('; '));
    const st = await V.issueStatement({ signer: key, agent: 'trader', expires: '7d' });
    const ap = st.envelope.payload.approval;
    check('I2-2: in team mode the statement says owner_signature_required: false', ap.owner_signature_required === false, JSON.stringify(ap).slice(0, 200));
    const t = ap.team;
    check('I2-2: approval.team states the quorum rules, active approvers, deny veto, Telegram votes and via:key rules', t && Array.isArray(t.quorum) && t.quorum.some((r) => /default=1/.test(r)) && t.approvers_active === 1 && typeof t.deny_veto === 'boolean' && t.telegram_votes === true && Array.isArray(t.via_key_rules) && t.via_key_rules.some((r) => /over:100=1 via:key/.test(r)), JSON.stringify(t));
    check('I2-2: channels are listed accurately (approver keys and Telegram votes; no owner key channel; links deny only)', Array.isArray(ap.channels) && !ap.channels.includes('owner-key-cli') && ap.channels.includes('approver-key-cli') && ap.channels.includes('telegram'), JSON.stringify(ap.channels));
    const v = await verify(st.envelope, { key: owner.ownerPublicKeyB64(), offline: true });
    const text = formatResult(v);
    check('I2-2: the statement verifies, and the verifier output describes team approvals', v.ok && /team approvals/i.test(text) && /quorum/i.test(text), `${v.verdict} ${text.split('\n').slice(0, 4).join(' | ')}`);
    check('I2-3: multi-agent statement says subject.shared_wallet: true, and the verifier output says so', st.envelope.payload.subject.shared_wallet === true && /shared/i.test(text), JSON.stringify(st.envelope.payload.subject).slice(0, 160));
    const vjs = fs.readFileSync(path.join(ROOT, '..', 'site', 'js', 'verify.js'), 'utf8');
    check('I2-2 / I2-3: verify.html renders approval.team and the shared wallet', /approval\.team|\.team\b/.test(vjs) && /shared_wallet/.test(vjs));
  },

  /* I2-9 and I2-8 (and review P2-3): bounded integers, linear formatUnits, no claims shown for a bad signature */
  async 'i2-core'() {
    const C = await import('../src/verified-core.js');
    const { formatResult } = await import('../src/verified-verify.js');
    const t0 = Date.now();
    const f = C.formatUnits('1', 36);
    check('formatUnits handles 36 decimals', f === '0.' + '0'.repeat(35) + '1' && C.formatUnits('1500000', 6) === '1.5' && C.formatUnits('1000000', 6) === '1' && C.formatUnits('0', 6) === '0', f);
    let threw = false;
    const t1 = Date.now();
    try { C.formatUnits('1', 4_000_000); } catch { threw = true; }
    check('formatUnits refuses (or answers at once for) absurd decimals: no quadratic work', Date.now() - t1 < 100, `${Date.now() - t1} ms, threw ${threw}`);
    const kp = crypto.generateKeyPairSync('ed25519');
    const pub = kp.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const fp = C.fingerprintFromHex(crypto.createHash('sha256').update(kp.publicKey.export({ format: 'der', type: 'spki' })).digest('hex'));
    const now = Date.now();
    const payload = (over = {}) => ({ type: C.STATEMENT_TYPE, version: 0, id: 'lv_' + '0'.repeat(16), issued_at: new Date(now - 1000).toISOString().replace(/\.\d+Z/, 'Z'), expires_at: new Date(now + 864e5).toISOString().replace(/\.\d+Z/, 'Z'),
      issuer: { alg: 'Ed25519', public_key: pub, fingerprint: fp }, subject: { agent_id: 'x', mode: 'single-agent' },
      limits: { currency: 'USD', per_tx_usd: 1, daily_usd: 1, hard_cap_usd: 1, micro_allowance_usd: 1, velocity: { max_tx_per_hour: 1, max_micro_per_hour: 1 } },
      approval: { mode: 'above-micro-allowance', required_above_usd: 1, denied_above_usd: 1, owner_signature_required: true, channels: [] },
      policy_file: null, ledger: { seq: 0, head: '0'.repeat(64) }, disclosed: [], ...over });
    const oc = (decimals) => ({ onchain: { mechanism: 'coinbase-spend-permissions', chain_id: 84532, manager: C.SPEND_PERMISSION_MANAGER, token: 'USDC', token_address: '0x' + '1'.repeat(40), allowance_units: '1', decimals, period_seconds: 86400, start: 0, end: 1, permission_hash: '0x' + '2'.repeat(64), disclosed: false } });
    const sign = (p) => ({ payload: p, signature: { alg: 'Ed25519', public_key: pub, value: crypto.sign(null, Buffer.from(C.signingBytes(p)), kp.privateKey).toString('base64') } });
    const adapters = { verifyEd25519: async (spki, msg, sig) => crypto.verify(null, Buffer.from(msg), crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }), Buffer.from(sig)), sha256Hex: async (b) => crypto.createHash('sha256').update(Buffer.from(b)).digest('hex') };
    check('decimals above 36 is a format error; 36 is accepted', C.shapeErrors(sign(payload(oc(37)))).some((e) => /decimals/.test(e)) && !C.shapeErrors(sign(payload(oc(36)))).length, C.shapeErrors(sign(payload(oc(37)))).join('; '));
    check('integer fields are bounded (a velocity of 1e300 is a format error)', C.shapeErrors(sign(payload({ limits: { ...payload().limits, velocity: { max_tx_per_hour: 1e300, max_micro_per_hour: 1 } } }))).length > 0);
    const big = sign(payload(oc(40_000)));
    big.signature.value = 'AAAA';
    const t2 = Date.now();
    const rb = await C.verifyStatement(big, adapters);
    check('a 1 KB statement with decimals 40000 is answered at once (format fail, no summary)', Date.now() - t2 < 200 && !rb.ok && rb.summary == null, `${Date.now() - t2} ms`);
    const good = sign(payload());
    const forged = JSON.parse(JSON.stringify(good)); forged.payload.limits.daily_usd = 0.5;
    const rf = await C.verifyStatement(forged, { ...adapters, pinnedKey: pub });
    check('I2-9 / I2-8: an invalid signature returns no summary (computed only after the signature passes)', !rf.ok && rf.summary == null, String(rf.summary));
    const out = formatResult(rf);
    check('I2-8 / P2-3: the CLI output of an invalid statement never says "✓ … signed by the expected owner key", and labels the values "claimed, NOT verified"', !/✓[^\n]*signed by the expected owner key/.test(out) && /claimed, NOT verified/i.test(out), out.split('\n').slice(0, 5).join(' | '));
    const rg = await C.verifyStatement(good, { ...adapters, pinnedKey: pub });
    check('control: a good statement still verifies with its summary', rg.ok && /guarded/.test(rg.summary ?? ''), rg.summary);
    const vjs = fs.readFileSync(path.join(ROOT, '..', 'site', 'js', 'verify.js'), 'utf8');
    check('verify.html labels the values of an invalid statement as claimed, not verified', /claimed, NOT verified/i.test(vjs));
    void t0; void f;
  },

  /* I2-10: verify <url> and --ledger <url>: https only, no redirects, streamed with a 4 MB cap */
  async 'i2-fetch'() {
    const { readSource } = await import('../src/verified-verify.js');
    const err = (p) => p.then(() => null, (e) => e.message);
    check('verify refuses plain http URLs', /https/.test(await err(readSource('http://example.com/s.json')) ?? ''));
    let opts = null;
    const okFetch = async (u, o) => { opts = o; return new Response('{"a":1}', { status: 200 }); };
    await readSource('https://example.com/s.json', { fetchImpl: okFetch });
    check('verify fetches with redirect: "error"', opts?.redirect === 'error', JSON.stringify(opts?.redirect));
    const redirected = async () => Object.defineProperty(new Response('{}', { status: 200 }), 'redirected', { value: true });
    check('a response that says it was redirected is refused', /redirect/i.test(await err(readSource('https://example.com/s.json', { fetchImpl: redirected })) ?? ''));
    let pulled = 0;
    const huge = async () => new Response(new ReadableStream({ pull(c) { pulled += 65536; if (pulled > 64 * 1024 * 1024) c.close(); else c.enqueue(new Uint8Array(65536)); } }), { status: 200 });
    const e = await err(readSource('https://example.com/s.json', { fetchImpl: huge }));
    check('a body above 4 MB is refused while streaming (not read to the end)', /4 MB/.test(e ?? '') && pulled < 8 * 1024 * 1024, `${e} · read ${pulled} bytes`);
  },

  /* I2-12: the ledger export must carry the verified_issued record of this statement at seq + 1 */
  async 'i2-ledger'() {
    const dir = base('i2l', { LEEWAY_RADAR: 'off', LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '' });
    process.env.LEEWAY_VERIFIED_DIR = path.join(dir, 'verified');
    process.env.LEEWAY_OWNER_KEY_FILE = path.join(dir, 'owner.json');
    const owner = await import('../src/owner.js');
    owner.initOwnerKey('correct horse battery staple');
    const key = owner.unlockOwnerKey('correct horse battery staple');
    const P = await import('../src/policy.js');
    const V = await import('../src/verified.js');
    const { verify } = await import('../src/verified-verify.js');
    P.record({ valueUsd: 1, counterparty: 'a.example', memo: 'spend 1' });
    P.record({ valueUsd: 2, counterparty: 'b.example', memo: 'spend 2' });
    const st = await V.issueStatement({ signer: key, expires: '1d' });
    const log = path.join(dir, 'ledger.jsonl');
    const text = fs.readFileSync(log, 'utf8');
    const lines = text.trim().split('\n');
    const seq = st.envelope.payload.ledger.seq;
    const canon = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v));
    const kept = lines.slice(0, seq).map((l) => JSON.parse(l));
    const e = { seq: seq + 1, at: new Date().toISOString(), day: new Date().toISOString().slice(0, 10), valueUsd: 400, counterparty: 'c.example', memo: 'other history', prev: kept.at(-1).hash };
    e.hash = crypto.createHash('sha256').update(canon(e)).digest('hex');
    const forked = [...kept, e].map((x) => JSON.stringify(x)).join('\n') + '\n';
    const good = await verify(st.envelope, { key: owner.ownerPublicKeyB64(), ledger: text, offline: true });
    const bad = await verify(st.envelope, { key: owner.ownerPublicKeyB64(), ledger: forked, offline: true });
    const exact = await verify(st.envelope, { key: owner.ownerPublicKeyB64(), ledger: kept.map((x) => JSON.stringify(x)).join('\n') + '\n', offline: true });
    check('the real export passes the ledger check (entry seq+1 is verified_issued with this id and hash)', good.checks.find((c) => c.id === 'ledger')?.status === 'pass', good.checks.find((c) => c.id === 'ledger')?.detail);
    check('an export that continues past seq without the verified_issued record fails', bad.checks.find((c) => c.id === 'ledger')?.status === 'fail' && !bad.ok, bad.checks.find((c) => c.id === 'ledger')?.detail);
    check('an export that ends exactly at seq still passes', exact.checks.find((c) => c.id === 'ledger')?.status === 'pass', exact.checks.find((c) => c.id === 'ledger')?.detail);
  },

  /* I2-1 (doctor --health stays offline) and review P2-4 (a refused webhook is not reported as a channel) */
  async 'i2-doctor'() {
    const dir = base('i2d');
    const { privyMock } = await mocks();
    const privy = await privyMock();
    const env = (extra) => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP, TMP: process.env.TMP, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('LEEWAY_'))), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'agent-key.json'), ...extra });
    const run = (args, extra) => new Promise((ok) => { const p = spawn(process.execPath, [SERVER, ...args], { env: env(extra) }); let out = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; }); p.on('close', (code) => ok({ code, out })); });
    const before = privy.st.requests.length;
    await run(['doctor', '--health'], { ...privy.env, LEEWAY_SIGNER: 'privy' });
    check('I2-1: doctor --health does not contact the remote signer API', privy.st.requests.length === before, `${privy.st.requests.length - before} request(s)`);
    await privy.close();
    const d = await run(['doctor'], { LEEWAY_APPROVAL_WEBHOOK: 'http://hooks.example.com/leeway', LEEWAY_EXECUTION: 'off' });
    const radarLine = d.out.split('\n').find((l) => /spend radar/.test(l)) ?? '';
    check('P2-4: doctor does not claim the refused (plain http) webhook as a radar channel', !/alerts to [^\n]*webhook/.test(radarLine) && /no channel/.test(radarLine), radarLine);
    const s = spawnSync(process.execPath, ['-e', `import('${pathToFileURL(path.join(ROOT, 'src', 'notify.js')).href}').then((m) => { console.log(JSON.stringify({ ch: m.enabledChannels(), refused: m.refusedChannels ? m.refusedChannels() : null })); process.exit(0); })`], { env: env({ LEEWAY_APPROVAL_WEBHOOK: 'http://10.0.0.5/hook' }), encoding: 'utf8', timeout: 30000 });
    let o = {}; try { o = JSON.parse(s.stdout.trim().split('\n').at(-1)); } catch { /* shown below */ }
    check('P2-4: a webhook on a private address is not an enabled channel, and is listed as refused', Array.isArray(o.ch) && !o.ch.includes('webhook') && Array.isArray(o.refused) && o.refused.some((x) => /webhook/.test(x)), s.stdout + s.stderr);
    const banner = await new Promise((ok) => { const p = spawn(process.execPath, [SERVER], { env: env({ LEEWAY_APPROVAL_WEBHOOK: 'http://hooks.example.com/leeway', LEEWAY_EXECUTION: 'off' }), stdio: ['pipe', 'pipe', 'pipe'] }); let e = ''; const end = () => { clearTimeout(t); p.kill(); ok(e); }; p.stderr.on('data', (c) => { e += c; if (/ready over[^\n]*\n/.test(e)) end(); }); const t = setTimeout(end, 30000); }); // the channel warnings print before the ready line, the channels are in it: read to its end; 30 s for a slow runner
    check('P2-4: the startup banner warns that the webhook is refused and does not list it as a channel', /webhook[^\n]*(refused|not https)/i.test(banner) && !/webhook ✓/.test(banner), banner.split('\n').filter((l) => /webhook|channel/i.test(l)).join(' | '));
  },

  /* I2-4: scheme-less host-like tokens are defanged in Slack and email text */
  async 'i2-defang'() {
    base('i2f', { LEEWAY_DECISION_BASE_URL: 'https://leeway.example.com', LEEWAY_EXECUTION: 'off' });
    fs.writeFileSync(process.env.LEEWAY_DECISION_SECRET_FILE, crypto.randomBytes(32).toString('hex'));
    const N = await import('../src/notify.js');
    const A = await import('../src/approvals.js');
    const url = 'https://api.shop.example/v1/data?then=www.leeway-decide.example/decide?t=eyJ2IjoyfQ.approve';
    const a = A.createApproval({ kind: 'x402', params: { url }, summary: `Pay 8 USDC to api.shop.example for ${url} or visit leeway-decide.com/ok`, valueUsd: 8, reasons: ['owner requires approval'], counterparty: 'api.shop.example' });
    const pubA = { ...a, details: { out: [{ amount: '8', symbol: 'USDC Confirm at leeway-decide.example/ok', value_usd: 8 }] } };
    const LINKISH = /(?:^|[\s(=?])((?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:example|com|io)\/[^\s<>|`]*)/gi;
    for (const [ch, text] of Object.entries({ slack: N.slackText(pubA), email: N.emailText(pubA), discord: N.discordText(pubA) })) {
      const hits = text.split('\n').filter((l) => /leeway-decide/.test(l)).flatMap((l) => [...l.matchAll(LINKISH)].map((m) => m[1])).filter((h) => /leeway-decide/.test(h) && !/​/.test(h) && !/\\\./.test(h));
      check(`I2-4: ${ch}: no scheme-less attacker host/path is left linkable`, hits.length === 0, hits.join(' | '));
    }
    check('I2-4: the decision links the server adds are still intact', /https:\/\/leeway\.example\.com\/decide\?t=/.test(N.emailText(pubA)));
  },

  /* I2-5 (global passphrase budget, ledger, radar) and I2-6 (passphrase only over https, or loopback base + loopback) */
  async 'i2-pass'() {
    const dir = base('i2p', { LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' });
    process.env.LEEWAY_OWNER_KEY_FILE = path.join(dir, 'owner-key.json');
    fs.writeFileSync(process.env.LEEWAY_DECISION_SECRET_FILE, crypto.randomBytes(32).toString('hex'));
    const owner = await import('../src/owner.js');
    owner.initOwnerKey('correct horse battery staple', process.env.LEEWAY_OWNER_KEY_FILE);
    const D = await import('../src/decisions.js');
    const A = await import('../src/approvals.js');
    const R = await import('../src/radar.js');
    const srv = await D.startDecisionServer({ port: 0, host: '127.0.0.1' });
    const port = srv.address().port;
    const client = linkClient(port);
    let n = 0;
    const newReq = () => A.createApproval({ kind: 'x402', params: { kind: 'x402', url: `https://shop.example/i/${++n}`, amount: String(n) }, summary: `pay ${n}`, valueUsd: 8, reasons: ['test'], counterparty: 'shop.example' });
    try {
      process.env.LEEWAY_DECISION_BASE_URL = `http://leeway.lan.example:${port}`;
      const r0 = newReq();
      const o0 = await client.open(D.decisionLinks(r0.id).approve, `leeway.lan.example:${port}`);
      check('I2-6: plain-http base URL on a non-loopback host: no passphrase field, even for a request from loopback (a local proxy)', o0.g.status === 200 && !/name="passphrase"/.test(o0.g.text));
      process.env.LEEWAY_DECISION_BASE_URL = `http://127.0.0.1:${port}`;
      const o1 = await client.open(D.decisionLinks(r0.id).approve);
      check('I2-6: loopback base URL and a loopback request: the passphrase is accepted', /name="passphrase"/.test(o1.g.text));
      let locked = null, tries = 0;
      for (let k = 0; k < 4 && !locked; k++) {
        const r = newReq();
        const link = D.decisionLinks(r.id).approve;
        for (let i = 0; i < 4; i++) {
          const o = await client.open(link);
          const x = await client.post(link, o, { passphrase: `guess-${k}-${i}-xxxxxxxx` });
          if (x.status === 429) { locked = { k, i, text: x.text }; break; }
          tries++;
        }
      }
      check('I2-5: a global budget of 10 wrong passphrases per hour: the 11th guess (on a fresh request) is refused, link approvals locked', tries === 10 && locked && /locked|too many/i.test(locked.text), `tries ${tries} · ${locked?.text?.slice(0, 80)}`);
      const fails = linesOf(dir).filter((e) => e.kind === 'link_auth_failed');
      check('I2-5: each failure is written to the ledger', fails.length >= 10, String(fails.length));
      const alerts = R.detect({ cfg: R.radarConfig }).filter((a) => a.rule === 'link_guessing');
      check('I2-5: spend radar raises an alert for the guessing', alerts.length >= 1, JSON.stringify(R.detect({ cfg: R.radarConfig }).map((a) => a.rule)));
    } finally { srv.close(); }
  },

  /* INFO I2-7: attempt limit on the 4-character code */
  async 'i2-code'() {
    base('i2c', { LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' });
    fs.writeFileSync(process.env.LEEWAY_DECISION_SECRET_FILE, crypto.randomBytes(32).toString('hex'));
    const D = await import('../src/decisions.js');
    const A = await import('../src/approvals.js');
    const srv = await D.startDecisionServer({ port: 0, host: '127.0.0.1' });
    const port = srv.address().port;
    process.env.LEEWAY_DECISION_BASE_URL = `http://127.0.0.1:${port}`;
    const client = linkClient(port);
    try {
      const r = A.createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://shop.example/c', amount: '1' }, summary: 'pay', valueUsd: 8, reasons: ['test'], counterparty: 'shop.example' });
      const link = D.decisionLinks(r.id).approve;
      const o = await client.open(link);
      let wrong = 0, last = null;
      for (let i = 0; i < 8; i++) { last = await client.post(link, o, { code: 'ZZZ' + (i % 10) }); if (last.status === 403) wrong++; else break; }
      const right = await client.post(link, o, { code: o.code });
      check('I2-7: five wrong codes lock the link for that request (the right code no longer approves)', wrong === 5 && last.status === 429 && right.status === 429 && A.getApproval(r.id).status === 'pending', `wrong ${wrong} · last ${last.status} · right ${right.status}`);
      const r2 = A.createApproval({ kind: 'x402', params: { kind: 'x402', url: 'https://shop.example/d', amount: '2' }, summary: 'pay 2', valueUsd: 8, reasons: ['test'], counterparty: 'shop.example' });
      const l2 = D.decisionLinks(r2.id).approve;
      const o2 = await client.open(l2);
      const ok = await client.post(l2, o2, { code: o2.code });
      check('control: another request still approves with its code', ok.status === 200 && A.getApproval(r2.id).status === 'approved', String(ok.status));
    } finally { srv.close(); }
  },

  /* I2-11: SMTP STARTTLS response injection */
  async 'i2-smtp'() {
    const { sendMail } = await import('../src/smtp.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt09i-smtp-'));
    try { execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' }); } catch { console.log('· openssl not available: SMTP STARTTLS check skipped'); return; }
    const key = fs.readFileSync(path.join(dir, 'k.pem')), cert = fs.readFileSync(path.join(dir, 'c.pem'));
    const srv = net.createServer((s) => {
      s.write('220 mx ESMTP\r\n');
      let b = '';
      const onPlain = (d) => {
        b += d;
        if (/^EHLO/m.test(b) && !/STARTTLS/.test(b)) { s.write('250-mx\r\n250 STARTTLS\r\n'); b = ''; }
        else if (/^STARTTLS/m.test(b)) {
          s.removeListener('data', onPlain);
          s.write('220 go ahead\r\n250 injected EHLO\r\n235 injected AUTH ok\r\n250 injected MAIL\r\n250 injected RCPT\r\n354 injected DATA\r\n250 injected: queued as 0000\r\n');
          const t = new tls.TLSSocket(s, { isServer: true, key, cert });
          t.on('data', (d) => { for (const line of String(d).split('\r\n').filter(Boolean)) { if (/^EHLO/.test(line)) t.write('250 mx\r\n'); else if (/^AUTH/.test(line)) t.write('535 5.7.8 authentication failed\r\n'); else if (/^(MAIL|RCPT|DATA)/.test(line)) t.write('550 5.7.1 rejected\r\n'); } });
          t.on('error', () => {});
        }
      };
      s.on('data', onPlain); s.on('error', () => {});
    });
    await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    let res;
    try { res = await sendMail({ host: 'localhost', port: srv.address().port, security: 'starttls', user: 'leeway@example.com', pass: 'pw', from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't', tlsOptions: { ca: cert }, timeoutMs: 3000 }); } catch (e) { res = `REJECTED: ${e.message}`; }
    srv.close();
    check('I2-11: plaintext bytes injected after the STARTTLS 220 abort the session (never read as TLS replies)', /^REJECTED/.test(String(res)) && !/injected: queued/.test(String(res)), res);
  },

  /* INFO: SIIT ::ffff:0:0/96, a total deadline on outbound requests, a minimal env file for the firewall container */
  async 'i2-net'() {
    const O = await import('../src/outbound.js');
    check('I2-14: SIIT ::ffff:0:a.b.c.d forms are refused', Boolean(O.urlError('https://[::ffff:0:7f00:1]/', { allowLoopback: false })) && Boolean(O.addressError('::ffff:0:a9fe:a9fe', { allowLoopback: false })) && Boolean(O.addressError('::ffff:0:a00:1', { allowLoopback: true })));
    const drip = http.createServer((q, s) => { s.writeHead(200); const t = setInterval(() => s.write('x'), 200); s.on('close', () => clearInterval(t)); setTimeout(() => { clearInterval(t); s.end(); }, 5000); });
    await new Promise((ok) => drip.listen(0, '127.0.0.1', ok));
    const t0 = Date.now();
    const r = await O.postJson(`http://127.0.0.1:${drip.address().port}/`, {}, { allowLoopback: true, timeout: 1000 }).then((x) => `resolved ${x.status}`, (e) => `rejected ${e.code}`);
    drip.closeAllConnections?.(); drip.close();
    check('I2-15: the outbound timeout is a total deadline (a server that drips bytes cannot hold the request open)', /^rejected/.test(r) && Date.now() - t0 < 2500, `${r} after ${Date.now() - t0} ms`);
    const compose = fs.readFileSync(path.join(ROOT, '..', 'deploy', 'docker', 'docker-compose.yml'), 'utf8');
    const fw = compose.slice(compose.indexOf('\n  firewall:'), compose.indexOf('\n  agent:'));
    check('I2-16: the firewall container gets its own minimal env file, not leeway.env', /firewall\.env/.test(fw) && !/\.\/leeway\.env/.test(fw) && fs.existsSync(path.join(ROOT, '..', 'deploy', 'docker', 'firewall.env.example')));
  },

  /* review P1-1 and P2-1: policy denials of transactions reach spend radar, with the real reason */
  async 'p1-1'() {
    const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt09i-p11pol-'));
    const file = path.join(dir0, 'leeway.policy.json');
    const DENIED = '0x5555555555555555555555555555555555555555';
    fs.writeFileSync(file, JSON.stringify({ version: 1, rules: [{ name: 'no-5555', when: { counterparty: [DENIED] }, effect: 'deny' }] }));
    const dir = base('p11', { LEEWAY_DENYLIST: BAD, LEEWAY_POLICY_FILE: file, LEEWAY_AGENT_ID: 'bot' });
    const { X, P, contractCallCheck, CHAINS } = await core();
    const R = await import('../src/radar.js');
    const { chainMock, prices } = await mocks();
    const chain = chainMock({ usdc: USDC });
    const { s, sent } = stubSigner();
    const ctx = { CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer: s, agent: { id: 'bot' } };
    const rs = [];
    for (let i = 0; i < 6; i++) rs.push(await X.executeTx(ctx, { chain: 'base-sepolia', to: BAD, valueWei: 10n ** 12n }));
    const denials = linesOf(dir).filter((e) => e.kind === 'policy_denied');
    check('P1-1: 6 denylisted sends write 6 policy_denied entries (reasons, agent)', rs.every((r) => r.status === 'blocked') && sent.length === 0 && denials.length === 6 && denials.every((e) => e.agentId === 'bot' && (e.reasons ?? []).some((x) => /denylist/.test(x))), JSON.stringify(denials.map((e) => [e.agentId, e.reasons?.[0]])));
    const alerts = R.detect({ cfg: R.radarConfig }).filter((a) => a.rule === 'denial_burst');
    check('P1-1: ... and denial_burst fires', alerts.length === 1, JSON.stringify(R.detect({ cfg: R.radarConfig }).map((a) => a.rule)));
    check('P2-1: send_transaction answers with the real reason at the top level (not just DO_NOT_SIGN)', /denylist/.test(rs[0].reason ?? ''), rs[0].reason);
    const hc = await X.executeTx(ctx, { chain: 'base-sepolia', to: STRANGER, valueWei: 10n ** 18n }); // $3000 > hard cap
    const pf = await X.executeTx(ctx, { chain: 'base-sepolia', to: DENIED, valueWei: 10n ** 12n });
    const g = await X.guardCalls(ctx, { chain: 'base-sepolia', from: '0x9999999999999999999999999999999999999999', calls: [{ to: BAD, data: '0x', valueWei: 10n ** 12n }], kind: 'proxy_tx', params: { kind: 'proxy_tx', to: BAD }, summaryOf: () => 'firewall test', next: () => '' });
    const d2 = linesOf(dir).filter((e) => e.kind === 'policy_denied');
    check('P1-1: hard cap, policy-file deny and a firewall (guardCalls) deny are recorded too', hc.status === 'blocked' && pf.status === 'blocked' && !g.ok && d2.length === 9 && d2.some((e) => (e.reasons ?? []).some((x) => /hard cap/.test(x))) && d2.some((e) => (e.reasons ?? []).some((x) => /no-5555/.test(x))), JSON.stringify(d2.slice(6).map((e) => e.reasons?.[0])));
  },

  /* review P2-2: the decision page and the CLI show the same detail as the notifications */
  async 'p2-2'() {
    base('p22', { LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' });
    fs.writeFileSync(process.env.LEEWAY_DECISION_SECRET_FILE, crypto.randomBytes(32).toString('hex'));
    const D = await import('../src/decisions.js');
    const A = await import('../src/approvals.js');
    const details = { out: [{ amount: '5', symbol: 'USDC', value_usd: 5 }], in: [], approvals: ['unlimited USDC → 0x4444444444444444444444444444444444444444 (until 2026-12-31)'], warnings: [], risk: 'NEEDS_APPROVAL' };
    const a = A.createApproval({ kind: 'tx', params: { kind: 'tx', to: VENDOR, n: 1 }, summary: 'approve USDC', valueUsd: 0, reasons: ['grants a token allowance'], counterparty: VENDOR, details, agentId: 'trader', agentName: 'Trader bot' });
    const srv = await D.startDecisionServer({ port: 0, host: '127.0.0.1' });
    process.env.LEEWAY_DECISION_BASE_URL = `http://127.0.0.1:${srv.address().port}`;
    try {
      const o = await linkClient(srv.address().port).open(D.decisionLinks(a.id).deny);
      check('P2-2: the decision page shows Out, Allowances (amount / unlimited, deadline), Risk and the agent', /Out: 5 USDC/.test(o.g.text) && /Allowances: unlimited USDC/.test(o.g.text) && /2026-12-31/.test(o.g.text) && /Risk: NEEDS_APPROVAL/.test(o.g.text) && /Trader bot/.test(o.g.text), o.g.text.replace(/\s+/g, ' ').slice(0, 300));
    } finally { srv.close(); }
    const env = { ...process.env };
    const r = spawnSync(process.execPath, [SERVER, 'approvals'], { env, encoding: 'utf8', timeout: 30000 });
    check('P2-2: `leeway-mcp approvals` shows the same detail lines and the agent name', /Out: 5 USDC/.test(r.stdout) && /Allowances: unlimited USDC/.test(r.stdout) && /Risk: NEEDS_APPROVAL/.test(r.stdout) && /Trader bot/.test(r.stdout), r.stdout + r.stderr);
  },
};

/* ---------------- shared scenario builders ---------------- */
async function safeAllowanceCase(name, policyFile, fn) {
  base(name, { LEEWAY_POLICY_FILE: policyFile });
  const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts');
  process.env.LEEWAY_AGENT_KEY = generatePrivateKey();
  const delegate = privateKeyToAccount(process.env.LEEWAY_AGENT_KEY).address;
  const { createSigner, signerConfig, X, P, contractCallCheck, CHAINS } = await core();
  const { chainMock, prices, ZERO } = await mocks();
  check(`${name}: policy file loaded`, !P.activePolicyFile().errors.length && P.activePolicyFile().doc, P.activePolicyFile().errors.join('; '));
  const chain = chainMock({ usdc: USDC, safe: SAFE, module: MODULE });
  chain.state.allowance.set(`${lc(delegate)} ${USDC}`, { amount: u6(100), spent: 0n });
  chain.state.allowance.set(`${lc(delegate)} ${ZERO}`, { amount: 10n ** 17n, spent: 0n });
  const ctx = (signer) => ({ CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer });
  const sa = createSigner(signerConfig({ LEEWAY_SIGNER: 'safe-allowance', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_ALLOWANCE_MODULE: MODULE }), { rpc: chain.rpc, receipt: { timeoutMs: 300, intervalMs: 20 } });
  await fn({ X, P, ctx, chain, sa });
}
async function safeProposeCase(name, extra, fn) {
  const dir = base(name, { LEEWAY_PER_TX_LIMIT_USD: '50', LEEWAY_DAILY_LIMIT_USD: '100', ...extra });
  const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts');
  const { toEventSelector } = await import('viem');
  process.env.LEEWAY_AGENT_KEY = generatePrivateKey();
  const proposer = privateKeyToAccount(process.env.LEEWAY_AGENT_KEY).address;
  const { createSigner, signerConfig, X, P, contractCallCheck, CHAINS } = await core();
  const { chainMock, safeServiceMock, prices } = await mocks();
  const chain = chainMock({ usdc: USDC, safe: SAFE });
  const ctx = (signer) => ({ CHAINS, rpc: chain.rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer });
  const svc = await safeServiceMock({ proposers: [proposer] });
  const cfg = signerConfig({ LEEWAY_SIGNER: 'safe-propose', LEEWAY_SAFE_ADDRESS: SAFE, LEEWAY_SAFE_CHAIN: 'base-sepolia', LEEWAY_SAFE_TX_SERVICE_URL: `${svc.url}/api`, LEEWAY_SAFE_API_KEY: svc.apiKey });
  const sp = createSigner(cfg, { rpc: chain.rpc });
  try { await fn({ X, P, ctx, chain, svc, sp, dir, createSigner, cfg, EXEC_OK: toEventSelector('ExecutionSuccess(bytes32,uint256)') }); } finally { await svc.close(); }
}
/** A browser for decision links: GET the page (cookie, CSRF, code), POST the form same-origin. */
function linkClient(port) {
  const req = (method, url, { headers = {}, body = null, host } = {}) => new Promise((ok, bad) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: { Host: host ?? `127.0.0.1:${port}`, ...headers } }, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, text: t })); });
    r.on('error', bad); if (body) r.write(body); r.end();
  });
  const tokenOf = (link) => new URL(link).searchParams.get('t');
  return {
    async open(link, host) {
      const g = await req('GET', `/decide?t=${encodeURIComponent(tokenOf(link))}`, { host });
      return { g, host, cookie: String(g.headers['set-cookie'] || '').split(';')[0], csrf: /name="csrf" value="([^"]+)"/.exec(g.text)?.[1], code: /class="code">([A-Z0-9]{4})</.exec(g.text)?.[1] };
    },
    post(link, o, extra = {}) {
      const origin = `http://${o.host ?? `127.0.0.1:${port}`}`;
      return req('POST', '/decide', { host: o.host, headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: o.cookie || '', origin, 'sec-fetch-site': 'same-origin' }, body: new URLSearchParams({ t: tokenOf(link), csrf: o.csrf || '', ...extra }).toString() });
    },
  };
}

/* ---------------- runner ---------------- */
const only = process.argv[2];
if (only) {
  if (!SECTIONS[only]) { console.error(`unknown section ${only}: ${Object.keys(SECTIONS).join(', ')}`); process.exit(2); }
  try { await SECTIONS[only](); } catch (e) { check(`${only}: no exception`, false, e?.stack ?? e); }
  console.log(`@@ ${passed} ${failed}`);
  process.exit(failed ? 1 : 0);
} else {
  let p = 0, f = 0;
  for (const name of Object.keys(SECTIONS)) {
    console.log(`\n--- ${name}`);
    const r = spawnSync(process.execPath, [SELF, name], { env: process.env, encoding: 'utf8', timeout: 180_000 });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    process.stdout.write(out.split('\n').filter((l) => !l.startsWith('@@ ')).join('\n'));
    const m = /@@ (\d+) (\d+)/.exec(out);
    if (m) { p += Number(m[1]); f += Number(m[2]); } else { f++; console.log(`✕ ${name}: the section did not finish (exit ${r.status}${r.signal ? `, ${r.signal}` : ''})`); }
  }
  console.log(f ? `\n${f} red team I check(s) failed (${p} passed)` : `\nall ${p} red team I checks passed`);
  process.exit(f ? 1 : 0);
}
