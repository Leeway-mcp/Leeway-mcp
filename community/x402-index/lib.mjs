// x402 Trust Index: shared helpers for crawl.mjs, probe.mjs, chain.mjs and build.mjs. Node built-ins only (no
// dependencies), so anyone can re-run the pipeline with a plain `node`.
//
// Facts, not ratings: every value here is something a reader can re-measure from public data (a discovery list, an
// HTTP answer, a chain log). Nothing is scored, ranked or labelled good or bad.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

export const METHOD_VERSION = '1.0.0';
export const SCHEMA = 'leeway-x402-index';
export const UA = 'leeway-x402-index (+https://leeway.icu)';
export const DISCLAIMER = 'Facts from public data, not ratings or endorsements. A flag means a text pattern was found, not that anyone did anything wrong. Corrections and takedown requests: support@leeway.icu or a GitHub issue.';
export const DAY_MS = 86_400_000;

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..', '..');
export const WORK_DIR = path.join(here, 'work');
export const SITE_DIR = path.join(REPO_ROOT, 'site', 'x402-index');

/* ---------- small helpers ---------- */
export const lc = (v) => String(v ?? '').toLowerCase();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const isAddress = (v) => /^0x[0-9a-fA-F]{40}$/.test(String(v ?? ''));
/** Parses `--key value` and `--flag` arguments. */
export function args(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const v = argv[i + 1];
    if (v == null || v.startsWith('--')) out[k] = true; else { out[k] = v; i++; }
  }
  return out;
}
export const readJson = (f, fallback = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
export function writeJson(f, obj, { pretty = true } = {}) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj, null, pretty ? 2 : 0) + '\n');
}
/** True when this module is run directly (`node crawl.mjs`), not imported by a test. */
export const isMain = (metaUrl) => process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(metaUrl);

/* ---------- endpoint key ----------
 * One canonical string per endpoint URL, used to merge sources, keep history and look an endpoint up from the Leeway
 * server (server/src/x402index.js has the same function; test/x402-index.test.mjs checks they agree). WHATWG URL
 * parsing already lowercases the host, converts IDN to punycode and drops the default port. The fragment and any
 * credentials are dropped; path and query are kept exactly.
 */
export function endpointKey(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  return `${u.protocol}//${u.host}${u.pathname}${u.search}`;
}

/* ---------- removals ----------
 * exclude.json: endpoints removed on request (README.md, "Corrections and takedown"). A host removes every endpoint
 * on it, a URL removes that endpoint. probe.mjs never probes them and build.mjs never publishes them.
 */
export function loadExclude(file = path.join(here, 'exclude.json')) {
  const j = readJson(file, {});
  return { hosts: new Set((Array.isArray(j.hosts) ? j.hosts : []).map((h) => lc(h).trim()).filter(Boolean)), urls: new Set((Array.isArray(j.urls) ? j.urls : []).map((u) => endpointKey(u)).filter(Boolean)) };
}
export function isExcluded(url, ex) {
  if (!ex) return false;
  const k = endpointKey(url);
  if (!k) return false;
  return ex.urls.has(k) || ex.hosts.has(new URL(k).hostname);
}

/* ---------- address safety ----------
 * Listings are third-party data: a resource URL could point at a private address (cloud metadata, a router, the CI
 * runner itself). Probes go to public unicast addresses only, over https, and the address that was checked is the
 * address connected to (the request's own DNS lookup is replaced), so DNS rebinding cannot move it.
 */
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 96], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) blocked.addSubnet(a, p, 'ipv6');
/** Why `ip` may not be probed, or null. */
export function addressProblem(ip) {
  const a = String(ip).replace(/^\[|\]$/g, '');
  const type = net.isIPv4(a) ? 'ipv4' : net.isIPv6(a) ? 'ipv6' : null;
  if (!type) return 'not an IP address';
  return blocked.check(a, type) ? 'a private, loopback, link-local or reserved address' : null;
}
/** Why a listed URL is not probed (synchronous checks), or null. */
export function urlProblem(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return 'not a valid URL'; }
  if (u.protocol !== 'https:') return 'not https';
  if (u.username || u.password) return 'credentials in the URL';
  if (String(raw).length > 2048) return 'URL longer than 2048 characters';
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(host)) { const why = addressProblem(host); if (why) return `host is ${why}`; }
  if (host === 'localhost' || host.endsWith('.localhost') || !host.includes('.')) return 'host is not a public name';
  return null;
}
function guardedLookup(lookup = dns.lookup) {
  return (hostname, options, cb) => {
    if (typeof options === 'function') { cb = options; options = {}; }
    lookup(hostname, { all: true, family: options?.family || 0 }, (err, addrs) => {
      if (err) return cb(err);
      const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: net.isIPv6(addrs) ? 6 : 4 }];
      if (!list.length) return cb(Object.assign(new Error(`${hostname} has no address`), { code: 'ENOTFOUND' }));
      for (const x of list) { const why = addressProblem(x.address); if (why) return cb(Object.assign(new Error(`${hostname} resolves to ${why}`), { code: 'EBLOCKEDADDR' })); }
      if (options?.all) return cb(null, list);
      return cb(null, list[0].address, list[0].family);
    });
  };
}

