// Log hygiene for the crew service: every line the process prints goes through scrub(), so a token, a session, an
// initData string or a full address that slips into a message never reaches journald. Optional JSON lines
// (CREW_LOG_FORMAT=json: {"ts","level","msg"} plus fields) for log shippers. Node built-ins only.
import util from 'node:util';

const RULES = [
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <redacted>'],
  [/(?<!\d)\d{5,15}:[A-Za-z0-9_-]{30,}/g, '<bot-token>'], // Telegram bot token (also inside api.telegram.org/bot<token>/ URLs)
  [/\blw1\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{20,}/g, '<session>'], // Mini App session token
  [/\b(hash|signature|query_id|auth_date)=[^&\s"']+/g, '$1=<redacted>'], // initData fields
  [/\buser=(%7B|\{)[^&\s]*/gi, 'user=<redacted>'],
  [/\binitData["']?\s*[:=]\s*["']?[^"'\s,}]+/gi, 'initData=<redacted>'],
  [/\b0x([0-9a-fA-F]{4})[0-9a-fA-F]{56}([0-9a-fA-F]{4})\b/g, '0x$1…$2'], // 32-byte hex (keys, hashes): never whole
  [/\b0x([0-9a-fA-F]{4})[0-9a-fA-F]{32}([0-9a-fA-F]{4})\b/g, '0x$1…$2'], // addresses: short form only
  [/\b[0-9a-f]{64}\b/g, '<hex64>'],
];

/** The text with secrets and personal data cut out or shortened. */
export function scrub(text) {
  let s = String(text);
  for (const [re, to] of RULES) s = s.replace(re, to);
  return s;
}

/**
 * Routes console.log / info / warn / error through scrub() (and JSON lines when json is true). Returns a function that
 * puts the originals back. Called once, by server.mjs at start.
 */
export function installLogHygiene({ json = false, stream = process.stdout, errStream = process.stderr, now = () => new Date().toISOString() } = {}) {
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const line = (level, args) => {
    const msg = scrub(util.format(...args));
    return json ? `${JSON.stringify({ ts: now(), level, msg })}\n` : `${msg}\n`;
  };
  console.log = (...a) => { stream.write(line('info', a)); };
  console.info = (...a) => { stream.write(line('info', a)); };
  console.warn = (...a) => { errStream.write(line('warn', a)); };
  console.error = (...a) => { errStream.write(line('error', a)); };
  return () => Object.assign(console, orig);
}

/** One structured line (event + fields), scrubbed; text mode prints `[crew] event k=v ...`. */
export function structured(event, fields = {}, { json = false } = {}) {
  if (json) return scrub(JSON.stringify({ ts: new Date().toISOString(), level: 'info', event, ...fields }));
  return scrub(`[crew] ${event} ${Object.entries(fields).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ')}`);
}
