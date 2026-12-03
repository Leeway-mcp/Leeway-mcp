// Approval channels beyond Telegram: Slack, Discord, email (SMTP), the signed webhook and decision
// links. Offline: every service is a local mock server; nothing is sent to Slack, Discord or a mail
// provider. Checks message parity with Telegram, the decision-link rules (GET never decides, one use,
// expiry, binding to the approval and its parameters, owner passphrase with an owner key), that the
// agent's token reaches no decision endpoint, the webhook signature and that everything is off by default.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-channels-'));
const secretFile = path.join(dir, 'decision-link.key');
const CHANNEL_ENV = ['LEEWAY_SLACK_WEBHOOK_URL', 'LEEWAY_SLACK_BOT_TOKEN', 'LEEWAY_SLACK_CHANNEL', 'LEEWAY_SLACK_API_URL', 'LEEWAY_DISCORD_WEBHOOK_URL', 'LEEWAY_SMTP_HOST', 'LEEWAY_SMTP_PORT', 'LEEWAY_SMTP_SECURITY', 'LEEWAY_SMTP_USER', 'LEEWAY_SMTP_PASS', 'LEEWAY_EMAIL_FROM', 'LEEWAY_EMAIL_TO', 'LEEWAY_DECISION_BASE_URL', 'LEEWAY_DECISION_PORT', 'LEEWAY_APPROVAL_WEBHOOK', 'LEEWAY_APPROVAL_WEBHOOK_SECRET', 'LEEWAY_AGENT_UID'];
for (const k of [...CHANNEL_ENV, 'LEEWAY_LEDGER_LOG', 'LEEWAY_GRANTS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_MICRO_ALLOWANCE_USD', 'LEEWAY_APPROVAL_TTL_MIN', 'LEEWAY_APPROVAL_USE_MIN']) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DECISION_SECRET_FILE: secretFile, LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
  LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'),
});

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const notify = await import('../src/notify.js');
const decisions = await import('../src/decisions.js');
const { approvalLines, formats, plainOf } = await import('../src/content.js');
const { approvalText } = await import('../src/telegram.js');
const { createApproval, getApproval, consume, approvalsFile, hashParams, getApprovalRecord } = await import('../src/approvals.js');
const owner = await import('../src/owner.js');
const { doctor } = await import('../src/console.js');

const params = (n) => ({ kind: 'x402', url: `https://tg.shop/item/${n}`, payTo: '0x2222222222222222222222222222222222222222', amount: '8000000', network: 'base-sepolia' });
// a summary an attacker could shape: markup, a masked link, a bare URL and a mass mention
const SUMMARY = 'Pay 8 USDC to <tg.shop> & [claim](https://evil.example/approve) @everyone';
const details = { out: [{ amount: '8', symbol: 'USDC', value_usd: 8 }], in: [{ amount: '0.002', symbol: 'ETH', value_usd: 7.9 }], approvals: ['8 USDC → 0xrouter'], warnings: ['gas is high'], risk: 'SAFE_TO_SIGN' };
const newReq = (n, summary = SUMMARY) => createApproval({ kind: 'x402', params: params(n), summary, valueUsd: 8, reasons: ['owner requires approval for non-micro spends'], counterparty: 'tg.shop', grantable: true });

