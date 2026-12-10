// Hands-on review of the 0.7.5 candidate: regression tests for its findings.
//  H1  upgrade from 0.7.4: unexpired 0.7.4 grants or approved 0.7.4 requests next to an empty ledger without a head
//      marker are not a rewind; the first start writes a seq-0 marker. 0.7.5 grants get 8-byte ids. Tampering after
//      0.7.5 ran is still detected, and `ledger acknowledge-rewind` (owner, terminal) accepts the ledger as it is
//  M1  an unknown LEEWAY_* key in config.env stops the server ("did you mean ...")
//  M2  LEEWAY_CONFIG naming a missing file stops the server (doctor ✗)
//  M3  a send that would fail before signing (no funds for gas) does not use the owner approval; a failure after
//      the approval was used says to request a new one
//  M4  an unfunded sender is reported as "sender has insufficient funds", not as a node without eth_simulateV1
//  M6  the wizard writes the profile and limits into the client env too
//  Low --version, unknown subcommand, approval_status isError, doctor notes LEEWAY_TOOLS over LEEWAY_PROFILE, why a
//      session or grant does not cover a payment, "N settings applied", wizard passphrase retry, ".:" punctuation
// Offline: RPC and HTTP are mocked in-process; spawned commands run with execution off or only print.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(HERE, '..', 'src', 'index.js');
const PROBE = path.join(HERE, 'fixtures', 'ledger-probe.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-review075-'));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (!cond) failed++; };

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
function home(name) {
  const h = path.join(root, name);
  fs.mkdirSync(path.join(h, '.leeway-mcp'), { recursive: true });
  // unsigned grants and acknowledgements without an owner key: since 1.3.0 that needs the opt-out
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...cleanEnv(), HOME: h, USERPROFILE: h, LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_UNKEYED_OWNER: 'agent-can-approve' } };
}
const run = (file, args, env, input = '') => spawnSync(process.execPath, [file, ...args], { env, input, encoding: 'utf8', timeout: 60000 });
const probe = (H, ...args) => {
  const r = run(PROBE, args, H.env);
  try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch { return { raw: r.stdout + r.stderr }; }
};
const iso = (ms) => new Date(Date.now() + ms).toISOString();

