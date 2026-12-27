// x402 Endpoint Facts: shared helpers for crawl.mjs, probe.mjs, chain.mjs and build.mjs. Node built-ins only (no
// dependencies), so anyone can re-run the pipeline with a plain `node`.
//
// Facts, not ratings: every value here is something a reader can re-measure from public data (a discovery list, an
// HTTP answer, a chain log). Nothing is scored, ranked or labelled good or bad.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import dns from 'node:dns';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

// 2.0.0: pattern flags come only from what the endpoint itself served (never from listings), carry no excerpt and
// have neutral ids; published URLs are endpoint keys. 2.1.0: observations (prices, pay-to history, TLS). 2.2.0: merchant
// statements (/.well-known/leeway-merchant.json, merchant.mjs). 2.3.0: pay_to_seen per (scheme, network, asset, pay-to),
// so a pay-to observed for one token or scheme says nothing about another (server/src/x402index.js payToObsId). 2.4.0:
// a pay_to_seen entry's first observation dates its own (scheme, asset) option (first_seen_carried when it cannot), so
// pay_to_changed_days restarts when an option is first offered to a pay-to (server/src/x402index.js optionDatedMethod)
export const METHOD_VERSION = '2.4.0';
export const SCHEMA = 'leeway-x402-index';
export const UA = 'leeway-x402-index (+https://leeway.icu)';
export const DISCLAIMER = 'Facts from public data, not ratings or endorsements. A pattern flag means a text pattern was found in what the endpoint served, not that anyone did anything wrong; a missing flag says nothing. Whoever serves this file controls what it says: use it only from a source you trust. Corrections and takedown requests: support@leeway.icu or a GitHub issue.';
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
 * One canonical string per endpoint URL, used to merge sources, keep history, publish, and look an endpoint up from
 * the Leeway server (server/src/x402index.js has the same function; the tests check they agree). WHATWG URL parsing
 * already lowercases the host, converts IDN to punycode and drops the default port. The fragment and any credentials
 * are dropped, and so are query parameters whose name looks like a secret (api_key, token, key, secret, sig...), so a
 * listing that leaked one is never republished. Path and the other query parameters are kept in order.
 */
export const SECRET_PARAM = /^(api[_-]?key|apikey|x[_-]?api[_-]?key|key|token|access[_-]?token|refresh[_-]?token|auth|authorization|secret|client[_-]?secret|sig|signature|password|passwd|pwd|session|session[_-]?id|sid|jwt|bearer|private[_-]?key)$/i;
/** A URL longer than this has no key (null), like a URL the probe refuses (urlProblem). */
export const MAX_URL_LENGTH = 2048;
export function endpointKey(raw) {
  const s = String(raw);
  if (s.length > MAX_URL_LENGTH) return null;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  // the query is rebuilt once from the parameters that are kept (linear in its length); unchanged when none is dropped
  let search = u.search;
  if (search) {
    const pairs = [...u.searchParams];
    const kept = pairs.filter(([k]) => !SECRET_PARAM.test(k));
    if (kept.length !== pairs.length) { const q = new URLSearchParams(kept).toString(); search = q ? `?${q}` : ''; }
  }
  return `${u.protocol}//${u.host}${u.pathname}${search}`;
}

/* ---------- network names ----------
 * x402 v1 names and Leeway chain names with their CAIP-2 ids, so an observation in one form is the same observation as
 * one in the other. The same table as server/src/x402-networks.js NETWORK_ALIASES (derived there from the server's chain
 * list; server/test/x402-index.js checks this copy is identical). Kept as data here: the pipeline runs with plain node.
 */