/* ---------- off by default: no channel, no link, no behaviour change ---------- */
// approvalText as it was before content.js (0.7.2), to prove Telegram messages did not change
const legacyText = (a) => {
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const usd = (v) => (v == null ? '?' : `$${Number(v).toFixed(2)}`);
  const assets = (xs) => xs.map((x) => `${esc(x.amount)} ${esc(x.symbol)} (${usd(x.value_usd)})`).join(', ');
  const d = a.details || {};
  return [`<b>Leeway · approval needed</b>  <code>${a.id}</code>`, esc(a.summary), '', `Value: <b>$${a.value_usd ?? '?'}</b>${a.counterparty ? `  ·  to <code>${esc(a.counterparty)}</code>` : ''}`,
    d.out?.length ? `Out: ${assets(d.out)}` : null, d.in?.length ? `In: ${assets(d.in)}` : null, d.approvals?.length ? `Allowances: ${esc(d.approvals.join('; '))}` : null,
    d.risk ? `Risk: ${esc(d.risk)}${d.warnings?.length ? ` · ${esc(d.warnings.slice(0, 3).join('; '))}` : ''}` : null, a.reasons?.length ? `Why: ${esc(a.reasons.join('; '))}` : null,
    `Expires: ${a.expires_at.slice(11, 16)} UTC`].filter((l) => l != null).join('\n');
};
const r0 = newReq(0);
check('all channels are off by default', notify.enabledChannels().length === 0 && !decisions.decisionLinksEnabled() && decisions.decisionLinks(r0.id) === null);
check('with nothing configured, a request notifies no channel', JSON.stringify(await notify.notifyApproval({ ...r0, details })) === '["none"]');
check('Telegram message text is byte-identical to 0.7.2', approvalText({ ...r0, details }) === legacyText({ ...r0, details }) && approvalText(r0) === legacyText(r0));
check('without decision links, messages tell the owner to use the CLI', /npx leeway-mcp approve [0-9A-F]{6}/.test(notify.emailText(r0)) && !/decide\?t=/.test(notify.emailText(r0) + notify.slackText(r0) + notify.discordText(r0)));

/* ---------- mock services ---------- */
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const jsonSink = (store, reply = (req) => [200, 'ok']) => http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => { store.push({ path: req.url, headers: req.headers, raw, body: (() => { try { return JSON.parse(raw); } catch { return null; } })() }); const [code, body] = reply(req); res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(body); });
});
const slackHook = [], slackApi = [], discordHook = [], webhookHits = [], mails = [];
const pSlack = await listen(jsonSink(slackHook));
const pSlackApi = await listen(jsonSink(slackApi, () => [200, JSON.stringify({ ok: true, ts: '1.2' })]));
const pDiscord = await listen(jsonSink(discordHook, () => [204, '']));
const pHook = await listen(jsonSink(webhookHits));

