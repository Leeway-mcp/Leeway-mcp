// Team grant notifications (distributed-team grants, preview; teamnotify.js, docs/TEAM.md section 7): each event
// (proposed, created at quorum, withdrawn, denied, revoked / ended) reaches every configured channel once, with who
// proposed, the exact terms, the votes against the quorum and the CLI command each approver runs; never a button or a
// link that votes; request-carried text defanged like the Telegram cards; a proposal flood is rate-limited; nothing is
// sent or written with the preview off or with no channel configured. Offline: Telegram is captured from fetch, Slack,
// Discord and the webhook from the SSRF-guarded transport, email by a mock SMTP server on loopback.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-teamgrants-notify-'));
const approversFile = path.join(dir, 'approvers.json');
const keypair = () => crypto.generateKeyPairSync('ed25519');
const spki = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const K = { alice: keypair(), bob: keypair(), carol: keypair() };
fs.writeFileSync(approversFile, JSON.stringify({ approvers: ['alice', 'bob', 'carol'].map((id) => ({ id, name: id, publicKey: spki(K[id]) })) }, null, 2), { mode: 0o600 });
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

// mock SMTP on loopback: records every message
const mails = [];
const smtp = net.createServer((s) => {
  let buf = '', inData = false;
  s.write('220 mock.smtp ESMTP\r\n');
  s.on('data', (d) => {
    buf += d.toString('utf8');
    for (;;) {
      if (inData) { const end = buf.indexOf('\r\n.\r\n'); if (end < 0) return; mails.push(buf.slice(0, end)); buf = buf.slice(end + 5); inData = false; s.write('250 queued\r\n'); continue; }
      const i = buf.indexOf('\r\n'); if (i < 0) return;
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (/^EHLO /i.test(line)) s.write('250-mock.smtp\r\n250 8BITMIME\r\n');
      else if (/^DATA$/i.test(line)) { inData = true; s.write('354 go\r\n'); }
      else if (/^QUIT$/i.test(line)) { s.end('221 bye\r\n'); return; }
      else s.write('250 ok\r\n');
    }
  });
  s.on('error', () => {});
});
await new Promise((r) => smtp.listen(0, '127.0.0.1', r));

const CHANNELS = {
  LEEWAY_TELEGRAM_BOT_TOKEN: '123456:notify-test-bot-token', LEEWAY_TELEGRAM_CHAT_ID: '-100777',
  LEEWAY_SLACK_WEBHOOK_URL: 'https://hooks.slack.example/services/T0/B0/notifytest', LEEWAY_DISCORD_WEBHOOK_URL: 'https://discord.example/api/webhooks/1/notifytest',
  LEEWAY_APPROVAL_WEBHOOK: 'https://hooks.example.com/leeway', LEEWAY_APPROVAL_WEBHOOK_SECRET: 'team-notify-webhook-secret-0123',
  LEEWAY_SMTP_HOST: '127.0.0.1', LEEWAY_SMTP_PORT: String(smtp.address().port), LEEWAY_SMTP_SECURITY: 'none', LEEWAY_EMAIL_FROM: 'leeway@example.com', LEEWAY_EMAIL_TO: 'team@example.com',
};
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_SLACK') || k.startsWith('LEEWAY_DISCORD') || k.startsWith('LEEWAY_SMTP') || k.startsWith('LEEWAY_EMAIL') || k.startsWith('LEEWAY_DECISION')) delete process.env[k];
const BASE_ENV = {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '5000', LEEWAY_GRANT_MAX_USD: '100',
  LEEWAY_AGENTS: JSON.stringify({ agents: [{ id: 'ops', tokenHash: sha('o-token'), profile: 'full' }] }), LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '',
  LEEWAY_APPROVERS_FILE: approversFile, LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '', LEEWAY_QUORUM_DENY_VETO: '',
  LEEWAY_POLICY_FILE: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TEAM_SERVER: '', LEEWAY_WEBHOOK_ALLOW_LOOPBACK: '',
  LEEWAY_TEAM_GRANTS: 'preview',
};
Object.assign(process.env, BASE_ENV, CHANNELS);