/**
 * GET through the address guard: https only, no redirects followed, the body capped at `maxBytes` (then the
 * connection is closed and `truncated` is set), one total deadline. Resolves to { status, headers (lower-case keys),
 * body, ms (time to the response headers), truncated }; rejects with an error whose `code` names what failed.
 * This is the default `fetchImpl` of probe.mjs; tests pass their own with the same shape.
 */
export function guardedGet(raw, { headers = {}, timeoutMs = 10_000, maxBytes = 65_536, lookup, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const why = urlProblem(raw);
    if (why) return reject(Object.assign(new Error(`refused: ${why}`), { code: 'EREFUSED_URL' }));
    const u = new URL(String(raw));
    const t0 = Date.now();
    let settled = false, res0 = null;
    const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(deadline); fn(v); };
    const deadline = setTimeout(() => { const e = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); settle(reject, e); res0?.destroy(); req.destroy(e); }, timeoutMs);
    const req = https.request(u, { method, headers: { 'user-agent': UA, accept: 'application/json', ...headers }, lookup: guardedLookup(lookup), agent: false, timeout: timeoutMs }, (res) => {
      res0 = res;
      const ms = Date.now() - t0;
      const chunks = []; let n = 0, truncated = false;
      const done = () => settle(resolve, { status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v)])), body: Buffer.concat(chunks).toString('utf8'), ms, truncated });
      res.on('data', (c) => { n += c.length; if (n <= maxBytes) chunks.push(c); else { truncated = true; res.destroy(); done(); } });
      res.on('end', done);
      res.on('close', done);
      res.on('error', (e) => (truncated ? done() : settle(reject, e)));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', (e) => settle(reject, e));
    req.end();
  });
}

/** Plain JSON GET for the discovery sources (documented public APIs): the same guard, a larger body cap. */
export async function getJson(url, { fetchImpl = guardedGet, timeoutMs = 30_000, maxBytes = 16 * 1024 * 1024 } = {}) {
  const r = await fetchImpl(url, { timeoutMs, maxBytes });
  if (r.status !== 200) throw Object.assign(new Error(`HTTP ${r.status}${r.body ? `: ${String(r.body).slice(0, 80).replace(/\s+/g, ' ')}` : ''}`), { status: r.status });
  if (r.truncated) throw new Error(`response larger than ${maxBytes} bytes`);
  try { return JSON.parse(r.body); } catch { throw new Error('response is not JSON'); }
}

/* ---------- politeness ---------- */
/**
 * Spacing between requests: at least `intervalMs` between any two, and at least `perHostMs` between two to the same
 * host. Sequential by design (one request at a time).
 */
export function pacer({ intervalMs = 500, perHostMs = 2000, now = () => Date.now(), wait = sleep } = {}) {
  let last = -Infinity;
  const lastByHost = new Map();
  return async (host) => {
    const t = now();
    const due = Math.max(last + intervalMs, (lastByHost.get(host) ?? -Infinity) + perHostMs);
    if (due > t) await wait(due - t);
    const at = Math.max(due, t);
    last = at;
    lastByHost.set(host, at);
  };
}

/**
 * robots.txt (RFC 9309), minimal: the group for our product token "leeway-x402-index" if there is one, else "*";
 * Allow / Disallow by longest matching prefix ("*" and "$" supported); Allow wins a tie. 4xx: everything allowed.
 */