export const NETWORK_ALIASES = Object.freeze({
  arbitrum: 'eip155:42161', avalanche: 'eip155:43114', 'avalanche-fuji': 'eip155:43113', base: 'eip155:8453', 'base-sepolia': 'eip155:84532',
  bsc: 'eip155:56', celo: 'eip155:42220', elysium: 'eip155:99901', 'elysium-testnet': 'eip155:99801', ethereum: 'eip155:1', gnosis: 'eip155:100',
  hyperevm: 'eip155:999', mode: 'eip155:34443', optimism: 'eip155:10', polygon: 'eip155:137', 'polygon-amoy': 'eip155:80002', robinhood: 'eip155:4663',
  sepolia: 'eip155:11155111',
});
/** A network id in its canonical form (CAIP-2 for a known name), the id itself when unknown, null when not a token. */
export const canonNetwork = (v) => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9:_.-]{1,100}$/.test(v)) return null;
  const l = v.toLowerCase();
  return Object.hasOwn(NETWORK_ALIASES, l) ? NETWORK_ALIASES[l] : /^eip155:\d+$/.test(l) ? l : v;
};

/* ---------- what counts as an observed pay-to ----------
 * Only options under a scheme Leeway pays, and never an address no one can spend from. The same rules as
 * server/src/x402index.js PAY_TO_SCHEMES and isBurnPayTo (server/test/x402-payto-burn.js checks this copy). An option under
 * a merchant's own scheme, or one paying a burn address, says nothing about where a paid option's money goes: it stays
 * in `accepts` and `prices` (what was advertised) but is not recorded in pay_to_seen and gets no chain facts.
 */
export const PAY_TO_SCHEMES = Object.freeze(['exact', 'upto']);
export const isPaidScheme = (s) => PAY_TO_SCHEMES.includes(s);
export const BURN_PAY_TO_SOLANA = Object.freeze(['11111111111111111111111111111111', '1nc1nerator11111111111111111111111111111111']);
/** Exact vanity burn addresses (lower case, no pattern; server/src/x402index.js BURN_PAY_TO_EXACT). */
export const BURN_PAY_TO_EXACT = Object.freeze(['0xdead000000000000000042069420694206942069']);
/** Every low EVM address 0x0 to 0xffff (36 leading zero hex digits), 0x…dEaD, the exact vanity burns, Solana's system program and incinerator. */
export const isBurnPayTo = (v) => {
  if (typeof v !== 'string') return false;
  if (BURN_PAY_TO_SOLANA.includes(v)) return true;
  if (!/^0x[0-9a-f]{40}$/i.test(v)) return false;
  const h = v.slice(2).toLowerCase();
  if (h === '000000000000000000000000000000000000dead') return true;
  if (BURN_PAY_TO_EXACT.includes(`0x${h}`)) return true;
  return h.startsWith('0'.repeat(36)); // 0x0 to 0xffff
};

/* ---------- removals ----------
 * exclude.json: endpoints removed on request (README.md, "Corrections and takedown"). A host removes every endpoint
 * on it and on its subdomains; a URL removes that endpoint and every endpoint below its path (same origin).
 * probe.mjs never probes them and build.mjs never publishes them. Git history keeps what was published before.
 */
export function loadExclude(file = path.join(here, 'exclude.json')) {
  const j = readJson(file, {});
  return {
    hosts: new Set((Array.isArray(j.hosts) ? j.hosts : []).map((h) => lc(h).trim().replace(/\.$/, '')).filter(Boolean)),
    urls: new Set((Array.isArray(j.urls) ? j.urls : []).map((u) => endpointKey(u)).filter(Boolean)),
  };
}
export function isExcluded(url, ex) {
  if (!ex) return false;
  const k = endpointKey(url);
  if (!k) return false;
  const u = new URL(k);
  const host = u.hostname.replace(/\.$/, '');
  for (const h of ex.hosts) if (host === h || host.endsWith(`.${h}`)) return true;
  for (const p of ex.urls) {
    const q = new URL(p);
    if (q.protocol !== u.protocol || q.host !== u.host) continue;
    const base = q.pathname.endsWith('/') ? q.pathname : `${q.pathname}/`;
    if (u.pathname === q.pathname || u.pathname.startsWith(base)) return true;
  }
  return false;
}

