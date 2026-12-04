// Host names: the vendored Public Suffix List and merchant patterns (exact host, host:port or *.suffix).
// Pure (reads only the pinned list next to this file): shared by budget sessions (policy.js) and the policy file
// (policyfile.js), so both canonicalise hosts and refuse wildcards over public suffixes by exactly the same rules.
import fs from 'node:fs';
import { domainToASCII } from 'node:url';

export const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
export const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
// Public Suffix List (ICANN + private sections), vendored and pinned: src/public_suffix_list.dat, refreshed
// only by scripts/update-psl.mjs. A wildcard on a public suffix, or on a name above one (amazonaws.com sits above
// s3.amazonaws.com), would cover hosts that belong to strangers. Missing or unreadable list: no wildcard at all.
const PSL_LOCAL = ['modal.run', 'gradio.live', 'loca.lt', 'localtunnel.me', 'serveo.net', 'pinggy.link', 'lhr.life', 'glitch.me'];
const PSL = (() => {
  const out = { version: null, count: 0, local: 0, private: false, rules: new Set(), wild: new Set(), except: new Set(), above: new Set() };
  try {
    const text = fs.readFileSync(new URL('./public_suffix_list.dat', import.meta.url), 'utf8');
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
})();
const isPublicSuffix = (h) => !PSL.except.has(h) && (!h.includes('.') || PSL.rules.has(h) || PSL.wild.has(h.slice(h.indexOf('.') + 1)));
/** Version and size of the vendored Public Suffix List. */
export const publicSuffixList = () => ({ version: PSL.version, rules: PSL.count, private: PSL.private, local: PSL.local });

/**
 * Owner input -> canonical merchant pattern: "api.example.com", "api.example.com:8443" (that port only) or
 * "*.api.example.com" (any subdomain of api.example.com, default port only, not api.example.com itself).
 * IDNs are stored as punycode. Throws on anything else: paths, credentials, trailing dots, inner or bare
 * wildcards, wildcards on IP addresses, on a single label or on a shared hosting suffix.
 */
export function normSessionMerchant(raw) {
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
export const sessionMerchantMatches = (p, key) => {
  if (typeof p !== 'string' || typeof key !== 'string' || !key) return false;
  if (!p.startsWith('*.')) return p === key;
  const suffix = p.slice(1); // ".api.example.com"
  return !key.includes(':') && key.length > suffix.length && key.endsWith(suffix);
};