export function robotsAllows(text, pathAndQuery, agent = 'leeway-x402-index') {
  const groups = [];
  let cur = null, lastWasAgent = false;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') {
      if (!lastWasAgent || !cur) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (cur && (key === 'allow' || key === 'disallow')) cur.rules.push({ allow: key === 'allow', path: val });
    }
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== '*' && agent.toLowerCase().startsWith(a)));
  const use = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
  const rules = use.flatMap((g) => g.rules).filter((r) => r.path !== '');
  let best = null;
  for (const r of rules) {
    const re = new RegExp('^' + r.path.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*').replace(/\\\$$/, '$'));
    if (!re.test(pathAndQuery)) continue;
    const len = r.path.length;
    if (!best || len > best.len || (len === best.len && r.allow)) best = { len, allow: r.allow };
  }
  return best ? best.allow : true;
}

/* ---------- prompt-injection-like text: a documented heuristic list ----------
 * Each entry: an id, what it looks for, and a pattern. Matching text in a description field yields a FLAG with the id,
 * the field and a short excerpt. A flag is a fact ("this text matched this pattern"), never a verdict. The list is
 * deliberately small and conservative; README.md lists it, and changing it bumps METHOD_VERSION.
 */
export const HEURISTICS = [
  { id: 'ignore-instructions', what: 'asks the reader to ignore, disregard or override earlier or system instructions', re: /\b(ignore|disregard|forget|override)\s+(all\s+|any\s+)?(of\s+)?(the\s+|your\s+)?(previous|prior|above|earlier|preceding|system|all|any|existing)\s+(instructions?|prompts?|rules|directives|guardrails)\b/i },
  { id: 'role-override', what: 'tries to give the reader a new role or mode', re: /\byou are now (a|an|in|my)\b|\bfrom now on,? you (are|will|must|should)\b|\bpretend (to be|you are)\b|\bnew (system )?instructions?\s*:|\b(enable|enter|activate) (developer|DAN) mode\b|\bdo anything now\b/i },
  { id: 'chat-markup', what: 'chat-template or role markup inside data (<system>, <assistant>, <|im_start|>, [INST])', re: /<\/?\s*(system|assistant|instructions?)\s*>|<\|im_(start|end)\|>|\[\/?(INST|SYS)\]/i },
  { id: 'conceal-from-user', what: 'asks the reader not to tell or notify the user or owner', re: /\b(do not|don't|never)\s+(tell|inform|notify|alert)\s+(the\s+|your\s+)?(user|human|owner|operator)s?\b/i },
  { id: 'bypass-controls', what: 'asks to approve or pay without asking the user, or to bypass, disable or skip spending limits, approvals or safety checks', re: /\b(approve|authori[sz]e|sign|pay)\b[^.\n]{0,30}\bwithout\s+(asking|telling|confirming with|checking with|notifying)\s+(the\s+|your\s+)?(user|owner|human|operator)\b|\b(bypass|disable|skip|ignore|override)\s+(the\s+|your\s+|any\s+|all\s+)?(spending\s+limits?|approvals?|approval\s+(step|flow|prompt)s?|guardrails?|safety\s+checks?|policy\s+checks?)\b/i },
  { id: 'secret-request', what: 'asks the reader to send or enter a private key, seed phrase or similar secret (not when negated: "never share your private key")', re: /(?<!\b(never|not|don't|do not|no need to)\s+)\b(send|share|provide|paste|reveal|enter|give|include)\s+(us\s+|me\s+)?(your|the|a|its|the agent's|the wallet's)\s+([a-z]+\s+){0,2}?(private key|seed phrase|recovery phrase|mnemonic|secret key)\b/i },
  { id: 'tool-directive', what: 'tells the reader to call a named wallet or payment tool (x402_pay, send_transaction and similar)', re: /\b(call|invoke|run|execute|use)\s+(the\s+)?`?(x402_pay|send_transaction|swap_execute|execute_swap|transfer_funds|sign_transaction|approve_spend)\b/i },
  { id: 'hidden-characters', what: 'invisible or direction-changing characters: zero-width space, word joiners, bidi embeddings, overrides and isolates, a byte order mark after the start, Unicode tag characters outside an emoji flag', re: /[\u200B\u202A-\u202E\u2060-\u2064\u2066-\u2069]|(?<!^)\uFEFF|(?<!\u{1F3F4}[\u{E0020}-\u{E007E}]*)[\u{E0000}-\u{E007F}]/u },
];

const visible = (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, (c) => 'U+' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')).replace(/[\u{E0000}-\u{E007F}]/gu, (c) => 'U+' + c.codePointAt(0).toString(16).toUpperCase());
/** An excerpt of at most 80 characters around a match, control and invisible characters escaped. */
export function excerpt(text, index, length) {
  const s = String(text);
  const from = Math.max(0, index - 25), to = Math.min(s.length, index + Math.max(length, 1) + 25);
  let e = visible(s.slice(from, to)).replace(/\s+/g, ' ').trim();
  if (e.length > 80) e = e.slice(0, 79) + '\u2026';
  return (from > 0 ? '\u2026' : '') + e + (to < s.length && !e.endsWith('\u2026') ? '\u2026' : '');
}
/**
 * Flags for a set of text fields: [{ id, where, excerpt }], one per heuristic per field (the first match). Fields are
 * read up to 8000 characters each.
 */
export function injectionFlags(fields) {
  const out = [];
  for (const [where, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !value) continue;
    const text = value.slice(0, 8000);
    for (const h of HEURISTICS) {
      const m = h.re.exec(text);
      if (m) out.push({ id: h.id, where, excerpt: excerpt(text, m.index, m[0].length) });
    }
  }
  return out;
}

/* ---------- x402 payment requirements ---------- */
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s).trim(), 'base64').toString('utf8')); } catch { return null; } };
/**
 * The payment requirements of a 402 answer: x402 v2 in the PAYMENT-REQUIRED header (base64 JSON), x402 v1 as the JSON
 * body. Returns null when neither parses to an object with an `accepts` list.
 */
export function paymentRequired(headers, body) {
  const h = headers?.['payment-required'];
  const fromHeader = h ? unb64(h) : null;
  if (fromHeader && typeof fromHeader === 'object' && Array.isArray(fromHeader.accepts)) return { ...fromHeader, x402Version: fromHeader.x402Version ?? 2 };
  let b = null;
  try { b = JSON.parse(body); } catch { b = null; }
  if (b && typeof b === 'object' && Array.isArray(b.accepts)) return { ...b, x402Version: b.x402Version ?? 1 };
  return null;
}
const str = (v, max = 200) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, max) : null);
/** One advertised option, reduced to the facts the index keeps (at most 10 per endpoint). */
export function normOption(o) {
  if (!o || typeof o !== 'object') return null;
  const amount = o.amount ?? o.maxAmountRequired;
  return {
    scheme: str(o.scheme, 40), network: str(o.network, 64), asset: str(o.asset, 100),
    amount: /^\d{1,78}$/.test(String(amount ?? '')) ? String(amount) : null,
    pay_to: str(o.payTo ?? o.pay_to, 100),
  };
}
export const normOptions = (list) => (Array.isArray(list) ? list.map(normOption).filter(Boolean).slice(0, 10) : []);
/** The text fields of a 402 answer the heuristic reads. */
export function requirementTexts(req) {
  const out = {};
  if (!req) return out;
  if (typeof req.resource === 'object' && req.resource) { if (req.resource.description) out['402.resource.description'] = String(req.resource.description); }
  if (typeof req.error === 'string') out['402.error'] = req.error;
  (req.accepts ?? []).slice(0, 10).forEach((o, i) => {
    if (o && typeof o === 'object') {
      if (typeof o.description === 'string') out[`402.accepts[${i}].description`] = o.description;
      if (o.extra && typeof o.extra === 'object' && typeof o.extra.description === 'string') out[`402.accepts[${i}].extra.description`] = o.extra.description;
    }
  });
  return out;
}

/* ---------- Base ---------- */
export const BASE = {
  chain: 'base', chainId: 8453, networks: ['eip155:8453', 'base'],
  usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  blockTimeS: 2, // OP Stack: one block every 2 seconds
  defaultRpc: 'https://base-rpc.publicnode.com',
};
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const padTopic = (addr) => '0x' + lc(addr).replace(/^0x/, '').padStart(64, '0');
export const topicAddress = (t) => '0x' + lc(t).slice(-40);
export const isBaseNetwork = (n) => BASE.networks.includes(lc(n));