/* ---------------- H1: upgrade from 0.7.4 ---------------- */
{
  const H = home('up074');
  fs.writeFileSync(path.join(H.d, 'grants.json'), JSON.stringify({ grants: [
    { id: 'G38865F', counterparty: '127.0.0.1', maxUsdTotal: 5, expiresAt: iso(2 * 3600e3), createdAt: iso(0), createdVia: 'cli' },
    { id: 'GAFBF42', counterparty: '0x000000000000000000000000000000000000dead', maxUsdTotal: 5, expiresAt: iso(2 * 3600e3), createdAt: iso(0), createdVia: 'cli' },
  ] }));
  fs.writeFileSync(path.join(H.d, 'approvals.json'), JSON.stringify({ items: [
    { id: '40DFCE', kind: 'x402', summary: 'Pay $7 USDC to 127.0.0.1', valueUsd: 7, reasons: [], counterparty: '127.0.0.1', grantable: true, paramsHash: 'h40', status: 'approved', used: false, createdAt: iso(-60e3), expiresAt: iso(14 * 60e3), useBy: iso(14 * 60e3), decidedBy: 'cli', decidedAt: iso(-30e3) },
    { id: 'F7D651', kind: 'x402', summary: 'Pay $6 USDC to 127.0.0.1', valueUsd: 6, reasons: [], counterparty: '127.0.0.1', grantable: true, paramsHash: 'hf7', status: 'pending', used: false, createdAt: iso(-60e3), expiresAt: iso(14 * 60e3) },
  ] }));
  let r = probe(H, 'status');
  check('H1: 0.7.4 grants and a 0.7.4 approval next to an empty ledger without a marker are not a rewind', r.rewind?.rewound === false, JSON.stringify(r.rewind));
  check('H1: the first start writes a seq-0 marker that counts the pre-0.7.5 state', r.head?.seq === 0 && r.head.legacyGrants === 2 && r.head.legacyApprovals === 1 && /first start/.test(r.head.init), JSON.stringify(r.head));
  r = probe(H, 'use', '40DFCE', 'h40');
  check('H1: the approval 0.7.4 decided can be used after the upgrade', r.use === null && r.entries === 1 && r.rewind.rewound === false, JSON.stringify(r));
  const d = run(INDEX, ['doctor'], { ...H.env, LEEWAY_UNKEYED_OWNER: '' }); // the ledger rows; the opt-out row is owner-key.js's
  check('H1: doctor after the upgrade: no problem, no "restore from a backup"', d.status === 0 && !/✗/.test(d.stdout) && !/restore/.test(d.stdout), d.stdout.split('\n').filter((l) => /✗|ledger/.test(l)).join(' | '));
}
{
  // a grant made by 0.7.5, then the ledger is truncated, then the marker deleted too
  const H = home('tamper');
  let r = probe(H, 'grant', 'api.example.com');
  check('H1: 0.7.5 grant ids are 8 bytes (G + 16 hex), unlike 0.7.4 ones', /^G[0-9A-F]{16}$/.test(r.grant ?? ''), r.grant);
  check('H1: the grant is recorded in the ledger and the marker follows it', r.entries === 1 && r.head?.seq === 1, JSON.stringify(r.head));
  fs.rmSync(path.join(H.d, 'ledger.jsonl'));
  r = probe(H, 'status');
  check('H1: truncating the ledger after 0.7.5 ran is a rewind (marker names a lost entry)', r.rewind?.rewound && r.rewind.kind === 'shorter' && /acknowledge-rewind/.test(r.rewind.fix), JSON.stringify(r.rewind));
  fs.rmSync(path.join(H.d, 'ledger.head.json'));
  r = probe(H, 'status');
  check('H1: deleting the marker too still reads as a rewind (a 0.7.5 grant without any ledger entry), and no marker is re-created', r.rewind?.rewound && r.rewind.kind === 'emptied' && /created by 0\.7\.5/.test(r.rewind.detail) && !r.headFile, JSON.stringify(r.rewind));
  const d = run(INDEX, ['doctor'], H.env);
  check('H1: doctor names the case and both ways out', d.status === 1 && /✗ ledger head .*emptied|✗ ledger head/.test(d.stdout) && /acknowledge-rewind/.test(d.stdout) && /backup/.test(d.stdout), d.stdout.split('\n').filter((l) => /ledger head/.test(l) || /fix: the ledger was emptied/.test(l)).join(' | '));
  const cli = run(INDEX, ['ledger', 'acknowledge-rewind'], H.env, '');
  check('H1: `ledger acknowledge-rewind` refuses without a terminal', cli.status === 1 && /terminal/.test(cli.stderr), cli.stderr.trim());
  r = probe(H, 'ack');
  check('H1: acknowledging appends a rewind_acknowledged entry and resets the marker', r.ack?.seq === 1 && r.rewind.rewound === false && r.head?.acknowledged === true && r.entries === 1, JSON.stringify(r));
  const line = JSON.parse(fs.readFileSync(path.join(H.d, 'ledger.jsonl'), 'utf8').trim());
  check('H1: the entry records what was detected', line.kind === 'rewind_acknowledged' && /grants\.json/.test(line.detail) && line.by === 'test', line.detail);
  r = probe(H, 'ack');
  check('H1: acknowledging again is refused (nothing went backwards)', /has not gone backwards/.test(r.error ?? ''), r.error);
  // with an owner key the acknowledgement must be signed
  const H2 = home('tamper-owner');
  probe(H2, 'grant', 'api.example.com');
  fs.rmSync(path.join(H2.d, 'ledger.jsonl'));
  const pub = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  r = probe({ env: { ...H2.env, LEEWAY_OWNER_PUBKEY: pub } }, 'ack');
  check('H1: with an owner key an unsigned acknowledgement is refused', /owner key is configured/.test(r.error ?? '') && r.rewind.rewound, r.error);
}
{
  // a fresh install: the first start writes the seq-0 marker; emptying a ledger later is caught
  const H = home('fresh');
  let r = probe(H, 'status');
  check('H1: a fresh install gets a seq-0 marker and is not a rewind', r.head?.seq === 0 && r.rewind.rewound === false && !r.head.legacyGrants, JSON.stringify(r.head));
}
// 0.9 integration: a ledger holding only entry kinds that marker-writing versions append (agent registry, intent
// mandates, ...) whose marker was deleted gets no fresh marker: it reads as a rewind
for (const kind of ['agent', 'mandate']) {
  const H = home(`era-${kind}`);
  let r = probe(H, 'append', kind);
  check(`H1: a ${kind} entry is appended after the first-start marker`, /^(agent_added|mandate_created)$/.test(r.append ?? '') && r.entries === 1 && r.head?.seq === 1, JSON.stringify(r));
  fs.rmSync(path.join(H.d, 'ledger.head.json'));
  r = probe(H, 'status');
  check(`H1: ... with its marker deleted it is a rewind, and no marker is re-created (${kind})`, r.rewind?.rewound && r.rewind.kind === 'no-marker' && !r.headFile, JSON.stringify(r.rewind));
}

