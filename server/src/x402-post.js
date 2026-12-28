// x402 POST bodies (1.10 preview, LEEWAY_X402_POST=preview; design: docs/design/x402-post.md, 1.13). Some merchants
// sell x402 only on POST routes with a JSON body (an image model, a transcription job, a backtest). With the flag on,
// x402_quote and x402_pay take `method` (GET or POST), `body` and `content_type`; with it off (the default) no tool
// takes them and every request is a GET (1.13: x402_pay takes max_response_chars either way, responseBody below).
//
// What is sent is what is bound: x402Request() turns the agent's arguments into the exact bytes that go to the
// merchant (an object as canonical JSON, keys sorted; a string as it is, UTF-8), at most POST_BODY_MAX_BYTES, with a
// content type from a fixed list. Its SHA-256 (`digest`) is part of the approval's parameters (paramsHash), the
// approval card shows the method, the digest, the size (a Request line, 1.13) and the body itself (agent-supplied text,
// cleaned, cut, and with secret-looking values hidden: x402-redact.js, 1.13), and the ledger entry records the method,
// the digest and the size (never the body). An approved POST used with another body, method
// or content type is refused (the parameters differ). The paid request is the same method, bytes and content type plus
// PAYMENT-SIGNATURE (v2) or X-PAYMENT (v1), sent once: never retried after signing, never redirected.
import { createHash } from 'node:crypto';
import { printable } from './teamlog.js';
import { parseRpcJson, foldKey } from './canonical.js';
import { redactBody } from './x402-redact.js';

const ON = ['preview'];
export const X402_POST_FLAG = 'LEEWAY_X402_POST';
/** LEEWAY_X402_POST=preview: x402_quote and x402_pay take method, body and content_type. Environment only (configfile.js). */
export const x402PostOn = (env = process.env) => ON.includes(String(env.LEEWAY_X402_POST ?? '').trim().toLowerCase());
/**
 * LEEWAY_X402_POST_HOSTS (red team 1.10, F3; DESIGN open question 1): the merchant hosts a POST may go to, comma
 * separated, each `host` or `host:port` exactly as the URL names it (case and spaces ignored; no wildcard). Environment
 * only (configfile.js ENV_ONLY: a file would widen it). Unset or empty: no POST is sent at all, so the flag alone never
 * turns Leeway into a POST relay to any public host (S70) and an unlisted host never receives the unpaid POST (S71).
 * A GET is not affected.
 */
