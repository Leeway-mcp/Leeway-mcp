// `leeway-mcp session suggest` (1.4, approve once): proposes budget sessions from the verified ledger, prints the exact
// `session start` command and writes nothing. Checked: only owner-approved x402 / MPP payments count (never the
// micro-allowance, a grant, a session, a mandate, or a spend whose approval the ledger does not show approved); hosts that
// are internationalised, look like another host, were flagged by x402 Endpoint Facts, changed a price, were refused or
// denied, already have a session, or were approved too rarely are left out with a reason; the terms come from the
// payments and the server's limits; an empty, tampered or rewound ledger is refused; no file is created or changed; the
// printed command, run as printed, starts exactly the session that was shown. Offline; scratch state folders only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-suggest-'));
const dir = path.join(root, 'state');
fs.mkdirSync(dir);
const stateEnv = (d) => ({
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(d, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(d, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(d, 'grants.json'),
  LEEWAY_SESSIONS: path.join(d, 'sessions.json'), LEEWAY_APPROVALS: path.join(d, 'approvals.json'), LEEWAY_INTENTS: path.join(d, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(d, 'idem'), LEEWAY_RADAR: 'off', LEEWAY_OWNER_KEY_FILE: path.join(d, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(d, 'none.json'),
  LEEWAY_EXECUTION: 'off', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.01',
  LEEWAY_GRANT_MAX_USD: '5', LEEWAY_DENYLIST: 'api.blocked.example',
});
for (const k of Object.keys(process.env)) if (/^LEEWAY_/.test(k)) delete process.env[k];
Object.assign(process.env, stateEnv(dir));

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const cli = (args, env = process.env) => spawnSync(process.execPath, ['src/index.js', ...args], { env: { ...env, HOME: root, USERPROFILE: root }, encoding: 'utf8', timeout: 60000 });
// every file under a folder with its size and modification time: "nothing written" means this does not change
const listing = (d) => { const out = []; const walk = (p) => { for (const n of fs.readdirSync(p)) { const f = path.join(p, n); const st = fs.statSync(f); if (st.isDirectory()) walk(f); else out.push(`${path.relative(d, f)}:${st.size}:${st.mtimeMs}`); } }; if (fs.existsSync(d)) walk(d); return out.sort().join('\n'); };

/* ================= an empty ledger is refused, and nothing is created ================= */
{
  const before = listing(dir);
  const r = cli(['session', 'suggest']);
  check('empty ledger: refused (exit 1) with the reason', r.status === 1 && /ledger is empty/.test(r.stderr), r.stderr.trim());
  check('empty ledger: no file created (not even the head marker)', listing(dir) === before && !fs.existsSync(path.join(dir, 'ledger.head.json')), listing(dir));
}

const P = await import('../src/policy.js');
const { suggestSessions, sessionStartCommand, lookalikeHost, ledgerRefusal, MIN_APPROVALS } = await import('../src/sessionsuggest.js');
const HOUR = 3600_000, NOW = Date.now();
let n = 0;
const nextId = () => `A${String(++n).padStart(9, '0')}`;
const urlKey = (u) => P.urlKeyOf(u);
// one payment the owner approved through an approval request: approval_requested, approval_decided approve, the spend
function ownerApproved(host, usd, at, { url = `https://${host}/q`, flags = null, decided = 'approve', agent = null } = {}) {
  const id = nextId();
  P.recordEvent('approval_requested', { approval: id, counterparty: host, usd }, at);
  if (decided) P.recordApprovalDecision({ approval: id, paramsHash: 'h', decision: decided, agentId: agent }, at);
  if (decided === 'approve') P.record({ valueUsd: usd, counterparty: host, memo: `x402 ${host} paid`, approval: id, approvedBy: id, policy: { action: flags ? { type: 'x402', x402Index: { status: 'ok', flags } } : { type: 'x402' } }, meta: { tool: 'x402', chain: 'base-sepolia', asset: 'USDC', urlKey: urlKey(url) }, agent, now: at });
  return id;
}
const at = (hAgo) => NOW - hAgo * HOUR;

// A: four owner approvals within two hours, $0.05 to $0.08: the suggestion
ownerApproved('api.data-vendor.example', 0.05, at(30));
ownerApproved('api.data-vendor.example', 0.05, at(29.5), { url: 'https://api.data-vendor.example/r' });
ownerApproved('api.data-vendor.example', 0.08, at(29), { url: 'https://api.data-vendor.example/s' });
ownerApproved('api.data-vendor.example', 0.05, at(28.5), { url: 'https://api.data-vendor.example/t' });
// B: micro-allowance spends only (approvedBy policy)
for (let i = 0; i < 6; i++) P.record({ valueUsd: 0.01, counterparty: 'api.micro.example', memo: 'x402 api.micro.example paid', meta: { tool: 'x402', urlKey: urlKey('https://api.micro.example/q') }, now: at(20 - i) });
// C: spends under a grant and under a session only
const g = P.createGrant({ counterparty: 'api.granted.example', maxUsdTotal: 5, hours: 24, now: at(40) });
for (let i = 0; i < 4; i++) P.record({ valueUsd: 0.2, counterparty: 'api.granted.example', memo: 'x402 paid', grant: g.id, meta: { tool: 'x402' }, now: at(39 - i) });
const sOld = P.createSession({ merchants: ['api.session.example'], budgetUsd: 2, perPaymentUsd: 0.5, hours: 4, now: at(50) });
for (let i = 0; i < 4; i++) P.record({ valueUsd: 0.2, counterparty: 'api.session.example', memo: 'x402 paid', session: sOld.id, meta: { tool: 'x402' }, now: at(49.5 - i * 0.5) });
// D: spends that name an approval the ledger never shows approved (forged into the entry)
for (let i = 0; i < 4; i++) P.record({ valueUsd: 0.2, counterparty: 'api.forged.example', memo: 'x402 paid', approval: `F${String(i).padStart(9, '0')}`, approvedBy: `F${String(i).padStart(9, '0')}`, meta: { tool: 'x402' }, now: at(10 - i) });
// D2: agent proposals the owner never decided (no spend)
for (let i = 0; i < 4; i++) ownerApproved('api.proposed.example', 0.2, at(9 - i), { decided: null });
// E: flagged by x402 Endpoint Facts when paid
for (let i = 0; i < 3; i++) ownerApproved('api.flagged.example', 0.1, at(8 - i), { url: `https://api.flagged.example/${i}`, flags: ['pay-to-changed'] });
// F: look-alikes of each other
for (let i = 0; i < 3; i++) ownerApproved('pay.shop.example', 0.1, at(7 - i), { url: `https://pay.shop.example/${i}` });
for (let i = 0; i < 3; i++) ownerApproved('pay.sh0p.example', 0.1, at(7 - i), { url: `https://pay.sh0p.example/${i}` });
// G: internationalised name
for (let i = 0; i < 3; i++) ownerApproved('xn--bcher-kva.example', 0.1, at(6 - i), { url: `https://xn--bcher-kva.example/${i}` });
// H: the same URL at a different price
ownerApproved('api.repriced.example', 0.1, at(5)); ownerApproved('api.repriced.example', 0.1, at(4.5)); ownerApproved('api.repriced.example', 0.9, at(4));
// I: approved twice only
ownerApproved('api.rare.example', 0.1, at(3)); ownerApproved('api.rare.example', 0.1, at(2.5), { url: 'https://api.rare.example/2' });
// J: three approvals and one request the owner denied
for (let i = 0; i < 3; i++) ownerApproved('api.denied.example', 0.1, at(12 - i), { url: `https://api.denied.example/${i}` });
ownerApproved('api.denied.example', 0.3, at(8), { decided: 'deny' });
// K: many small approvals (an agent shaping the suggestion): the terms never exceed what was approved
for (let i = 0; i < 12; i++) ownerApproved('api.tiny.example', 0.02, at(15 - i * 0.25), { url: `https://api.tiny.example/${i}` });
// L: busiest window above the server's session limit (LEEWAY_GRANT_MAX_USD=5): budget capped
for (let i = 0; i < 6; i++) ownerApproved('api.big.example', 1.5, at(26 - i * 0.5), { url: `https://api.big.example/${i}` });
// M: already has an active session
for (let i = 0; i < 3; i++) ownerApproved('api.active.example', 0.1, at(22 - i), { url: `https://api.active.example/${i}` });
const sAct = P.createSession({ merchants: ['api.active.example'], budgetUsd: 1, perPaymentUsd: 0.1, hours: 4 });
// N: on the denylist (set after the payments)
for (let i = 0; i < 3; i++) P.record({ valueUsd: 0.1, counterparty: 'api.blocked.example', memo: 'x', approval: ownerApprovedDecisionOnly(), approvedBy: `A${String(n).padStart(9, '0')}`, meta: { tool: 'x402', urlKey: urlKey(`https://api.blocked.example/${i}`) }, now: at(14 - i) });
function ownerApprovedDecisionOnly() { const id = nextId(); P.recordApprovalDecision({ approval: id, paramsHash: 'h', decision: 'approve' }, at(14)); return id; }
// O: approved spends older than the window
for (let i = 0; i < 4; i++) ownerApproved('api.old.example', 0.1, at(24 * 30 + i), { url: `https://api.old.example/${i}` });

check('the ledger built for the test verifies', P.verifyLedgerFull().ok, JSON.stringify(P.verifyLedgerFull().error ?? ''));

/* ================= the core ================= */
const snap = P.ledgerSnapshot();
check('ledgerRefusal: a verified, non-empty ledger is accepted', ledgerRefusal(snap) === null);
const limits = { sessionMaxHours: 24, maxUsd: 5, denylist: ['api.blocked.example'] };
const r = suggestSessions({ entries: snap.entries, now: NOW, limits, activeSessions: P.listSessions().filter((s) => s.status === 'active') });
const by = (h) => r.suggestions.find((s) => s.merchant === h);
const skip = (h) => r.skipped.find((s) => s.host === h)?.reason ?? '';
const A = by('api.data-vendor.example');
check('A: suggested from four owner approvals', Boolean(A) && A.evidence.approvals === 4, JSON.stringify(A ?? r.skipped));
check('A: per-payment cap = the largest approved payment; budget and count = the busiest window; 8h; exact host', A?.perPaymentUsd === 0.08 && A?.budgetUsd === 0.23 && A?.maxPayments === 4 && A?.hours === 8 && A?.merchant === 'api.data-vendor.example', JSON.stringify(A));
check('A: the exact command', A?.command === 'npx -y leeway-mcp session start --merchant api.data-vendor.example --budget 0.23 --per-payment 0.08 --max-payments 4 --hours 8', A?.command);
check('micro-allowance spends never count', !by('api.micro.example') && !skip('api.micro.example'));
check('grant and session spends never count', !by('api.granted.example') && !by('api.session.example') && !skip('api.granted.example') && !skip('api.session.example'));
check('a spend naming an approval the ledger does not show approved never counts', !by('api.forged.example') && !skip('api.forged.example'));
check('agent proposals the owner never decided never count', !by('api.proposed.example') && !skip('api.proposed.example'));
check('x402 Endpoint Facts flag: left out with the reason', !by('api.flagged.example') && /Endpoint Facts/.test(skip('api.flagged.example')));
check('look-alike hosts: both left out, each naming the other', !by('pay.shop.example') && !by('pay.sh0p.example') && /looks like pay\.sh0p\.example/.test(skip('pay.shop.example')) && /looks like pay\.shop\.example/.test(skip('pay.sh0p.example')));
check('internationalised (punycode) host: left out', !by('xn--bcher-kva.example') && /punycode/.test(skip('xn--bcher-kva.example')));
check('a price change on the same URL: left out', !by('api.repriced.example') && /changed the price/.test(skip('api.repriced.example')));
check(`fewer than ${MIN_APPROVALS} approvals: left out`, !by('api.rare.example') && /approved 2 times/.test(skip('api.rare.example')));
check('a request the owner denied: left out', !by('api.denied.example') && /denied a request/.test(skip('api.denied.example')));
check('an active session already covers it: left out', !by('api.active.example') && skip('api.active.example').includes(sAct.id));
check('on the denylist: left out', !by('api.blocked.example') && /denylist/.test(skip('api.blocked.example')));
check('outside the window: not counted', !by('api.old.example') && !skip('api.old.example'));
const K = by('api.tiny.example');
check('many small approvals: the cap per payment is the largest approved ($0.02), the count what was approved in the window', K?.perPaymentUsd === 0.02 && K?.maxPayments <= 12 && K?.budgetUsd <= 0.24, JSON.stringify(K));
const L = by('api.big.example');
check('a busiest window above the session limit: budget capped, with a note', L?.budgetUsd === 5 && L?.perPaymentUsd === 1.5 && /capped/.test(L?.notes?.[0] ?? ''), JSON.stringify(L));
check('never a wildcard, one host per command', r.suggestions.every((s) => !s.command.includes('*') && (s.command.match(/--merchant /g) ?? []).length === 1));
check('the command refuses terms that are not exact', (() => { try { sessionStartCommand({ merchant: '*.example.com', budgetUsd: 1, perPaymentUsd: 0.1, maxPayments: 1, hours: 1 }); return false; } catch { return true; } })() && (() => { try { sessionStartCommand({ merchant: 'a.example.com; rm -rf ~', budgetUsd: 1, perPaymentUsd: 0.1, maxPayments: 1, hours: 1 }); return false; } catch { return true; } })());
check('look-alike helper: same skeleton or one character apart', lookalikeHost('api.vveather.example', ['api.weather.example']) === 'api.weather.example' && lookalikeHost('api.weathr.example', ['api.weather.example']) === 'api.weather.example' && lookalikeHost('api.weather.example', ['api.example.org']) === null);

/* ================= the command: read-only, and what is pasted is what was shown ================= */
{
  const before = listing(dir);
  const out = cli(['session', 'suggest']);
  check('CLI: exit 0, prints the suggestion and its command', out.status === 0 && out.stdout.includes(A.command) && /Nothing was started or written/.test(out.stdout), out.stderr.trim().split('\n').at(-1));
  check('CLI: the reasons for what was left out are printed', /Not suggested:/.test(out.stdout) && /pay\.sh0p\.example: looks like/.test(out.stdout));
  const js = cli(['session', 'suggest', '--json']);
  const j = JSON.parse(js.stdout);
  check('CLI --json: the same suggestions', js.status === 0 && j.suggestions.find((s) => s.merchant === 'api.data-vendor.example')?.command === A.command && j.ledger.ok === true);
  check('CLI: no file created or changed in the state folder', listing(dir) === before);
  // run the printed command, as printed, against a copy of the state: the session it starts is exactly the one shown
  const copy = path.join(root, 'copy');
  fs.cpSync(dir, copy, { recursive: true });
  const args = A.command.replace(/^npx -y leeway-mcp /, '').split(' ');
  const started = cli(args, { ...process.env, ...stateEnv(copy) });
  const made = JSON.parse(fs.readFileSync(path.join(copy, 'sessions.json'), 'utf8')).sessions.find((s) => s.merchants[0] === 'api.data-vendor.example');
  check('the printed command starts exactly the suggested session (host, budget, cap, count, hours)', started.status === 0 && made && made.merchants.length === 1 && made.maxUsdTotal === A.budgetUsd && made.maxUsdPerPayment === A.perPaymentUsd && made.maxPayments === A.maxPayments && Math.round((Date.parse(made.expiresAt) - Date.parse(made.createdAt)) / HOUR) === A.hours, started.stderr.trim() || JSON.stringify(made));
}

/* ================= a tampered ledger is refused ================= */
const log = process.env.LEEWAY_LEDGER_LOG;
const good = fs.readFileSync(log, 'utf8');
{
  const lines = good.trim().split('\n');
  const k = lines.findIndex((l) => l.includes('"valueUsd":0.08'));
  lines[k] = lines[k].replace('"valueUsd":0.08', '"valueUsd":0.01');
  fs.writeFileSync(log, lines.join('\n') + '\n');
  const before = listing(dir);
  const t = cli(['session', 'suggest']);
  check('tampered ledger: refused (exit 1), no suggestion printed', t.status === 1 && /fails verification/.test(t.stderr) && !t.stdout.includes('session start'), t.stderr.trim());
  check('tampered ledger: nothing written', listing(dir) === before);
  fs.writeFileSync(log, good);
}

/* ================= a rewound ledger is refused ================= */
{
  // drop the last entries: the chain still verifies, but the head marker names an entry that is gone
  const lines = good.trim().split('\n');
  fs.writeFileSync(log, lines.slice(0, lines.length - 3).join('\n') + '\n');
  const before = listing(dir);
  const t = cli(['session', 'suggest']);
  check('rewound ledger (truncated, chain still verifies): refused (exit 1)', t.status === 1 && /went backwards/.test(t.stderr) && !t.stdout.includes('session start'), t.stderr.trim());
  check('rewound ledger: nothing written', listing(dir) === before);
  fs.writeFileSync(log, good);
}

/* ================= the agent has no way to it ================= */
{
  const { createServer } = await import('../src/tools.js');
  const { ALL_TOOLS } = await import('../src/profiles.js');
  check('no MCP tool suggests or starts a session (tool names)', !ALL_TOOLS.some((t) => /suggest|session_start|start_session/.test(t)));
  check('createServer still builds (tool surface unchanged by this command)', typeof createServer === 'function');
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
