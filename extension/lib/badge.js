// "Guarded by Leeway" badge check. A page that links a Leeway agent profile (https://leeway.icu/agent/<slug>) claims
// the agent behind it is guarded by a Leeway policy. Guard fetches the agent's signed Leeway Verified statement from
// the profile (statement.json next to it) and verifies it locally with the same verifier as the server and the site
// (lib/verified-core.js, generated from server/src/verified-core.js): the Ed25519 signature over the canonical payload,
// the issuer fingerprint, the validity window, the internal consistency. No key is pinned here, so a VALID badge means
// "signed and current", and the toast shows the issuer fingerprint for the user to compare with the one the owner
// publishes. Pure except fetchStatement; the background keeps a short cache.
import { verifyStatement, webCryptoAdapters } from './verified-core.js';

/** A profile link: https://leeway.icu/agent/<slug>, slug as a Leeway agent id (letters, digits, _ . -; at most 32). */
export const PROFILE_RE = /^https:\/\/leeway\.icu\/agent\/([a-z0-9][a-z0-9_.-]{0,31})\/?(?:[?#].*)?$/i;
export const MAX_STATEMENT_BYTES = 256 * 1024;
export const MAX_SLUGS = 3;

/** The distinct profile slugs among `hrefs`, in order, at most MAX_SLUGS. */
export function profileSlugs(hrefs) {
  const out = [];
  for (const h of hrefs || []) {
    const m = PROFILE_RE.exec(String(h ?? ''));
    if (m && !out.some((s) => s.toLowerCase() === m[1].toLowerCase())) { out.push(m[1]); if (out.length >= MAX_SLUGS) break; }
  }
  return out;
}
export const statementUrl = (slug) => `https://leeway.icu/agent/${encodeURIComponent(slug)}/statement.json`;

/**
 * Reads the statement behind a profile: https only, no redirects, a size cap, a timeout. Returns the text, or throws
 * with a short reason.
 */
export async function fetchStatement(slug, { fetchImpl = globalThis.fetch, timeoutMs = 8000, maxBytes = MAX_STATEMENT_BYTES } = {}) {
  const url = statementUrl(slug);
  let res;
  try { res = await fetchImpl(url, { redirect: 'error', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw new Error(e?.name === 'TimeoutError' ? 'leeway.icu did not answer in time' : /redirect/i.test(String(e?.message)) ? 'the profile redirected; redirects are not followed' : `could not reach leeway.icu (${e?.message ?? e})`); }
  if (res.status === 404) throw new Error('this profile publishes no statement');
  if (!res.ok) throw new Error(`leeway.icu answered ${res.status}`);
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new Error('the statement is too large');
  const text = await res.text();
  if (text.length > maxBytes) throw new Error('the statement is too large');
  return text;
}

/**
 * Verifies a statement for a profile. Returns { status: 'VALID' | 'EXPIRED' | 'INVALID', slug, agent, fingerprint,
 * expires_at, summary, reason, checks }. EXPIRED: everything verifies except that the statement's time has passed.
 * INVALID: a shape, signature, issuer or consistency failure, or a statement for another agent than the profile.
 */
export async function verifyBadge(envelope, slug, { now = Date.now(), adapters = webCryptoAdapters() } = {}) {
  let env = envelope;
  if (typeof env === 'string') { try { env = JSON.parse(env); } catch { return { status: 'INVALID', slug, agent: null, fingerprint: null, expires_at: null, summary: null, reason: 'the statement is not JSON', checks: [] }; } }
  const r = await verifyStatement(env, { now, verifyEd25519: adapters.verifyEd25519, sha256Hex: adapters.sha256Hex });
  const fails = r.checks.filter((c) => c.status === 'fail');
  const p = r.payload;
  const base = { slug, agent: p?.subject?.agent_id ?? null, fingerprint: p?.issuer?.fingerprint ?? null, expires_at: p?.expires_at ?? null, summary: r.summary, checks: r.checks };
  const time = fails.find((c) => c.id === 'time');
  if (time && /expired at/.test(time.detail) && fails.length === 1 && r.signed) return { ...base, status: 'EXPIRED', reason: time.detail };
  if (fails.length) return { ...base, status: 'INVALID', reason: fails.map((c) => `${c.id}: ${c.detail}`).join('; ') };
  if (base.agent && String(base.agent).toLowerCase() !== String(slug).toLowerCase()) return { ...base, status: 'INVALID', reason: `the statement is for agent ${base.agent}, the profile is ${slug}` };
  return { ...base, status: 'VALID', reason: null };
}
