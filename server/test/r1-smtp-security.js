// Break Leeway Round 1, report 86: a LEEWAY_SMTP_SECURITY that is not exactly "tls" or "starttls" ("TLS", "ssl",
// "starttls ") opened a plain connection and sent AUTH PLAIN (and the decision links) in clear. Now the value is read
// case- and space-insensitively, anything else is refused at send and stops the server at start. Offline: a fake SMTP
// server on 127.0.0.1 records what it receives; no real mail server, no real credentials.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as S from '../src/smtp.js';

const { sendMail } = S;
// (missing here, as in 1.5.3, it fails its checks rather than the whole test)
const smtpSecurity = (env) => S.smtpSecurity(env);

const HERE = path.dirname(fileURLToPath(import.meta.url));
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const unit = (name, fn, extra) => { let ok = false, e = ''; try { ok = fn(); } catch (x) { e = String(x.message); } check(name, ok, e || (ok ? '' : extra?.() ?? '')); };

/* ---- the reading ---- */
const r = (v, port) => smtpSecurity({ ...(v !== undefined && { LEEWAY_SMTP_SECURITY: v }), ...(port && { LEEWAY_SMTP_PORT: port }) });
unit('"TLS" reads as tls on port 465', () => r('TLS').security === 'tls' && r('TLS').port === 465 && !r('TLS').error);
unit('"starttls " (trailing space) reads as starttls on port 587', () => r('starttls ').security === 'starttls' && r('starttls ').port === 587);
unit('" None" reads as none on port 25', () => r(' None').security === 'none' && r(' None').port === 25);
unit('unset: starttls on 587, tls when the port is 465', () => r(undefined).security === 'starttls' && r(undefined).port === 587 && r(undefined, '465').security === 'tls');
for (const v of ['ssl', 'SSL/TLS', 'on', 'true', 'tls1.2', 'start-tls']) unit(`"${v}" is an error, not a plain connection`, () => r(v).security === null && /LEEWAY_SMTP_SECURITY=".*" is invalid/.test(r(v).error ?? ''), () => r(v).error);

/* ---- sendMail never opens a plain connection for a value it does not know ---- */
const got = [];
const srv = net.createServer((s) => {
  got.push('connect');
  s.write('220 fake ESMTP\r\n');
  s.on('data', (d) => {
    const t = d.toString('utf8');
    got.push(t.trim());
    if (/^EHLO/i.test(t)) s.write('250-fake\r\n250 AUTH PLAIN\r\n');
    else if (/^AUTH/i.test(t)) s.write('235 ok\r\n');
    else s.write('250 ok\r\n');
  });
  s.on('error', () => {});
});
await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
const port = srv.address().port;
for (const security of ['TLS', 'ssl', 'starttls ', '']) {
  got.length = 0;
  let err = null;
  try { await sendMail({ host: '127.0.0.1', port, security, user: 'u', pass: 'not-a-real-password', from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't', timeoutMs: 3000 }); } catch (e) { err = e; }
  check(`sendMail(security "${security}") is refused before it connects (no plain AUTH)`, err && /invalid SMTP security/.test(err.message) && !got.length, `${err?.message ?? 'sent'} · ${JSON.stringify(got).slice(0, 120)}`);
}
srv.close();

/* ---- an invalid value stops the server at start ---- */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-r1-smtp-'));
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_'))),
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'),
  LEEWAY_SMTP_HOST: 'smtp.example.com', LEEWAY_EMAIL_FROM: 'a@example.com', LEEWAY_EMAIL_TO: 'b@example.com', LEEWAY_SMTP_SECURITY: 'ssl',
};
const p = spawnSync(process.execPath, [path.join(HERE, '..', 'src', 'index.js')], { env, encoding: 'utf8', timeout: 60000, input: '' });
check('the server refuses to start with LEEWAY_SMTP_SECURITY=ssl and names the setting', p.status !== 0 && /refusing to start: invalid configuration[\s\S]*LEEWAY_SMTP_SECURITY="ssl" is invalid/.test(p.stderr), `${p.status} ${p.stderr.slice(-300)}`);
fs.rmSync(dir, { recursive: true, force: true });

console.log(failed ? `\n${failed} check(s) failed` : '\nall SMTP security checks pass');
process.exit(failed ? 1 : 0);