/* ---------------- M1 / M2: config file errors ---------------- */
{
  const H = home('cfg');
  const typo = path.join(H.d, 'typo.env');
  fs.writeFileSync(typo, 'LEEWAY_DAILY_LIMT_USD=10\nLEEWAY_PROFILE=readonly\n');
  let r = run(INDEX, ['grants'], { ...H.env, LEEWAY_CONFIG: typo });
  check('M1: a typo\'d key in config.env stops the CLI with a suggestion', r.status === 1 && /unknown setting LEEWAY_DAILY_LIMT_USD in the config file; did you mean LEEWAY_DAILY_LIMIT_USD\?/.test(r.stderr), r.stderr.trim());
  r = run(INDEX, [], { ...H.env, LEEWAY_CONFIG: typo });
  check('M1: ... and the server', r.status === 1 && /refusing to start/.test(r.stderr), r.stderr.trim().split('\n')[0]);
  r = run(INDEX, ['doctor'], { ...H.env, LEEWAY_CONFIG: typo });
  check('M1: doctor shows ✗ config file with the reason', r.status === 1 && /✗ config file/.test(r.stdout) && /did you mean LEEWAY_DAILY_LIMIT_USD/.test(r.stdout), r.stdout.split('\n').filter((l) => /config file/.test(l)).join(' | '));
  const missing = path.join(H.d, 'nope.env');
  r = run(INDEX, ['grants'], { ...H.env, LEEWAY_CONFIG: missing });
  check('M2: LEEWAY_CONFIG naming a missing file stops the CLI', r.status === 1 && /does not exist/.test(r.stderr), r.stderr.trim());
  r = run(INDEX, ['doctor'], { ...H.env, LEEWAY_CONFIG: missing });
  check('M2: doctor shows ✗ config file (missing)', r.status === 1 && /✗ config file .*missing/.test(r.stdout), r.stdout.split('\n').filter((l) => /config file/.test(l)).join(' | '));
  r = run(INDEX, ['grants'], { ...H.env, LEEWAY_CONFIG: 'none' });
  check('M2: LEEWAY_CONFIG=none still disables the file', r.status === 0, r.stderr.trim());
  // tighten-only wording and the TOOLS-over-PROFILE note
  r = run(INDEX, ['doctor'], { ...H.env, LEEWAY_TOOLS: 'get_price', LEEWAY_PROFILE: 'full' });
  check('Low: doctor notes that LEEWAY_TOOLS replaces LEEWAY_PROFILE', /LEEWAY_TOOLS replaces LEEWAY_PROFILE=full/.test(r.stdout), r.stdout.split('\n').filter((l) => /tool profile/.test(l)).join(' | '));
}
{
  const C = await import('../src/configfile.js');
  const env = {};
  const st = C.mergeConfig(env, C.parseConfig('LEEWAY_DAILY_LIMIT_USD=500\nLEEWAY_PER_TX_LIMIT_USD=10\nLEEWAY_HARD_CAP_USD=5000\nLEEWAY_MICRO_ALLOWANCE_USD=50\nLEEWAY_MAX_TX_PER_HOUR=1000\nLEEWAY_APPROVAL_TTL_MIN=1440\nLEEWAY_REQUIRE_APPROVAL=false\n').values);
  check('Low: "N settings applied" counts only what applied (values above a default are ignored, not applied)', st.applied.join() === 'LEEWAY_PER_TX_LIMIT_USD' && st.ignored.length === 6 && env.LEEWAY_DAILY_LIMIT_USD === '50', `${st.applied.join()} · ignored ${st.ignored.length}`);
  check('M1: suggestKey finds the closest setting', C.suggestKey('LEEWAY_PROFLE') === 'LEEWAY_PROFILE' && C.suggestKey('LEEWAY_SOMETHING_ELSE_ENTIRELY') === null);
}

