// `leeway-mcp init` (1.4, approve once): the setup wizard offers a budget session as the default path when the agent can
// pay. Checked with scripted answers: the narrow defaults; host spelling (case, punycode, wildcards, URLs); limits
// re-asked; a session is started only on a terminal (io.interactive, set by wizardMain from isTTY) and only after the
// owner confirms, and (1.3.0 owner-key rule, red team AR-6) only with an owner key: without one, and without the
// LEEWAY_UNKEYED_OWNER opt-out, the start is not offered and the wizard prints `owner-key init` and the command. This
// suite runs without the opt-out and creates an owner key for the start checks; with it, only with the right
// passphrase; the started session is recorded in the ledger
// (session_started with its terms and their hash); config.env stays tighten-only; the real command refuses without a
// terminal and creates nothing. Offline; scratch state folder only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-init-sessions-'));
for (const k of Object.keys(process.env)) if (/^LEEWAY_/.test(k)) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'), LEEWAY_RADAR: 'off', LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'),
  LEEWAY_EXECUTION: 'off', LEEWAY_MICRO_ALLOWANCE_USD: '0',
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const { runWizard, sessionStarter, sessionCommand, SESSION_DEFAULTS, MANAGED_KEYS } = await import('../src/init.js');
const { parseConfig, mergeConfig } = await import('../src/configfile.js');
const P = await import('../src/policy.js');
const owner = await import('../src/owner.js');

function harness(script, extra = {}) {
  const lines = [], asked = [], files = {};
  let i = 0;
  const next = (q) => { if (i >= script.length) throw new Error(`script exhausted at: ${q}`); return script[i++]; };
  const io = {
    ask: async (q) => { asked.push(q); return next(q); }, askSecret: async (q) => { asked.push(q); return next(q); },
    out: (s) => lines.push(String(s)), file: path.join(dir, `wiz-${Math.random().toString(36).slice(2)}.env`),
    readFile: (f) => files[f] ?? null, writeFile: (f, t) => { files[f] = t; }, sendTelegram: async () => {},
    ownerKey: { configured: () => false, publicKey: () => null, init: async () => { throw new Error('not in this test'); } },
    limits: { sessionMaxHours: 24, maxUsd: 100 },
    ...extra,
  };
  return { io, lines, asked, files, used: () => i, text: () => lines.join('\n') };
}
// payments profile, testnet, default limits, no Telegram, no owner key; then the session answers
const BASE = ['payments', 'testnet', '', '', '', 'n', 'n'];

/* ---------- the default path: offered, narrow defaults, never started without a terminal ---------- */
{
  let calls = 0;
  const h = harness([...BASE, '', 'api.weather.example', '', '', '', ''], { startSession: async () => { calls++; throw new Error('must not be called'); } });
  const res = await runWizard(h.io);
  check('payments profile: the session step is offered (6/7), default yes', /6\/7 Approve once/.test(h.text()) && h.asked.some((q) => /Set up a budget session\? \[y\/n\] \(y\)/.test(q)));
  check('narrow defaults: $1 total, $0.10 per payment, 10 payments, 8 hours, the exact host', JSON.stringify(res.session?.terms) === JSON.stringify({ merchants: ['api.weather.example'], budgetUsd: 1, perPaymentUsd: 0.1, maxPayments: 10, hours: 8 }), JSON.stringify(res.session?.terms));
  check('defaults constant matches what was proposed', SESSION_DEFAULTS.budgetUsd === 1 && SESSION_DEFAULTS.perPaymentUsd === 0.1 && SESSION_DEFAULTS.maxPayments === 10 && SESSION_DEFAULTS.hours === 8);
  check('without a terminal (io.interactive unset) nothing is started, and the command is printed', calls === 0 && res.session.started === null && /Not started: starting a session needs you at a terminal/.test(h.text()) && h.text().includes(res.session.command));
  check('the printed command is exact', res.session.command === 'npx -y leeway-mcp session start --merchant api.weather.example --budget 1 --per-payment 0.1 --max-payments 10 --hours 8' && res.session.command === sessionCommand(res.session.terms));
  check('nothing was written to the ledger or sessions.json', !fs.existsSync(process.env.LEEWAY_SESSIONS) && P.listSessions().length === 0);
  check('the wizard says what a session never covers', /never covers what the policy denies, a look-alike or new recipient/.test(h.text()));
}