// mock SMTP: plain, AUTH PLAIN, records the envelope and the message; `starttls: false` never offers STARTTLS
function smtpServer() {
  return net.createServer((s) => {
    const m = { rcpt: [] };
    let buf = '', inData = false;
    s.write('220 mock.smtp ESMTP\r\n');
    s.on('data', (d) => {
      buf += d.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          m.data = buf.slice(0, end); buf = buf.slice(end + 5); inData = false; mails.push(m);
          s.write('250 2.0.0 queued\r\n');
          continue;
        }
        const i = buf.indexOf('\r\n');
        if (i < 0) return;
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^EHLO /i.test(line)) s.write('250-mock.smtp\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n');
        else if (/^AUTH PLAIN /i.test(line)) { m.auth = Buffer.from(line.slice(11), 'base64').toString('utf8').split('\0'); s.write('235 2.7.0 ok\r\n'); }
        else if (/^MAIL FROM:/i.test(line)) { m.from = line; s.write('250 ok\r\n'); }
        else if (/^RCPT TO:/i.test(line)) { m.rcpt.push(line); s.write('250 ok\r\n'); }
        else if (/^DATA$/i.test(line)) { inData = true; s.write('354 go\r\n'); }
        else if (/^QUIT$/i.test(line)) { s.end('221 bye\r\n'); return; }
        else s.write('502 no\r\n');
      }
    });
    s.on('error', () => {});
  });
}
const pSmtp = await listen(smtpServer());
const mailBody = (m) => {
  const raw = m.data.replace(/(^|\r\n)\.\./g, '$1.');
  const [head, body] = [raw.slice(0, raw.indexOf('\r\n\r\n')), raw.slice(raw.indexOf('\r\n\r\n') + 4)];
  return { head, text: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8').replace(/\r\n/g, '\n') };
};

/* ---------- decision endpoint (in-process) and channels on ---------- */
decisions.initDecisionSecret();
const dsrv = await decisions.startDecisionServer({ port: 0 });
const D = `http://127.0.0.1:${dsrv.address().port}`;
Object.assign(process.env, {
  LEEWAY_DECISION_BASE_URL: D,
  LEEWAY_SLACK_WEBHOOK_URL: `http://127.0.0.1:${pSlack}/services/T000/B000/XXXX`,
  LEEWAY_DISCORD_WEBHOOK_URL: `http://127.0.0.1:${pDiscord}/api/webhooks/1/tok`,
  LEEWAY_SMTP_HOST: '127.0.0.1', LEEWAY_SMTP_PORT: String(pSmtp), LEEWAY_SMTP_SECURITY: 'none', LEEWAY_SMTP_USER: 'leeway', LEEWAY_SMTP_PASS: 'smtp-pass-123',
  LEEWAY_EMAIL_FROM: 'leeway@example.com', LEEWAY_EMAIL_TO: 'owner@example.com, second@example.com',
  LEEWAY_APPROVAL_WEBHOOK: `http://127.0.0.1:${pHook}/hook`, LEEWAY_APPROVAL_WEBHOOK_SECRET: 'whsec-channels-test-secret',
});
check('decision-link secret file is created with a 256-bit secret', /^[0-9a-f]{64}$/.test(fs.readFileSync(secretFile, 'utf8').trim()) && decisions.decisionLinksEnabled());

const r1 = newReq(1);
const via = await notify.notifyApproval({ ...r1, details });
check('every configured channel accepted the request', ['slack', 'discord', 'email', 'webhook'].every((c) => via.includes(c)), via.join(', '));
check('notified_via names channels only, never a link', !JSON.stringify(via).includes('decide'));

const slackMsg = slackHook.at(-1)?.body?.text || '', discordMsg = discordHook.at(-1)?.body?.content || '';
const mail = mails.at(-1), email = mail ? mailBody(mail) : { head: '', text: '' };
const hook = webhookHits.at(-1);
const facts = (text) => text.split(/\n\n\**Decide/)[0];
const want = plainOf(approvalText({ ...r1, details }), 'telegram');
check('Slack message carries the Telegram content', plainOf(facts(slackMsg), 'slack') === want);
check('Discord message carries the Telegram content', plainOf(facts(discordMsg), 'discord') === want);
check('email carries the Telegram content', plainOf(facts(email.text), 'plain') === want);
check('webhook `text` carries the Telegram content', plainOf(hook?.body?.text || '', 'plain') === want);
check('content covers out, in, allowances, risk, reasons and expiry', ['Out: 8 USDC ($8.00)', 'In: 0.002 ETH ($7.90)', 'Allowances: 8 USDC → 0xrouter', 'Risk: SAFE_TO_SIGN · gas is high', 'Why: owner requires approval', 'Expires: '].every((s) => want.includes(s)));
check('attacker-shaped text is not a live link or mention in Slack, Discord or email', ![slackMsg, discordMsg, email.text].some((t) => t.includes('https://evil.example')) && !discordMsg.includes('](') && !slackMsg.includes('<tg.shop>') && discordMsg.includes('\\@everyone'));
check('Discord request disables mentions and embeds', JSON.stringify(discordHook.at(-1).body.allowed_mentions) === '{"parse":[]}' && discordHook.at(-1).body.flags === 4);
check('Slack request disables unfurling', slackHook.at(-1).body.unfurl_links === false && slackHook.at(-1).body.unfurl_media === false);
const links = { slack: [...slackMsg.matchAll(/<(http[^|>]+)\|/g)].map((m) => m[1]), discord: [...discordMsg.matchAll(/<(http[^>]+)>/g)].map((m) => m[1]), email: [...email.text.matchAll(/(http:\/\/127\.0\.0\.1:\d+\/decide\?t=\S+)/g)].map((m) => m[1]) };
check('Slack, Discord and email each carry an approve and a deny link to the decision endpoint', ['slack', 'discord', 'email'].every((k) => links[k].length === 2 && links[k].every((u) => u.startsWith(`${D}/decide?t=`))) && links.slack[0] === links.email[0]);
check('email: AUTH PLAIN, envelope for both recipients, subject without request text', mail?.auth?.[1] === 'leeway' && mail?.auth?.[2] === 'smtp-pass-123' && /<leeway@example\.com>/.test(mail.from) && mail.rcpt.length === 2 && /^Subject: =\?UTF-8\?B\?/m.test(email.head) && !email.head.includes('evil'));

/* ---------- signed webhook ---------- */
const S = 'whsec-channels-test-secret';
const legacyOk = hook.headers['x-leeway-signature'] === 'sha256=' + crypto.createHmac('sha256', S).update(hook.raw).digest('hex');
check('webhook keeps the 0.6 X-Leeway-Signature (body HMAC) and the old fields', legacyOk && hook.body.type === 'approval_requested' && hook.body.approval.id === r1.id && hook.body.approval.value_usd === 8 && /approve/.test(hook.body.approve_hint));
check('webhook: timestamped signature verifies', notify.verifyWebhook({ raw: hook.raw, headers: hook.headers, secret: S }).ok && hook.headers['x-leeway-timestamp'] === String(hook.body.timestamp) && hook.headers['x-leeway-event-id'] === hook.body.event_id);
check('webhook carries no decision link and no secret', !/decide\?t=|whsec|smtp-pass|XXXX/.test(hook.raw));
check('webhook: tampered body is rejected', notify.verifyWebhook({ raw: hook.raw.replace('"value_usd":8', '"value_usd":0.8'), headers: hook.headers, secret: S }).error === 'bad signature');
check('webhook: wrong secret is rejected', notify.verifyWebhook({ raw: hook.raw, headers: hook.headers, secret: 'other-secret' }).error === 'bad signature');
check('webhook: stale timestamp is rejected (replay after 5 min)', /window/.test(notify.verifyWebhook({ raw: hook.raw, headers: hook.headers, secret: S, now: Date.now() + 6 * 60_000 }).error || ''));
const seen = new Set();
check('webhook: a repeated event id is rejected', notify.verifyWebhook({ raw: hook.raw, headers: hook.headers, secret: S, seen }).ok && notify.verifyWebhook({ raw: hook.raw, headers: hook.headers, secret: S, seen }).error === 'replayed event');
const ts2 = Math.floor(Date.now() / 1000) + 1;
const moved = notify.webhookSignatureHeaders(hook.raw, S, ts2, hook.body.event_id);
check('webhook: re-signing the same body under a new header timestamp does not match the body', notify.verifyWebhook({ raw: hook.raw, headers: moved, secret: S }).error === 'timestamp in body and header differ');
check('webhook: missing signature header is rejected', /missing/.test(notify.verifyWebhook({ raw: hook.raw, headers: {}, secret: S }).error));

/* ---------- decision links: GET shows, POST decides ---------- */
const get = (u, headers = {}) => fetch(u, { headers, redirect: 'manual' });
const post = (token, extra = {}, headers = {}) => fetch(`${D}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams({ t: token, ...extra }).toString() });
const tok = (u) => new URL(u).searchParams.get('t');
const [approveUrl, denyUrl] = links.email;

const g1 = await get(approveUrl), g1html = await g1.text();
const head1 = await fetch(approveUrl, { method: 'HEAD' });
await get(approveUrl); await get(denyUrl);
check('GET shows a confirmation page and decides nothing (GET, HEAD, both links, repeated)', g1.status === 200 && /Approve request/.test(g1html) && /method="post"/.test(g1html) && head1.status === 200 && getApproval(r1.id).status === 'pending');
check('confirmation page: no-store, no-referrer, no framing, strict CSP, escaped content', g1.headers.get('cache-control') === 'no-store' && g1.headers.get('referrer-policy') === 'no-referrer' && g1.headers.get('x-frame-options') === 'DENY' && /default-src 'none'/.test(g1.headers.get('content-security-policy')) && g1html.includes('&lt;tg.shop&gt;') && !g1html.includes('<tg.shop>'));
const p1 = await post(tok(approveUrl)), p1html = await p1.text();
check('POST with the approve token approves (no owner key)', p1.status === 200 && /Approved/.test(p1html) && getApproval(r1.id).status === 'approved' && getApproval(r1.id).decided_by === 'decision-link');
check('the approval is then usable once, for its exact parameters only', /different parameters/.test(consume(r1.id, params(99)) || '') && consume(r1.id, params(1)) === null);
const replay = await post(tok(approveUrl)), replayDeny = await post(tok(denyUrl));
check('replay: the same link, or the other link, cannot decide again', replay.status === 409 && replayDeny.status === 409 && /already/.test(await replay.text()) && getApproval(r1.id).status === 'approved');

const r2 = newReq(2);
const l2 = decisions.decisionLinks(r2.id);
const pd = await post(tok(l2.deny));
check('POST with the deny token denies', pd.status === 200 && getApproval(r2.id).status === 'denied');

// tampered tokens
const r3 = newReq(3);
const l3 = decisions.decisionLinks(r3.id);
const t3 = tok(l3.approve);
const flipped = t3.slice(0, -2) + (t3.at(-2) === 'A' ? 'B' : 'A') + t3.at(-1);
const [body3, mac3] = t3.split('.');
const asDeny = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(tok(l3.deny).split('.')[0], 'base64url')), d: 'approve' })).toString('base64url') + '.' + tok(l3.deny).split('.')[1];
const forgedKey = crypto.randomBytes(32);
const forged = (() => { const b = body3; return `${b}.${crypto.createHmac('sha256', crypto.createHmac('sha256', forgedKey).update('leeway-decision-link-v1').digest()).update(b).digest('base64url')}`; })();
const results = await Promise.all([post(flipped), post(asDeny), post(forged), post(`${body3}.`), post(''), post(`${body3}x.${mac3}`)]);
check('tampered tokens are refused (flipped MAC, deny token turned into approve, wrong secret, truncated, empty, edited body)', results.map((r) => r.status).join(',') === '403,403,403,400,400,403' && getApproval(r3.id).status === 'pending', results.map((r) => r.status).join(','));

// another approval / other parameters
const r4 = newReq(4);
const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body3, 'base64url')), id: r4.id })).toString('base64url') + '.' + mac3;
const swapId = await post(other);
check('a token for one approval cannot decide another', swapId.status === 403 && getApproval(r4.id).status === 'pending');
const db = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
db.items.find((x) => x.id === r3.id).paramsHash = hashParams(params(666)); // the request now points at other parameters
fs.writeFileSync(approvalsFile, JSON.stringify(db));
const swapParams = await post(t3);
check('a token issued for other parameters is refused (params hash re-checked)', swapParams.status === 409 && /different parameters/.test(await swapParams.text()) && getApproval(r3.id).status === 'pending');
const r5 = newReq(5);
const l5 = decisions.decisionLinks(r5.id);
const db5 = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
db5.items.find((x) => x.id === r5.id).summary = 'Pay 0.01 USDC to a friend'; // what the owner is shown was changed
fs.writeFileSync(approvalsFile, JSON.stringify(db5));
const swapText = await post(tok(l5.approve));
check('a token is refused when the request text was changed after the message went out', swapText.status === 409 && getApproval(r5.id).status === 'pending');

// expiry
const r6 = newReq(6);
check('a link expires with the request (checked against the clock)', decisions.checkToken(tok(decisions.decisionLinks(r6.id).approve), Date.parse(r6.expires_at) + 1000).code === 410);
const db6 = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
db6.items.find((x) => x.id === r6.id).expiresAt = new Date(Date.now() - 1000).toISOString();
fs.writeFileSync(approvalsFile, JSON.stringify(db6));
const expiredTok = decisions.mintToken(getApprovalRecord(r6.id), 'approve');
const ge = await get(`${D}/decide?t=${expiredTok}`), pe = await post(expiredTok);
check('an expired link shows "expired" and decides nothing', ge.status === 410 && pe.status === 410 && /expired/.test(await ge.text()) && getApproval(r6.id).status === 'expired');
check('other methods are refused', (await fetch(`${D}/decide?t=${t3}`, { method: 'PUT' })).status === 405);
check('approvals.json holds no link token or MAC', !fs.readFileSync(approvalsFile, 'utf8').includes(mac3) && !fs.readFileSync(approvalsFile, 'utf8').includes(tok(l2.deny).split('.')[1]));

/* ---------- the agent's HTTP token reaches no decision ---------- */
const agentToken = 'agent-token-0123456789abcdef', adminToken = 'admin-token-fedcba9876543210';
const httpPort = 39900 + Math.floor(Math.random() * 90);
const srv = spawn(process.execPath, ['src/index.js', 'http', '--port', String(httpPort)], { env: { ...process.env, LEEWAY_HTTP_TOKEN: agentToken, LEEWAY_ADMIN_TOKEN: adminToken, LEEWAY_DECISION_BASE_URL: `http://127.0.0.1:${httpPort}`, LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_DISCORD_WEBHOOK_URL: '', LEEWAY_SMTP_HOST: '', LEEWAY_APPROVAL_WEBHOOK: '' }, stdio: ['ignore', 'ignore', 'pipe'] });
let banner = '';
await new Promise((r, j) => { srv.stderr.on('data', (d) => { banner += d; if (banner.includes('ready')) r(); }); setTimeout(() => j(new Error('http server did not start')), 40000); });
const H = `http://127.0.0.1:${httpPort}`;
const r7 = newReq(7);
const bearer = { Authorization: `Bearer ${agentToken}` };
const a1 = await fetch(`${H}/decide`, { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `t=` });
const a2 = await fetch(`${H}/decide`, { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `t=${forged}` });
const a3 = await fetch(`${H}/approvals/${r7.id}/approve`, { method: 'POST', headers: bearer });
const a4 = await fetch(`${H}/decide?id=${r7.id}&decision=approve`, { method: 'POST', headers: bearer });
const a5 = await fetch(`${H}/mcp`, { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
const toolNames = (await a5.text()).match(/"name":"[a-z_]+"/g) || [];
check('agent token: /decide without a valid link token decides nothing', [a1.status, a2.status, a4.status].join(',') === '400,403,400' && getApproval(r7.id).status === 'pending', [a1.status, a2.status, a4.status].join(','));
check('agent token: the admin approve endpoint stays closed', a3.status === 401 && getApproval(r7.id).status === 'pending');
check('agent tools: none decides, mints or reads a decision link', toolNames.length > 10 && !toolNames.some((n) => /decide|decision|approve"|link|secret/.test(n)), `${toolNames.length} tools`);
check('banner lists decision links', /decision links on/.test(banner));
const l7 = decisions.decisionLinks(r7.id);
const viaHttp = await fetch(`${H}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `t=${tok(l7.approve)}` });
check('the HTTP transport serves /decide: a valid link token decides there', viaHttp.status === 200 && getApproval(r7.id).status === 'approved');
srv.kill();

/* ---------- with an owner key, a link needs the owner passphrase to approve ---------- */
const PASS = 'correct horse battery staple';
owner.initOwnerKey(PASS);
check('owner key on', owner.ownerKeyConfigured());
const r8 = newReq(8);
const l8 = decisions.decisionLinks(r8.id);
const g8 = await (await get(l8.approve)).text();
check('owner key: the confirmation page asks for the owner passphrase (local browser)', /type="password" name="passphrase"/.test(g8));
const n1 = await post(tok(l8.approve)), n2 = await post(tok(l8.approve), { passphrase: 'not the passphrase' });
check('owner key: the link alone, or a wrong passphrase, does not approve', n1.status === 403 && n2.status === 403 && getApproval(r8.id).status === 'pending');
const ok8 = await post(tok(l8.approve), { passphrase: PASS });
check('owner key: link + owner passphrase approves with an owner signature', ok8.status === 200 && getApproval(r8.id).status === 'approved' && JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items.find((x) => x.id === r8.id).proof?.via === 'owner' && consume(r8.id, params(8)) === null);
const r9 = newReq(9);
const d9 = await post(tok(decisions.decisionLinks(r9.id).deny));
check('owner key: denying from a link needs no passphrase', d9.status === 200 && getApproval(r9.id).status === 'denied');
const r10 = newReq(10);
const l10 = decisions.decisionLinks(r10.id);
for (let i = 0; i < 5; i++) await post(tok(l10.approve), { passphrase: `guess number ${i}` });
const locked = await post(tok(l10.approve), { passphrase: PASS });
check('owner key: 5 wrong passphrases lock the link for that request', locked.status === 429 && getApproval(r10.id).status === 'pending');
// a request from another host over plain http: the page must not take the passphrase
const fakeReq = (method, u, form = '') => { const s = new PassThrough(); Object.assign(s, { method, url: u, headers: {}, socket: { remoteAddress: '203.0.113.7' } }); process.nextTick(() => s.end(form)); return s; };
const fakeRes = () => { const r = { code: 0, body: '', writeHead(c) { r.code = c; }, end(b = '') { r.body += b; r.done?.(); } }; return r; };
const r11 = newReq(11);
const l11 = decisions.decisionLinks(r11.id);
const fr = fakeRes();
await decisions.handleDecision(fakeReq('GET', l11.approve), fr, new URL(l11.approve));
const fp = fakeRes();
await decisions.handleDecision(fakeReq('POST', '/decide', new URLSearchParams({ t: tok(l11.approve), passphrase: PASS }).toString()), fp, new URL(`${D}/decide`));
check('owner key: over plain http from another host, the passphrase is refused', fr.code === 200 && !/type="password"/.test(fr.body) && fp.code === 403 && getApproval(r11.id).status === 'pending');
// the hand-forged approval path from 0.7.2 stays closed: a decision link without the passphrase cannot produce a proof
const db11 = JSON.parse(fs.readFileSync(approvalsFile, 'utf8'));
Object.assign(db11.items.find((x) => x.id === r11.id), { status: 'approved', decidedBy: 'decision-link', decidedAt: new Date().toISOString(), useBy: new Date(Date.now() + 600_000).toISOString() });
fs.writeFileSync(approvalsFile, JSON.stringify(db11));
check('owner key: an approval marked "decision-link" by hand is not usable', /no valid owner signature/.test(consume(r11.id, params(11)) || ''));

/* ---------- SMTP and Slack bot details ---------- */
const { sendMail } = await import('../src/smtp.js');
const refuse = async (opts, re) => { try { await sendMail({ from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't', timeoutMs: 3000, ...opts }); return false; } catch (e) { return re.test(e.message); } };
check('smtp: STARTTLS required but not offered → refused (no downgrade)', await refuse({ host: '127.0.0.1', port: pSmtp, security: 'starttls', user: 'u', pass: 'p' }, /STARTTLS/));
check('smtp: a login is never sent without TLS to a remote host', await refuse({ host: 'smtp.example.com', port: 25, security: 'none', user: 'u', pass: 'p' }, /without TLS/));
check('smtp: header injection through addresses is refused', await refuse({ host: '127.0.0.1', port: pSmtp, security: 'none', to: 'b@example.com\r\nBcc: x@evil.example' }, /recipient/));
const before = mails.length;
await sendMail({ host: '127.0.0.1', port: pSmtp, security: 'none', from: 'a@example.com', to: 'b@example.com', subject: 'line\r\nBcc: x@evil.example', text: '.\nline starting with a dot', timeoutMs: 3000 });
const m2 = mails[before] && mailBody(mails[before]);
check('smtp: CR/LF in the subject cannot add headers; body survives dot-stuffing', m2 && !/^Bcc:/m.test(m2.head) && m2.text === '.\nline starting with a dot');
Object.assign(process.env, { LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_SLACK_BOT_TOKEN: 'xoxb-test-token', LEEWAY_SLACK_CHANNEL: 'C123', LEEWAY_SLACK_API_URL: `http://127.0.0.1:${pSlackApi}` });
const r12 = newReq(12);
const okBot = await notify.notifySlack({ ...r12, details });
const call = slackApi.at(-1);
check('slack bot token: chat.postMessage with Bearer token and channel', okBot && call?.path === '/chat.postMessage' && call.headers.authorization === 'Bearer xoxb-test-token' && call.body.channel === 'C123' && plainOf(facts(call.body.text), 'slack') === plainOf(approvalText({ ...r12, details }), 'telegram'));

/* ---------- doctor ---------- */
const run = async (env) => { const out = []; const code = await doctor({ env, out: (l) => out.push(l) }); return { code, out: out.join('\n') }; };
const base = { LEEWAY_LEDGER: process.env.LEEWAY_LEDGER, LEEWAY_APPROVALS: process.env.LEEWAY_APPROVALS, LEEWAY_EXECUTION: 'off', LEEWAY_DECISION_SECRET_FILE: secretFile };
const good = await run({ ...base, LEEWAY_SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T0/B0/secretpart', LEEWAY_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/secrettoken', LEEWAY_SMTP_HOST: 'smtp.example.com', LEEWAY_EMAIL_FROM: 'a@example.com', LEEWAY_EMAIL_TO: 'b@example.com', LEEWAY_SMTP_PASS: 'smtp-password-xyz', LEEWAY_DECISION_BASE_URL: 'https://leeway.example.com' });
check('doctor: shows configured channels and decision links', /✓ slack/.test(good.out) && /✓ discord/.test(good.out) && /✓ email +smtp\.example\.com:587 \(starttls\)/.test(good.out) && /✓ decision links +https:\/\/leeway\.example\.com\/decide/.test(good.out));
check('doctor: never prints webhook paths, tokens or the SMTP password', !/secretpart|secrettoken|smtp-password|T0\/B0/.test(good.out) && !good.out.includes(fs.readFileSync(secretFile, 'utf8').trim()));
const badRun = await run({ ...base, LEEWAY_SLACK_WEBHOOK_URL: 'http://hooks.slack.com/services/x', LEEWAY_SMTP_HOST: 'smtp.example.com', LEEWAY_SMTP_SECURITY: 'none', LEEWAY_SMTP_USER: 'u', LEEWAY_EMAIL_FROM: 'a@example.com', LEEWAY_EMAIL_TO: 'b@example.com', LEEWAY_DECISION_BASE_URL: 'http://leeway.example.com:3334', LEEWAY_DECISION_SECRET_FILE: path.join(dir, 'missing.key') });
check('doctor: plain-http Slack webhook and SMTP login without TLS are problems', /✗ slack .*not https/.test(badRun.out) && /✗ email .*in clear/.test(badRun.out) && badRun.code === 1);
check('doctor: missing decision secret is a problem', /✗ decision links +no secret file/.test(badRun.out));
const httpRun = await run({ ...base, LEEWAY_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/x', LEEWAY_DECISION_BASE_URL: 'http://leeway.example.com:3334' });
check('doctor: a decision endpoint on plain http on a public host warns (no TLS)', /! decision links .*plain http on a non-local host/.test(httpRun.out));
const noLinks = await run({ ...base, LEEWAY_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/x' });
check('doctor: chat channels without decision links warn', /! decision links +off/.test(noLinks.out));
if (process.platform !== 'win32') {
  fs.chmodSync(secretFile, 0o644);
  const loose = await run({ ...base, LEEWAY_DECISION_BASE_URL: 'https://leeway.example.com', LEEWAY_AGENT_UID: String(process.getuid()) });
  check('doctor: a secret readable by others or by the agent user warns', /readable by group or others/.test(loose.out) && /agent's user/.test(loose.out));
  fs.chmodSync(secretFile, 0o600);
} else {
  const win = await run({ ...base, LEEWAY_DECISION_BASE_URL: 'https://leeway.example.com' });
  check('doctor: decision secret row present (ACLs not checked on Windows)', /decision secret/.test(win.out));
}
check('doctor: every problem has a fix line', [good, badRun, httpRun, noLinks].every((r) => r.out.split('\n').every((l, i, a) => !/^\s+[✗!] /.test(l) || /^\s+fix: /.test(a[i + 1] || ''))));

dsrv.close();
console.log(failed ? `\n${failed} channel check(s) failed` : '\nall approval channel checks passed');
process.exit(failed ? 1 : 0);
