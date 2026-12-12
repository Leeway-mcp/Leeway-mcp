// The decision pages (/decide and /passkey/enroll) in a real browser: Chrome, driven by puppeteer-core, posts the forms
// itself, so the Origin, Sec-Fetch-Site and Referer headers are the browser's own, not set by hand as in channels.js and
// passkeys.js. Checks, with an owner key and the passkey preview on:
//   - the pages send Referrer-Policy: same-origin, and the page's own POST carries the page's Origin and
//     Sec-Fetch-Site: same-origin (with no-referrer, browsers send Origin: null and every decision was refused);
//   - deny from a Deny link; approve once from an Approve link with the owner passphrase; approve once from a chat-client
//     link (elicitation) with the owner passphrase; each used once with the exact parameters;
//   - passkey enrollment from the enrollment link with a CDP virtual authenticator (the code the page shows is the one the
//     terminal takes), then approve once with that passkey from an Approve link (proof via passkey);
//   - a form on another site that posts a Deny link's token after the owner opened that link is refused (403, the
//     browser says cross-site) and the request stays pending;
//   - no script error and no CSP violation on any page.
// Needs puppeteer-core (D:\leeway-tmp\shot) and Chrome on this machine, like test/try-page.js; skipped otherwise.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

let puppeteer = null;
try { puppeteer = createRequire('D:/leeway-tmp/shot/package.json')('puppeteer-core'); } catch { puppeteer = null; }
const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find((p) => fs.existsSync(p));
if (!puppeteer || !chrome) {
  console.log('  (no browser run: puppeteer-core or Chrome not found; the header and form checks run in channels.js and passkeys.js)');
  process.exit(0);
}

const free = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const port = await free();
const D = `http://localhost:${port}`; // the base URL: origin and RP ID "localhost", a loopback host (the passphrase may travel)

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-decision-browser-'));
for (const k of ['LEEWAY_LEDGER_LOG', 'LEEWAY_APPROVERS', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_QUORUM', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_POLICY_FILE', 'LEEWAY_APPROVAL_TTL_MIN', 'LEEWAY_APPROVAL_USE_MIN', 'LEEWAY_DECISION_LINK_TTL_MIN', 'LEEWAY_SLACK_WEBHOOK_URL', 'LEEWAY_DISCORD_WEBHOOK_URL', 'LEEWAY_SMTP_HOST', 'LEEWAY_APPROVAL_WEBHOOK', 'LEEWAY_UNKEYED_OWNER']) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_DECISION_SECRET_FILE: path.join(dir, 'decision-link.key'),
  LEEWAY_PASSKEYS: path.join(dir, 'passkeys.json'), LEEWAY_PASSKEY: 'preview', LEEWAY_DECISION_BASE_URL: D, LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '',
  LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_CONFIG: 'none', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
});

const decisions = await import('../src/decisions.js');
const passkeys = await import('../src/passkeys.js');
const owner = await import('../src/owner.js');
const policy = await import('../src/policy.js');
const { createApproval, getApproval, getApprovalRecord, consume } = await import('../src/approvals.js');

const PASS = 'owner passphrase for the browser test';
decisions.initDecisionSecret();
owner.initOwnerKey(PASS);
const signer = owner.unlockOwnerKey(PASS);