/* ---------------- CLI basics ---------------- */
{
  const H = home('cli');
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
  for (const f of ['--version', '-v']) {
    const r = run(INDEX, [f], H.env);
    check(`Low: ${f} prints the version`, r.status === 0 && r.stdout.trim() === pkg.version, r.stdout.trim());
  }
  const bare = path.join(root, 'bare');
  fs.mkdirSync(bare);
  run(INDEX, ['--version'], { ...H.env, HOME: bare, USERPROFILE: bare });
  check('Low: --version on a machine without ~/.leeway-mcp creates nothing there', !fs.existsSync(path.join(bare, '.leeway-mcp')));
  const r = run(INDEX, ['aprove', '7D08FC393EC9FA72'], H.env);
  check('Low: an unknown subcommand prints an error and the usage instead of starting the server', r.status === 1 && /unknown command "aprove"/.test(r.stderr) && /usage: leeway-mcp/.test(r.stderr) && !/ready over stdio/.test(r.stderr), r.stderr.trim().split('\n')[0]);
  const b = run(INDEX, [], { ...H.env, LEEWAY_EXECUTION: 'on' }, '');
  check('Low: with no wallet the banner says execution cannot sign (as doctor does)', /execution base-sepolia \(no wallet yet: nothing can sign\)/.test(b.stderr), b.stderr.trim().split('\n')[0]);
}