export const X402_POST_HOSTS_FLAG = 'LEEWAY_X402_POST_HOSTS';
export const postHosts = (env = process.env) => String(env.LEEWAY_X402_POST_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
/** Why a POST to `url` is refused before anything is requested (its host is not listed), or null. */
export function postHostRefusal(url, env = process.env) {
  let host;
  try { host = new URL(String(url)).host.toLowerCase(); } catch { return null; } // an invalid URL is refused by urlRefusal first
  const list = postHosts(env);
  if (!list.length) return 'x402 POST goes only to merchant hosts the owner lists in LEEWAY_X402_POST_HOSTS, and none is listed. Nothing was requested';
  if (!list.includes(host)) return `${host} is not listed in LEEWAY_X402_POST_HOSTS (x402 POST goes only to merchant hosts the owner lists). Nothing was requested`;
  return null;
}
/** The ledger's reason for a refused POST (outbound_refused, guard post_host): the host only, never the body or the path. */
export function postHostOwnerText(url) {
  let host = '';
  try { host = new URL(String(url)).host.toLowerCase(); } catch { /* none */ }
  return `an x402 POST to ${host || 'a host'} was refused before it was sent: the host is not in LEEWAY_X402_POST_HOSTS${postHosts().length ? '' : ' (none is listed)'}`;
}
/**
 * x402_authorize (1.11 "Pay from code", red team RT-1): why a payment for the agent's own HTTP client to `url` is refused
 * before anything is requested, or null. Leeway never sees the request that client sends with the header (its method,
 * its body): the method is only the caller's statement, and a header asked for "GET" pays a POST just as well. So every
 * payment from code follows the POST host rule, whatever method it declares.
 */
export function sdkHostRefusal(url, env = process.env) {
  let host;
  try { host = new URL(String(url)).host.toLowerCase(); } catch { return null; } // an invalid URL is refused by urlRefusal first
  const list = postHosts(env);
  const why = 'x402_authorize pays only merchant hosts the owner lists in LEEWAY_X402_POST_HOSTS: Leeway does not see the request your app sends with the header, so its method is only the caller\'s statement and every payment from code follows the x402 POST rules';
  if (!list.length) return `${why}, and none is listed. Nothing was requested`;
  if (!list.includes(host)) return `${host} is not listed in LEEWAY_X402_POST_HOSTS (${why}). Nothing was requested`;
  return null;
}
/** The ledger's reason for a refused payment from code (outbound_refused, guard post_host): the host only. */
export function sdkHostOwnerText(url) {
  let host = '';
  try { host = new URL(String(url)).host.toLowerCase(); } catch { /* none */ }
  return `an x402 payment for the agent's own HTTP client to ${host || 'a host'} was refused before anything was requested: the host is not in LEEWAY_X402_POST_HOSTS${postHosts().length ? '' : ' (none is listed)'}`;
}
/** The largest request body x402_pay sends (bytes, after serialisation; 1.10: 64 KiB, 1.13: 16 KiB). */
export const POST_BODY_MAX_BYTES = 16 * 1024;
/** The methods x402_quote and x402_pay send. PUT, PATCH and DELETE are refused (docs/design/x402-post.md). */
export const X402_METHODS = Object.freeze(['GET', 'POST']);
/** The content types a POST body may have (sent as written here). Multipart and everything else are refused. */
export const POST_CONTENT_TYPES = Object.freeze(['application/json', 'text/plain', 'application/x-www-form-urlencoded']);
/** How much of the body the approval card shows (characters; every channel cuts it further and says how much it hides). */
export const BODY_SHOWN_MAX = 4096;
const MAX_DEPTH = 32;
export const POST_DISABLED = 'method, body and content_type are not available: x402 POST is disabled on this server (LEEWAY_X402_POST is not set to preview), and a POST is never sent as a GET. Nothing was requested';

/** The SHA-256 of the bytes x402_pay sends (hex). */
export const bodyDigest = (bytes) => createHash('sha256').update(bytes ?? Buffer.alloc(0)).digest('hex');
/** The most of the (escaped) body text the approval record keeps for `leeway-mcp approvals <id>` (approvals.js ARGS_KEPT_MAX). */
export const BODY_KEPT_MAX = 65536;

// the body as the owner reads it (red team 1.10, F1): agent-written text, so every character a screen would not show as
// a glyph of its own (bidi overrides and isolates, zero-width characters, line and paragraph separators, C1 controls,
// private use, unassigned, Default_Ignorable: teamlog.js printable) is written as \uXXXX, as the MCP spend firewall's
// arguments are (mcpgateway.js argsText). A line break or tab is a space, as every channel shows it (and as the stored
// copy is, approvals.js cutText, so the kept copy starts with it). The bytes sent, their size and their digest are
// unchanged: only what the card shows is escaped
const shownBody = (text) => printable(text.replace(/[\r\n\t]/g, ' '));
const cutUnits = (s, n) => (s.length <= n ? s : s.slice(0, /[\ud800-\udbff]/.test(s[n - 1]) ? n - 1 : n)); // never half a surrogate pair

// canonical JSON of a JSON value: object keys sorted (code unit order), no whitespace, bounded nesting. Refuses what
// JSON cannot carry exactly (a non-finite number, a bigint, a function, undefined inside an array)
function canonical(v, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error(`body nests deeper than ${MAX_DEPTH} levels`);
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('body holds a number JSON cannot carry'); return JSON.stringify(v); }
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x, depth + 1)).join(',')}]`;
  const proto = typeof v === 'object' ? Object.getPrototypeOf(v) : undefined;
  if (proto === Object.prototype || proto === null) {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    if (keys.includes('__proto__')) throw new Error('body has a "__proto__" key');
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k], depth + 1)}`).join(',')}}`;
  }
  throw new Error(`body holds a value JSON cannot carry (${typeof v})`);
}

// JSON text as written (a string body): the deepest nesting of [ and { outside strings, and where the first complete
// value ends (index after it, or -1). Round 2 M1 (a string body nested past MAX_DEPTH blanked the owner's preview) and
// L5 (two JSON values back to back: a reader that takes the first value reads another body than one that fails)
function jsonShape(text) {
  let depth = 0, max = 0, inStr = false, first = -1;
  const start = text.search(/\S/);
  for (let i = Math.max(0, start); i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '[' || c === '{') { depth++; if (depth > max) max = depth; }
    else if (c === ']' || c === '}') { depth--; if (depth === 0 && first < 0) first = i + 1; }
  }
  return { max, first };
}

// why a form-encoded body can be read two ways, or null: names as URLSearchParams decodes them (+ is a space, %XX)
function formAmbiguity(text) {
  if (text.includes(';')) return 'a raw ";" (some servers split on it as on "&"): percent-encode it as %3B';
  const seen = new Map();
  for (const [k] of new URLSearchParams(text)) {
    const f = foldKey(k);
    if (seen.has(f)) return seen.get(f) === k ? `the name "${k.slice(0, 64)}" appears twice` : `the names "${seen.get(f).slice(0, 64)}" and "${k.slice(0, 64)}" differ only in case`;
    seen.set(f, k);
  }
  return null;
}

/**
 * The request x402_quote / x402_pay send, from the agent's `method`, `body` and `content_type`:
 *   { post: false, method: 'GET' }                                  no method, body or content type (1.9.0, unchanged)
 *   { post: true, method: 'POST', bytes, contentType, digest, size, shown }
 *   { error }                                                       refused before anything is requested
 * `bytes` is the Buffer sent both times (the unpaid request and the paid one); `digest` its SHA-256 (hex); `shown` the
 * body as the owner's card shows it (the text, at most BODY_SHOWN_MAX characters; `size` is the full byte count).
 * `enabled`: whether the preview is on (off: any of the three arguments is refused, so a POST never silently becomes
 * a GET when a caller passes them directly).
 */
export function x402Request({ method, body, contentType } = {}, { enabled = x402PostOn() } = {}) {
  const given = method !== undefined || body !== undefined || contentType !== undefined;
  if (!given) return { post: false, method: 'GET' };
  if (!enabled) return { error: POST_DISABLED };
  const m = method === undefined ? null : method;
  if (m !== null && !X402_METHODS.includes(m)) return { error: `method must be GET or POST (got ${JSON.stringify(String(m)).slice(0, 20)}; PUT, PATCH and DELETE are not sent). Nothing was requested` };
  if (m === null) return { error: 'body and content_type need method "POST". Nothing was requested' };
  if (m === 'GET') {
    if (body !== undefined || contentType !== undefined) return { error: 'a GET request carries no body or content_type: use method "POST". Nothing was requested' };
    return { post: false, method: 'GET' };
  }
  if (contentType !== undefined && !POST_CONTENT_TYPES.includes(contentType)) return { error: `content_type must be one of ${POST_CONTENT_TYPES.join(', ')}. Nothing was requested` };
  if (body === undefined) {
    if (contentType !== undefined) return { error: 'content_type without a body: give the body, or leave content_type out. Nothing was requested' };
    const bytes = Buffer.alloc(0);
    return { post: true, method: 'POST', bytes, contentType: null, digest: bodyDigest(bytes), size: 0, shown: '', shownBytes: 0, kept: null, redaction: { hidden: 0, keys: [], kinds: [] } };
  }
  const ct = contentType ?? 'application/json';
  let text;
  if (typeof body === 'string') {
    if (ct === 'application/json') { try { JSON.parse(body); } catch { return { error: 'body is a string that is not JSON, and content_type is application/json: send it as an object, or set content_type text/plain. Nothing was requested' }; } }
    if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(body)) return { error: 'body holds a lone surrogate (not valid UTF-8 text). Nothing was requested' };
    // a byte order mark (round 2 L5): JSON.parse refuses it, so a text/plain body that is JSON after it skipped the
    // duplicate-key check, while lenient merchant parsers strip it and read the JSON
    if (body.startsWith('\ufeff')) return { error: 'body starts with a byte order mark (U+FEFF): send it without one. Nothing was requested' };
    if (ct !== 'application/x-www-form-urlencoded' && /^\s*[[{]/.test(body)) {
      const shape = jsonShape(body);
      // the depth object bodies already have (canonical, MAX_DEPTH), for a body written as a string too (round 2 M1)
      if (shape.max > MAX_DEPTH) return { error: `body nests deeper than ${MAX_DEPTH} levels. Nothing was requested` };
      // two JSON values back to back (round 2 L5): a reader that takes the first value acts on another body than the
      // owner reads
      if (ct === 'text/plain' && shape.first > 0 && body.slice(shape.first).trim() !== '') {
        let firstIsJson = false;
        try { JSON.parse(body.slice(0, shape.first)); firstIsJson = true; } catch { /* not JSON at all: plain text */ }
        if (firstIsJson) return { error: 'body is a JSON value followed by more text (two JSON values back to back read differently by different readers): send one JSON value. Nothing was requested' };
      }
    }
    text = body;
  } else if (body && typeof body === 'object' && !Array.isArray(body)) {
    if (ct !== 'application/json') return { error: 'an object body is sent as JSON: content_type must be application/json (or send a string). Nothing was requested' };
    try { text = canonical(body); } catch (e) { return { error: `${e.message}. Nothing was requested` }; }
  } else return { error: 'body must be a JSON object or a string. Nothing was requested' };
  // a JSON body must read the same to every reader (red team 1.10, F6): no duplicate key and no two keys equal up to
  // Unicode case folding, at any depth (canonical.js parseRpcJson, the firewall's rule), else the owner reads one key
  // and a last-wins or Go encoding/json merchant acts on the other. Checked for a body declared JSON and for a
  // text/plain body that is JSON (merchants that read JSON whatever the content type)
  if (ct !== 'application/x-www-form-urlencoded') {
    let json = ct === 'application/json';
    if (!json) { try { JSON.parse(text); json = true; } catch { /* plain text */ } }
    const strict = json ? parseRpcJson(text) : null;
    if (strict?.error && /duplicate key|differ only in case|__proto__/.test(strict.error)) return { error: `body is JSON that readers can read differently (${strict.error.slice(0, 160)}). Nothing was requested` };
  }
  // a form body the same way (red team 1.10, I6): a repeated name (parameter pollution: one reader takes the first,
  // another the last, a third a list), two names equal up to case, or a raw ";" (some servers split on it, others do not)
  if (ct === 'application/x-www-form-urlencoded') { const why = formAmbiguity(text); if (why) return { error: `body is a form that readers can read differently (${why}). Nothing was requested` }; }
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > POST_BODY_MAX_BYTES) return { error: `body is ${bytes.length} bytes; x402_pay sends at most ${POST_BODY_MAX_BYTES}. Nothing was requested` };
  // the preview (1.13): secret-looking values hidden (x402-redact.js), so a secret in the body reaches no chat service and
  // no approval record. A body the redactor cannot read is refused (round 2 M1, fail closed): a POST is never sent with
  // a body the owner cannot be shown
  let red = null;
  try { red = redactBody(text, ct); } catch { red = null; }
  if (!red) return { error: 'the body cannot be shown to the owner (its preview could not be built): nothing was requested' };
  // `shown`: the first BODY_SHOWN_MAX characters of the escaped, redacted text; `shownBytes` its full size, so every
  // channel can count what it does not show; `kept`: a longer text, up to BODY_KEPT_MAX characters, kept with the
  // approval record
  const all = shownBody(red.text);
  return { post: true, method: 'POST', bytes, contentType: ct, digest: bodyDigest(bytes), size: bytes.length, shown: cutUnits(all, BODY_SHOWN_MAX), shownBytes: Buffer.byteLength(all), kept: all.length > BODY_SHOWN_MAX ? cutUnits(all, BODY_KEPT_MAX) : null, redaction: { hidden: red.hidden, keys: red.keys, kinds: red.kinds } };
}

/**
 * The request of a POST the caller's own x402 client made (x402_authorize, x402client.js, 1.11 "Pay from code"): Leeway
 * never sees that body, so nothing about it is bound or recorded. Leeway's own probe is a POST with no body; the paid
 * request is sent by the caller's client, not by Leeway. The approval binds the method and says the body was the
 * caller's (`body: "client"`, so its hash is never the one of an x402_pay POST, which binds the body it sends), the
 * ledger entry records the method (no digest), and the card says Leeway did not see the body. The 1.10 POST rules
 * apply unchanged: the host must be in LEEWAY_X402_POST_HOSTS, nothing is sent while spending is stopped, no MPP, no
 * intent mandate covers it.
 */
export function clientPostRequest() {
  return Object.freeze({ post: true, client: true, method: 'POST', bytes: Buffer.alloc(0), contentType: null, digest: null, size: 0, shown: '', shownBytes: 0, kept: null });
}
/** The text the card and the agent read for a client POST (no body, no digest: Leeway did not see it). */
export const CLIENT_BODY_TEXT = 'the body was sent by your own HTTP client: Leeway did not see it, and the payment does not bind it';

/** fetch init for the request (unpaid or paid): GET exactly as 1.9.0 sent it; POST with its method, bytes and content type. */
export function requestInit(r, extraHeaders = {}) {
  if (!r?.post) return { headers: { Accept: 'application/json', ...extraHeaders } };
  return { method: 'POST', headers: { Accept: 'application/json', ...(r.contentType && { 'Content-Type': r.contentType }), ...extraHeaders }, body: r.bytes };
}

/** The approval parameters a POST adds (bound by paramsHash). Nothing for a GET, so 1.9.0 approvals hash as before. */
export const requestParams = (r) => (r?.client ? { method: 'POST', body: 'client' } : r?.post ? { method: 'POST', bodySha256: r.digest, contentType: r.contentType } : {});
/** The ledger fields a POST adds (policy.js cleanMeta keeps them for tool x402): the method, the digest and (1.13) the size. */
export const requestMeta = (r) => (r?.client ? { httpMethod: 'POST' } : r?.post ? { httpMethod: 'POST', bodyDigest: r.digest, bodyBytes: r.size } : {});
/**
 * How the approval summary names the request: "… for POST <url> (body 123 bytes application/json, sha256 0123abcd…89ef)".
 * `requestVerb` goes before the URL (red team 1.10, F4): every channel cuts the summary at 400 characters, and a long
 * host name (twice: merchant and URL) pushed a label after the URL off the end, so the owner read a GET.
 */
export const requestVerb = (r) => (r?.post ? 'POST ' : '');
export const requestLabel = (r) => (r?.client ? ' (body sent by your app, not seen by Leeway)' : r?.post ? ` (body ${r.size} bytes${r.contentType ? ` ${r.contentType}` : ''}, sha256 ${r.digest.slice(0, 12)}…${r.digest.slice(-4)})` : '');
/**
 * The card details a POST adds: the body as the agent wrote it (escaped, see shownBody), for every channel's "Arguments"
 * line (approvals.js boundedDetails). `arguments_bytes` is the size of the escaped text (what the channels count as not
 * shown; the summary names the size sent). A longer body names the size and SHA-256 of the copy the approval record
 * keeps (requestKept), so `leeway-mcp approvals <id>` shows it all and can tell a copy that is not this request's.
 */
export const requestDetails = (r) => (r?.client ? {} : r?.post ? { request: requestFacts(r), ...(typeof r.shown === 'string' && { arguments: r.shown, arguments_bytes: r.shownBytes ?? r.size }), ...(r.kept != null && { arguments_kept: Buffer.byteLength(r.kept), arguments_kept_sha256: createHash('sha256').update(r.kept, 'utf8').digest('hex') }) } : {});
/**
 * The request as every card's Request line names it (1.13, content.js requestLine; approvals.js boundedDetails checks
 * the shape): method, size, content type, the full SHA-256, and what the preview hides. All server-written.
 */
export const requestFacts = (r) => ({ method: 'POST', body_bytes: r.size, body_sha256: r.digest, content_type: r.contentType ?? null, preview: !r.redaction ? 'none' : r.redaction.hidden > 0 ? 'redacted' : 'full', hidden: r.redaction?.hidden ?? 0, hidden_keys: r.redaction?.keys ?? [], hidden_kinds: r.redaction?.kinds ?? [] });
/** The text the approval record keeps for `leeway-mcp approvals <id>` (gate fullArguments), or null when the card shows it all. */
export const requestKept = (r) => (r?.post && !r.client ? r.kept ?? null : null);

/** max_response_chars (1.13): how much of a merchant's answer x402_pay returns, by default and at most (characters). */
export const RESPONSE_CHARS_DEFAULT = 4000;
export const RESPONSE_CHARS_MAX = 32000;
/** The response cap a call asked for, bounded (an out-of-range value from a direct caller is clamped; the tool's schema refuses it). */
export const responseChars = (n) => (Number.isSafeInteger(n) && n >= 1 ? Math.min(n, RESPONSE_CHARS_MAX) : RESPONSE_CHARS_DEFAULT);
// characters as Unicode code points (round 2 L4: an emoji is one character, not two UTF-16 units): the count of `s`
// and the index after its first `n` code points, so a cut never splits a surrogate pair and a cap of 1 on an emoji
// answer returns that emoji
function codePoints(s, n) {
  let count = 0, cutAt = s.length;
  for (let i = 0; i < s.length; i++) {
    if (count === n && cutAt === s.length) cutAt = i;
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { const d = s.charCodeAt(i + 1); if (d >= 0xdc00 && d <= 0xdfff) i++; }
    count++;
  }
  return { count, cutAt };
}
/**
 * A merchant's answer as x402_pay returns it (1.13): { body } cut to `max` characters (Unicode code points, never half a
 * surrogate pair), with `truncated: true` and `body_chars` (the full length read, in code points) when it was cut, and
 * `body_capped_at_bytes` when Leeway's own read cap (`readCap` bytes, outbound.js MERCHANT_MAX_BYTES) ended the read,
 * so `body_chars` is a lower bound then.
 */
export async function responseBody(res, max = RESPONSE_CHARS_DEFAULT, readCap = 1 << 20) {
  // a fetch stand-in without arrayBuffer (some callers pass their own fetch): its text, counted in UTF-8 bytes
  const bytes = typeof res.arrayBuffer === 'function' ? Buffer.from(await res.arrayBuffer()) : null;
  const text = bytes ? new TextDecoder().decode(bytes) : String(await res.text());
  const capped = (bytes ? bytes.length : Buffer.byteLength(text)) >= readCap;
  const { count, cutAt } = codePoints(text, max);
  if (count <= max && !capped) return { body: text };
  return { body: text.slice(0, cutAt), ...(count > max && { truncated: true }), body_chars: count, ...(capped && { body_capped_at_bytes: readCap }) };
}
