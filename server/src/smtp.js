// Minimal SMTP submission client (node:net / node:tls, no dependency) for approval emails: one
// text/plain message per request. Supports implicit TLS (port 465), STARTTLS (587, required when
// chosen: a server that does not offer it is refused, so a downgrade cannot strip TLS) and plain SMTP
// for a relay on this machine. AUTH PLAIN is only sent over TLS or to a loopback host.
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import crypto from 'node:crypto';

const ADDR = /^[^\s<>@,;"\\]+@[^\s<>@,;"\\]+$/;
export const SMTP_SECURITY = ['tls', 'starttls', 'none'];
/**
 * LEEWAY_SMTP_SECURITY and the port, as sendMail takes them: { security, port, error }. Case and surrounding spaces are
 * ignored ("TLS", "starttls "); any other value (ssl, ssl/tls, on, ...) is an error, never a plain connection: before
 * 1.5.4 a value that was not exactly "tls" or "starttls" opened a plain socket and sent the login in clear (round 1,
 * report 86). Unset: STARTTLS on 587, implicit TLS when the port is 465.
 */
export function smtpSecurity(env = process.env) {
  const raw = env.LEEWAY_SMTP_SECURITY;
  const v = String(raw ?? '').trim().toLowerCase();
  if (v && !SMTP_SECURITY.includes(v)) return { security: null, port: null, error: `LEEWAY_SMTP_SECURITY="${raw}" is invalid: expected tls (implicit TLS, port 465), starttls (port 587) or none (a relay on this machine)` };
  const port = Number(String(env.LEEWAY_SMTP_PORT ?? '').trim() || (v === 'tls' ? 465 : v === 'none' ? 25 : 587));
  return { security: v || (port === 465 ? 'tls' : 'starttls'), port, error: null };
}
const isLoopback = (h) => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(h).toLowerCase());
const noCrlf = (s) => String(s).replace(/[\r\n]+/g, ' ');
const encWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);

/** The RFC 5322 message: headers + base64 text body. Exported for tests. */
export function buildMessage({ from, to, subject, text, date = new Date() }) {
  const body = Buffer.from(String(text).replace(/\r?\n/g, '\r\n')).toString('base64').replace(/.{76}/g, '$&\r\n');
  return [
    `From: ${from}`, `To: ${to.join(', ')}`, `Subject: ${encWord(noCrlf(subject))}`, `Date: ${date.toUTCString()}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@leeway-mcp>`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64', 'Auto-Submitted: auto-generated', 'X-Auto-Response-Suppress: All', '', body,
  ].join('\r\n');
}

/**
 * Sends one message. security: 'tls' | 'starttls' | 'none'. Resolves to the server's final reply, rejects
 * on any unexpected reply, timeout or refused downgrade.
 */
export async function sendMail({ host, port, security = 'starttls', user, pass, from, to, subject, text, timeoutMs = 15000, tlsOptions = {} }) {
  if (!ADDR.test(from)) throw new Error('invalid sender address');
  const rcpts = (Array.isArray(to) ? to : String(to).split(',')).map((s) => s.trim()).filter(Boolean);
  if (!rcpts.length || !rcpts.every((r) => ADDR.test(r))) throw new Error('invalid recipient address');
  // only the three canonical values: anything else would fall through to a plain connection (fail closed)
  if (!SMTP_SECURITY.includes(security)) throw new Error(`invalid SMTP security "${String(security).slice(0, 32)}": expected tls, starttls or none`);
  if (user && security === 'none' && !isLoopback(host)) throw new Error('refusing to send SMTP credentials without TLS to a remote host');

  let sock = security === 'tls'
    ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ...tlsOptions })
    : net.connect({ host, port });
  let buf = '', waiter = null, failed = null;
  const onData = (d) => { buf += d.toString('utf8'); pump(); };
  const onErr = (e) => { failed = e; if (waiter) { const w = waiter; waiter = null; w.bad(e); } };
  const attach = (s) => { s.on('data', onData); s.on('error', onErr); s.setTimeout(timeoutMs, () => onErr(new Error('SMTP timeout'))); };
  // a reply is complete at a line "NNN text" (no dash after the code)
  function pump() {
    if (!waiter) return;
    const m = /(^|\r\n)(\d{3}) [^\r\n]*\r\n/.exec(buf);
    if (!m) return;
    const end = m.index + m[0].length;
    const reply = buf.slice(0, end); buf = buf.slice(end);
    const w = waiter; waiter = null; w.ok({ code: Number(m[2]), text: reply });
  }
  const next = () => new Promise((ok, bad) => { if (failed) return bad(failed); waiter = { ok, bad }; pump(); });
  const cmd = async (line, want) => {
    if (line != null) sock.write(line + '\r\n');
    const r = await next();
    if (!want.includes(r.code)) throw new Error(`SMTP ${line ? line.split(' ')[0] : 'greeting'} refused: ${r.text.trim().split('\r\n').at(-1)}`);
    return r;
  };

  attach(sock);
  try {
    if (security === 'tls') await new Promise((ok, bad) => { sock.once('secureConnect', ok); sock.once('error', bad); });
    await cmd(null, [220]);
    const name = noCrlf(os.hostname() || 'leeway').replace(/[^A-Za-z0-9.-]/g, '') || 'leeway';
    let ehlo = await cmd(`EHLO ${name}`, [250]);
    if (security === 'starttls') {
      if (!/^250[ -]STARTTLS\b/im.test(ehlo.text)) throw new Error('SMTP server does not offer STARTTLS (LEEWAY_SMTP_SECURITY=starttls)');
      await cmd('STARTTLS', [220]);
      // anything the server sent after its 220 arrived before TLS: an on-path attacker can append fake replies there
      // (STARTTLS response injection). Abort rather than read them as replies inside TLS.
      if (buf.length) throw new Error('SMTP server sent data after the STARTTLS reply, before TLS: refused (possible response injection)');
      buf = '';
      sock.removeListener('data', onData); sock.removeListener('error', onErr);
      sock = tls.connect({ socket: sock, servername: net.isIP(host) ? undefined : host, ...tlsOptions });
      await new Promise((ok, bad) => { sock.once('secureConnect', ok); sock.once('error', bad); });
      attach(sock);
      ehlo = await cmd(`EHLO ${name}`, [250]);
    }
    if (user) await cmd(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass ?? ''}`).toString('base64')}`, [235]);
    await cmd(`MAIL FROM:<${from}>`, [250]);
    for (const r of rcpts) await cmd(`RCPT TO:<${r}>`, [250, 251]);
    await cmd('DATA', [354]);
    const msg = buildMessage({ from, to: rcpts, subject, text }).replace(/(^|\r\n)\./g, '$1..'); // dot-stuffing
    const done = await cmd(`${msg}\r\n.`, [250]);
    try { sock.write('QUIT\r\n'); } catch { /* closing anyway */ }
    return done.text.trim();
  } finally {
    setTimeout(() => sock.destroy(), 50).unref();
  }
}
