// The owner's preview of an x402 POST body (1.13, docs/design/x402-post.md "Owner-facing views"): the body is written by
// the agent and may hold secrets (an API key the merchant wants, a password, a private key a prompt injection asked for).
// The preview goes to chat services (Telegram, Slack, Discord, email) and into the approval store, so values that look
// like secrets are replaced with "[hidden: N chars]" there. Only the text shown and stored changes: the bytes sent, their
// size and their SHA-256 (what the approval binds) do not.
//
// redactBody(text, contentType) -> { text, hidden, keys, kinds }; it throws on input it cannot read (the caller then
// refuses the POST: a body the owner cannot be shown is never sent, round 2 M1). `keys`: the body's own key names whose
// values were hidden (only names of [A-Za-z0-9_-], at most 32 characters, at most 5: no dot, so no name reads as a
// domain or link, round 2 L1; the cards show them in code formatting, labelled as keys from the body); `kinds`: the
// credential shapes found (at most 8, server-written labels).
//
// What a name hides is the value under that name only (round 2 L2): a scalar, or the items of an array under it, never
// the members of an object under it (each member is judged by its own name), so a secret-named parent cannot hide the
// order inside it. A seed phrase is a whole value or a whole line of 12, 15, 18, 21 or 24 BIP-39 words, never a run of
// words inside prose.
//
// Known gaps (a heuristic, not a boundary: the digest binds the bytes): a secret in an unusual shape under an ordinary
// name; a 32-byte hex value under a name such as id, hash or root (taken for a hash); keys that only look alike
// (Cyrillic "а" in "аmount") are shown as written.
import { BIP39_ENGLISH } from './bip39-english.js';

const BIP = new Set(BIP39_ENGLISH);
// a name whose every value is hidden (a word of the name, or a part of the name with its separators removed)
const STRONG_WORDS = new Set(['password', 'passwd', 'pwd', 'pass', 'passphrase', 'secret', 'secrets', 'mnemonic', 'cvv', 'cvc', 'pin', 'otp', 'jwt', 'cookie', 'cookies', 'authorization', 'credential', 'credentials']);
const STRONG_PARTS = ['apikey', 'privatekey', 'privkey', 'secretkey', 'accesskey', 'clientsecret', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'bearertoken', 'sessiontoken', 'seedphrase', 'recoveryphrase', 'cardnumber', 'apisecret', 'apitoken'];
// a name whose value is hidden when it looks like a credential (16+ characters, not an address or a number)
const WEAK_WORDS = new Set(['token', 'tokens', 'auth', 'oauth', 'session', 'sessionid', 'signature', 'sig', 'seed']);
// a name whose 32-byte hex value is a hash, not a key
const HASH_WORDS = new Set(['hash', 'tx', 'txid', 'txhash', 'transaction', 'block', 'blockhash', 'root', 'digest', 'id', 'sha256', 'commitment']);

