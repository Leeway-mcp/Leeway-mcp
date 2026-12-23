// GENERATED from server/src/hosts-core.js by `npm run sync-site`. Do not edit here.
// Host names, isomorphic: counterparty canonicalisation, the Public Suffix List and merchant patterns (exact host,
// host:port or *.suffix), with no Node imports. The server builds them in config.js and hosts.js with node:url's
// domainToASCII and the vendored list read from disk; the policy playground (site/playground.html) runs a byte-for-byte
// copy of this file (`npm run sync-site`, checked in `npm test` and CI) with the browser's URL parser and the same list,
// so a pattern the server refuses is refused there too.
//
// Platform primitives are passed in, never imported:
//   domainToASCII(label) -> string   the WHATWG URL host parser's ASCII form, '' when invalid (node:url on the server)
//   pslText                          the text of public_suffix_list.dat, or null when it could not be read

export const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
export const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const B58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/**
 * True for a base58 string that decodes to exactly 32 bytes (a Solana address, ed25519 public key or PDA). Pure: upstreams.js (payee_format) and
 * policy.js (the ledger keeps such a payee's case in counterpartyExact) use it.
 */
export function isSolanaAddress(v) {
  if (typeof v !== 'string' || !B58_RE.test(v)) return false;
  let n = 0n;
  for (const ch of v) n = n * 58n + BigInt(B58.indexOf(ch));
  const zeros = v.length - v.replace(/^1+/, '').length;
  const bytes = n === 0n ? 0 : Math.ceil(n.toString(16).length / 2);
  return zeros + bytes === 32;
}

/**
 * canonCounterparty, normCounterparty and counterpartyEntryError over a platform's domainToASCII.
 *
 * Canonical counterparty: lower case, IDN in ASCII (domainToASCII), no trailing dots, no port, then canonicalised by
 * the URL parser (new URL('https://' + host).hostname), so the owner's entry and the host of a URL the agent pays
 * are the same string: "API.Shop.:8443", "api.shop" are one merchant, "bücher.example" is "xn--bcher-kva.example".
 * IPv6 keeps its brackets ("2001:db8::1" and "[2001:DB8:0::1]:443" are "[2001:db8::1]"), except the forms that carry
 * an IPv4 address and reach that IPv4 host: IPv4-mapped (::ffff:1.2.3.4), NAT64 (64:ff9b::1.2.3.4) and IPv4-compatible
 * (::1.2.3.4, not :: or ::1) are "1.2.3.4". 0x addresses and grant scopes pass unchanged. Returns null when the value
 * is not a host the URL parser accepts as it is (a path, a space, a wildcard, an invalid IPv4 address or IDN label),
 * or when a label is empty or starts or ends with a hyphen.
 * Pure (no environment): the config-file merge (configfile.js) uses it before any other module loads.
 */
