// Approval channels beyond Telegram: Slack, Discord, email (SMTP), the signed webhook and decision links. Offline:
// every service is a local mock server; nothing is sent to Slack, Discord or a mail provider.
// Covers: message parity with Telegram (agent line included); the decision-link rules (GET never decides, CSRF pair and
// same-origin POST, a typed code or the owner passphrase to approve, single use even after approvals.json is rolled
// back, short lifetime, HMAC binding to the approval, its paramsHash, its agent and its text, re-checked under the
// lock); team mode (links can only deny: never a vote, never a key vote under via:key; quorum and agent lines); the SSRF guard on outbound webhooks (https only, private addresses,
// DNS answers, redirects); that no secret is ever logged; radar events on the new channels; the config file's
// classification of every channel key; that the agent's token reaches no decision; the webhook signature; doctor.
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
const CHANNEL_ENV = ['LEEWAY_SLACK_WEBHOOK_URL', 'LEEWAY_SLACK_BOT_TOKEN', 'LEEWAY_SLACK_CHANNEL', 'LEEWAY_SLACK_API_URL', 'LEEWAY_DISCORD_WEBHOOK_URL', 'LEEWAY_SMTP_HOST', 'LEEWAY_SMTP_PORT', 'LEEWAY_SMTP_SECURITY', 'LEEWAY_SMTP_USER', 'LEEWAY_SMTP_PASS', 'LEEWAY_EMAIL_FROM', 'LEEWAY_EMAIL_TO', 'LEEWAY_DECISION_BASE_URL', 'LEEWAY_DECISION_PORT', 'LEEWAY_DECISION_HOST', 'LEEWAY_APPROVAL_WEBHOOK', 'LEEWAY_APPROVAL_WEBHOOK_SECRET', 'LEEWAY_AGENT_UID', 'LEEWAY_WEBHOOK_ALLOW_LOOPBACK', 'LEEWAY_APPROVERS', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_QUORUM'];
for (const k of [...CHANNEL_ENV, 'LEEWAY_LEDGER_LOG', 'LEEWAY_GRANTS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_MICRO_ALLOWANCE_USD', 'LEEWAY_APPROVAL_TTL_MIN', 'LEEWAY_APPROVAL_USE_MIN', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_POLICY_FILE']) delete process.env[k];
Object.assign(process.env, {
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DECISION_SECRET_FILE: secretFile, LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
  LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_CONFIG: 'none',
  LEEWAY_DECISION_LINK_TTL_MIN: '5', // links live 5 minutes, approvals 15: the shorter one wins
  // the decision-link checks without an owner key (a typed code approves) and the team checks with unsigned approver
  // entries run in the mode the product requires for that since 1.3.0: the owner's explicit opt-out (owner.js). The
  // owner-key checks further down create a key, which then decides as before
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
});

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

// every line this process logs, to prove no secret is ever written to a log
const logged = [];
for (const k of ['log', 'error', 'warn', 'info']) { const orig = console[k].bind(console); console[k] = (...a) => { logged.push(a.map(String).join(' ')); orig(...a); }; }
const origStderr = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => { logged.push(String(chunk)); return origStderr(chunk, ...rest); };

const notify = await import('../src/notify.js');
const decisions = await import('../src/decisions.js');
const outbound = await import('../src/outbound.js');
const { approvalLines, formats, plainOf } = await import('../src/content.js');
const { approvalText } = await import('../src/telegram.js');
const { createApproval, getApproval, consume, approvalsFile, hashParams, getApprovalRecord, decide } = await import('../src/approvals.js');
const owner = await import('../src/owner.js');
const { doctor } = await import('../src/console.js');
const { mergeConfig, CHANNEL_ENV_ONLY } = await import('../src/configfile.js');
const ledgerLog = path.join(dir, 'ledger.jsonl');
const ledgerEntries = () => { try { return fs.readFileSync(ledgerLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

const params = (n) => ({ kind: 'x402', url: `https://tg.shop/item/${n}`, payTo: '0x2222222222222222222222222222222222222222', amount: '8000000', network: 'base-sepolia' });
// a summary an attacker could shape: markup, a masked link, a bare URL and a mass mention
const SUMMARY = 'Pay 8 USDC to <tg.shop> & [claim](https://evil.example/approve) @everyone';
const details = { out: [{ amount: '8', symbol: 'USDC', value_usd: 8 }], in: [{ amount: '0.002', symbol: 'ETH', value_usd: 7.9 }], approvals: ['8 USDC → 0xrouter'], warnings: ['gas is high'], risk: 'SAFE_TO_SIGN', onchain: 'funded by the owner spend permission' };
const newReq = (n, summary = SUMMARY, extra = {}) => createApproval({ kind: 'x402', params: params(n), summary, valueUsd: 8, reasons: ['owner requires approval for non-micro spends'], counterparty: 'tg.shop', grantable: true, ...extra });
const editStore = (id, fn) => { const db = JSON.parse(fs.readFileSync(approvalsFile, 'utf8')); fn(db.items.find((x) => x.id === id)); fs.writeFileSync(approvalsFile, JSON.stringify(db)); };

/* ---------- off by default: no channel, no link, no behaviour change ---------- */
const r0 = newReq(0);
check('all channels are off by default', notify.enabledChannels().length === 0 && !decisions.decisionLinksEnabled() && decisions.decisionLinks(r0.id) === null);
check('with nothing configured, a request notifies no channel', JSON.stringify(await notify.notifyApproval({ ...r0, details })) === '["none"]');
check('approval ids are 16 hex characters', /^[0-9A-F]{16}$/.test(r0.id));
check('without decision links, messages tell the owner to use the CLI', new RegExp(`npx leeway-mcp approve ${r0.id}`).test(notify.emailText(r0)) && !/decide\?t=/.test(notify.emailText(r0) + notify.slackText(r0) + notify.discordText(r0)));

/* ---------- mock services ---------- */
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const jsonSink = (store, reply = () => [200, 'ok']) => http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => { store.push({ path: req.url, headers: req.headers, raw, body: (() => { try { return JSON.parse(raw); } catch { return null; } })() }); const [code, body, headers = {}] = reply(req); res.writeHead(code, { 'Content-Type': 'application/json', ...headers }); res.end(body); });
});
const slackHook = [], slackApi = [], discordHook = [], webhookHits = [], mails = [], internal = [];
const pSlack = await listen(jsonSink(slackHook));
const pSlackApi = await listen(jsonSink(slackApi, () => [200, JSON.stringify({ ok: true, ts: '1.2' })]));
const pDiscord = await listen(jsonSink(discordHook, () => [204, '']));
const pHook = await listen(jsonSink(webhookHits));
const pInternal = await listen(jsonSink(internal)); // stands in for an internal service an attacker wants to reach
const pRedirect = await listen(jsonSink([], () => [302, '', { Location: `http://127.0.0.1:${pInternal}/admin` }]));

// mock SMTP: plain, AUTH PLAIN, records the envelope and the message; never offers STARTTLS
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
const SECRET_HEX = fs.readFileSync(secretFile, 'utf8').trim();
const dsrv = await decisions.startDecisionServer({ port: 0 });
const D = `http://127.0.0.1:${dsrv.address().port}`;
const SECRETS = { slackPath: 'T000/B000/XXXXslackpath', discordTok: 'discord-webhook-token-0123', smtpPass: 'smtp-pass-123-secret', hookSecret: 'whsec-channels-test-secret', bot: 'xoxb-test-token-secret-42' };
Object.assign(process.env, {
  LEEWAY_WEBHOOK_ALLOW_LOOPBACK: 'on', // the mocks listen on 127.0.0.1 over plain http
  LEEWAY_DECISION_BASE_URL: D,
  LEEWAY_SLACK_WEBHOOK_URL: `http://127.0.0.1:${pSlack}/services/${SECRETS.slackPath}`,
  LEEWAY_DISCORD_WEBHOOK_URL: `http://127.0.0.1:${pDiscord}/api/webhooks/1/${SECRETS.discordTok}`,
  LEEWAY_SMTP_HOST: '127.0.0.1', LEEWAY_SMTP_PORT: String(pSmtp), LEEWAY_SMTP_SECURITY: 'none', LEEWAY_SMTP_USER: 'leeway', LEEWAY_SMTP_PASS: SECRETS.smtpPass,
  LEEWAY_EMAIL_FROM: 'leeway@example.com', LEEWAY_EMAIL_TO: 'owner@example.com, second@example.com',
  LEEWAY_APPROVAL_WEBHOOK: `http://127.0.0.1:${pHook}/hook`, LEEWAY_APPROVAL_WEBHOOK_SECRET: SECRETS.hookSecret,
});
check('decision-link secret file is created with a 256-bit secret', /^[0-9a-f]{64}$/.test(SECRET_HEX) && decisions.decisionLinksEnabled());

const r1 = newReq(1, SUMMARY, { agentId: 'alpha-1', agentName: 'Alpha bot' });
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
check('content covers the agent, out, in, allowances, on-chain, risk, reasons and expiry', ['Agent: Alpha bot (alpha-1)', 'Out: 8 USDC ($8.00)', 'In: 0.002 ETH ($7.90)', 'Allowances: 8 USDC → 0xrouter', 'On-chain: funded by', 'Risk: SAFE_TO_SIGN · gas is high', 'Why: owner requires approval', 'Expires: '].every((s) => want.includes(s)));
const long = { ...r1, summary: 'S'.repeat(5000), reasons: Array.from({ length: 40 }, (_, i) => `reason ${i} ${'r'.repeat(400)}`), details: { ...details, warnings: Array.from({ length: 20 }, () => 'w'.repeat(500)) } };
check('long request text is bounded like Telegram (same per-field caps)', approvalLines(long).join('\n').length < 3000 && plainOf(approvalLines(long, formats.plain).join('\n'), 'plain') === plainOf(approvalText(long), 'telegram'));
// red team 1.8.0, P3-2: an agent-chosen payee or summary with a bidi override or a zero-width character is shown escaped
// (\uXXXX, as the CLI shows it) on every channel, never raw (it would reorder what the owner reads) or dropped (Telegram
// showed `0xdead…beef<U+200B>` as the clean address)
{
  const RAW = /[\u0080-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u00ad]/;
  const bidi = { ...r1, kind: 'proxy_mcp', summary: 'MCP w/send: 3 USDC to \u202ehte.kilativ on base', counterparty: '\u202ehte.kilativ', reasons: ['payee \u2066x\u2069 \u0085y'], details: { ...details, warnings: ['w\u00ad'] } };
  const strip = (t) => t.replace(/\u200b(?=[.\/])|(?<=:)\u200b/g, ''); // the zero-width space defang adds to break links
  const texts = { slack: notify.slackText(bidi, null), discord: notify.discordText(bidi, null), email: notify.emailText(bidi, null), plain: approvalLines(bidi, formats.plain).join('\n'), telegram: approvalText(bidi) };
  check('P3-2: payee and summary bidi / zero-width / C1 characters are escaped on Slack, Discord, email, the decision page and Telegram, never raw', Object.values(texts).every((t) => !RAW.test(strip(t))), JSON.stringify(Object.fromEntries(Object.entries(texts).map(([k, t]) => [k, (strip(t).match(RAW) ?? []).map((c) => c.codePointAt(0).toString(16))]))));
  check('P3-2: … and shown, not dropped: \\u202e in the summary and the counterparty, \\u2066 in the reasons, on every channel', Object.values(texts).every((t) => (t.match(/\\{1,2}u202e/g) ?? []).length >= 2 && /\\{1,2}u2066/.test(t)), JSON.stringify(texts.telegram));
  const wh = notify.webhookBody(bidi).approval;
  check('re-test N7: the signed webhook escapes approval.summary and approval.counterparty too', !RAW.test(wh.summary + wh.counterparty) && /\\u202e/.test(wh.summary) && wh.counterparty === '\\u202ehte.kilativ', JSON.stringify({ s: wh.summary, c: wh.counterparty }));
  check('round 3 R3-7: the webhook escapes approval.reasons and approval.details.warnings too', !RAW.test(wh.reasons.join(' ') + wh.details.warnings.join(' ')) && /\\u2066/.test(wh.reasons.join(' ')) && /\\u00ad/.test(wh.details.warnings.join(' ')), JSON.stringify({ r: wh.reasons, w: wh.details.warnings }));
}
// red team 1.8.0 round 4, R4-2: an MCP spend whose asset Leeway could not read is counted at one dollar a unit for the
// limits, but no channel shows that count as its value (100 WETH by address read "Value: $100")
{
  const { approvalCard } = await import('../src/card.js');
  const assumed = { ...r1, kind: 'proxy_mcp', value_usd: 100, summary: 'MCP cbw/send: 100 (asset unknown) to 0x1111111111111111111111111111111111111111 on base', details: { out: [], in: [], approvals: [], warnings: [], value_unknown: true, value_counted_usd: 100 } };
  const texts = { slack: notify.slackText(assumed, null), discord: notify.discordText(assumed, null), email: notify.emailText(assumed, null), subject: notify.emailSubject(assumed), plain: approvalLines(assumed, formats.plain).join('\n'), telegram: approvalText(assumed) };
  check('round 4 R4-2: every channel shows the value as unknown, with what the limits counted, never "Value: $100"', Object.values(texts).map((t) => t.replace(/\\/g, '')).every((t) => /unknown \(counted as \$100\.00 for the limits\)/.test(t) && !/Value: (<b>|\*{1,2})?\$100/.test(t) && !/\(\$100\.00\)/.test(t)), JSON.stringify(texts).slice(0, 600));
  const wh = notify.webhookBody(assumed).approval;
  check('round 4 R4-2: the webhook gives value_usd null and value_unknown, with the count in details.value_counted_usd', wh.value_usd === null && wh.value_unknown === true && wh.details.value_counted_usd === 100, JSON.stringify({ v: wh.value_usd, u: wh.value_unknown, d: wh.details }).slice(0, 300));
  const card = approvalCard({ ...assumed, status: 'pending', expires_at: new Date(Date.now() + 600000).toISOString() });
  check('round 4 R4-2: the MCP Apps card shows no price, not $100 (and an unknown value is never $0 there)', card?.value_usd === null && approvalCard({ ...assumed, value_usd: 0, details: { value_unknown: true }, status: 'pending', expires_at: new Date(Date.now() + 600000).toISOString() })?.value_usd === null, JSON.stringify(card ?? null).slice(0, 300));
}
check('attacker-shaped text is not a live link or mention in Slack, Discord or email', ![slackMsg, discordMsg, email.text].some((t) => t.includes('https://evil.example')) && !discordMsg.includes('](') && !slackMsg.includes('<tg.shop>') && discordMsg.includes('\\@everyone'));
check('Discord request disables mentions and embeds', JSON.stringify(discordHook.at(-1).body.allowed_mentions) === '{"parse":[]}' && discordHook.at(-1).body.flags === 4);
check('Slack request disables unfurling', slackHook.at(-1).body.unfurl_links === false && slackHook.at(-1).body.unfurl_media === false);
const links = { slack: [...slackMsg.matchAll(/<(http[^|>]+)\|/g)].map((m) => m[1]), discord: [...discordMsg.matchAll(/<(http[^>]+)>/g)].map((m) => m[1]), email: [...email.text.matchAll(/(http:\/\/127\.0\.0\.1:\d+\/decide\?t=\S+)/g)].map((m) => m[1]) };
check('Slack, Discord and email each carry an approve and a deny link to the decision endpoint', ['slack', 'discord', 'email'].every((k) => links[k].length === 2 && links[k].every((u) => u.startsWith(`${D}/decide?t=`))));
check('email: AUTH PLAIN, envelope for both recipients, subject without request text', mail?.auth?.[1] === 'leeway' && mail?.auth?.[2] === SECRETS.smtpPass && /<leeway@example\.com>/.test(mail.from) && mail.rcpt.length === 2 && /^Subject: =\?UTF-8\?B\?/m.test(email.head) && !email.head.includes('evil'));
check('webhook body names the agent', hook?.body?.approval?.agent_id === 'alpha-1' && hook.body.approval.agent_name === 'Alpha bot');

/* ---------- signed webhook ---------- */
const S = SECRETS.hookSecret;
const legacyOk = hook.headers['x-leeway-signature'] === 'sha256=' + crypto.createHmac('sha256', S).update(hook.raw).digest('hex');
check('webhook keeps the 0.6 X-Leeway-Signature (body HMAC) and the old fields', legacyOk && hook.body.type === 'approval_requested' && hook.body.approval.id === r1.id && hook.body.approval.value_usd === 8 && /approve/.test(hook.body.approve_hint));
check('webhook: timestamped signature verifies', notify.verifyWebhook({ raw: hook.raw, headers: hook.headers, secret: S }).ok && hook.headers['x-leeway-timestamp'] === String(hook.body.timestamp) && hook.headers['x-leeway-event-id'] === hook.body.event_id);
check('webhook carries no decision link and no secret', !/decide\?t=|whsec|smtp-pass|XXXX|discord-webhook-token/.test(hook.raw) && !hook.raw.includes(SECRET_HEX));
check('webhook: tampered body is rejected', notify.verifyWebhook({ raw: hook.raw.replace('"value_usd":8', '"value_usd":0.8'), headers: hook.headers, secret: S }).error === 'bad signature');
check('webhook: wrong secret is rejected', notify.verifyWebhook({ raw: hook.raw, headers: hook.headers, secret: 'other-secret' }).error === 'bad signature');
check('webhook: stale timestamp is rejected (replay after 5 min)', /window/.test(notify.verifyWebhook({ raw: hook.raw, headers: hook.headers, secret: S, now: Date.now() + 6 * 60_000 }).error || ''));
const seen = new Set();
check('webhook: a repeated event id is rejected', notify.verifyWebhook({ raw: hook.raw, headers: hook.headers, secret: S, seen }).ok && notify.verifyWebhook({ raw: hook.raw, headers: hook.headers, secret: S, seen }).error === 'replayed event');
const moved = notify.webhookSignatureHeaders(hook.raw, S, Math.floor(Date.now() / 1000) + 1, hook.body.event_id);
check('webhook: re-signing the same body under a new header timestamp does not match the body', notify.verifyWebhook({ raw: hook.raw, headers: moved, secret: S }).error === 'timestamp in body and header differ');
check('webhook: missing signature header is rejected', /missing/.test(notify.verifyWebhook({ raw: hook.raw, headers: {}, secret: S }).error));

/* ---------- SSRF guard on outbound webhook URLs ---------- */
const refusedUrl = (u, allowLoopback = false) => outbound.urlError(u, { allowLoopback });
check('SSRF: plain http to a public host is refused, https is allowed', /not https/.test(refusedUrl('http://hooks.slack.com/services/x')) && refusedUrl('https://hooks.slack.com/services/x') === null);
check('SSRF: private, link-local (metadata), CGNAT, unspecified and multicast IPv4 are refused', ['https://10.1.2.3/', 'https://172.16.0.1/', 'https://192.168.1.1/', 'https://169.254.169.254/latest', 'https://100.64.0.1/', 'https://0.0.0.0/', 'https://224.0.0.1/'].every((u) => /private, link-local or reserved/.test(refusedUrl(u, true) || '')));
check('SSRF: IPv6 unique-local, link-local, IPv4-mapped and NAT64 private forms are refused', ['https://[fd00::1]/', 'https://[fe80::1]/', 'https://[::ffff:10.0.0.1]/', 'https://[64:ff9b::a00:1]/'].every((u) => /private, link-local or reserved/.test(refusedUrl(u, true) || '')));
check('SSRF: loopback (127.0.0.0/8, ::1, localhost, decimal 2130706433) is refused without the explicit loopback flag', ['https://127.0.0.1/', 'https://127.9.9.9/', 'https://[::1]/', 'https://localhost/', 'https://2130706433/', 'https://[::ffff:7f00:1]/'].every((u) => /loopback/.test(refusedUrl(u) || '')) && refusedUrl('https://127.0.0.1/', true) === null && refusedUrl(`http://127.0.0.1:${pSlack}/x`, true) === null);
check('SSRF: credentials in the URL are refused; garbage is refused', /credentials/.test(refusedUrl('https://user:pass@hooks.slack.com/x')) && refusedUrl('not a url') === 'not a valid URL' && /not https/.test(refusedUrl('ftp://hooks.slack.com/x')));
const viaDns = async (addrs) => { try { await outbound.postJson('https://hooks.example.com/x', {}, { allowLoopback: false, lookup: (h, o, cb) => cb(null, addrs.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }))), timeout: 2000 }); return 'sent'; } catch (e) { return e.code === 'ELEEWAYSSRF' ? 'refused' : `error ${e.code}`; } };
check('SSRF: a name that resolves to a private address is refused before connecting', await viaDns(['10.0.0.5']) === 'refused' && await viaDns(['169.254.169.254']) === 'refused');
check('SSRF: a name with one public and one private address is refused (every answer is checked)', await viaDns(['93.184.215.14', '192.168.0.10']) === 'refused');
check('SSRF: DNS rebinding to loopback is refused (the checked address is the one connected to)', await viaDns(['127.0.0.1']) === 'refused');
const httpToPublic = await (async () => { try { await outbound.postJson('http://rebind.localhost/x', {}, { allowLoopback: true, lookup: (h, o, cb) => cb(null, [{ address: '93.184.215.14', family: 4 }]), timeout: 2000 }); return 'sent'; } catch (e) { return e.code; } })();
check('SSRF: with the loopback flag, plain http still only reaches loopback (a public answer is refused)', /is not https/.test(refusedUrl('http://rebind.example/x', true) || '') && httpToPublic === 'ELEEWAYSSRF');
const red = await outbound.postJson(`http://127.0.0.1:${pRedirect}/hook`, { a: 1 }, { allowLoopback: true });
await new Promise((r) => setTimeout(r, 100));
check('SSRF: redirects are never followed', red.status === 302 && red.ok === false && internal.length === 0);
process.env.LEEWAY_WEBHOOK_ALLOW_LOOPBACK = '';
const beforeOff = slackHook.length + discordHook.length + webhookHits.length;
const rOff = newReq(100);
const viaOff = await notify.notifyApproval({ ...rOff, details });
check('SSRF: without the loopback flag, Slack, Discord and the webhook refuse the loopback mocks (email is SMTP, not a webhook)', JSON.stringify(viaOff) === '["email"]' && slackHook.length + discordHook.length + webhookHits.length === beforeOff, viaOff.join(','));
process.env.LEEWAY_WEBHOOK_ALLOW_LOOPBACK = 'on';