// the decision server, as startDecisionServer serves it, with every request's headers recorded
const seen = [];
const srv = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  seen.push({ method: req.method, path: url.pathname, origin: req.headers.origin ?? null, site: req.headers['sec-fetch-site'] ?? null, referer: req.headers.referer ?? null });
  try {
    if (url.pathname === '/decide') return await decisions.handleDecision(req, res, url);
    if (url.pathname === '/passkey/enroll') return await decisions.handlePasskeyEnroll(req, res, url);
    res.writeHead(404); res.end();
  } catch { if (!res.headersSent) { res.writeHead(400); res.end('bad request'); } }
});
await new Promise((ok) => srv.listen(port, '127.0.0.1', ok));
// another site, for the cross-site form
const evil = http.createServer((req, res) => {
  const t = new URL(req.url, 'http://x').searchParams.get('t') ?? '';
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><form method="post" action="${D}/decide"><input type="hidden" name="t" value="${t.replace(/[^A-Za-z0-9._-]/g, '')}"></form><script>document.forms[0].submit()</script>`);
});
await new Promise((ok) => evil.listen(0, '127.0.0.1', ok));
const E = `http://127.0.0.1:${evil.address().port}`;

let n = 0;
const newReq = () => {
  const params = { kind: 'x402', url: `https://shop.example/item/${++n}`, payTo: '0x2222222222222222222222222222222222222222', amount: '8000000', network: 'base-sepolia' };
  return { ...createApproval({ kind: 'x402', params, summary: `Pay 8 USDC to shop.example (item ${n})`, valueUsd: 8, reasons: ['owner requires approval for non-micro spends'], counterparty: 'shop.example' }), params };
};
const lastPost = (p) => seen.filter((s) => s.method === 'POST' && s.path === p).at(-1) ?? {};
const sameOriginPost = (p) => { const s = lastPost(p); return s.origin === D && s.site === 'same-origin'; };
const body = async (page) => (await page.$eval('body', (b) => b.innerText)).replace(/\s+/g, ' ').trim();

async function withRenderLock(fn) {
  // this machine shares one small memory budget between agents: one headless browser at a time
  const lock = 'D:/leeway-tmp/render.lock';
  const t0 = Date.now();
  const mine = `decision-pages-browser ${process.pid} `;
  // removes the lock only while it is still this process's own
  const release = () => { try { if (fs.readFileSync(lock, 'utf8').startsWith(mine)) fs.rmSync(lock, { force: true }); } catch { /* gone */ } };
  for (;;) {
    try { fs.writeFileSync(lock, `${mine}${new Date().toISOString()}\n`, { flag: 'wx' }); process.on('exit', release); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() - t0 > 15 * 60_000) throw new Error('render.lock held for 15 minutes');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  try { return await fn(); } finally { release(); process.off('exit', release); }
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-decision-browser-chrome-'));
try {
  await withRenderLock(async () => {
    const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile, args: ['--no-first-run', '--no-sandbox', '--disable-gpu', '--disable-extensions'], timeout: 60_000 });
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      const cdp = await page.createCDPSession();
      await cdp.send('WebAuthn.enable');
      const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
      const submit = async (sel) => { await Promise.all([page.waitForNavigation({ waitUntil: 'load', timeout: 30_000 }), page.click(sel)]); };

      // 1. deny from a Deny link
      const r1 = newReq();
      const g1 = await page.goto(decisions.decisionLinks(r1.id).deny, { waitUntil: 'load' });
      check('decision page: Referrer-Policy same-origin', g1.headers()['referrer-policy'] === 'same-origin', g1.headers()['referrer-policy']);
      await submit('form button[type=submit]');
      check('deny link: the browser\'s POST is same-origin (Origin of the page, Sec-Fetch-Site same-origin)', sameOriginPost('/decide'), JSON.stringify(lastPost('/decide')));
      check('deny link: denied in the browser', /Denied/.test(await body(page)) && getApproval(r1.id).status === 'denied', `${await body(page)} | ${getApproval(r1.id).status}`);
      check('deny link: the Referer went only to this server', seen.filter((s) => s.referer).every((s) => s.referer.startsWith(`${D}/`)));

      // 2. approve once from an Approve link with the owner passphrase
      const r2 = newReq();
      await page.goto(decisions.decisionLinks(r2.id).approve, { waitUntil: 'load' });
      await page.type('input[name=passphrase]', PASS);
      await submit('form:not(#pkform) button[type=submit]');
      check('approve link with the passphrase: approved in the browser, from a same-origin POST', /Approved/.test(await body(page)) && getApproval(r2.id).status === 'approved' && sameOriginPost('/decide'), `${await body(page)} | ${JSON.stringify(lastPost('/decide'))}`);
      check('approve link with the passphrase: used once with the exact parameters', consume(r2.id, r2.params) === null && consume(r2.id, r2.params) !== null);

      // 3. approve once from a chat-client link (elicitation) with the owner passphrase
      const r3 = newReq();
      const chat = decisions.elicitationLink(r3.id);
      await page.goto(chat.url, { waitUntil: 'load' });
      check('chat-client link: the page asks for the passphrase and offers no passkey', Boolean(await page.$('input[name=passphrase]')) && !(await page.$('#pkbtn')));
      await page.type('input[name=passphrase]', PASS);
      await submit('form button[type=submit]');
      check('chat-client link with the passphrase: approved in the browser, from a same-origin POST', /Approved/.test(await body(page)) && getApproval(r3.id).status === 'approved' && sameOriginPost('/decide') && consume(r3.id, r3.params) === null, `${await body(page)} | ${JSON.stringify(lastPost('/decide'))}`);

      // 4. passkey enrollment with a virtual authenticator
      const { url: enrollUrl, token } = passkeys.beginEnrollment({ label: 'browser test' });
      const ge = await page.goto(enrollUrl, { waitUntil: 'load' });
      check('enrollment page: Referrer-Policy same-origin', ge.headers()['referrer-policy'] === 'same-origin');
      await submit('#pkbtn');
      const code = await page.$eval('.code', (x) => x.textContent).catch(() => null);
      check('passkey enrollment: the browser\'s POST is same-origin and the page shows the code', sameOriginPost('/passkey/enroll') && /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(code ?? ''), `${code} | ${JSON.stringify(lastPost('/passkey/enroll'))} | ${await body(page)}`);
      let enrolled = null;
      try { enrolled = passkeys.confirmEnrollment(token, { code, signer }); } catch (e) { enrolled = { error: e.message }; }
      check('passkey enrollment: the code the page showed completes it, signed with the owner key', enrolled?.proof?.via === 'owner' && passkeys.activeCredentials().length === 1, JSON.stringify(enrolled)?.slice(0, 200));

      // 5. approve once with the passkey
      const r5 = newReq();
      await page.goto(decisions.decisionLinks(r5.id).approve, { waitUntil: 'load' });
      check('approve link: the passkey button is offered', Boolean(await page.$('#pkbtn')));
      await submit('#pkbtn');
      const st5 = getApprovalRecord(r5.id);
      check('approve with the passkey: approved in the browser, from a same-origin POST, proof via passkey', /Approved/.test(await body(page)) && st5?.status === 'approved' && st5?.proof?.via === 'passkey' && sameOriginPost('/decide'), `${await body(page)} | ${st5?.status} ${st5?.proof?.via} | ${JSON.stringify(lastPost('/decide'))}`);
      check('approve with the passkey: used once with the exact parameters', consume(r5.id, r5.params) === null);

      check('no script error or CSP violation on the decision pages', errors.length === 0, errors.slice(0, 3).join(' | '));

      // 6. a form on another site posting a Deny link's token, after the owner opened that link
      const r6 = newReq();
      const deny6 = decisions.decisionLinks(r6.id).deny;
      await page.goto(deny6, { waitUntil: 'load' });
      await Promise.all([page.waitForNavigation({ waitUntil: 'load', timeout: 30_000 }), page.goto(`${E}/?t=${encodeURIComponent(new URL(deny6).searchParams.get('t'))}`)]).catch(() => {});
      await page.waitForFunction(() => /Nothing decided/.test(document.body?.innerText ?? ''), { timeout: 15_000 }).catch(() => {});
      const x6 = lastPost('/decide');
      check('cross-site form: refused (the browser says cross-site), the request stays pending', x6.site === 'cross-site' && /Nothing decided/.test(await body(page)) && getApproval(r6.id).status === 'pending', `${JSON.stringify(x6)} | ${await body(page)} | ${getApproval(r6.id).status}`);

      await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
    } finally { await browser.close(); }
  });
} catch (e) {
  check('browser run', false, String(e.stack || e).split('\n').slice(0, 3).join(' '));
} finally {
  srv.close(); evil.close();
  const v = policy.verifyLedger();
  check('the ledger verifies after the browser run', v.ok, v.error || '');
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
