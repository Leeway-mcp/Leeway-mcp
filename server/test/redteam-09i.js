// Red team I (0.9 candidate): regression tests, fully offline. Each section runs in its own process (the modules read
// their environment once), with HOME / TEMP as the caller set them; nothing leaves this machine. Run:
//   node test/redteam-09i.js            every section
//   node test/redteam-09i.js <section>  one section (see SECTIONS)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const FIX = path.join(ROOT, 'test', 'fixtures');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (cond) passed++; else failed++; };
const lc = (s) => String(s ?? '').toLowerCase();
const u6 = (usd) => BigInt(Math.round(usd * 1e6));
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const transferFromData = (from, to, amount) => '0x23b872dd' + lc(from).slice(2).padStart(64, '0') + lc(to).slice(2).padStart(64, '0') + amount.toString(16).padStart(64, '0');
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const VENDOR = '0x2222222222222222222222222222222222222222';
const STRANGER = '0x3333333333333333333333333333333333333333';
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

};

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