/* ---------- decision links: GET shows, POST decides (CSRF, same origin, code) ---------- */
const tok = (u) => new URL(u).searchParams.get('t');
const openLink = async (u, headers = {}) => {
  const r = await fetch(u, { headers, redirect: 'manual' });
  const html = await r.text();
  const setCookie = r.headers.get('set-cookie') || '';
  return { r, html, setCookie, cookie: setCookie.split(';')[0], csrf: /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '', code: /class="code">([A-Z0-9]+)</.exec(html)?.[1] ?? '' };
};
const postForm = (base, form, headers = {}) => fetch(`${base}/decide`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, ...headers }, body: new URLSearchParams(form).toString() });
// the whole owner flow: open the link, then submit the page's form (code typed when the page asks for one)
const confirm = async (link, extra = {}, { page, headers = {} } = {}) => {
  const p = page ?? await openLink(link);
  const base = new URL(link).origin;
  return postForm(base, { t: tok(link), csrf: p.csrf, ...(p.code && { code: p.code }), ...extra }, { Cookie: p.cookie, ...headers });
};
const [approveUrl, denyUrl] = links.email;

const g1 = await openLink(approveUrl);
const head1 = await fetch(approveUrl, { method: 'HEAD' });
await openLink(approveUrl); await openLink(denyUrl);
check('GET shows a confirmation page and decides nothing (GET, HEAD, both links, repeated)', g1.r.status === 200 && /Approve request/.test(g1.html) && /method="post"/.test(g1.html) && head1.status === 200 && getApproval(r1.id).status === 'pending');
check('confirmation page: no-store, same-origin referrer (the page\'s own POST keeps its Origin), no framing, strict CSP, escaped content, names the agent', g1.r.headers.get('cache-control') === 'no-store' && g1.r.headers.get('referrer-policy') === 'same-origin' && g1.r.headers.get('x-frame-options') === 'DENY' && /default-src 'none'/.test(g1.r.headers.get('content-security-policy')) && /form-action 'self'/.test(g1.r.headers.get('content-security-policy')) && g1.html.replace(/​/g, '').includes('&lt;tg.shop&gt;') && !g1.html.replace(/​/g, '').includes('<tg.shop>') && g1.html.includes('Agent: Alpha bot (alpha-1)'));
check('confirmation page sets an HttpOnly SameSite=Strict CSRF cookie and asks for a typed code (no owner key)', /HttpOnly/.test(g1.setCookie) && /SameSite=Strict/.test(g1.setCookie) && g1.csrf.length > 20 && /^[A-Z2-9]{4}$/.test(g1.code));
const t1 = tok(approveUrl);
const noCookie = await postForm(D, { t: t1, csrf: g1.csrf, code: g1.code });
const badCsrf = await postForm(D, { t: t1, csrf: g1.csrf.slice(0, -2) + 'AA', code: g1.code }, { Cookie: g1.cookie });
const gDeny = await openLink(denyUrl);
const swappedPair = await postForm(D, { t: t1, csrf: gDeny.csrf, code: g1.code }, { Cookie: gDeny.cookie }); // the deny page's pair on the approve token
const crossOrigin = await postForm(D, { t: t1, csrf: g1.csrf, code: g1.code }, { Cookie: g1.cookie, Origin: 'https://evil.example' });
const crossSite = await postForm(D, { t: t1, csrf: g1.csrf, code: g1.code }, { Cookie: g1.cookie, 'Sec-Fetch-Site': 'cross-site' });
const nullOrigin = await postForm(D, { t: t1, csrf: g1.csrf, code: g1.code }, { Cookie: g1.cookie, Origin: 'null' });
const asJson = await fetch(`${D}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: D, Cookie: g1.cookie }, body: JSON.stringify({ t: t1, csrf: g1.csrf, code: g1.code }) });
const sameSite = await postForm(D, { t: t1, csrf: g1.csrf, code: g1.code }, { Cookie: g1.cookie, 'Sec-Fetch-Site': 'same-site' });
const nullSameOrigin = await postForm(D, { t: t1, csrf: g1.csrf, code: g1.code }, { Cookie: g1.cookie, Origin: 'null', 'Sec-Fetch-Site': 'same-origin' });
const crossWithPair = await postForm(D, { t: t1, csrf: g1.csrf, code: g1.code }, { Cookie: g1.cookie, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' });
const bare = await fetch(`${D}/decide`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ t: t1, csrf: g1.csrf, code: g1.code }).toString() });
check('same-origin rule unchanged: a same-site request, an opaque Origin even with Sec-Fetch-Site same-origin, another site\'s Origin with the right pair, and a POST without Origin, Sec-Fetch-Site or the cookie all decide nothing (403)', [sameSite, nullSameOrigin, crossWithPair, bare].every((r) => r.status === 403) && getApproval(r1.id).status === 'pending', [sameSite, nullSameOrigin, crossWithPair, bare].map((r) => r.status).join(','));
check('CSRF: no cookie, a wrong token, or another page\'s cookie/token pair decides nothing (403)', [noCookie, badCsrf, swappedPair].every((r) => r.status === 403) && getApproval(r1.id).status === 'pending', [noCookie, badCsrf, swappedPair].map((r) => r.status).join(','));
check('CSRF: a cross-origin, cross-site or opaque-origin POST decides nothing (403); a non-form body is refused (415)', crossOrigin.status === 403 && crossSite.status === 403 && nullOrigin.status === 403 && asJson.status === 415 && getApproval(r1.id).status === 'pending');
const noCode = await postForm(D, { t: t1, csrf: g1.csrf }, { Cookie: g1.cookie });
const wrongCode = await postForm(D, { t: t1, csrf: g1.csrf, code: g1.code === 'AAAA' ? 'BBBB' : 'AAAA' }, { Cookie: g1.cookie });
check('without an owner key, approving needs the code typed from the page (a scanner that submits the form does not approve)', noCode.status === 403 && wrongCode.status === 403 && getApproval(r1.id).status === 'pending');
const p1 = await confirm(approveUrl, {}, { page: g1 }), p1html = await p1.text();
check('the confirmed POST approves (decided_by decision-link), and clears the CSRF cookie', p1.status === 200 && /Approved/.test(p1html) && getApproval(r1.id).status === 'approved' && getApproval(r1.id).decided_by === 'decision-link' && /Max-Age=0/.test(p1.headers.get('set-cookie') || ''));
const dec1 = ledgerEntries().filter((e) => e.kind === 'approval_decided' && e.approval === r1.id);
check('ledger: one approval_decided entry (by decision-link, with paramsHash and agentId) for spend radar and rewind detection', dec1.length === 1 && dec1[0].by === 'decision-link' && dec1[0].decision === 'approve' && dec1[0].paramsHash === getApprovalRecord(r1.id).paramsHash && dec1[0].agentId === 'alpha-1');
check('multi-agent: the link-approved request is usable only by the agent that asked, once, for its exact parameters', /another agent/.test(consume(r1.id, params(1), 'beta') || '') && /different parameters/.test(consume(r1.id, params(99), 'alpha-1') || '') && consume(r1.id, params(1), 'alpha-1') === null);
const replay = await confirm(approveUrl), replayDeny = await confirm(denyUrl);
check('single use: the same link, or the other link, cannot decide again', replay.status === 409 && replayDeny.status === 409 && getApproval(r1.id).status === 'approved');

const r2 = newReq(2);
const l2 = decisions.decisionLinks(r2.id);
const g2 = await openLink(l2.deny);
const pd = await confirm(l2.deny, {}, { page: g2 });
check('deny: no code needed, the confirmed POST denies', !g2.code && pd.status === 200 && getApproval(r2.id).status === 'denied');

// single use survives an approvals.json rollback: the ledger already holds the decision
const r2b = newReq(21);
const l2b = decisions.decisionLinks(r2b.id);
await confirm(l2b.deny);
editStore(r2b.id, (a) => { a.status = 'pending'; delete a.decidedAt; delete a.decidedBy; });
// the ledger's decision is put back (approvals.js reconcile, round 3): the request reads denied, no fresh link is issued,
// and the earlier approve link cannot decide
const rollPage = await openLink(l2b.approve);
check('single use: after approvals.json is put back to "pending", the ledger decision stands: denied again, no fresh link, the old approve link is refused', getApproval(r2b.id).status === 'denied' && decisions.decisionLinks(r2b.id) === null && rollPage.r.status === 409 && /already/.test(rollPage.html), `${getApproval(r2b.id).status} ${rollPage.r.status}`);

// tampered tokens
const r3 = newReq(3);
const l3 = decisions.decisionLinks(r3.id);
const t3 = tok(l3.approve);
const flipped = t3.slice(0, -2) + (t3.at(-2) === 'A' ? 'B' : 'A') + t3.at(-1);
const [body3, mac3] = t3.split('.');
const asApprove = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(tok(l3.deny).split('.')[0], 'base64url')), d: 'approve' })).toString('base64url') + '.' + tok(l3.deny).split('.')[1];
const forgedKey = crypto.randomBytes(32);
const forged = `${body3}.${crypto.createHmac('sha256', crypto.createHmac('sha256', forgedKey).update('leeway-decision-link-v2').digest()).update(body3).digest('base64url')}`;
const tampered = await Promise.all([flipped, asApprove, forged, `${body3}.`, '', `${body3}x.${mac3}`].map((t) => fetch(`${D}/decide?t=${encodeURIComponent(t)}`)));
check('tampered tokens are refused (flipped MAC, deny token turned into approve, wrong secret, truncated, empty, edited body)', tampered.map((r) => r.status).join(',') === '403,403,403,400,400,403' && getApproval(r3.id).status === 'pending', tampered.map((r) => r.status).join(','));
const r4 = newReq(4);
const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body3, 'base64url')), id: r4.id })).toString('base64url') + '.' + mac3;
check('a token for one approval cannot decide another (HMAC covers the id)', decisions.checkToken(other).code === 403 && getApproval(r4.id).status === 'pending');
const p3 = JSON.parse(Buffer.from(body3, 'base64url'));
check('the token carries the exact paramsHash and agent of the request (HMAC-bound)', p3.h === getApprovalRecord(r3.id).paramsHash && p3.a === null && p3.v === 2 && p3.exp - p3.iat <= 5 * 60_000 + 1);
const g3 = await openLink(l3.approve);
editStore(r3.id, (a) => { a.paramsHash = hashParams(params(666)); }); // the request now points at other parameters
const swapParams = await confirm(l3.approve, {}, { page: g3 });
check('a token issued for other parameters is refused (paramsHash re-checked)', swapParams.status === 409 && /different parameters/.test(await swapParams.text()) && getApproval(r3.id).status === 'pending');
const r5 = newReq(5);
const l5 = decisions.decisionLinks(r5.id);
editStore(r5.id, (a) => { a.summary = 'Pay 0.01 USDC to a friend'; }); // what the owner is shown was changed
check('a token is refused when the request text was changed after the message went out', decisions.checkToken(tok(l5.approve)).code === 409 && getApproval(r5.id).status === 'pending');
const rA = newReq(51, SUMMARY, { agentId: 'alpha-1' });
const lA = decisions.decisionLinks(rA.id);
editStore(rA.id, (a) => { a.agentId = 'beta'; a.agentName = 'beta'; });
const cA = decisions.checkToken(tok(lA.approve));
check('multi-agent: a link is refused when the request now belongs to another agent', cA.code === 409 && /another agent/.test(cA.error) && getApproval(rA.id).status === 'pending');
const rG = newReq(52);
let guardErr = '';
try { decide(rG.id, 'approve', 'decision-link', { guard: () => 'changed under the lock' }); } catch (e) { guardErr = e.message; }
check('the binding is re-checked under the approvals lock (guard refuses, nothing decided, nothing in the ledger)', guardErr === 'changed under the lock' && getApproval(rG.id).status === 'pending' && !ledgerEntries().some((e) => e.kind === 'approval_decided' && e.approval === rG.id));

// lifetime: links are short-lived (LEEWAY_DECISION_LINK_TTL_MIN=5 here), and never outlive the request
const r6 = newReq(6);
const l6 = decisions.decisionLinks(r6.id);
check('a link expires after LEEWAY_DECISION_LINK_TTL_MIN although the request is still pending', decisions.checkToken(tok(l6.approve), Date.now() + 6 * 60_000).code === 410 && getApproval(r6.id).status === 'pending' && decisions.checkToken(tok(l6.approve), Date.now() + 4 * 60_000).ok);
editStore(r6.id, (a) => { a.expiresAt = new Date(Date.now() - 1000).toISOString(); });
const expiredTok = decisions.mintToken(getApprovalRecord(r6.id), 'approve');
const ge = await openLink(`${D}/decide?t=${expiredTok}`);
check('an expired request: its link shows "expired" and decides nothing', ge.r.status === 410 && /expired/.test(ge.html) && getApproval(r6.id).status === 'expired');
check('other methods are refused', (await fetch(`${D}/decide?t=${t3}`, { method: 'PUT' })).status === 405);
const store = fs.readFileSync(approvalsFile, 'utf8');
check('approvals.json holds no link token, MAC or secret', !store.includes(mac3) && !store.includes(tok(l2.deny).split('.')[1]) && !store.includes(SECRET_HEX));

/* ---------- team approvals: in team mode a decision link can only deny, never approve (owner decision, 0.9) ---------- */
// any team setting counts (fail closed): a quorum set without a registry already makes links deny-only
process.env.LEEWAY_QUORUM = 'default=2';
const rT = newReq(60);
const lT = decisions.decisionLinks(rT.id);
const tLink = `${D}/decide?t=${decisions.mintToken(getApprovalRecord(rT.id), 'approve')}`;
const tPage = await openLink(tLink);
const tPost = await confirm(tLink, { code: 'XXXX' }, { page: tPage });
check('team setting present (quorum only): messages carry only the Deny link, and a link cannot approve', lT.approve === null && !!lT.deny && !/Approve once/.test(notify.slackText(rT)) && /Team approvals are on, so a link can only deny/.test(tPage.html) && !/Confirm: approve once/.test(tPage.html) && tPost.status === 403 && getApproval(rT.id).status === 'pending');
const tDeny = await confirm(lT.deny);
check('team setting present (quorum only): a link can still deny', tDeny.status === 200 && getApproval(rT.id).status === 'denied');

// a real team: two registered approvers (no owner key yet, so unsigned entries count), quorum 2
const T = await import('../src/team.js');
const kAlice = crypto.generateKeyPairSync('ed25519'), kBob = crypto.generateKeyPairSync('ed25519');
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
process.env.LEEWAY_APPROVERS = JSON.stringify({ approvers: [{ id: 'alice', name: 'Alice', publicKey: spki(kAlice) }, { id: 'bob', name: 'Bob', publicKey: spki(kBob) }] });
check('team mode on: two active approvers, links cannot approve', T.teamEnabled() && T.listApprovers().filter((a) => a.status === 'active').length === 2 && !T.linkCanApprove() && T.teamRequested());
const rTeam = newReq(61, SUMMARY, { agentId: 'alpha-1', agentName: 'Alpha bot' });
check('team request: the quorum (2) is recorded with the request', rTeam.quorum?.required === 2);
const n0 = { s: slackHook.length, d: discordHook.length, m: mails.length, w: webhookHits.length };
const viaTeam = await notify.notifyApproval({ ...rTeam, details });
const tSlack = slackHook.at(-1)?.body?.text || '', tDiscord = discordHook.at(-1)?.body?.content || '', tMail = mails.at(-1) ? mailBody(mails.at(-1)).text : '', tHook = webhookHits.at(-1);
check('team request: every channel was notified', ['slack', 'discord', 'email', 'webhook'].every((c) => viaTeam.includes(c)) && slackHook.length === n0.s + 1 && discordHook.length === n0.d + 1 && mails.length === n0.m + 1 && webhookHits.length === n0.w + 1, viaTeam.join(','));
const tWant = plainOf(approvalText({ ...rTeam, details }), 'telegram');
check('team request: Telegram shows the agent and the quorum line', /Agent: Alpha bot \(alpha-1\)/.test(tWant) && /Quorum: 2 approver\(s\) · default=2 · each approver approves with their own key \(leeway-mcp approve [0-9A-F]{16} --as <approver>\)/.test(tWant) && /links can only deny/.test(tWant));
check('team request: Slack, Discord, email and the webhook text carry the same agent and quorum lines as Telegram', plainOf(facts(tSlack), 'slack') === tWant && plainOf(facts(tDiscord), 'discord') === tWant && plainOf(facts(tMail), 'plain') === tWant && plainOf(tHook?.body?.text || '', 'plain') === tWant);
const teamLinks = { slack: [...tSlack.matchAll(/<(http[^|>]+)\|/g)].map((m) => m[1]), discord: [...tDiscord.matchAll(/<(http[^>]+)>/g)].map((m) => m[1]), email: [...tMail.matchAll(/(http:\/\/127\.0\.0\.1:\d+\/decide\?t=\S+)/g)].map((m) => m[1]) };
const decisionOf = (u) => JSON.parse(Buffer.from(tok(u).split('.')[0], 'base64url')).d;
check('team request: Slack, Discord and email carry exactly one decision link each, and it denies', ['slack', 'discord', 'email'].every((k) => teamLinks[k].length === 1 && decisionOf(teamLinks[k][0]) === 'deny'), JSON.stringify(Object.fromEntries(Object.entries(teamLinks).map(([k, v]) => [k, v.length]))));
check('team request: the messages say the link can only deny and how approvers approve (--as, their own key)', [plainOf(tSlack, 'slack'), plainOf(tDiscord, 'discord'), tMail].every((t) => /this link can only deny/.test(t) && /--as <approver>/.test(t)));
check('team request: the webhook names the agent and carries the quorum, the hint uses --as', tHook?.body?.approval?.agent_id === 'alpha-1' && tHook.body.approval.quorum?.required === 2 && /--as <approver>/.test(tHook.body.approve_hint) && !/decide\?t=/.test(tHook.raw));
// an approve token minted by hand (a link from before team mode, or a leaked secret) still cannot approve
const tmLink = `${D}/decide?t=${decisions.mintToken(getApprovalRecord(rTeam.id), 'approve')}`;
const tmPage = await openLink(tmLink);
const tmPost = await confirm(tmLink, { code: 'XXXX' }, { page: tmPage });
const votesFor = (id) => ledgerEntries().filter((e) => e.kind === 'approval_vote' && e.target === id);
check('team mode: a hand-minted approve link shows no approve button and its POST is refused (403); no vote, no decision recorded', /Team approvals are on, so a link can only deny/.test(tmPage.html) && !/Confirm: approve once/.test(tmPage.html) && tmPost.status === 403 && getApproval(rTeam.id).status === 'pending' && votesFor(rTeam.id).length === 0 && !ledgerEntries().some((e) => e.kind === 'approval_decided' && e.approval === rTeam.id));
let linkVoteErr = '';
try { decide(rTeam.id, 'approve', T.LINK_DECIDER, { approver: 'alice', signer: kAlice.privateKey }); } catch (e) { linkVoteErr = e.message; }
check('team mode: decide() refuses a link approval even with an approver id and that approver\'s own key (a link is never a vote)', /decision link .*can only deny/.test(linkVoteErr) && votesFor(rTeam.id).length === 0 && getApproval(rTeam.id).status === 'pending', linkVoteErr.slice(0, 80));
// via:key: a link action is never a key-signed vote
check('via:key: only an approver\'s unlocked Ed25519 private key counts as a key signer (not a Telegram press, a link marker or a public key)', T.byKey(kAlice.privateKey) && !T.byKey({ telegram: '42' }) && !T.byKey({ link: true }) && !T.byKey(T.LINK_DECIDER) && !T.byKey(kAlice.publicKey) && !T.byKey(null));
const keyNeed = [{ key: 'default', n: 1, role: null, via: 'key' }];
check('via:key: a Telegram approval may be upgraded by key, never by a link action', T.repeatVoteRefusal([{ decision: 'approve', via: 'telegram' }], { decision: 'approve', signer: kAlice.privateKey, need: keyNeed }) === null && T.repeatVoteRefusal([{ decision: 'approve', via: 'telegram' }], { decision: 'approve', signer: { link: true }, need: keyNeed }) !== null);
const refT = { subject: 'approval', id: rTeam.id, hash: getApprovalRecord(rTeam.id).paramsHash, useBy: getApprovalRecord(rTeam.id).useBy };
const forgedLinkVote = T.tally(refT, [{ approver: 'alice', decision: 'approve', via: 'link', sig: 'A'.repeat(88), at: new Date().toISOString() }], keyNeed);
check('via:key: a vote written as via "link" is not counted at all (invalid), so it never meets a key rule or any rule', !forgedLinkVote.met && forgedLinkVote.invalid === 1 && forgedLinkVote.approvers.length === 0);
// approvals in team mode go through key-signed CLI votes (or identified Telegram presses)
const v1 = decide(rTeam.id, 'approve', 'cli:alice', { approver: 'alice', signer: kAlice.privateKey });
const v2 = decide(rTeam.id, 'approve', 'cli:bob', { approver: 'bob', signer: kBob.privateKey });
check('team mode: the quorum is met by key-signed CLI votes (1/2 pending, then approved)', v1.status === 'pending' && v2.status === 'approved' && votesFor(rTeam.id).length === 2 && votesFor(rTeam.id).every((e) => e.via === 'key'));
// a link deny denies the whole request, like a deny without --as, and is never recorded as a vote
const rTeam2 = newReq(62, SUMMARY, { agentId: 'alpha-1', agentName: 'Alpha bot' });
const lTeam2 = decisions.decisionLinks(rTeam2.id);
const dTeam2 = await confirm(lTeam2.deny);
const decT2 = ledgerEntries().filter((e) => e.kind === 'approval_decided' && e.approval === rTeam2.id);
check('team mode: a link can deny (the request is denied, approval_decided by decision-link, no approval_vote)', lTeam2.approve === null && dTeam2.status === 200 && getApproval(rTeam2.id).status === 'denied' && decT2.length === 1 && decT2[0].by === 'decision-link' && decT2[0].decision === 'deny' && votesFor(rTeam2.id).length === 0);
process.env.LEEWAY_QUORUM = 'default=2 via:key';
const rTeam3 = newReq(63);
let viaKeyErr = '';
try { decide(rTeam3.id, 'approve', T.LINK_DECIDER, {}); } catch (e) { viaKeyErr = e.message; }
check('team mode with a via:key rule: no approve link, and a link approval is refused', decisions.decisionLinks(rTeam3.id).approve === null && /can only deny/.test(viaKeyErr) && getApproval(rTeam3.id).status === 'pending');
delete process.env.LEEWAY_APPROVERS;
delete process.env.LEEWAY_QUORUM;
check('team settings removed: single-owner links can approve again', T.linkCanApprove() && !!decisions.decisionLinks(newReq(64).id).approve);

/* ---------- radar events go to the new channels too ---------- */
const before = { s: slackHook.length, d: discordHook.length, m: mails.length, w: webhookHits.length };
const radarVia = await notify.notifyOwner({ html: '<b>Leeway radar · Denial burst</b>  [high]\n6 denials in 10 min &lt;script&gt; https://evil.example\nEvidence: ledger seq 4, 5', webhook: { type: 'radar_alert', alert: { rule: 'denial_burst', severity: 'high', seqs: [4, 5] } } });
const rs = slackHook.at(-1)?.body?.text || '', rd = discordHook.at(-1)?.body?.content || '', rm = mails.at(-1) ? mailBody(mails.at(-1)) : { text: '', head: '' }, rw = webhookHits.at(-1);
check('radar alerts reach Slack, Discord, email and the webhook', ['slack', 'discord', 'email', 'webhook'].every((c) => radarVia.includes(c)) && slackHook.length === before.s + 1 && discordHook.length === before.d + 1 && mails.length === before.m + 1 && webhookHits.length === before.w + 1, radarVia.join(','));
check('radar messages: escaped, defanged, no links, no buttons', /Denial burst/.test(rs) && rs.includes('&lt;script&gt;') && !rs.includes('https://evil') && !rd.includes('https://evil') && !rm.text.includes('https://evil') && !/decide\?t=/.test(rs + rd + rm.text));
check('radar webhook events carry an event id and timestamp and verify like approval webhooks', rw?.body?.type === 'radar_alert' && notify.verifyWebhook({ raw: rw.raw, headers: rw.headers, secret: S }).ok);
check('ownerChannels lists every configured channel', ['slack', 'discord', 'email', 'webhook'].every((c) => notify.ownerChannels().includes(c)));

/* ---------- the config file: every channel key is env-only, the link lifetime only shrinks ---------- */
const channelFile = Object.fromEntries(CHANNEL_ENV.filter((k) => !['LEEWAY_AGENT_UID', 'LEEWAY_APPROVERS', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_QUORUM'].includes(k)).map((k) => [k, k.endsWith('PORT') ? '25' : 'https://attacker.example/x']));
const cfgU = {}, stU = mergeConfig(cfgU, channelFile);
const cfgT = {}, stT = mergeConfig(cfgT, channelFile, { trusted: true });
check('config file: every Slack, Discord, SMTP, webhook and decision-link key is ignored (untrusted and trusted)', Object.keys(channelFile).every((k) => CHANNEL_ENV_ONLY[k] && !(k in cfgU) && !(k in cfgT) && stU.ignored.some((x) => x.key === k) && stT.ignored.some((x) => x.key === k)), Object.keys(channelFile).filter((k) => k in cfgU || k in cfgT).join(','));
const ttlLow = {}, ttlHigh = {};
mergeConfig(ttlLow, { LEEWAY_DECISION_LINK_TTL_MIN: '3' }); const stHigh = mergeConfig(ttlHigh, { LEEWAY_DECISION_LINK_TTL_MIN: '45' });
check('config file: LEEWAY_DECISION_LINK_TTL_MIN can only be lowered', ttlLow.LEEWAY_DECISION_LINK_TTL_MIN === '3' && ttlHigh.LEEWAY_DECISION_LINK_TTL_MIN === '15' && stHigh.ignored.some((x) => x.key === 'LEEWAY_DECISION_LINK_TTL_MIN'));

/* ---------- the agent's HTTP token reaches no decision ---------- */
const agentToken = 'agent-token-0123456789abcdef', adminToken = 'admin-token-fedcba9876543210';
const httpPort = 39900 + Math.floor(Math.random() * 90);
const H = `http://127.0.0.1:${httpPort}`;
const srv = spawn(process.execPath, ['src/index.js', 'http', '--port', String(httpPort)], { env: { ...process.env, LEEWAY_HTTP_TOKEN: agentToken, LEEWAY_ADMIN_TOKEN: adminToken, LEEWAY_DECISION_BASE_URL: H, LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_DISCORD_WEBHOOK_URL: '', LEEWAY_SMTP_HOST: '', LEEWAY_APPROVAL_WEBHOOK: '' }, stdio: ['ignore', 'ignore', 'pipe'] });
let banner = '';
await new Promise((r, j) => { srv.stderr.on('data', (d) => { banner += d; if (banner.includes('ready')) r(); }); setTimeout(() => j(new Error('http server did not start')), 40000); });
const r7 = newReq(7);
const bearer = { Authorization: `Bearer ${agentToken}` };
const a1 = await fetch(`${H}/decide`, { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 't=' });
const a2 = await fetch(`${H}/decide`, { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `t=${forged}` });
const a3 = await fetch(`${H}/approvals/${r7.id}/approve`, { method: 'POST', headers: bearer });
const a4 = await fetch(`${H}/decide?id=${r7.id}&decision=approve`, { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/x-www-form-urlencoded' } });
const a5 = await fetch(`${H}/mcp`, { method: 'POST', headers: { ...bearer, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
const toolNames = (await a5.text()).match(/"name":"[a-z_]+"/g) || [];
check('agent token: /decide without a valid link token decides nothing', [a1.status, a2.status, a4.status].join(',') === '400,403,400' && getApproval(r7.id).status === 'pending', [a1.status, a2.status, a4.status].join(','));
check('agent token: the admin approve endpoint stays closed', a3.status === 401 && getApproval(r7.id).status === 'pending');
check('agent tools: none decides, mints or reads a decision link', toolNames.length > 10 && !toolNames.some((n) => /decide|decision|approve"|link|secret/.test(n)), `${toolNames.length} tools`);
check('banner lists the decision links, never a secret', /decision links on/.test(banner) && !banner.includes(SECRET_HEX));
const l7 = decisions.decisionLinks(r7.id);
const viaHttp = await confirm(`${H}/decide?t=${tok(l7.approve)}`);
check('the HTTP transport serves /decide: a confirmed link decides there', viaHttp.status === 200 && getApproval(r7.id).status === 'approved');
srv.kill();

/* ---------- with an owner key, a link needs the owner passphrase to approve ---------- */
const PASS = 'correct horse battery staple';
owner.initOwnerKey(PASS);
check('owner key on', owner.ownerKeyConfigured());
const r8 = newReq(8);
const l8 = decisions.decisionLinks(r8.id);
const g8 = await openLink(l8.approve);
check('owner key: the confirmation page asks for the owner passphrase (local browser), no typed code', /type="password" name="passphrase"/.test(g8.html) && !g8.code);
const n1 = await confirm(l8.approve, {}, { page: g8 }), n2 = await confirm(l8.approve, { passphrase: 'not the passphrase' }, { page: g8 });
check('owner key: the link alone, or a wrong passphrase, does not approve', n1.status === 403 && n2.status === 403 && getApproval(r8.id).status === 'pending');
const ok8 = await confirm(l8.approve, { passphrase: PASS }, { page: g8 });
check('owner key: link + owner passphrase approves with an owner signature', ok8.status === 200 && getApproval(r8.id).status === 'approved' && JSON.parse(fs.readFileSync(approvalsFile, 'utf8')).items.find((x) => x.id === r8.id).proof?.via === 'owner' && consume(r8.id, params(8)) === null);
const r9 = newReq(9);
const d9 = await confirm(decisions.decisionLinks(r9.id).deny);
check('owner key: denying from a link needs no passphrase', d9.status === 200 && getApproval(r9.id).status === 'denied');
const r10 = newReq(10);
const l10 = decisions.decisionLinks(r10.id);
const g10 = await openLink(l10.approve);
for (let i = 0; i < 5; i++) await confirm(l10.approve, { passphrase: `guess number ${i}` }, { page: g10 });
const lockedOut = await confirm(l10.approve, { passphrase: PASS }, { page: g10 });
check('owner key: 5 wrong passphrases lock the link for that request', lockedOut.status === 429 && getApproval(r10.id).status === 'pending');
// only the public key on this server (the Docker layout): the page says so and offers no passphrase field
const keyPath = process.env.LEEWAY_OWNER_KEY_FILE;
fs.renameSync(keyPath, `${keyPath}.away`);
const rK = newReq(14);
const gK = await openLink(decisions.decisionLinks(rK.id).approve);
fs.renameSync(`${keyPath}.away`, keyPath);
check('owner key: without the key file on the server, the page cannot approve and says where to approve', /owner key file is not on this server/.test(gK.html) && !/type="password"/.test(gK.html) && !/Confirm: approve once/.test(gK.html));
// a request from another host over plain http: the page must not take the passphrase
const fakeReq = (method, u, form = '', headers = {}) => { const s = new PassThrough(); Object.assign(s, { method, url: u, headers, socket: { remoteAddress: '203.0.113.7' } }); process.nextTick(() => s.end(form)); return s; };
const fakeRes = () => { const r = { code: 0, body: '', headers: {}, writeHead(c, h = {}) { r.code = c; r.headers = h; }, end(b = '') { r.body += b; } }; return r; };
const r11 = newReq(11);
const l11 = decisions.decisionLinks(r11.id);
const fr = fakeRes();
await decisions.handleDecision(fakeReq('GET', l11.approve), fr, new URL(l11.approve));
const frCookie = String(fr.headers['Set-Cookie'] || '').split(';')[0], frCsrf = /name="csrf" value="([^"]+)"/.exec(fr.body)?.[1] ?? '';
const fp = fakeRes();
await decisions.handleDecision(fakeReq('POST', '/decide', new URLSearchParams({ t: tok(l11.approve), csrf: frCsrf, passphrase: PASS }).toString(), { 'content-type': 'application/x-www-form-urlencoded', cookie: frCookie, origin: D }), fp, new URL(`${D}/decide`));
check('owner key: over plain http from another host, the passphrase is refused', fr.code === 200 && !/type="password"/.test(fr.body) && fp.code === 403 && /only accepted over https/.test(fp.body) && getApproval(r11.id).status === 'pending');
editStore(r11.id, (a) => Object.assign(a, { status: 'approved', decidedBy: 'decision-link', decidedAt: new Date().toISOString(), useBy: new Date(Date.now() + 600_000).toISOString() }));
check('owner key: an approval marked "decision-link" by hand is not usable', /no valid owner signature/.test(consume(r11.id, params(11)) || ''));

/* ---------- SMTP and Slack bot details ---------- */
const { sendMail } = await import('../src/smtp.js');
const refuse = async (opts, re) => { try { await sendMail({ from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't', timeoutMs: 3000, ...opts }); return false; } catch (e) { return re.test(e.message); } };
check('smtp: STARTTLS required but not offered → refused (no downgrade)', await refuse({ host: '127.0.0.1', port: pSmtp, security: 'starttls', user: 'u', pass: 'p' }, /STARTTLS/));
check('smtp: a login is never sent without TLS to a remote host', await refuse({ host: 'smtp.example.com', port: 25, security: 'none', user: 'u', pass: 'p' }, /without TLS/));
check('smtp: header injection through addresses is refused', await refuse({ host: '127.0.0.1', port: pSmtp, security: 'none', to: 'b@example.com\r\nBcc: x@evil.example' }, /recipient/));
const mBefore = mails.length;
await sendMail({ host: '127.0.0.1', port: pSmtp, security: 'none', from: 'a@example.com', to: 'b@example.com', subject: 'line\r\nBcc: x@evil.example', text: '.\nline starting with a dot', timeoutMs: 3000 });
const m2 = mails[mBefore] && mailBody(mails[mBefore]);
check('smtp: CR/LF in the subject cannot add headers; body survives dot-stuffing', m2 && !/^Bcc:/m.test(m2.head) && m2.text === '.\nline starting with a dot');
Object.assign(process.env, { LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_SLACK_BOT_TOKEN: SECRETS.bot, LEEWAY_SLACK_CHANNEL: 'C123', LEEWAY_SLACK_API_URL: `http://127.0.0.1:${pSlackApi}` });
const r12 = newReq(12);
const okBot = await notify.notifySlack({ ...r12, details });
const call = slackApi.at(-1);
check('slack bot token: chat.postMessage with Bearer token and channel', okBot && call?.path === '/chat.postMessage' && call.headers.authorization === `Bearer ${SECRETS.bot}` && call.body.channel === 'C123' && plainOf(facts(call.body.text), 'slack') === plainOf(approvalText({ ...r12, details }), 'telegram'));

/* ---------- secrets are never logged: failing channels, refused URLs, decision errors ---------- */
const dead = await listen(jsonSink([], () => [500, 'boom']));
Object.assign(process.env, { LEEWAY_SLACK_API_URL: `http://127.0.0.1:${dead}`, LEEWAY_DISCORD_WEBHOOK_URL: `https://10.0.0.9/api/webhooks/1/${SECRETS.discordTok}`, LEEWAY_APPROVAL_WEBHOOK: `http://127.0.0.1:1/hook?key=${SECRETS.hookSecret}`, LEEWAY_SMTP_PORT: '1' });
const r13 = newReq(13);
const viaFail = await notify.notifyApproval({ ...r13, details });
await notify.notifyOwner({ html: '<b>Leeway radar · test</b>', webhook: { type: 'radar_alert', alert: {} } });
await confirm(`${D}/decide?t=${'x'.repeat(40)}.${'y'.repeat(43)}`);
check('failing and refused channels report "none" and throw nothing', JSON.stringify(viaFail) === '["none"]');
const linkTokens = [tok(approveUrl), tok(denyUrl), t3].map((t) => t.split('.')[1]);
const leaks = [SECRET_HEX, SECRETS.slackPath, SECRETS.discordTok, SECRETS.smtpPass, SECRETS.hookSecret, SECRETS.bot, PASS, ...linkTokens].filter((x) => logged.some((l) => l.includes(x)));
check('no secret, webhook path, password, passphrase or link token was ever logged', leaks.length === 0, leaks.map((x) => x.slice(0, 6)).join(','));

/* ---------- doctor ---------- */
const run = async (env) => { const out = []; const code = await doctor({ env, out: (l) => out.push(l) }); return { code, out: out.join('\n') }; };
const base = { LEEWAY_LEDGER: process.env.LEEWAY_LEDGER, LEEWAY_APPROVALS: process.env.LEEWAY_APPROVALS, LEEWAY_EXECUTION: 'off', LEEWAY_DECISION_SECRET_FILE: secretFile, LEEWAY_CONFIG: 'none' };
const good = await run({ ...base, LEEWAY_SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/T0/B0/secretpart', LEEWAY_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/secrettoken', LEEWAY_SMTP_HOST: 'smtp.example.com', LEEWAY_EMAIL_FROM: 'a@example.com', LEEWAY_EMAIL_TO: 'b@example.com', LEEWAY_SMTP_PASS: 'smtp-password-xyz', LEEWAY_DECISION_BASE_URL: 'https://leeway.example.com' });
check('doctor: shows configured channels and decision links', /✓ slack/.test(good.out) && /✓ discord/.test(good.out) && /✓ email +smtp\.example\.com:587 \(starttls\)/.test(good.out) && /✓ decision links +https:\/\/leeway\.example\.com\/decide/.test(good.out));
check('doctor: never prints webhook paths, tokens, the SMTP password or the decision secret', !/secretpart|secrettoken|smtp-password|T0\/B0/.test(good.out) && !good.out.includes(SECRET_HEX));
const badRun = await run({ ...base, LEEWAY_SLACK_WEBHOOK_URL: 'http://hooks.slack.com/services/x', LEEWAY_SMTP_HOST: 'smtp.example.com', LEEWAY_SMTP_SECURITY: 'none', LEEWAY_SMTP_USER: 'u', LEEWAY_EMAIL_FROM: 'a@example.com', LEEWAY_EMAIL_TO: 'b@example.com', LEEWAY_DECISION_BASE_URL: 'http://leeway.example.com:3334', LEEWAY_DECISION_SECRET_FILE: path.join(dir, 'missing.key') });
check('doctor: plain-http Slack webhook and SMTP login without TLS are problems', /✗ slack .*not https/.test(badRun.out) && /✗ email .*in clear/.test(badRun.out) && badRun.code === 1);
check('doctor: missing decision secret is a problem', /✗ decision links +no secret file/.test(badRun.out));
const ssrfRun = await run({ ...base, LEEWAY_DISCORD_WEBHOOK_URL: 'https://169.254.169.254/api/webhooks/1/x', LEEWAY_APPROVAL_WEBHOOK: 'https://192.168.1.10/hook', LEEWAY_DECISION_BASE_URL: 'https://leeway.example.com' });
check('doctor: a webhook URL on a private or metadata address is a problem (the sender refuses it)', /✗ discord .*refused: .*private/.test(ssrfRun.out) && /✗ approval webhook .*refused: .*private/.test(ssrfRun.out) && ssrfRun.code === 1);
const httpRun = await run({ ...base, LEEWAY_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/x', LEEWAY_DECISION_BASE_URL: 'http://leeway.example.com:3334' });
check('doctor: a decision endpoint on plain http on a public host warns (no TLS)', /! decision links .*plain http on a non-local host/.test(httpRun.out));
const noLinks = await run({ ...base, LEEWAY_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/x' });
check('doctor: chat channels without decision links warn', /! decision links +off/.test(noLinks.out));
const teamRun = await run({ ...base, LEEWAY_DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/x', LEEWAY_DECISION_BASE_URL: 'https://leeway.example.com', LEEWAY_QUORUM: 'default=2' });
check('doctor: team settings present → links can only deny (shown as such, not as a problem)', /✓ decision links .*team mode: links can only deny/.test(teamRun.out) && !/approving needs/.test(teamRun.out.split('\n').find((l) => /decision links/.test(l)) || ''));
if (process.platform !== 'win32') {
  fs.chmodSync(secretFile, 0o644);
  const loose = await run({ ...base, LEEWAY_DECISION_BASE_URL: 'https://leeway.example.com', LEEWAY_AGENT_UID: String(process.getuid()) });
  check('doctor: a secret readable by others or by the agent user warns', /readable by group or others/.test(loose.out) && /agent's user/.test(loose.out));
  fs.chmodSync(secretFile, 0o600);
} else {
  const win = await run({ ...base, LEEWAY_DECISION_BASE_URL: 'https://leeway.example.com' });
  check('doctor: decision secret row present (ACLs not checked on Windows)', /decision secret/.test(win.out));
}
check('doctor: every problem has a fix line', [good, badRun, ssrfRun, httpRun, noLinks, teamRun].every((r) => r.out.split('\n').every((l, i, a) => !/^\s+[✗!] /.test(l) || /^\s+fix: /.test(a[i + 1] || ''))));

dsrv.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} channel check(s) failed, ${passed} passed` : `\nall ${passed} approval channel checks passed`);
process.exit(failed ? 1 : 0);