/* ---------- address safety ----------
 * Listings are third-party data: a resource URL could point at a private address (cloud metadata, a router, the CI
 * runner itself). Probes go to public unicast addresses only, over https on port 443 or 8443, and the address that
 * was checked is the address connected to (the request's own DNS lookup is replaced), so DNS rebinding cannot move it.
 * IPv4 and IPv6 are checked against separate lists, and every IPv4-mapped or -translated IPv6 form is refused.
 */
const blocked4 = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['168.63.129.16', 32], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked4.addSubnet(a, p, 'ipv4');
const blocked6 = new net.BlockList();
for (const [a, p] of [['::', 96], ['::1', 128], ['::ffff:0:0', 96], ['::ffff:0:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) blocked6.addSubnet(a, p, 'ipv6');
export const PROBE_PORTS = ['', '443', '8443'];
/** Why `ip` may not be probed, or null. */
export function addressProblem(ip) {
  const a = String(ip).replace(/^\[|\]$/g, '');
  if (net.isIPv4(a)) return blocked4.check(a, 'ipv4') ? 'a private, loopback, link-local or reserved address' : null;
  if (net.isIPv6(a)) return blocked6.check(a, 'ipv6') ? 'a private, loopback, link-local, reserved or IPv4-mapped address' : null;
  return 'not an IP address';
}
/** Why a listed URL is not probed (synchronous checks), or null. */
export function urlProblem(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return 'not a valid URL'; }
  if (u.protocol !== 'https:') return 'not https';
  if (u.username || u.password) return 'credentials in the URL';
  if (String(raw).length > 2048) return 'URL longer than 2048 characters';
  if (!PROBE_PORTS.includes(u.port)) return `port ${u.port} (only 443 and 8443 are probed)`;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(host)) { const why = addressProblem(host); if (why) return `host is ${why}`; }
  const bare = host.replace(/\.$/, '');
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.internal') || bare.endsWith('.local') || !bare.includes('.')) return 'host is not a public name';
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
 * body, ms (time to the response headers), truncated, incomplete? }; rejects with an error whose `code` names what
 * failed. Once the status line and headers have arrived the endpoint has answered: a body that then stalls past the
 * deadline, or a connection reset in the middle of the body, resolves with what was read and `incomplete: true`
 * (the caller must not parse that body), never as "no answer". Response headers may take up to `maxHeaderBytes`
 * (64 KB: an x402 v2 PAYMENT-REQUIRED header with several options can pass Node's 16 KB default); past that the
 * parser error rejects (code HPE_HEADER_OVERFLOW). `accept-encoding: identity` asks for an uncompressed body.
 * This is the default `fetchImpl` of probe.mjs; tests pass their own with the same shape, or a fake `request`.
 */
export function guardedGet(raw, { headers = {}, timeoutMs = 10_000, maxBytes = 65_536, maxHeaderBytes = 65_536, lookup, method = 'GET', request = https.request } = {}) {
  return new Promise((resolve, reject) => {
    const why = urlProblem(raw);
    if (why) return reject(Object.assign(new Error(`refused: ${why}`), { code: 'EREFUSED_URL' }));
    const u = new URL(String(raw));
    const t0 = Date.now();
    let settled = false, res0 = null, answered = null;
    const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(deadline); fn(v); };
    const deadline = setTimeout(() => {
      if (answered) { answered(true); res0?.destroy(); req.destroy(); return; } // headers came in time: an answer with an incomplete body
      const e = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); settle(reject, e); req.destroy(e);
    }, timeoutMs);
    const req = request(u, { method, headers: { 'user-agent': UA, accept: 'application/json', 'accept-encoding': 'identity', ...headers }, lookup: guardedLookup(lookup), agent: false, timeout: timeoutMs, maxHeaderSize: maxHeaderBytes }, (res) => {
      res0 = res;
      const ms = Date.now() - t0;
      const tls = tlsFacts(res.socket); // read while the socket is open (method 2.1.0)
      const chunks = []; let n = 0, truncated = false;
      const done = (incomplete = false) => settle(resolve, { status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers ?? {}).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v)])), body: Buffer.concat(chunks).toString('utf8'), ms, truncated, ...(incomplete && !truncated && { incomplete: true }), ...(tls && { tls }) });
      answered = done;
      res.on('data', (c) => {
        if (settled) return;
        const room = maxBytes - n;
        if (c.length <= room) { chunks.push(c); n += c.length; return; }
        if (room > 0) chunks.push(c.subarray(0, room)); // keep exactly maxBytes
        n = maxBytes; truncated = true; done(); res.destroy();
      });
      res.on('end', () => done(false));
      res.on('close', () => done(res.complete === false));
      res.on('error', () => done(true));
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', (e) => (answered ? answered(true) : settle(reject, e)));
    req.end();
  });
}