// Telegram: captured from fetch (only loopback goes out); Slack, Discord, webhook: captured from the transport
const sent = { telegram: [], slack: [], discord: [], webhook: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.telegram.org/')) { sent.telegram.push({ method: u.split('/').pop(), body: JSON.parse(String(opts.body ?? '{}')) }); return new Response(JSON.stringify({ ok: true, result: { message_id: sent.telegram.length } }), { status: 200 }); }
  if (/^http:\/\/127\.0\.0\.1:/.test(u)) return realFetch(url, opts);
  throw new Error(`network disabled in this test: ${u}`);
};
const { transport } = await import('../src/outbound.js');
transport.post = async (url, body, opts = {}) => {
  const u = String(url), raw = typeof body === 'string' ? body : JSON.stringify(body);
  if (u.startsWith('https://hooks.slack.example/')) sent.slack.push(JSON.parse(raw));
  else if (u.startsWith('https://discord.example/')) sent.discord.push(JSON.parse(raw));
  else if (u.startsWith('https://hooks.example.com/')) sent.webhook.push({ raw, headers: opts.headers ?? {} });
  else throw Object.assign(new Error('blocked in tests'), { code: 'ELEEWAYSSRF' });
  return { ok: true, status: 200, text: '{"ok":true}' };
};

const { configErrors } = await import('../src/config.js');
await import('../src/agents.js');
const T = await import('../src/team.js');
const H = await import('../src/teamhttp.js');
const G = await import('../src/teamgrants.js');
const N = await import('../src/teamnotify.js');
const notify = await import('../src/notify.js');

let failed = 0, passed = 0;
// the detail is printed only when a check fails (the messages are long)
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const local = (who) => ({ approver: who, signer: K[who].privateKey, by: `cli:${who}` });
const signed = (id) => ({ id, key: K[id].privateKey });
const ZW = /\u200b/g;
const mailText = (m) => { const [head, ...rest] = m.split('\r\n\r\n'); return { head, text: Buffer.from(rest.join('\r\n\r\n').replace(/\r\n/g, ''), 'base64').toString('utf8') }; };
const subjectOf = (head) => { const m = /^Subject: (.*)$/m.exec(head); if (!m) return ''; const e = /^=\?UTF-8\?B\?(.*)\?=$/.exec(m[1]); return e ? Buffer.from(e[1], 'base64').toString('utf8') : m[1]; };
const counts = () => ({ telegram: sent.telegram.length, slack: sent.slack.length, discord: sent.discord.length, email: mails.length, webhook: sent.webhook.length });
const settle = async () => { await G.teamGrantNoticesSettled(); await new Promise((r) => setTimeout(r, 50)); };
// what each channel received since `c` (counts()): one message each, or the list
const since = (c) => ({ telegram: sent.telegram.slice(c.telegram), slack: sent.slack.slice(c.slack), discord: sent.discord.slice(c.discord), email: mails.slice(c.email), webhook: sent.webhook.slice(c.webhook) });
const once = (got) => Object.values(got).every((xs) => xs.length === 1);
const tgText = (got) => got.telegram[0]?.body?.text ?? '';
const unzw = (s) => String(s).replace(ZW, '');

