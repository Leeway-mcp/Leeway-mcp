// GENERATED from extension/lib/badge.js by `npm run sync-site`. Do not edit here.
// "Guarded by Leeway" badge check. A page that links a Leeway agent profile (https://leeway.icu/agent/<slug>) claims
// the agent behind it is guarded by a Leeway policy. Guard fetches the profile document the site publishes for that
// page (https://leeway.icu/agent/<slug>.json, written by the Crew service once Leeway reviewed the profile) and
// verifies the signed Leeway Verified statement inside it locally, with the same verifier as the server and the site
// (lib/verified-core.js, generated from server/src/verified-core.js): the Ed25519 signature over the canonical payload,
// the issuer key PINNED to the fingerprint the profile was approved with, the validity window, the internal
// consistency. The contract (URL, JSON shape, verdicts) is docs/specs/agent-profile-v1.md; its test vectors
// (docs/specs/vectors/agent-profile-v1.json) are shared with the Crew service and the site page. Pure except
// fetchProfile; the background keeps a short cache.
import { verifyStatement, webCryptoAdapters } from './verified-core.js';

/** A profile slug (spec section 2): 3 to 32 characters, a-z, 0-9 and single hyphens, not at either end. */
export const SLUG_RE = /^(?!.*--)[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
/** A profile link: https://leeway.icu/agent/<slug>, optionally with a trailing slash, a query or a fragment. */
export const PROFILE_RE = /^https:\/\/leeway\.icu\/agent\/((?![a-z0-9-]*--)[a-z0-9][a-z0-9-]{1,30}[a-z0-9])\/?(?:[?#].*)?$/;
export const PROFILE_TYPE = 'leeway.agent.profile';
export const PROFILE_VERSION = 1;
export const MAX_PROFILE_BYTES = 256 * 1024;
export const MAX_SLUGS = 3;

/** The distinct profile slugs among `hrefs`, in order, at most MAX_SLUGS. */
export function profileSlugs(hrefs) {
  const out = [];
  for (const h of hrefs || []) {
    const m = PROFILE_RE.exec(String(h ?? ''));
    if (m && !out.includes(m[1])) { out.push(m[1]); if (out.length >= MAX_SLUGS) break; }
  }
  return out;
}
/** The published profile document of a slug (spec section 3). */
export const profileUrl = (slug) => `https://leeway.icu/agent/${encodeURIComponent(slug)}.json`;

/** Error code of fetchProfile when leeway.icu answers 404: no profile is published under this name (spec section 3). */
export const NO_PROFILE = 'NO_PROFILE';

/**
 * Reads the profile document: https only, no redirects, no cookies, a size cap, a timeout. Returns the text, or throws
 * with a short reason. A 404 (leeway.icu publishes no profile under this name) throws with `code: NO_PROFILE`; anything
 * else that keeps the file from being read (no answer, a timeout, a redirect, another status, too large) has no code.
 */
export async function fetchProfile(slug, { fetchImpl = globalThis.fetch, timeoutMs = 8000, maxBytes = MAX_PROFILE_BYTES } = {}) {
  const url = profileUrl(slug);
  let res;
  try { res = await fetchImpl(url, { redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw new Error(e?.name === 'TimeoutError' ? 'leeway.icu did not answer in time' : /redirect/i.test(String(e?.message)) ? 'the profile redirected; redirects are not followed' : `could not reach leeway.icu (${e?.message ?? e})`); }
  if (res.status === 404) throw Object.assign(new Error('leeway.icu publishes no profile under this name'), { code: NO_PROFILE });
  if (!res.ok) throw new Error(`leeway.icu answered ${res.status}`);
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new Error('the profile is too large');
  const text = await res.text();
  if (text.length > maxBytes) throw new Error('the profile is too large');
  return text;
}

/**
 * Why a parsed document is not a profile for `slug` (spec section 4, step 1), or null. Same rules as site/agent/agent.js.
 */
export function profileProblem(doc, slug) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'the profile is not a JSON object';
  if (doc.type !== PROFILE_TYPE || doc.version !== PROFILE_VERSION) return `not a ${PROFILE_TYPE} v${PROFILE_VERSION} document`;
  if (doc.slug !== slug) return 'the profile belongs to another name';
  if (typeof doc.name !== 'string' || !doc.name || doc.name.length > 80) return 'the profile has no valid display name';
  if (typeof doc.issuer_fingerprint !== 'string' || !doc.issuer_fingerprint) return 'the profile names no approved issuer key';
  if (!doc.statement || typeof doc.statement !== 'object' || Array.isArray(doc.statement)) return 'the profile holds no statement';
  return null;
}

/** verifyStatement's checks -> verified | expired | invalid (spec section 4, step 3): expired only when the expiry is the sole failure. */
export function statusOf(result) {
  const fails = (result?.checks || []).filter((c) => c.status === 'fail');
  if (!fails.length) return 'verified';
  if (fails.length === 1 && fails[0].id === 'time' && /^expired at /.test(fails[0].detail)) return 'expired';
  return 'invalid';
}
const STATUS = { verified: 'VALID', expired: 'EXPIRED', invalid: 'INVALID' };

/**
 * Verifies a profile document (text or parsed) for the slug a page links. Returns { status: 'VALID' | 'EXPIRED' |
 * 'INVALID', slug, name, agent, fingerprint, expires_at, summary, reason, checks }. EXPIRED: everything verifies except
 * that the statement's time has passed. INVALID: not a profile for this slug, or a format, signature, pinned issuer,
 * time or consistency failure. `name` is the display name Leeway reviewed; `agent` is the statement's own agent id.
 */
export async function verifyBadge(profile, slug, { now = Date.now(), adapters = webCryptoAdapters() } = {}) {
  const none = { slug, name: null, agent: null, fingerprint: null, expires_at: null, summary: null, checks: [] };
  let doc = profile;
  if (typeof doc === 'string') { try { doc = JSON.parse(doc); } catch { return { ...none, status: 'INVALID', reason: 'the profile is not JSON' }; } }
  const why = profileProblem(doc, slug);
  if (why) return { ...none, status: 'INVALID', reason: why };
  const r = await verifyStatement(doc.statement, { now, verifyEd25519: adapters.verifyEd25519, sha256Hex: adapters.sha256Hex, pinnedKey: doc.issuer_fingerprint });
  const p = r.payload;
  const st = statusOf(r);
  const base = { slug, name: doc.name, agent: p?.subject?.agent_id ?? null, fingerprint: st === 'invalid' ? null : p?.issuer?.fingerprint ?? null, expires_at: p?.expires_at ?? null, summary: st === 'invalid' ? null : r.summary, checks: r.checks };
  const fails = r.checks.filter((c) => c.status === 'fail');
  return { ...base, status: STATUS[st], reason: st === 'verified' ? null : fails.map((c) => `${c.id}: ${c.detail}`).join('; ') };
}