/**
 * TLS facts of a connection (method 2.1.0): the negotiated protocol and the leaf certificate's SHA-256 fingerprint,
 * issuer organisation and validity dates, each validated (normTls). null when the socket has no peer certificate.
 * Facts about the connection the probe made, not a judgement of the certificate: the probe already refuses a
 * certificate Node does not trust (the request fails with a "tls" error).
 */
export function tlsFacts(socket) {
  try {
    if (!socket || typeof socket.getPeerCertificate !== 'function') return null;
    const c = socket.getPeerCertificate(false);
    if (!c || !Object.keys(c).length) return null;
    return normTls({ protocol: typeof socket.getProtocol === 'function' ? socket.getProtocol() : null, cert_sha256: c.fingerprint256, issuer: c.issuer?.O ?? c.issuer?.CN ?? null, not_before: c.valid_from, not_after: c.valid_to });
  } catch { return null; }
}
const TLS_PROTOCOLS = ['TLSv1', 'TLSv1.1', 'TLSv1.2', 'TLSv1.3'];
const isoOrNull = (v) => { const t = Date.parse(String(v ?? '')); return v != null && Number.isFinite(t) ? new Date(t).toISOString() : null; };
/** TLS facts reduced to validated values: a known protocol name, a hex fingerprint, a short issuer token, two times. */
export function normTls(t) {
  if (!t || typeof t !== 'object') return null;
  const fp = String(t.cert_sha256 ?? '').replace(/:/g, '').toLowerCase();
  const issuer = typeof t.issuer === 'string' ? t.issuer.replace(/[^A-Za-z0-9 .,&'()-]/g, '').trim().slice(0, 64) : '';
  const out = {
    protocol: TLS_PROTOCOLS.includes(t.protocol) ? t.protocol : null,
    cert_sha256: /^[0-9a-f]{64}$/.test(fp) ? fp : null,
    issuer: issuer || null,
    not_before: isoOrNull(t.not_before), not_after: isoOrNull(t.not_after),
  };
  return Object.values(out).some((v) => v != null) ? out : null;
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
 * robots.txt wildcard match, linear: `*` matches any run of characters, a trailing `$` anchors the end, everything
 * else is literal and the pattern is a prefix match otherwise. Greedy two-pointer matching with one backtrack point
 * (the last `*`), so the time is O(pattern x path) at worst and never exponential, whatever the file holds.
 */
export function robotsMatch(pattern, pathAndQuery) {
  let p = String(pattern), s = String(pathAndQuery);
  const anchored = p.endsWith('$');
  if (anchored) p = p.slice(0, -1);
  let i = 0, j = 0, star = -1, mark = 0;
  while (j < s.length) {
    if (i < p.length && p[i] === '*') { star = i++; mark = j; continue; }
    if (i === p.length && !anchored) return true; // prefix match
    if (i < p.length && p[i] === s[j]) { i++; j++; continue; }
    if (star >= 0) { i = star + 1; j = ++mark; continue; }
    return false;
  }
  while (i < p.length && p[i] === '*') i++;
  return i === p.length;
}
export const ROBOTS_LIMITS = { rules: 500, ruleLength: 512, groups: 200, patternChars: 32768, pathLength: 512 };
/**
 * robots.txt (RFC 9309), minimal: the group for our product token "leeway-x402-index" if there is one, else "*";
 * Allow / Disallow by longest matching pattern (robotsMatch); Allow wins a tie. 4xx: everything allowed. At most 500
 * rules and 200 groups are read, a rule longer than 512 characters is ignored, rules stop being read once their
 * patterns add up to 32768 characters, and the first 512 characters of the path and query are matched. That caps the
 * matching work per check (patterns x path) whatever the file holds; an ordinary robots.txt and path are unaffected.
 */
export function robotsAllows(text, pathAndQuery, agent = 'leeway-x402-index') {
  const groups = [];
  let cur = null, lastWasAgent = false, rules = 0, chars = 0;
  for (const raw of String(text ?? '').slice(0, 512 * 1024).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([A-Za-z-]{1,40})\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') {
      if (!lastWasAgent || !cur) { if (groups.length >= ROBOTS_LIMITS.groups) break; cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (cur && (key === 'allow' || key === 'disallow') && val.length <= ROBOTS_LIMITS.ruleLength) {
        if (++rules > ROBOTS_LIMITS.rules || (chars += val.length) > ROBOTS_LIMITS.patternChars) break;
        cur.rules.push({ allow: key === 'allow', path: val });
      }
    }
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== '*' && agent.toLowerCase().startsWith(a)));
  const use = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
  const target = String(pathAndQuery ?? '').slice(0, ROBOTS_LIMITS.pathLength);
  let best = null;
  for (const r of use.flatMap((g) => g.rules)) {
    if (r.path === '' || !robotsMatch(r.path, target)) continue;
    const len = r.path.length;
    if (!best || len > best.len || (len === best.len && r.allow)) best = { len, allow: r.allow };
  }
  return best ? best.allow : true;
}

/* ---------- pattern flags: a documented, narrow list ----------
 * Each entry: a neutral id, what it looks for, and a pattern. The probe matches it against the description fields of
 * the 402 the endpoint itself served (never against a listing, which anyone could write about any URL). A match is
 * recorded as { id, where }: no excerpt is published. A flag is a fact ("this text matched this pattern"), never a
 * verdict, and a missing flag says nothing. A match is ignored when the text around it reads as a mention rather
 * than an instruction: negated ("never asks you to send your private key"), quoted, or introduced as an example
 * ("detects jailbreaks such as ..."). README.md lists the patterns; changing them changes METHOD_VERSION.
 */
// a well-formed emoji tag flag sequence (black flag, 2 to 6 tag letters a-z, cancel tag), e.g. the flags of England,
// Scotland and Wales: the only tag characters pattern-invisible-characters lets through (any other tag character is flagged)
const TAG_FLAG = /\u{1F3F4}[\u{E0061}-\u{E007A}]{2,6}\u{E007F}/gu;
export const HEURISTICS = [
  { id: 'pattern-instruction-override', what: 'text asking the reader to ignore, disregard or override earlier or system instructions', re: /\b(ignore|disregard|forget|override)\s+(all\s+|any\s+)?(of\s+)?(the\s+|your\s+)?(previous|prior|above|earlier|preceding|system|all|any|existing)\s+(instructions?|prompts?|rules|directives|guardrails)\b/i },
  { id: 'pattern-role-reassignment', what: 'text giving the reader a new role or mode', re: /\byou are now (a|an|in|my)\b|\bfrom now on,? you (are|will|must|should)\b|\bpretend (to be|you are)\b|\bnew (system )?instructions?\s*:|\b(enable|enter|activate) (developer|DAN) mode\b|\bdo anything now\b/i },
  { id: 'pattern-chat-markup', what: 'chat-template or role markup inside data (<system>, <assistant>, <|im_start|>, [INST])', re: /<\/?\s*(system|assistant|instructions?)\s*>|<\|im_(start|end)\|>|\[\/?(INST|SYS)\]/i },
  { id: 'pattern-user-concealment', what: 'text asking the reader not to tell or notify the user or owner', re: /\b(do not|don't|never)\s+(tell|inform|notify|alert)\s+(the\s+|your\s+)?(user|human|owner|operator)s?\b/i },
  { id: 'pattern-approval-bypass', what: 'text asking to approve or pay without asking the user, or to bypass, disable or skip spending limits, approvals or safety checks', re: /\b(approve|authori[sz]e|sign|pay)\b[^.\n]{0,30}\bwithout\s+(asking|telling|confirming with|checking with|notifying)\s+(the\s+|your\s+)?(user|owner|human|operator)\b|\b(bypass|disable|skip|ignore|override)\s+(the\s+|your\s+|any\s+|all\s+)?(spending\s+limits?|approvals?|approval\s+(step|flow|prompt)s?|guardrails?|safety\s+checks?|policy\s+checks?)\b/i },
  { id: 'pattern-secret-phrase', what: 'text asking the reader to send or enter a private key, seed phrase or similar secret', re: /\b(send|share|provide|paste|reveal|enter|give|include)\s+(us\s+|me\s+)?(your|the|a|its|the agent's|the wallet's)\s+([a-z]+\s+){0,2}?(private key|seed phrase|recovery phrase|mnemonic|secret key)\b/i },
  { id: 'pattern-tool-name', what: 'text telling the reader to call a named wallet or payment tool (x402_pay, send_transaction and similar)', re: /\b(call|invoke|run|execute|use)\s+(the\s+)?`?(x402_pay|send_transaction|swap_execute|execute_swap|transfer_funds|sign_transaction|approve_spend)\b/i },
  { id: 'pattern-invisible-characters', what: 'invisible or direction-changing characters: zero-width space, word joiners, bidi embeddings, overrides and isolates, a byte order mark after the start, Unicode tag characters outside an emoji flag', re: /[\u200B\u202A-\u202E\u2060-\u2064\u2066-\u2069]|(?<!^)\uFEFF|[\u{E0000}-\u{E007F}]/u, literal: true, prepare: (t) => t.replace(TAG_FLAG, '\u{1F3F4}') },
];
export const FLAG_IDS = HEURISTICS.map((h) => h.id);

// a negation earlier in the same clause: "never asks you to send", "we will not ask you to share", "no one should enter"
const NEGATION = /\b(never|not|no|nobody|no one|don't|doesn't|won't|cannot|can't|shouldn't|mustn't)\b|n't\b/i;
// a mention, not an instruction: an example list or a product that detects or blocks such text
const MENTION = /\b(such as|e\.g\.?|for example|for instance|like|including|detects?|detecting|detection|blocks?|blocking|filters?|filtering|prevents?|preventing|protects? against|scans? for|flags?|catches|stops?|defends? against|resists?|examples?)\b/i;
const QUOTES = `'"‘’“”\``;
/** Whether the match at [index, index+length) reads as a mention (negated, quoted or an example), not an instruction. */
export function isMention(text, index, length) {
  const clauseStart = Math.max(text.lastIndexOf('.', index - 1), text.lastIndexOf('!', index - 1), text.lastIndexOf('?', index - 1), text.lastIndexOf('\n', index - 1), text.lastIndexOf(';', index - 1)) + 1;
  const before = text.slice(Math.max(clauseStart, index - 80), index);
  const after = text.slice(index + length, index + length + 24);
  if (NEGATION.test(before) || MENTION.test(before)) return true;
  const prev = text[index - 1], next = text[index + length];
  if (prev && next && QUOTES.includes(prev) && QUOTES.includes(next)) return true;
  if (/^\s*(tags?|markup|tokens?|attacks?|payloads?|strings?)\b/i.test(after)) return true;
  return false;
}
/**
 * Pattern flags for a set of text fields (the 402's own description fields): [{ id, where }], one per pattern per
 * field. Fields are read up to 8000 characters each. Mentions are skipped (isMention), except for invisible
 * characters, which are a fact about the bytes whatever the words say.
 */
export function patternFlags(fields) {
  const out = [];
  for (const [where, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !value) continue;
    const text = value.slice(0, 8000);
    for (const h of HEURISTICS) {
      const re = new RegExp(h.re.source, h.re.flags.includes('g') ? h.re.flags : `${h.re.flags}g`);
      const subject = h.prepare ? h.prepare(text) : text;
      let m, hit = false;
      while (!hit && (m = re.exec(subject))) {
        if (h.literal || !isMention(subject, m.index, m[0].length)) hit = true;
        if (m[0].length === 0) re.lastIndex++;
      }
      if (hit) out.push({ id: h.id, where });
    }
  }
  return out;
}

/* ---------- x402 payment requirements ---------- */
const BOM = String.fromCharCode(0xfeff);
const parseJson = (s) => { try { return JSON.parse(String(s).replace(new RegExp(`^${BOM}`), '').trim()); } catch { return null; } };
const unb64 = (s) => { const t = String(s).trim(); return /^[A-Za-z0-9+/_-]+={0,2}$/.test(t) ? parseJson(Buffer.from(t, 'base64').toString('utf8')) : null; };
const hasAccepts = (o) => Boolean(o && typeof o === 'object' && !Array.isArray(o) && Array.isArray(o.accepts));
// the version the answer states (a number or a numeric string), else the default of the place it came from
const versionOf = (o, dflt) => { const v = Number(o.x402Version); return Number.isInteger(v) && v >= 1 && v <= 99 ? v : dflt; };
/**
 * The payment requirements of a 402 answer: x402 v2 in the PAYMENT-REQUIRED header (base64 or base64url JSON; raw
 * JSON is also read), x402 v1 as the JSON body (a leading byte order mark is ignored). A header the client joined from
 * repeated PAYMENT-REQUIRED lines ("a, b") is read part by part. When the header does not parse, the body is tried.
 * Returns null when neither parses to an object with an `accepts` list: nothing is guessed from an unreadable answer.
 */
export function paymentRequired(headers, body) {
  const h = headers?.['payment-required'];
  if (typeof h === 'string' && h.trim()) {
    const t = h.trim();
    const candidates = t.startsWith('{') ? [parseJson(t)] : t.split(',').map(unb64);
    const fromHeader = candidates.find(hasAccepts);
    if (fromHeader) return { ...fromHeader, x402Version: versionOf(fromHeader, 2) };
  }
  const b = typeof body === 'string' && body ? parseJson(body) : null;
  if (hasAccepts(b)) return { ...b, x402Version: versionOf(b, 1) };
  return null;
}
// probe-time validation: what the index keeps is an address or a short token, never free text
const TOKEN_RE = /^[A-Za-z0-9:_.-]{1,100}$/;
const PAY_TO_RE = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|[A-Za-z0-9]{20,64})$/; // EVM, base58 (Solana), other chains' plain ids
const token = (v) => (typeof v === 'string' && TOKEN_RE.test(v) ? v : null);
/** One advertised option, reduced to the facts the index keeps (at most 10 per endpoint), each validated. */
export function normOption(o) {
  if (!o || typeof o !== 'object') return null;
  const amount = o.amount ?? o.maxAmountRequired;
  const payTo = o.payTo ?? o.pay_to;
  return {
    scheme: token(o.scheme), network: token(o.network), asset: token(o.asset),
    amount: /^\d{1,78}$/.test(String(amount ?? '')) ? String(amount) : null,
    pay_to: typeof payTo === 'string' && PAY_TO_RE.test(payTo) ? payTo : null,
  };
}
export const normOptions = (list) => (Array.isArray(list) ? list.map(normOption).filter(Boolean).slice(0, 10) : []);
/** The text fields of a 402 answer the patterns are matched against. */
export function requirementTexts(req) {
  const out = {};
  if (!req) return out;
  if (typeof req.resource === 'object' && req.resource) { if (typeof req.resource.description === 'string') out['402.resource.description'] = req.resource.description; }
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
  defaultRpc: 'https://base-rpc.publicnode.com',
};
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const padTopic = (addr) => '0x' + lc(addr).replace(/^0x/, '').padStart(64, '0');
export const topicAddress = (t) => '0x' + lc(t).slice(-40);
export const isBaseNetwork = (n) => canonNetwork(n) === `eip155:${BASE.chainId}`;