/* ---------------- in-process: M3, M4, uncovered reasons, approval_status, wizard ---------------- */
const dir = path.join(root, 'inproc');
fs.mkdirSync(dir, { recursive: true });
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
});
for (const k of ['LEEWAY_COUNTERPARTY_LIMITS', 'LEEWAY_PROFILE', 'LEEWAY_TOOLS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_MICRO_ALLOWANCE_USD']) delete process.env[k];

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result) => json({ jsonrpc: '2.0', id: 1, result });
const rpcErr = (code, message) => json({ jsonrpc: '2.0', id: 1, error: { code, message } });
const sent = [];
let override = () => null;
const simOk = (params) => ok(params[0].blockStateCalls.map((b, i) => ({ number: '0x' + (16 + i).toString(16), calls: b.calls.map(() => ({ status: '0x1', gasUsed: '0x5208', logs: [], returnData: '0x' + '0'.repeat(64) })) })));
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!u.includes('publicnode.com')) return json({});
  const body = JSON.parse(init.body);
  const { method, params } = body;
  if (/^eth_sendRaw/.test(method)) sent.push(method);
  const o = override(method, params);
  if (o) return o;
  switch (method) {
    case 'eth_chainId': return ok('0x14a34');
    case 'eth_getCode': return ok('0x');
    case 'eth_gasPrice': case 'eth_maxPriorityFeePerGas': return ok('0x3b9aca00');
    case 'eth_estimateGas': return ok('0x5208');
    case 'eth_getTransactionCount': return ok('0x0');
    case 'eth_getBalance': return ok('0xde0b6b3a7640000');
    case 'eth_getBlockByNumber': return ok({ number: '0x10', hash: '0x' + '1'.repeat(64), parentHash: '0x' + '2'.repeat(64), timestamp: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0', baseFeePerGas: '0x3b9aca00', transactions: [], miner: '0x' + '0'.repeat(40), extraData: '0x', logsBloom: '0x' + '0'.repeat(512), difficulty: '0x0', size: '0x1', nonce: '0x0000000000000000', mixHash: '0x' + '0'.repeat(64), sha3Uncles: '0x' + '0'.repeat(64), receiptsRoot: '0x' + '0'.repeat(64), stateRoot: '0x' + '0'.repeat(64), transactionsRoot: '0x' + '0'.repeat(64), uncles: [] });
    case 'eth_simulateV1': return simOk(params);
    case 'eth_call': return ok('0x' + '0'.repeat(64));
    case 'eth_sendRawTransaction': return rpcErr(-32000, 'nonce too low');
    default: return ok('0x');
  }
};

const data = await import('../src/data.js');
const policyMod = await import('../src/policy.js');
const { evaluate, createSession, createGrant } = policyMod;
const { simulateTx } = await import('../src/onchain.js');
const { executeTx, broadcastReason } = await import('../src/execute.js');
const { decide, getApproval } = await import('../src/approvals.js');
const ctx = { CHAINS: data.CHAINS, rpc: data.rpc, getJSON: data.getJSON, tokenSecurity: data.tokenSecurity, addressSecurity: async () => ({}), evaluate };
const TO = '0x' + '2'.repeat(40);
const DATA = '0xa9059cbb' + '0'.repeat(24) + '3'.repeat(40) + '0'.repeat(63) + '1';

// M3: an approved contract call whose gas the wallet cannot pay
{
  const first = await executeTx(ctx, { chain: 'base-sepolia', to: TO, data: DATA, valueWei: 0n });
  check('M3 setup: the call parks for approval', first.status === 'pending_approval', first.status + ' ' + (first.reason ?? ''));
  const id = first.approval_id;
  decide(id, 'approve', 'test');
  override = (m) => (m === 'eth_estimateGas' ? rpcErr(-32000, 'insufficient funds for gas * price + value: have 0 want 527274000000') : null);
  const t = await executeTx(ctx, { chain: 'base-sepolia', to: TO, data: DATA, valueWei: 0n, approvalId: id });
  check('M3: no funds for gas: failed, not sent, and the approval was NOT used', t.status === 'failed' && t.broadcast === 'not_sent' && t.approval_used === false && /same approval_id/.test(t.note), `${t.reason} · ${t.note}`);
  check('M3: approval_status still says unused, and the ledger has no approval_used entry', getApproval(id).used === false && !policyMod.approvalUsedInLedger(id));
  check('Low: no "failed.:" punctuation in the reason', !/\.:/.test(t.reason) && /insufficient funds/.test(t.reason), t.reason);
  // gas estimates fine, but the balance cannot pay value + gas: the node would refuse the signed transaction, so this is caught first too
  override = (m) => (m === 'eth_getBalance' ? ok('0x0') : null);
  const tb = await executeTx(ctx, { chain: 'base-sepolia', to: TO, data: DATA, valueWei: 0n, approvalId: id });
  check('M3: a balance below value + gas is caught before the approval is used', tb.status === 'failed' && tb.approval_used === false && /insufficient funds for gas \* price \+ value: have 0 want/.test(tb.reason) && getApproval(id).used === false, `${tb.reason}`);
  // the node rejects the signed transaction after the approval was used: the agent is told to request a new one
  override = () => null;
  const t2 = await executeTx(ctx, { chain: 'base-sepolia', to: TO, data: DATA, valueWei: 0n, approvalId: id });
  check('M3: a rejection after the approval was used says so and asks for a new approval', t2.status === 'failed' && t2.broadcast === 'not_sent' && t2.approval_used === true && /request a new approval/.test(t2.note) && !/then retry$/.test(t2.note), t2.note);
  check('M3: ... and that approval is used up for good', getApproval(id).used === true && policyMod.approvalUsedInLedger(id));
  check('Low: broadcastReason joins without a stop before the colon', broadcastReason({ shortMessage: 'Transaction creation failed.', details: 'boom' }) === 'Transaction creation failed: boom');
}

// M4: unfunded sender
{
  const FROM = '0x' + '6'.repeat(40);
  const funded = (params) => JSON.stringify(params[0].blockStateCalls[0].stateOverrides ?? {}).includes(FROM);
  override = (m, params) => (m === 'eth_simulateV1' && !funded(params) ? rpcErr(-38014, 'insufficient funds for gas * price + value: have 0 want 100000000000000') : null);
  let r = await simulateTx(ctx, { chain: 'base-sepolia', from: FROM, to: '0x000000000000000000000000000000000000dEaD', valueWei: 10n ** 14n });
  check('M4: an unfunded sender: WILL_REVERT "sender has insufficient funds"', r.verdict === 'WILL_REVERT' && /^sender has insufficient funds/.test(r.revert_reason), r.revert_reason);
  check('M4: ... never "node does not support eth_simulateV1"', !JSON.stringify(r).includes('does not support eth_simulateV1') && /tracing only/.test(r.simulated_with), r.simulated_with);
  check('M4: ... the asset changes are traced with a hypothetical balance', r.asset_changes.some((x) => x.direction === 'out' && x.token === 'native') && r.warnings[0].severity === 'high' && /insufficient funds/.test(r.warnings[0].message));
  // a node without eth_simulateV1: the eth_call fallback reports OutOfFunds as insufficient funds
  override = (m) => (m === 'eth_simulateV1' ? rpcErr(-32601, 'Method not found') : m === 'eth_call' ? rpcErr(-32003, 'EVM error: OutOfFunds') : null);
  r = await simulateTx(ctx, { chain: 'base-sepolia', from: FROM, to: '0x000000000000000000000000000000000000dEaD', valueWei: 10n ** 14n });
  check('M4: eth_call fallback: OutOfFunds reads as insufficient funds; "does not support" only for a real missing method', r.revert_reason === 'sender has insufficient funds (EVM error: OutOfFunds)' && r.warnings.some((w) => /the node does not support eth_simulateV1/.test(w.message)), r.revert_reason);
  // another error answer from eth_simulateV1 is not called "does not support"
  override = (m) => (m === 'eth_simulateV1' ? rpcErr(-32602, 'invalid block state call') : null);
  r = await simulateTx(ctx, { chain: 'base-sepolia', from: FROM, to: '0x000000000000000000000000000000000000dEaD', valueWei: 0n });
  check('M4: another eth_simulateV1 error is reported as that error', r.warnings.some((w) => /eth_simulateV1 answered an error \(invalid block state call\)/.test(w.message)) && !JSON.stringify(r).includes('does not support'), r.warnings.map((w) => w.message).join(' | '));
  override = () => null;
}

// Low: why a session or grant does not cover a payment
{
  const s = createSession({ merchants: ['api.shop'], budgetUsd: 10, perPaymentUsd: 3, hours: 2, maxPayments: 2, createdVia: 'test' });
  let p = evaluate({ valueUsd: 4, merchant: 'api.shop', x402: true, x402Host: 'api.shop' });
  check('Low: a payment above the session\'s per-payment cap says so', p.decision === 'needs_approval' && p.reasons.some((x) => x.includes(`session ${s.id}`) && /per-payment cap of \$3/.test(x)), p.reasons.join(' | '));
  p = evaluate({ valueUsd: 2, merchant: 'api.shop', x402: true, x402Host: '' });
  check('Low: a non-https (or loopback without the flag) URL says so', p.decision === 'needs_approval' && p.reasons.some((x) => /not a plain https URL/.test(x) && /LEEWAY_SESSION_HTTP_LOOPBACK/.test(x)), p.reasons.join(' | '));
  const g = createGrant({ counterparty: 'grant.shop', maxUsdTotal: 5, maxUsdPerTx: 2, hours: 1, createdVia: 'test' });
  p = evaluate({ valueUsd: 3, merchant: 'grant.shop' });
  check('Low: a spend above a grant\'s per-transaction cap says so', p.decision === 'needs_approval' && p.reasons.some((x) => x.includes(`grant ${g.id}`) && /per-transaction cap/.test(x)), p.reasons.join(' | '));
  p = evaluate({ valueUsd: 3, merchant: 'nobody.shop' });
  check('Low: no extra reason when no session or grant names the counterparty', !p.reasons.some((x) => /does not cover/.test(x)), p.reasons.join(' | '));
}

// Low: approval_status for an unknown id is an error result
{
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createServer } = await import('../src/tools.js');
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(b);
  const client = new Client({ name: 't', version: '1' });
  await client.connect(a);
  const res = await client.callTool({ name: 'approval_status', arguments: { approval_id: 'ABCDEF0123456789' } });
  check('Low: approval_status for an unknown id sets isError', res.isError === true && /no approval with id/.test(res.content[0].text), res.content[0].text);
  await client.close();
}