/* ---------- defaults follow tighter limits ---------- */
{
  const h = harness(['payments', 'testnet', '0.5', '0.5', '', 'n', 'n', 'y', 'api.weather.example', '', '', '', ''], { limits: { sessionMaxHours: 4, maxUsd: 100 } });
  const res = await runWizard(h.io);
  check('defaults never exceed the daily budget or LEEWAY_SESSION_MAX_HOURS', res.session?.terms.budgetUsd === 0.5 && res.session.terms.hours === 4, JSON.stringify(res.session?.terms));
}

/* ---------- invalid answers are re-asked ---------- */
{
  const h = harness([...BASE, 'y', 'https://api.weather.example/x', 'api.weather.example', '500', '2', '3', '1', '0', '5', '48', '6'], { limits: { sessionMaxHours: 24, maxUsd: 100 } });
  const res = await runWizard(h.io);
  check('a URL is not a host: re-asked', h.lines.some((l) => /is not a host name a session can name/.test(l)));
  check('budget above the hard cap / grant limit: re-asked (the grant limit defaults to the new daily budget, $50)', h.lines.some((l) => /at most \$50 /.test(l)), h.lines.find((l) => /session budget must/.test(l)));
  check('cap per payment above the budget: re-asked', h.lines.some((l) => /at most the session budget \(\$2\)/.test(l)));
  check('zero payments and hours above the maximum: re-asked', h.lines.some((l) => /whole number of payments/.test(l)) && h.lines.some((l) => /at most 24/.test(l)));
  check('the accepted terms', JSON.stringify(res.session?.terms) === JSON.stringify({ merchants: ['api.weather.example'], budgetUsd: 2, perPaymentUsd: 1, maxPayments: 5, hours: 6 }), JSON.stringify(res.session?.terms));
}