export function createCanon(domainToASCII) {
  function canonCounterparty(v) {
    const s = String(v ?? '').trim().toLowerCase();
    if (!s) return '';
    // 0x addresses (and short 0x identifiers, which the URL parser would read as an IPv4 number) and grant scopes
    if (/^0x[0-9a-f]+$/.test(s) || s.startsWith('kyberswap:')) return s;
    let h;
    const br = /^\[([0-9a-f:.]+)\](?::\d{1,5})?$/.exec(s);
    if (br) h = `[${br[1]}]`;
    else if ((s.match(/:/g) || []).length >= 2) { // a bare IPv6 address: its last group is not a port
      if (!/^[0-9a-f:.]+$/.test(s)) return null;
      h = `[${s}]`;
    } else {
      h = s.replace(/:\d{1,5}$/, '').replace(/\.+$/, '');
      if (/^0x[0-9a-f]+$/.test(h)) return h; // "0xabc….", "0xabc…:443": the same address
      if (!h || /[^\p{L}\p{M}\p{N}._-]/u.test(h)) return null;
      h = domainToASCII(h);
      if (!h) return null;
    }
    try { h = new URL(`https://${h}`).hostname.replace(/\.+$/, ''); } catch { return null; }
    if (!h) return null;
    if (h.startsWith('[')) return embeddedIPv4(h) ?? h;
    if (h.split('.').some((l) => !l || l.startsWith('-') || l.endsWith('-'))) return null;
    return h;
  }
  /** canonCounterparty, or (for a value that is not a host) the trimmed lower-case value, which matches no valid entry. */
  const normCounterparty = (v) => canonCounterparty(v) ?? String(v ?? '').trim().toLowerCase();
  /**
   * Why a list or budget entry can never match a counterparty, or null. It must canonicalise, and its canonical form
   * must canonicalise to itself (round-trip). Used for LEEWAY_DENYLIST, LEEWAY_ALLOWLIST and LEEWAY_COUNTERPARTY_LIMITS.
   */
  function counterpartyEntryError(v) {
    const c = canonCounterparty(v);
    if (!c) return 'not a host name, IP address or 0x address';
    if (/^0x[0-9a-f]*$/.test(c) && !/^0x[0-9a-f]{40}$/.test(c)) return 'a 0x address must have exactly 40 hex characters';
    const again = canonCounterparty(c);
    return again === c ? null : `does not round-trip ("${c}" canonicalises to "${again}")`;
  }
  return { canonCounterparty, normCounterparty, counterpartyEntryError };
}
// The IPv4 address an IPv6 address (canonical, bracketed) carries, or null: ::ffff:0:0/96 (IPv4-mapped),
// 64:ff9b::/96 (NAT64) and ::/96 except :: and ::1 (IPv4-compatible).
function embeddedIPv4(h) {
  const parts = h.slice(1, -1).split('::');
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(':') : [], tail = parts.length === 2 ? (parts[1] ? parts[1].split(':') : []) : null;
  const g = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  if (g.length !== 8 || g.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  const n = g.map((x) => parseInt(x, 16));
  const zeros = (a, b) => n.slice(a, b).every((x) => x === 0);
  const mapped = zeros(0, 5) && n[5] === 0xffff;
  const nat64 = n[0] === 0x64 && n[1] === 0xff9b && zeros(2, 6);
  const compatible = zeros(0, 6) && (n[6] !== 0 || n[7] > 1);
  return mapped || nat64 || compatible ? `${n[6] >> 8}.${n[6] & 255}.${n[7] >> 8}.${n[7] & 255}` : null;
}

// Public Suffix List (ICANN + private sections), vendored and pinned: src/public_suffix_list.dat, refreshed
// only by scripts/update-psl.mjs. A wildcard on a public suffix, or on a name above one (amazonaws.com sits above
// s3.amazonaws.com), would cover hosts that belong to strangers. Missing or unreadable list: no wildcard at all.
const PSL_LOCAL = ['modal.run', 'gradio.live', 'loca.lt', 'localtunnel.me', 'serveo.net', 'pinggy.link', 'lhr.life', 'glitch.me'];
function parsePsl(text, domainToASCII) {
  const out = { version: null, count: 0, local: 0, private: false, rules: new Set(), wild: new Set(), except: new Set(), above: new Set() };
  if (typeof text !== 'string') return out; // fail closed below
  try {
    for (const raw of text.split('\n')) {
      const l = raw.trim();
      if (l === '// ===BEGIN PRIVATE DOMAINS===') out.private = true;
      if (!l || l.startsWith('//')) continue;
      const ex = l.startsWith('!'), wc = l.startsWith('*.');
      const ascii = domainToASCII(l.replace(/^!|^\*\./, ''));
      if (!ascii) continue;
      out.count++;
      if (ex) { out.except.add(ascii); continue; }
      (wc ? out.wild : out.rules).add(ascii);
      const labels = ascii.split('.'); // every name above a suffix (and a wildcard rule's own parent)
      for (let k = wc ? 0 : 1; k < labels.length; k++) out.above.add(labels.slice(k).join('.'));
    }
    out.version = /^\/\/ VERSION: (\S+)/m.exec(text)?.[1] ?? null;
    // Local supplement: shared hosts that hand out subdomains to anyone but are not on the upstream list (checked
    // against the 2026-12-03 list). Treated like private-section rules; only ever refuses more wildcards.
    for (const s of PSL_LOCAL) {
      out.rules.add(s); out.local++;
      const labels = s.split('.');
      for (let k = 1; k < labels.length; k++) out.above.add(labels.slice(k).join('.'));
    }
  } catch { /* fail closed below */ }
  return out;
}

/** normSessionMerchant, sessionMerchantMatches and publicSuffixList over a platform's domainToASCII and list text. */
export function createMerchantPatterns({ domainToASCII, pslText }) {
  const PSL = parsePsl(pslText, domainToASCII);
  const isPublicSuffix = (h) => !PSL.except.has(h) && (!h.includes('.') || PSL.rules.has(h) || PSL.wild.has(h.slice(h.indexOf('.') + 1)));
  /** Version and size of the vendored Public Suffix List. */
  const publicSuffixList = () => ({ version: PSL.version, rules: PSL.count, private: PSL.private, local: PSL.local });

  /**
   * Owner input -> canonical merchant pattern: "api.example.com", "api.example.com:8443" (that port only) or
   * "*.api.example.com" (any subdomain of api.example.com, default port only, not api.example.com itself).
   * IDNs are stored as punycode. Throws on anything else: paths, credentials, trailing dots, inner or bare
   * wildcards, wildcards on IP addresses, on a single label or on a shared hosting suffix.
   */
  function normSessionMerchant(raw) {
    let s = String(raw ?? '').trim();
    const bad = (why) => { throw new Error(`invalid session merchant "${raw}": ${why}`); };
    if (!s) bad('empty');
    const wild = s.startsWith('*.');
    if (wild) s = s.slice(2);
    if (s.includes('*')) bad('a wildcard is only allowed as a leading "*." label');
    if (/[\s/\\@?#%]/.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) bad('give a host name only (no scheme, path, credentials or spaces)');
    if (/\.(:\d+)?$/.test(s)) bad('remove the trailing dot');
    let u;
    try { u = new URL(`https://${s}`); } catch { bad('not a valid host name'); }
    const h = u.hostname;
    if (!HOST_RE.test(h)) bad('not a valid host name (IPv6 literals are not supported)');
    if (wild) {
      if (u.port || /:\d+$/.test(s)) bad('a wildcard pattern cannot name a port');
      if (IPV4_RE.test(h)) bad('a wildcard cannot cover an IP address');
      if (h.split('.').length < 2 || /^\d+$/.test(h.split('.').at(-1))) bad('a wildcard needs at least two labels after "*."');
      if (!PSL.version || !PSL.private) bad('the public suffix list could not be loaded, so no wildcard is allowed');
      if (isPublicSuffix(h) || PSL.above.has(h)) bad(`${h} is or sits above a public suffix (Public Suffix List): anyone can get a subdomain there`);
      return `*.${h}`;
    }
    return u.port ? `${h}:${u.port}` : h;
  }

  /** True when merchant pattern `p` (normSessionMerchant) covers exact key `key` (sessionHostOf). */
  const sessionMerchantMatches = (p, key) => {
    if (typeof p !== 'string' || typeof key !== 'string' || !key) return false;
    if (!p.startsWith('*.')) return p === key;
    const suffix = p.slice(1); // ".api.example.com"
    return !key.includes(':') && key.length > suffix.length && key.endsWith(suffix);
  };
  /**
   * The registrable domain of host `h` (its public suffix plus one label, Public Suffix List): "api.stripe.com" ->
   * "stripe.com", "a.b.github.io" -> "b.github.io". The host itself when it is an IP address or a single label, null when
   * it is a public suffix. A port is ignored. For look-alike comparisons only (sessionsuggest.js); it decides nothing.
   */
  function registrableDomain(h) {
    const host = String(h ?? '').toLowerCase().replace(/:\d+$/, '');
    if (!host || IPV4_RE.test(host) || !host.includes('.')) return host || null;
    const labels = host.split('.');
    for (let k = 0; k < labels.length; k++) {
      if (isPublicSuffix(labels.slice(k).join('.'))) return k === 0 ? null : labels.slice(k - 1).join('.');
    }
    return host;
  }
  return { normSessionMerchant, sessionMerchantMatches, publicSuffixList, registrableDomain };
}