// M6 and the passphrase retry: the wizard
{
  const { runWizard, CONFIG_HEADER } = await import('../src/init.js');
  const files = {}, lines = [];
  const script = ['payments', 'testnet', '40', '10', '200', 'n', 'y', 'n'];
  let i = 0, tries = 0;
  const io = {
    ask: async () => script[i++], askSecret: async () => script[i++], out: (s) => lines.push(String(s)),
    file: path.join(dir, 'wiz.env'), readFile: (f) => files[f] ?? null, writeFile: (f, t) => { files[f] = t; }, sendTelegram: async () => {},
    ownerKey: { configured: () => false, publicKey: () => null, init: async () => { if (++tries === 1) throw new Error('the passphrase must be at least 10 characters'); return { publicKey: 'MCowBQYDK2VwAyEAownerpubkey', file: '/x/owner-key.json' }; } },
  };
  const res = await runWizard(io);
  check('M6: the client env carries the profile and limits too', res.clientEnv.LEEWAY_PROFILE === 'payments' && res.clientEnv.LEEWAY_DAILY_LIMIT_USD === '40' && res.clientEnv.LEEWAY_PER_TX_LIMIT_USD === '10' && res.clientEnv.LEEWAY_HARD_CAP_USD === '200' && res.values.LEEWAY_PROFILE === 'payments', JSON.stringify(res.clientEnv));
  check('M6: the config.env header describes tighten-only correctly', !/override it/.test(files[io.file]) && /only when it is lower than the/.test(files[io.file]) && CONFIG_HEADER.length >= 4);
  check('Low: a too-short owner passphrase can be entered again', tries === 2 && res.clientEnv.LEEWAY_OWNER_PUBKEY === 'MCowBQYDK2VwAyEAownerpubkey' && lines.some((l) => /at least 10 characters: try again/.test(l)), `tries ${tries}`);
}

check('nothing was broadcast by the in-process checks (the mock refuses every raw transaction)', sent.length <= 1, sent.join(','));
fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall review-075 checks passed');
process.exit(failed ? 1 : 0);