/* ---------- the session fits the limits the server runs with AFTER the wizard (red team AR-5) ---------- */
{
  // the running server allows $100 (its old daily budget); the owner now sets a daily budget of $5 and a hard cap of $25:
  // LEEWAY_GRANT_MAX_USD is not set, so the new grant limit is the new daily budget, $5
  const h = harness(['payments', 'testnet', '5', '5', '25', 'n', 'n', 'y', 'api.weather.example', '25', '5', '', '', ''], { limits: { sessionMaxHours: 24, maxUsd: 100 } });
  const res = await runWizard(h.io);
  check('AR-5: a session budget above the NEW grant limit (the new daily budget) is re-asked', h.lines.some((l) => /at most \$5 \(/.test(l)) && res.session?.terms.budgetUsd === 5, JSON.stringify(res.session?.terms));
  const h2 = harness(['payments', 'testnet', '50', '25', '500', 'n', 'n', 'y', 'api.weather.example', '20', '10', '1', '', '', ''], { limits: { sessionMaxHours: 24, maxUsd: 100, grantMaxUsdSetting: '10' } });
  const r2 = await runWizard(h2.io);
  check('AR-5: an explicit LEEWAY_GRANT_MAX_USD ($10) caps the session budget', h2.lines.some((l) => /at most \$10 \(/.test(l)) && r2.session?.terms.budgetUsd === 10 && r2.session.terms.perPaymentUsd === 1, JSON.stringify(r2.session?.terms));
}

/* ---------- host checks say why (red team AR I-4) ---------- */
{
  const h = harness([...BASE, 'y', '*.co.uk', '127.0.0.1, localhost', 'n', 'y', '', '', '', '', '']);
  const res = await runWizard(h.io);
  check('I-4: a wildcard over a public suffix is refused with the reason from the Public Suffix List', h.lines.some((l) => /\*\.co\.uk" is not a host name a session can name: .*public suffix/.test(l)), h.lines.find((l) => /co\.uk/.test(l)));
  check('I-4: an IP address needs an explicit yes (default no: left out)', h.asked.some((q) => /127\.0\.0\.1 is a private or loopback IP address, not a public merchant host name\. Keep it\? \[y\/n\] \(n\)/.test(q)));
  check('I-4: a loopback name kept only after an explicit yes', h.asked.some((q) => /localhost is a loopback name/.test(q)) && JSON.stringify(res.session?.terms.merchants) === '["localhost"]', JSON.stringify(res.session?.terms));
}

/* ---------- host spelling: case, punycode, wildcards ---------- */
{
  const h = harness([...BASE, 'y', 'API.Weather.Example, bücher.example, *.data.example', '', '', '', '', '', '']);
  const res = await runWizard(h.io);
  check('upper case is stored lower case, and the wizard says so', res.session?.terms.merchants[0] === 'api.weather.example' && h.lines.some((l) => /API\.Weather\.Example is stored as api\.weather\.example/.test(l)));
  check('an internationalised name is shown as punycode and needs an explicit yes (default no: left out)', h.lines.some((l) => /stored as xn--bcher-kva\.example \(punycode/.test(l)) && h.asked.some((q) => /Is xn--bcher-kva\.example \(bücher\.example\) the merchant you mean\? \[y\/n\] \(n\)/.test(q)) && !res.session.terms.merchants.includes('xn--bcher-kva.example'));
  check('a wildcard needs an explicit yes (default no: left out)', h.asked.some((q) => /\*\.data\.example covers every subdomain/.test(q)) && !res.session.terms.merchants.some((m) => m.startsWith('*.')));
  check('...and the line names the Unicode form next to the punycode', h.lines.some((l) => /bücher\.example is stored as xn--bcher-kva\.example \(punycode for bücher\.example:/.test(l)));
  const h3 = harness([...BASE, 'y', 'xn--bcher-kva.example', 'n']);
  await runWizard(h3.io);
  check('a host typed as punycode is shown with its Unicode form too, and still needs an explicit yes', h3.lines.some((l) => /xn--bcher-kva\.example is punycode for bücher\.example/.test(l)) && h3.asked.some((q) => /Is xn--bcher-kva\.example \(bücher\.example\) the merchant you mean\?/.test(q)), h3.text().slice(-400));
  const h2 = harness([...BASE, 'y', 'bücher.example', 'n']);
  const r2 = await runWizard(h2.io);
  check('no host left after the checks: no session', !r2.session && /No host left: no session/.test(h2.text()));
}

/* ---------- skipping, and profiles that cannot pay ---------- */
{
  const h = harness([...BASE, 'n']);
  const res = await runWizard(h.io);
  check('skipping the session: nothing proposed, and the way back is named (session suggest)', !res.session && /session suggest/.test(h.text()));
  const r = harness(['readonly', '', '', '']);
  const rr = await runWizard(r.io);
  check('readonly: no session question', !rr.session && !r.asked.some((q) => /budget session/.test(q)) && /6\/7 Budget session: readonly/.test(r.text()));
}

/* ---------- 1.3.0 owner-key rule (red team AR-6): no owner key, no opt-out: the start is not offered ---------- */
{
  let calls = 0;
  const never = async () => { calls++; throw new Error('must not be called'); };
  const h = harness([...BASE, 'y', 'api.weather.example', '', '', '', ''], { interactive: true, startSession: never, ownerProofRequired: owner.ownerProofRequired });
  const res = await runWizard(h.io);
  check('AR-6: this suite runs without an owner key and without the opt-out (ownerProofRequired is true)', !owner.ownerKeyConfigured() && owner.ownerProofRequired() === true);
  check('AR-6: on a terminal without an owner key the wizard does not offer to start the session', calls === 0 && res.session.started === null && !h.asked.some((q) => /Start this session now/.test(q)), h.asked.at(-1));
  check('AR-6: it says why and prints `owner-key init` and the session command instead', /Leeway refuses `session start` without an owner key/.test(h.text()) && h.text().includes('npx -y leeway-mcp owner-key init') && h.text().includes(res.session.command));
  check('AR-6: nothing was written to the ledger or sessions.json', P.listSessions().length === 0);
  // with the opt-out (LEEWAY_UNKEYED_OWNER=agent-can-approve) the old offer comes back, with the warning
  const o = harness([...BASE, 'y', 'api.weather.example', '', '', '', '', 'n'], { interactive: true, startSession: never, ownerProofRequired: () => false });
  const ro = await runWizard(o.io);
  check('opt-out: the start is offered again, with the warning that any program as this user could start one', ro.session.started === null && calls === 0 && o.asked.some((q) => /Start this session now/.test(q)) && /No owner key \(LEEWAY_UNKEYED_OWNER=agent-can-approve\): any program running as your OS user/.test(o.text()));
}

/* ---------- on a terminal, with an owner key: the owner confirms, the session is started and recorded ---------- */
const OWNER_PASS = 'correct horse battery staple';
owner.initOwnerKey(OWNER_PASS);
const ownerIo = { configured: () => true, publicKey: () => owner.ownerPublicKeyB64(), source: () => 'test', init: async () => { throw new Error('no'); } };
{
  const start = sessionStarter({ ownerKeyConfigured: owner.ownerKeyConfigured, unlockOwnerKey: owner.unlockOwnerKey, promptPassphrase: async () => OWNER_PASS, createSession: P.createSession });
  const decline = harness([...BASE, 'y', 'api.weather.example', '', '', '', '', 'n'], { interactive: true, startSession: start, ownerKey: ownerIo, ownerProofRequired: owner.ownerProofRequired });
  const rd = await runWizard(decline.io);
  check('on a terminal: the owner sees the summary and may decline (nothing started)', rd.session.started === null && /Budget session: x402 payments to api\.weather\.example: \$1 in total/.test(decline.text()) && P.listSessions().length === 0);
  const h = harness([...BASE, 'y', 'api.weather.example', '0.5', '0.1', '5', '2', ''], { interactive: true, startSession: start, ownerKey: ownerIo, ownerProofRequired: owner.ownerProofRequired });
  const res = await runWizard(h.io);
  const s = P.listSessions().find((x) => x.id === res.session?.started?.id);
  check('confirmed on a terminal: the session is started with exactly the terms shown', s && s.status === 'active' && s.merchants.join() === 'api.weather.example' && s.maxUsdTotal === 0.5 && s.maxUsdPerPayment === 0.1 && s.maxPayments === 5 && s.createdVia === 'init', JSON.stringify(s));
  check('the wizard prints what it has left', h.text().includes(`session ${s?.id} started: $0.50 of $0.50 left (5 of 5 payments left)`));
  const e = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((x) => x.kind === 'session_started' && x.session === s?.id);
  check('recorded in the ledger: session_started with its terms and their hash', e && /^[0-9a-f]{64}$/.test(e.bound) && e.maxUsdTotal === 0.5 && e.maxPayments === 5 && e.createdVia === 'init' && P.verifyLedgerFull().ok);
  check('config.env stays tighten-only: it applies unchanged as an untrusted file and holds no session setting', (() => { const t = h.files[h.io.file]; const env = {}; const m = mergeConfig(env, parseConfig(t).values); return !m.errors.length && !m.ignored.length && !/SESSION/.test(t); })());
  check('the wizard does not manage any session setting in config.env', !MANAGED_KEYS.some((k) => /SESSION/.test(k)));
  // AR-5: under lower limits (a restart with a grant limit below the session's budget) the session covers nothing
  const low = spawnSync(process.execPath, ['src/index.js', 'session', 'list'], { env: { ...process.env, LEEWAY_GRANT_MAX_USD: '0.2', HOME: dir, USERPROFILE: dir }, encoding: 'utf8', timeout: 60000 });
  check('AR-5: a session above today\'s LEEWAY_GRANT_MAX_USD is invalid (covers nothing)', low.status === 0 && new RegExp(`${s?.id}\\s+invalid`).test(low.stdout), low.stdout.trim() || low.stderr.trim());
  P.endSession(s.id, 'test');
}

/* ---------- with an owner key: only with the passphrase ---------- */
{
  let prompts = 0;
  const wrong = sessionStarter({ ownerKeyConfigured: owner.ownerKeyConfigured, unlockOwnerKey: owner.unlockOwnerKey, promptPassphrase: async () => { prompts++; return 'not the passphrase'; }, createSession: P.createSession });
  const h = harness(['payments', 'testnet', '', '', '', 'n', 'n', 'y', 'api.weather.example', '', '', '', '', ''], { interactive: true, startSession: wrong, ownerKey: ownerIo });
  const before = P.listSessions().length;
  const res = await runWizard(h.io);
  check('owner key: a wrong passphrase starts nothing (the passphrase is asked)', prompts === 1 && res.session.started === null && P.listSessions().length === before && /session not started/.test(h.text()));
  check('owner key: createSession without a signature is refused', (() => { try { P.createSession({ merchants: ['api.weather.example'], budgetUsd: 1, perPaymentUsd: 0.1, hours: 1, createdVia: 'init' }); return false; } catch (err) { return /owner key is configured/.test(err.message); } })());
  const right = sessionStarter({ ownerKeyConfigured: owner.ownerKeyConfigured, unlockOwnerKey: owner.unlockOwnerKey, promptPassphrase: async () => 'correct horse battery staple', createSession: P.createSession });
  const h2 = harness(['payments', 'testnet', '', '', '', 'n', 'n', 'y', 'api.weather.example', '', '', '', '', ''], { interactive: true, startSession: right, ownerKey: ownerIo });
  const r2 = await runWizard(h2.io);
  const s2 = P.listSessions().find((x) => x.id === r2.session?.started?.id);
  const cov2 = P.evaluate({ valueUsd: 0.05, merchant: 'api.weather.example', x402Host: 'api.weather.example' });
check('owner key: the right passphrase signs the session (signed_via owner) and it covers', s2?.status === 'active' && s2.signed_via === 'owner' && cov2.session === s2.id, JSON.stringify({ s2: s2?.status, via: s2?.signed_via, d: cov2.decision, r: cov2.reasons }));
  check('owner key: no warning about a missing owner key', !/No owner key: any program/.test(h2.text()));
}

/* ---------- the real command: no terminal, no session ---------- */
{
  const before = fs.readFileSync(process.env.LEEWAY_SESSIONS, 'utf8');
  const wiz = path.join(dir, 'never.env');
  const r = spawnSync(process.execPath, ['src/index.js', 'init'], { env: { ...process.env, LEEWAY_CONFIG: wiz, HOME: dir, USERPROFILE: dir }, input: ['payments', 'testnet', '', '', '', 'n', 'n', 'y', 'api.evil.example', '', '', '', '', 'y'].join('\n') + '\n', encoding: 'utf8', timeout: 60000 });
  check('`leeway-mcp init` without a terminal refuses: no config file, no session', r.status === 1 && /needs a terminal/.test(r.stderr) && !fs.existsSync(wiz) && fs.readFileSync(process.env.LEEWAY_SESSIONS, 'utf8') === before && !before.includes('api.evil.example'), r.stderr.split('\n')[0]);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