const wordsOf = (name) => String(name ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const strongName = (name) => { const w = wordsOf(name); const c = w.join(''); return w.some((x) => STRONG_WORDS.has(x)) || STRONG_PARTS.some((p) => c.includes(p)); };
const weakName = (name) => wordsOf(name).some((x) => WEAK_WORDS.has(x));
const hashName = (name) => wordsOf(name).some((x) => HASH_WORDS.has(x));
const credentialLike = (v) => typeof v === 'string' && v.length >= 16 && !/^0x[0-9a-fA-F]{40}$/.test(v) && !/^-?\d+(\.\d+)?$/.test(v);
const marker = (n) => `[hidden: ${n} char${n === 1 ? '' : 's'}]`;
const SAFE_NAME = /^[A-Za-z0-9_-]{1,32}$/;

// credential shapes found anywhere in a text (ASCII: they match in raw JSON or form text as written)
const SHAPES = [
  ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ['API key', /\b(?:sk|rk)[-_](?:live|test|proj|ant|or)?[-_]?[A-Za-z0-9_-]{16,}/g],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ['AWS key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['Google key', /\bAIza[0-9A-Za-z_-]{35}/g],
  ['Telegram bot token', /\b\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g],
];
// 32 bytes of hex, with or without 0x (a private key has this shape), not part of a longer hex string
const HEX32 = /(?<![0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
const BEARER = /\b((?:[Bb]earer|Basic)\s+)([A-Za-z0-9._~+/-]{8,}=*)/g;

function makeState() {
  const keys = new Set(), kinds = new Set();
  return {
    hidden: 0,
    key(name) { if (SAFE_NAME.test(String(name ?? '')) && keys.size < 5) keys.add(String(name)); },
    kind(k) { if (kinds.size < 8) kinds.add(k); },
    kinds,
    done(text) { return { text, hidden: this.hidden, keys: [...keys], kinds: [...kinds] }; },
  };
}

// a seed phrase: the whole value (or line) is 12, 15, 18, 21 or 24 BIP-39 words separated by white space
const SEED_LENGTHS = new Set([12, 15, 18, 21, 24]);
const seedPhrase = (v) => { const w = String(v).trim().split(/\s+/); return SEED_LENGTHS.has(w.length) && w.every((x) => BIP.has(x)); };

// every credential shape in `s`; a 32-byte hex string unless the name says it is a hash
function hideShapes(s, st, { hexIsHash = false } = {}) {
  let out = s;
  for (const [kind, re] of SHAPES) out = out.replace(re, (m) => { st.hidden++; st.kind(kind); return marker(m.length); });
  out = out.replace(BEARER, (m, pre, tok) => { st.hidden++; st.kind('bearer token'); return pre + marker(tok.length); });
  if (!hexIsHash) out = out.replace(HEX32, (m) => { st.hidden++; st.kind('32-byte hex'); return marker(m.length); });
  return out;
}
// whether a decoded value holds a credential shape (round 2 L3: a value written with \u escapes in JSON, or
// percent-encoded in a form, does not match in the raw text); the kinds found are recorded
function shapedValue(v, st, opts) {
  const tmp = makeState();
  hideShapes(String(v), tmp, opts);
  for (const k of tmp.kinds) st.kind(k);
  return tmp.hidden > 0;
}
// a whole value: hidden as a seed phrase, or the raw text with its credential shapes hidden, or (a shape only the decoded
// value shows) hidden whole
function valueText(raw, decoded, st, opts) {
  if (seedPhrase(decoded)) { st.hidden++; st.kind('seed phrase'); return marker(decoded.length); }
  const before = st.hidden;
  const out = hideShapes(raw, st, opts);
  if (st.hidden === before && raw !== decoded && shapedValue(decoded, st, opts)) { st.hidden++; return marker(decoded.length); }
  return out;
}

// JSON as written (it was checked to parse): the same text with secret values replaced, whitespace and order kept
function redactJson(src, st) {
  let i = 0;
  const parts = [];
  const ws = () => { const s = i; while (i < src.length && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n' || src[i] === '\r')) i++; if (i > s) parts.push(src.slice(s, i)); };
  const strTok = () => {
    if (src[i] !== '"') throw new Error('expected a string');
    const s = i++;
    while (i < src.length) { if (src[i] === '\\') { i += 2; continue; } if (src[i++] === '"') return src.slice(s, i); }
    throw new Error('unterminated string');
  };
  const scalarTok = () => { const s = i; while (i < src.length && !',]}: \t\n\r'.includes(src[i])) i++; if (i === s) throw new Error('expected a value'); return src.slice(s, i); };
  const hideAll = (name, len) => { st.hidden++; st.key(name); return marker(len); };
  const value = (name, strongFrom, depth) => {
    if (depth > 64) throw new Error('too deep');
    ws();
    const c = src[i];
    // a header pair written as an array of two strings (["X-Api-Key", "…"]): the first names the second (round 2 L3)
    if (c === '[') {
      const m = /^\[(\s*)("(?:[^"\\]|\\.)*")(\s*),(\s*)("(?:[^"\\]|\\.)*")(\s*)\]/.exec(src.slice(i, i + 1100));
      if (m) {
        const pairName = JSON.parse(m[2]);
        if (strongName(pairName) || weakName(pairName)) {
          const v = JSON.parse(m[5]);
          const hide = strongName(pairName) || credentialLike(v);
          parts.push(`[${m[1]}${m[2]}${m[3]},${m[4]}${hide ? `"${hideAll(pairName, [...v].length)}"` : `"${valueText(m[5].slice(1, -1), v, st, {})}"`}${m[6]}]`);
          i += m[0].length;
          return;
        }
      }
    }
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      parts.push(c); i++; ws();
      if (src[i] === close) { parts.push(close); i++; return; }
      for (;;) {
        ws();
        if (c === '{') {
          const kt = strTok(); parts.push(kt);
          const k = JSON.parse(kt);
          ws(); if (src[i] !== ':') throw new Error('expected ":"'); parts.push(':'); i++;
          // each member by its own name: a secret-named parent does not hide an object's members (round 2 L2)
          value(k, strongName(k) ? k : null, depth + 1);
        } else value(name, strongFrom, depth + 1); // an array's items: the array's name, and its secret-ness
        ws();
        if (src[i] === ',') { parts.push(','); i++; continue; }
        if (src[i] === close) { parts.push(close); i++; return; }
        throw new Error('expected "," or a closing bracket');
      }
    }
    if (c === '"') {
      const t = strTok();
      const v = JSON.parse(t);
      if (strongFrom != null) { parts.push(`"${hideAll(strongFrom, [...v].length)}"`); return; }
      if (weakName(name) && credentialLike(v)) { parts.push(`"${hideAll(name, [...v].length)}"`); return; }
      parts.push(`"${valueText(t.slice(1, -1), v, st, { hexIsHash: hashName(name) })}"`);
      return;
    }
    const t = scalarTok();
    parts.push(strongFrom != null && /^-?\d/.test(t) ? hideAll(strongFrom, t.length) : t);
  };
  value(null, null, 0);
  ws();
  if (i !== src.length) throw new Error('text after the JSON value');
  return parts.join('');
}

const formDecode = (s) => { try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; } };
function redactForm(src, st) {
  return src.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq < 0) return valueText(pair, formDecode(pair), st, {});
    const rawName = pair.slice(0, eq), rawValue = pair.slice(eq + 1);
    const name = formDecode(rawName), value = formDecode(rawValue);
    if (rawValue && strongName(name)) { st.hidden++; st.key(name); return `${rawName}=${marker([...value].length)}`; }
    if (weakName(name) && credentialLike(value)) { st.hidden++; st.key(name); return `${rawName}=${marker([...value].length)}`; }
    // a credential that only shows once decoded (percent-encoded) hides the whole value
    return `${rawName}=${valueText(rawValue, value, st, { hexIsHash: hashName(name) })}`;
  }).join('&');
}

// plain text: "name: value" / "name=value" with a secret name, then the credential shapes
// (a quoted value runs to its closing quote: `password: "two words"` hides both words)
const KV = /\b([A-Za-z][A-Za-z0-9_.-]{0,40})(\s*[:=]\s*)(?:"([^"\n]{1,512})"|([^\s"',;&]{1,512}))/g;
// (the shapes first: "Authorization: Bearer <token>" hides the token, and the scheme word is not a value of its own; a
// line that is a seed phrase as a whole is hidden)
function redactText(src, st) {
  const lines = src.split('\n').map((l) => (seedPhrase(l) ? (st.hidden++, st.kind('seed phrase'), l.replace(/\S[\s\S]*\S/, (m) => marker(m.length))) : l)).join('\n');
  return hideShapes(lines, st).replace(KV, (m, name, sep, quoted, bare) => {
    const v = quoted ?? bare;
    if (v.startsWith('[hidden') || /^(?:[Bb]earer|Basic)$/.test(v)) return m;
    if (strongName(name) || (weakName(name) && credentialLike(v))) { st.hidden++; st.key(name); return `${name}${sep}${quoted != null ? `"${marker([...v].length)}"` : marker([...v].length)}`; }
    return m;
  });
}

/** The body text with secret-looking values replaced (see the header). Throws on a body it cannot read. */
export function redactBody(text, contentType) {
  const st = makeState();
  const src = String(text ?? '');
  if (contentType === 'application/x-www-form-urlencoded') return st.done(redactForm(src, st));
  let json = contentType === 'application/json';
  if (!json) { try { JSON.parse(src); json = true; } catch { /* plain text */ } }
  return st.done(json ? redactJson(src, st) : redactText(src, st));
}