let server = null;
try {
  check('start-up: no configuration error, every channel enabled', configErrors.length === 0 && notify.enabledChannels().join() === 'telegram,slack,discord,email,webhook', `${configErrors.join('; ')} ${notify.enabledChannels().join()}`);
  T.initRoster({ quorum: 'default=2' });
  const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  server = http.createServer(async (req, res) => { const url = new URL(req.url, 'http://localhost'); try { if (await H.handleTeamHttp(req, res, url, { send })) return; send(res, 404, { error: 'not found' }); } catch (e) { if (!res.headersSent) send(res, 400, { error: e.message }); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const SRV = `http://127.0.0.1:${server.address().port}`;
  const HOST = new URL(SRV).host;
  const authed = (who, method, p, payload) => realFetch(`${SRV}${p}`, { method, headers: { Authorization: H.signAuthV2(signed(who), { method, path: p, host: HOST, body: payload ? JSON.stringify(payload) : '' }), ...(payload && { 'Content-Type': 'application/json' }) }, ...(payload && { body: JSON.stringify(payload) }) }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

  /* ---------- 1. proposed: every channel once, the full facts, the vote command, no button ---------- */
  let c = counts();
  const prop = await authed('alice', 'POST', '/team/grants', { subject: 'grant', terms: { counterparty: 'pay.shop.example', maxUsdTotal: 40, maxUsdPerTx: 15, hours: 2, agent: 'ops' } });
  const p1 = prop.json;
  await settle();
  let got = since(c);
  check('proposed (POST /team/grants): one message on each channel (Telegram, Slack, Discord, email, webhook)', prop.status === 200 && once(got), JSON.stringify(Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v.length]))));
  const tg = tgText(got);
  check('proposed: Telegram names the event, the id and the proposer', /Leeway · team grant proposed<\/b>/.test(tg) && tg.includes(p1.id) && /Proposed by <b>alice<\/b> \(roster v1\)/.test(tg), tg);
  check('proposed: the exact terms (amount, per-tx cap, counterparty, agent, hours and window)', /up to <b>\$40\.00<\/b>/.test(tg) && /at most \$15\.00 per transaction/.test(tg) && unzw(tg).includes('<code>pay.shop.example</code>') && /agent <code>ops<\/code>/.test(tg) && /2h, \d{4}-\d\d-\d\d \d\d:\d\d to \d{4}-\d\d-\d\d \d\d:\d\d UTC/.test(tg), tg);
  check('proposed: the votes so far against the quorum (0 of 2)', /Votes so far: 0 of 2 needed · approved by none · denied by none/.test(tg), tg);
  check('proposed: the command each approver runs on their own machine', tg.includes(`<code>leeway-mcp grant approve ${p1.id} --as &lt;you&gt; --server &lt;team server URL&gt;</code>`) && /grant withdraw/.test(tg), tg);
  check('proposed: no button and no link: the message says a vote is signed on each approver\'s machine', !('reply_markup' in got.telegram[0].body) && got.telegram[0].body.disable_web_page_preview === true && /no button or link approves a team grant\. Each vote is signed with the approver's own key on their own machine/.test(tg) && !/https?:\/\//.test(unzw(tg)), JSON.stringify(got.telegram[0].body).slice(0, 200));
  check('proposed: the counterparty host is defanged in chat (no auto-link)', tg.includes('pay\u200b.shop\u200b.example') && got.slack[0].text.includes('pay\u200b.shop\u200b.example'), tg);
  const slack = got.slack[0].text, discord = got.discord[0].content, mail = mailText(got.email[0]);
  check('proposed: Slack, Discord and email carry the same facts and the command', [slack, discord.replace(/\\(.)/g, '$1'), mail.text].every((t) => { const u = unzw(t).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'); return u.includes(p1.id) && u.includes('Proposed by alice') && u.includes('$40.00') && u.includes('pay.shop.example') && u.includes('Votes so far: 0 of 2') && u.includes(`leeway-mcp grant approve ${p1.id} --as <you> --server <team server URL>`) && u.includes('no button or link approves'); }), `${slack.slice(0, 120)} | ${mail.text.slice(0, 120)}`);
  check('proposed: the email subject names the event and the id only', subjectOf(mail.head) === `Leeway · team grant proposed  ${p1.id}`, subjectOf(mail.head));
  check('proposed: Discord mentions disabled, within its length limit', got.discord[0].allowed_mentions?.parse?.length === 0 && discord.length <= 2000);
  const hook = JSON.parse(got.webhook[0].raw);
  const ver = notify.verifyWebhook({ raw: got.webhook[0].raw, headers: got.webhook[0].headers, secret: CHANNELS.LEEWAY_APPROVAL_WEBHOOK_SECRET });
  check('proposed: the webhook body is signed and carries the event, the terms, the quorum and the vote command', ver.ok && hook.type === 'team_grant_event' && hook.event === 'proposed' && hook.id === p1.id && hook.proposed_by === 'alice' && hook.terms.counterparty === 'pay.shop.example' && hook.terms.max_usd_total === 40 && hook.terms.max_usd_per_tx === 15 && hook.terms.agent_id === 'ops' && hook.quorum.required === 2 && hook.vote_command === `leeway-mcp grant approve ${p1.id} --as <you> --server <team server URL>` && /no button or link/.test(hook.note), got.webhook[0].raw.slice(0, 300));

  /* ---------- 2. votes: none until the quorum; created once ---------- */
  c = counts();
  G.voteTeamGrant(p1.id, 'approve', local('alice'));
  await settle();
  check('a vote that does not meet the quorum sends nothing', Object.values(since(c)).every((xs) => xs.length === 0));
  const v2 = await H.remoteGrantVote(SRV, signed('bob'), p1.id, 'approve');
  await settle();
  got = since(c);
  check('quorum met (remote vote): one "created" message on each channel', v2.status === 'approved' && once(got), JSON.stringify(Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v.length]))));
  check('created: the votes (2 of 2, alice and bob) and how one approver revokes it alone', /team grant created \(quorum met\)/.test(tgText(got)) && /Votes so far: 2 of 2 needed · approved by alice, bob/.test(tgText(got)) && tgText(got).includes(`leeway-mcp grant revoke ${p1.id} --as &lt;you&gt;`) && JSON.parse(got.webhook[0].raw).event === 'approved', tgText(got));
  check('each event is sent once: the same event again sends nothing (duplicate)', JSON.stringify(await N.notifyTeamGrantEvent({ event: 'approved', subject: 'grant', id: p1.id, record: p1.record })) === '[]' && Object.values(since(c)).every((xs) => xs.length === 1));

  /* ---------- 3. withdrawn, denied, revoked, a session ---------- */
  c = counts();
  const p2 = G.proposeTeamGrant('grant', { counterparty: '0x' + '2'.repeat(40), maxUsdTotal: 20, hours: 1, agent: 'ops' }, { proposer: 'bob', by: 'cli:bob' });
  await settle();
  const w = await H.remoteGrantWithdraw(SRV, signed('carol'), p2.id);
  await settle();
  got = since(c);
  check('withdrawn: proposed then withdrawn, one message each per channel', w.status === 'denied' && Object.values(got).every((xs) => xs.length === 2) && /team grant proposal withdrawn/.test(got.telegram[1].body.text) && /Withdrawn by <b>carol<\/b>/.test(got.telegram[1].body.text) && JSON.parse(got.webhook[1].raw).event === 'withdrawn', got.telegram[1]?.body?.text);
  c = counts();
  const p3 = G.proposeTeamGrant('grant', { counterparty: '0x' + '3'.repeat(40), maxUsdTotal: 20, hours: 1, agent: 'ops' }, { proposer: 'carol', by: 'cli:carol' });
  G.voteTeamGrant(p3.id, 'deny', local('alice'));
  await settle();
  got = since(c);
  check('denied: one message per channel with the reason and the votes', Object.values(got).every((xs) => xs.length === 2) && /team grant proposal denied/.test(got.telegram[1].body.text) && /Denied: denied by alice/.test(got.telegram[1].body.text) && /denied by alice/.test(got.telegram[1].body.text) && JSON.parse(got.webhook[1].raw).event === 'denied', got.telegram[1]?.body?.text);
  c = counts();
  const rv = await H.remoteGrantRevoke(SRV, signed('carol'), p1.id, { serverKey: H.teamServerKey().publicKey });
  await settle();
  got = since(c);
  const rt = tgText(got);
  check('revoked: one message per channel: who revoked it alone, what was used, the votes it was created with', rv.status === 'revoked' && once(got) && /team grant revoked/.test(rt) && /Revoked by <b>carol<\/b> alone: \$0\.00 of \$40\.00 was used/.test(rt) && /Created with the votes of alice, bob/.test(rt) && /Proposed by <b>alice<\/b>/.test(rt) && JSON.parse(got.webhook[0].raw).event === 'revoked', rt);
  c = counts();
  const ps = G.proposeTeamGrant('session', { merchants: ['api.example.com', 'data.example.org'], budgetUsd: 5, perPaymentUsd: 0.5, hours: 4, maxPayments: 20, agent: 'ops' }, { proposer: 'alice', by: 'cli:alice' });
  G.voteTeamGrant(ps.id, 'approve', local('alice'));
  G.voteTeamGrant(ps.id, 'approve', local('bob'));
  G.revokeTeamGrant(ps.id, local('carol'));
  await settle();
  got = since(c);
  const st = got.telegram.map((m) => m.body.text);
  check('session: proposed, created, ended: three messages per channel', Object.values(got).every((xs) => xs.length === 3) && /team session proposed/.test(st[0]) && /team session created/.test(st[1]) && /team session ended/.test(st[2]) && /Ended by <b>carol<\/b> alone/.test(st[2]), st.join(' || ').slice(0, 300));
  check('session: merchants, budget, per-payment cap, max payments and the `session approve` command', unzw(st[0]).includes('<code>api.example.com</code>, <code>data.example.org</code>') && /budget <b>\$5\.00<\/b>, at most \$0\.50 per payment, at most 20 payments/.test(st[0]) && /4h,/.test(st[0]) && st[0].includes(`leeway-mcp session approve ${ps.id} --as &lt;you&gt;`), st[0]);

  /* ---------- 4. defanging: request-carried text in every channel ---------- */
  const hostile = '<b>x</b> https://evil.example/approve?id=1 \u202eevil\u200d @everyone [click](https://evil.example)';
  const nt = N.teamNotice({ event: 'denied', subject: 'grant', id: 'G0123456789ABCDEF', record: { counterparty: hostile, maxUsdTotal: 1, agentId: hostile, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600e3).toISOString() }, proposedBy: hostile, reason: hostile, actor: 'alice', quorum: { required: 2, approved_by: [hostile], denied_by: [] } });
  check('defang (Telegram HTML): markup escaped, URLs broken, bidi and zero-width joiners removed, no clickable link', !/<b>x<\/b>/.test(nt.html) && nt.html.includes('&lt;b&gt;x&lt;/b&gt;') && !/https:\/\//.test(nt.html) && nt.html.includes('https:\u200b//evil\u200b.example') && !/[\u202e\u200d]/.test(nt.html), nt.html.slice(0, 300));
  check('defang: the webhook text is the same cleaned text (the JSON terms stay exact for machines)', !/https:\/\//.test(nt.webhook.text) && nt.webhook.terms.counterparty === hostile);
  fs.rmSync(N.teamNoticeStateFile(), { force: true }); // a fresh hour: the rate limits are checked below
  await N.notifyTeamGrantEvent({ event: 'proposed', subject: 'grant', id: 'G0123456789ABCDEF', record: { counterparty: '0x' + '1'.repeat(40), maxUsdTotal: 1 }, proposedBy: 'bob' }); // a denied notice follows an announced proposal
  c = counts();
  await N.notifyTeamGrantEvent({ event: 'denied', subject: 'grant', id: 'G0123456789ABCDEF', record: { counterparty: hostile, maxUsdTotal: 1, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600e3).toISOString() }, proposedBy: 'bob', reason: hostile, actor: 'alice' });
  got = since(c);
  const dslack = got.slack[0]?.text ?? '', ddisc = got.discord[0]?.content ?? '', dmail = got.email[0] ? mailText(got.email[0]).text : '';
  check('defang (Slack, Discord, email): no live URL, no mass mention, no markup from the request', once(got) && [dslack, ddisc, dmail].every((t) => !/https:\/\//.test(t)) && !dslack.includes('<b>') && !/(^|[^\\])@everyone/.test(ddisc) && ddisc.includes('\\@everyone') && !/\[click\]\(/.test(ddisc) && !/[\u202e\u200d]/.test(dslack + ddisc + dmail), ddisc.slice(0, 200));

  /* ---------- 4b. Discord: the 2000-character limit is budgeted after escaping (Z-N3) ---------- */
  fs.rmSync(N.teamNoticeStateFile(), { force: true });
  c = counts();
  const label = 'a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p-q-r-s-t-u-v-w-x-y-z-0-1-2-3-4-5';
  const longMerchants = Array.from({ length: 12 }, (_, i) => `${label}.${label.slice(0, 30)}${i}.com`);
  const pl = G.proposeTeamGrant('session', { merchants: longMerchants, budgetUsd: 99, perPaymentUsd: 1, hours: 2, agent: 'ops' }, { proposer: 'bob', by: 'cli:bob' });
  await settle();
  got = since(c);
  const dl = got.discord[0]?.content ?? '';
  check('Z-N3: Discord, 12 long hyphenated merchants: within 2000 characters after escaping, with the budget, the vote command and "only notifies" kept', got.discord.length === 1 && dl.length <= 2000 && /budget/.test(dl) && dl.replace(/\\(.)/g, '$1').includes(`session approve ${pl.id}`) && /only notifies/.test(dl) && /\+\d+ more/.test(dl), `${dl.length} · ${JSON.stringify(dl.slice(-160))}`);
  const line2 = (t) => String(t).split('\n')[1] ?? '';
  check('Z-N3: the "only notifies, no button approves" sentence comes right after the title on every channel', [dl, tgText(got), got.slack[0]?.text, mailText(got.email[0]).text].every((t) => line2(t).includes('only notifies')), line2(dl));
  G.voteTeamGrant(pl.id, 'deny', { ...local('bob'), withdraw: true });

  /* ---------- 4c. a rogue approver cannot use up an honest approver's notices (Z-N2) ---------- */
  fs.rmSync(N.teamNoticeStateFile(), { force: true });
  await settle();
  const junk = [0, 1, 2].map((i) => G.proposeTeamGrant('grant', { counterparty: '0x' + String(i).repeat(40), maxUsdTotal: 1, hours: 1, agent: 'ops' }, { proposer: 'carol', by: 'cli:carol' }));
  await settle();
  for (const j of junk) G.voteTeamGrant(j.id, 'deny', { ...local('alice'), withdraw: true });
  await settle();
  c = counts();
  const honest = G.proposeTeamGrant('grant', { counterparty: '0x' + 'a'.repeat(40), maxUsdTotal: 90, hours: 4, agent: 'ops' }, { proposer: 'alice', by: 'cli:alice' });
  await settle();
  got = since(c);
  check('Z-N2: carol proposes three, alice withdraws all three: her own proposal is still announced on every channel', once(got) && tgText(got).includes(honest.id) && /team grant proposed/.test(tgText(got)), JSON.stringify(Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v.length]))));
  G.voteTeamGrant(honest.id, 'deny', { ...local('bob'), withdraw: true });
  await settle();

  /* ---------- 5. flood: rate limits ---------- */
  fs.rmSync(N.teamNoticeStateFile(), { force: true });
  const NOW = Date.now();
  const fake = (event, id, who) => ({ event, subject: 'grant', id, record: { counterparty: '0x' + '4'.repeat(40), maxUsdTotal: 10, createdAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + 3600e3).toISOString() }, proposedBy: who, actor: who, quorum: { required: 2, approved_by: [], denied_by: [] } });
  const gid = (i) => `G${String(i).padStart(16, '0')}`;
  c = counts();
  const r = [];
  for (let i = 0; i < 5; i++) r.push((await N.notifyTeamGrantEvent(fake('proposed', gid(i), 'alice'), { now: NOW + i })).length > 0);
  check(`flood: one approver's proposal notices are capped at ${N.NOTICE_LIMITS.perActorHour} an hour (5 proposals, 3 sent)`, r.join() === 'true,true,true,false,false' && sent.telegram.length - c.telegram === 3, r.join());
  for (let i = 5; i < 30; i++) await N.notifyTeamGrantEvent(fake(i % 2 ? 'withdrawn' : 'proposed', gid(i), ['bob', 'carol', 'dave', 'erin', 'frank', 'gina', 'hal', 'ivy', 'jo'][i % 9]), { now: NOW + i });
  check(`flood: proposal notices from everyone are capped at ${N.NOTICE_LIMITS.proposalHour} an hour; a withdrawal of a proposal that was never announced sends nothing`, sent.telegram.length - c.telegram === N.NOTICE_LIMITS.proposalHour && sent.telegram.slice(c.telegram).every((m) => /team grant proposed/.test(m.body.text)), String(sent.telegram.length - c.telegram));
  const before = sent.telegram.length;
  const dec = await N.notifyTeamGrantEvent(fake('approved', gid(99), 'bob'), { now: NOW + 40 });
  const dt = sent.telegram.at(-1)?.body?.text ?? '';
  const st8 = JSON.parse(fs.readFileSync(N.teamNoticeStateFile(), 'utf8'));
  check('flood: a decision notice (created) still goes out, counted apart, and says how many notices were dropped', dec.length === 5 && sent.telegram.length === before + 1 && /\(\d+ earlier team grant notice\(s\) were not sent: rate limit/.test(dt) && JSON.parse(sent.webhook.at(-1).raw).suppressed > 0 && st8.suppressed === 0, dt.slice(-200));
  const later = await N.notifyTeamGrantEvent(fake('proposed', gid(100), 'alice'), { now: NOW + 3600e3 + 1000 });
  check('flood: an hour later proposal notices are sent again', later.length === 5);
  const dropped = await N.notifyTeamGrantEvent(fake('proposed', gid(3), 'alice'), { now: NOW + 3600e3 + 2000 });
  check('Z-N2: a notice dropped by the rate limit is not marked sent: the same event goes out once there is room', dropped.length === 5);
  check('… and then once only (a duplicate sends nothing)', (await N.notifyTeamGrantEvent(fake('proposed', gid(3), 'alice'), { now: NOW + 3600e3 + 3000 })).length === 0);
  // end to end: an approver who proposes in a loop reaches the per-approver cap on proposals; each announced proposal's
  // withdrawal is announced too (it follows its proposal, never beyond it)
  fs.rmSync(N.teamNoticeStateFile(), { force: true });
  c = counts();
  for (let i = 0; i < 3; i++) { const p = G.proposeTeamGrant('grant', { counterparty: '0x' + String(5 + i).repeat(40), maxUsdTotal: 10, hours: 1, agent: 'ops' }, { proposer: 'bob', by: 'cli:bob' }); G.voteTeamGrant(p.id, 'deny', { ...local('bob'), withdraw: true }); }
  await settle();
  check('flood end to end: bob proposes and withdraws three times: 3 proposals and 3 withdrawals announced, nothing dropped', sent.telegram.length - c.telegram === 6 && JSON.parse(fs.readFileSync(N.teamNoticeStateFile(), 'utf8')).suppressed === 0, String(sent.telegram.length - c.telegram));

  /* ---------- 6. off: preview off, or no channel ---------- */
  process.env.LEEWAY_TEAM_GRANTS = '';
  fs.rmSync(N.teamNoticeStateFile(), { force: true });
  c = counts();
  const offSent = await N.notifyTeamGrantEvent(fake('proposed', gid(200), 'alice'));
  const offRoute = await authed('alice', 'GET', '/team/grants');
  check('flag off: no notice is sent or recorded, and /team/grants is 404 like any unknown route', offSent.length === 0 && Object.values(since(c)).every((xs) => xs.length === 0) && !fs.existsSync(N.teamNoticeStateFile()) && offRoute.status === 404 && offRoute.json?.error === 'not found');
  process.env.LEEWAY_TEAM_GRANTS = 'preview';
  // no channel configured: a separate process (the Telegram setting is read once at start-up), preview on, a real proposal
  const noDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-teamgrants-notify-none-'));
  fs.writeFileSync(path.join(noDir, 'approvers.json'), JSON.stringify({ approvers: ['alice', 'bob', 'carol'].map((id) => ({ id, name: id, publicKey: spki(K[id]) })) }, null, 2), { mode: 0o600 });
  const script = `
    globalThis.fetch = async (u) => { console.log('FETCH ' + u); throw new Error('no network'); };
    const { transport } = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'outbound.js')).href)});
    transport.post = async (u) => { console.log('POST ' + u); throw new Error('no network'); };
    await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'agents.js')).href)});
    const T = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'team.js')).href)});
    const G = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'teamgrants.js')).href)});
    const N = await import(${JSON.stringify(pathToFileURL(path.join(HERE, '..', 'src', 'teamnotify.js')).href)});
    T.initRoster({ quorum: 'default=2' });
    const p = G.proposeTeamGrant('grant', { counterparty: '0x${'6'.repeat(40)}', maxUsdTotal: 10, hours: 1, agent: 'ops' }, { proposer: 'alice', by: 'cli:alice' });
    await G.teamGrantNoticesSettled();
    const fs = await import('node:fs');
    console.log('RESULT ' + JSON.stringify({ id: p.id, state: fs.existsSync(N.teamNoticeStateFile()), direct: await N.notifyTeamGrantEvent({ event: 'proposed', subject: 'grant', id: p.id, record: p.record, proposedBy: 'alice' }) }));
  `;
  const noEnv = { ...process.env, ...BASE_ENV, LEEWAY_LEDGER: path.join(noDir, 'l.json'), LEEWAY_LEDGER_LOG: path.join(noDir, 'l.jsonl'), LEEWAY_GRANTS: path.join(noDir, 'g.json'), LEEWAY_SESSIONS: path.join(noDir, 's.json'), LEEWAY_APPROVALS: path.join(noDir, 'a.json'), LEEWAY_INTENTS: path.join(noDir, 'i.json'), LEEWAY_IDEMPOTENCY: path.join(noDir, 'idem'), LEEWAY_APPROVERS_FILE: path.join(noDir, 'approvers.json') };
  for (const k of Object.keys(CHANNELS)) noEnv[k] = '';
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: noEnv, encoding: 'utf8', cwd: path.join(HERE, '..'), timeout: 60_000 });
  const res = /RESULT (.*)/.exec(child.stdout)?.[1];
  const parsed = res ? JSON.parse(res) : null;
  check('no channel configured (preview on): a proposal sends nothing, writes no notice state, opens no connection', parsed && /^G/.test(parsed.id) && parsed.state === false && parsed.direct.length === 0 && !/FETCH|POST/.test(child.stdout), `${child.status} ${child.stdout.trim().slice(-300)} ${child.stderr.trim().slice(0, 700)}`);
  fs.rmSync(noDir, { recursive: true, force: true });
} catch (e) {
  console.error(e);
  failed++;
} finally {
  server?.close();
  smtp.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`\nteam grant notifications (preview): ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
