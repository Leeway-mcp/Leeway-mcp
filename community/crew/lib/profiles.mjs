// "Guarded by Leeway" agent profiles (Crew Pass M5): a public page per agent at leeway.icu/agent/<slug>, built only
// from a Leeway Verified statement (docs/VERIFIED.md, spec docs/spec/leeway-verified-v0.md).
//
//   1. A crew member sends /profile new <slug> <display name> with the statement (pasted, or a .json document).
//   2. The statement is checked with verified-core (the same code as `leeway-mcp verified verify` and the browser):
//      format, Ed25519 signature, consistency and expiry. A forged, tampered, malformed or expired statement is
//      refused. The member is shown the issuer key fingerprint.
//   3. The slug and display name pass a format check and a denylist (brands, impersonation words, reserved paths),
//      then wait for the owner: /approve <slug> or /reject <slug> [reason] (owner-only commands, CREW_OWNER_ID).
//   4. On approval the service writes <dir>/<slug>.json (the profile: slug, display name, the issuer fingerprint it
//      was approved with, the statement without wallet salts) and <dir>/badge/<slug>.svg. <dir> is served as
//      leeway.icu/agent/ (CREW_PROFILES_DIR; docs/OPS-DEPLOY.md). site/agent/index.html loads the JSON and verifies the
//      statement again in the visitor's browser (site/js/verified-core.js). Expired shows as expired, never as valid.
//      The public contract of these files (shared with Leeway Guard's badge check) is docs/specs/agent-profile-v1.md;
//      test/profile-contract.test.mjs runs its vectors against this module.
//   5. Renewals: /profile update <slug> with a newer statement from the same key and agent go live at once when every
//      free-text field is unchanged; otherwise the update waits for the owner while the old statement stays up.
//
// Crew-only to submit or update (pass active or in grace), at most 3 profiles per member (pending ones count).
// /profile delete <slug> and /delete remove the files and the record at once. The hourly refresh re-checks every
// published statement and rewrites its badge (verified -> expired), drops submissions whose statement expired before
// review and removes stray files in <dir>.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HERE, CrewError } from './config.mjs';
import { verifyStatement } from '../../../server/src/verified-core.js';

export const PROFILE_LIMITS = Object.freeze({ perMember: 3, statementMaxBytes: 64 * 1024, submitPerDay: 6, summaryChars: 700 });
export const DEFAULT_DENYLIST = path.join(HERE, 'profile-denylist.json');
/** 3 to 32 characters: a-z, 0-9 and single hyphens, not at either end. */
export const SLUG_RE = /^(?!.*--)[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
/** 2 to 40 printable ASCII characters (no look-alike letters from other scripts), starting with a letter or digit. */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 .'&+()_-]{0,38}[A-Za-z0-9.)]$/;
export const PROFILE_TYPE = 'leeway.agent.profile';
export const BADGE_LABEL = 'Guarded by Leeway';
export const BADGE_STATES = Object.freeze({ verified: '#2ea043', expired: '#8b8b95', invalid: '#d1453b' });

export class ProfileError extends Error { constructor(code, message, i18n = null) { super(message); this.code = code; if (i18n) this.i18n = i18n; } } // i18n: probot/i18n.mjs errText

/* ---------------- names ---------------- */
const LEET = { 0: 'o', 1: 'i', 2: 'z', 3: 'e', 4: 'a', 5: 's', 6: 'b', 7: 't', 8: 'b', 9: 'g' };
/** Letters that look alike in common fonts, folded to the letter they imitate. */
const foldLookAlikes = (x) => x.replace(/vv/g, 'w').replace(/rn/g, 'm').replace(/cl/g, 'd');
/**
 * Ways a name can spell a word: lower-cased (a capital I also read as l), separators dropped, digit-for-letter swaps
 * undone (1 as i and as l, 2 as z), look-alike letters folded (vv -> w, rn -> m, cl -> d), and z read as s, i as l.
 */
function spellings(s) {
  const out = new Set();
  for (const base of [String(s), String(s).replace(/I/g, 'l')]) {
    const squash = base.toLowerCase().replace(/[^a-z0-9]/g, '');
    out.add(squash);
    for (const one of ['i', 'l']) {
      const x = squash.replace(/[0-9]/g, (c) => (c === '1' ? one : LEET[c]));
      for (const y of [x, foldLookAlikes(x)]) { out.add(y); out.add(y.replace(/z/g, 's')); out.add(y.replace(/i/g, 'l')); }
    }
  }
  return [...out];
}
const tokensOf = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).flatMap((t) => spellings(t));

export function loadDenylist(file = DEFAULT_DENYLIST) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = (k) => (Array.isArray(j[k]) ? j[k].map((x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean) : []);
  return { reserved: new Set(list('reserved')), brands: list('brands'), words: new Set(list('words')), risky: list('risky') };
}

/** null when the slug and display name may go to review, else the reason: { text (English), i18n: { key, params } }. */
export function nameIssue(slug, name, deny) {
  const why = (text, key, params) => ({ text, i18n: { key, ...(params && { params }) } });
  if (!SLUG_RE.test(String(slug))) return why('The profile name (slug) must be 3 to 32 characters: a-z, 0-9 and single hyphens, not at either end. Example: research-agent', 'err.nameSlug');
  if (typeof name !== 'string' || !NAME_RE.test(name) || / {2}/.test(name) || !/[A-Za-z]/.test(name)) return why('The display name must be 2 to 40 characters of plain English letters, digits, spaces and . \' & + ( ) _ -, with at least one letter.', 'err.nameDisplay');
  if (deny.reserved.has(slug.replace(/-/g, ''))) return why(`"${slug}" is reserved. Pick another name.`, 'err.nameReserved', { slug });
  for (const text of [slug, name]) {
    const sp = spellings(text);
    const brand = deny.brands.find((b) => sp.some((s) => s.includes(b)));
    if (brand) return why('Names that contain a brand, a project or a person are refused (impersonation). Pick a name of your own.', 'err.nameBrand');
    const risky = deny.risky.find((r) => sp.some((s) => s.includes(r)));
    if (risky) return why(`Names containing "${risky}" are refused, even inside another word: they can pass for an official account or a promise. Pick another name.`, 'err.nameRisky', { word: risky });
    const word = tokensOf(text).find((t) => deny.words.has(t));
    if (word) return why(`Names with words like "${word}" are refused: they can pass for an official account or a promise. Pick another name.`, 'err.nameWord', { word });
  }
  return null;
}
/** null when the slug and display name may go to review, else the reason (plain English text). */
export const nameProblem = (slug, name, deny) => nameIssue(slug, name, deny)?.text ?? null;

/* ---------------- statements ---------------- */
export const nodeAdapters = Object.freeze({
  verifyEd25519: async (spki, msg, sig) => {
    try {
      const key = crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
      if (key.asymmetricKeyType !== 'ed25519') return false;
      return crypto.verify(null, Buffer.from(msg), key, Buffer.from(sig));
    } catch { return false; }
  },
  sha256Hex: async (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
});

/** verifyStatement's checks -> 'verified' | 'expired' | 'invalid' (expired only when the expiry is the sole failure). */
export function statusOf(result) {
  const fails = (result?.checks || []).filter((c) => c.status === 'fail');
  if (!fails.length) return 'verified';
  if (fails.length === 1 && fails[0].id === 'time' && /^expired at /.test(fails[0].detail)) return 'expired';
  return 'invalid';
}

/**
 * Parses and checks a statement for a profile: format, signature, issuer fingerprint (against pinnedKey when given),
 * time (not expired, at most 90 days, not issued in the future) and consistency. Network checks are not run here
 * (no RPC, no ledger): the page says which checks a visitor can add. The envelope's optional "disclosures" (wallet
 * salts) are dropped: they are for a counterparty, never for a public page.
 * -> { ok: true, env, payload, fingerprint, expiresAt, summary, result } | { ok: false, error }
 */
export async function checkStatement(raw, { now = Date.now(), pinnedKey } = {}) {
  let env = raw;
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw) > PROFILE_LIMITS.statementMaxBytes) return { ok: false, error: 'The statement is larger than 64 KB.' };
    try { env = JSON.parse(raw.trim()); } catch { return { ok: false, error: 'That is not JSON. Send the whole statement file (leeway-mcp verified show --json, or ~/.leeway-mcp/verified/<agent>.json).' }; }
  }
  if (!env || typeof env !== 'object' || Array.isArray(env)) return { ok: false, error: 'The statement must be a JSON object with "payload" and "signature".' };
  const { disclosures: _salts, ...bare } = env;
  const result = await verifyStatement(bare, { ...nodeAdapters, now, ...(pinnedKey ? { pinnedKey } : {}) });
  const fail = (id) => result.checks.find((c) => c.id === id && c.status === 'fail');
  const cut = (s) => String(s).slice(0, 300);
  if (fail('format')) { const why = typeof bare?.payload?.subject?.agent_id === 'string' ? agentIdProblem(bare.payload) : null; return { ok: false, error: why ? `Refused: ${why}` : `Not a Leeway Verified v0 statement: ${cut(fail('format').detail)}` }; }
  if (fail('signature')) return { ok: false, error: 'Refused: the signature does not verify. A field was changed after signing, or another key signed it. Send the statement exactly as `leeway-mcp verified issue` wrote it.' };
  if (fail('issuer')) return { ok: false, error: pinnedKey ? `Refused: this statement is signed by another key than the one this profile was approved with (${cut(fail('issuer').detail)}). Delete the profile and submit a new one for a new key.` : `Refused: ${cut(fail('issuer').detail)}` };
  if (fail('time')) return { ok: false, error: /^expired at/.test(fail('time').detail) ? `Refused: this statement ${cut(fail('time').detail)}. Issue a fresh one (leeway-mcp verified issue) and send it again.` : `Refused: ${cut(fail('time').detail)}` };
  if (fail('consistency')) return { ok: false, error: `Refused: the statement contradicts itself (${cut(fail('consistency').detail)}).` };
  const why = textProblem(result.payload);
  if (why) return { ok: false, error: `Refused: ${why}` };
  const other = result.checks.find((c) => c.status === 'fail');
  if (other) return { ok: false, error: `Refused: ${other.id}: ${cut(other.detail)}` };
  const p = result.payload;
  return { ok: true, env: bare, payload: p, fingerprint: p.issuer.fingerprint, expiresAt: Date.parse(p.expires_at), summary: result.summary, result };
}

/** Invisible or direction-changing characters (bidi overrides and isolates, zero-width, BOM, soft hyphen) and controls. */
export const INVISIBLE_RE = /[\u0000-\u001f\u007f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
export const TEXT_LIMITS = Object.freeze({ agentId: 32, summaryLines: 20, summaryChars: 160, token: 16 });
/** The agent id rule of Leeway Verified 1.0 (verified-core isAgentId), repeated here so the refusal names it in plain words. -> null or the reason */
export const agentIdProblem = (p) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(String(p?.subject?.agent_id ?? '')) ? null : `the agent id must be 1 to ${TEXT_LIMITS.agentId} characters: letters, digits, _ . - (no spaces).`;
/**
 * Limits on the owner's own words a profile page shows (on top of verified-core's format check): the agent id at most
 * 32 characters of letters, digits, _ . - (no spaces, as Leeway Verified 1.0 requires); a policy summary of at most 20 lines of 160 characters; a token
 * symbol of at most 16 characters of A-Z a-z 0-9 . $ -; and no invisible or direction-changing character anywhere.
 * -> null or the reason
 */
export function textProblem(p) {
  const agentId = agentIdProblem(p);
  if (agentId) return agentId;
  const sum = p.policy_file?.summary;
  if (sum != null && (!Array.isArray(sum) || sum.length > TEXT_LIMITS.summaryLines || sum.some((l) => typeof l !== 'string' || l.length > TEXT_LIMITS.summaryChars))) return `the policy summary must be at most ${TEXT_LIMITS.summaryLines} lines of ${TEXT_LIMITS.summaryChars} characters.`;
  if (p.onchain && !/^[A-Za-z0-9.$-]{1,16}$/.test(String(p.onchain.token ?? ''))) return `the token symbol must be 1 to ${TEXT_LIMITS.token} characters: A-Z a-z 0-9 . $ -.`;
  let bad = false;
  const walk = (v) => { if (bad) return; if (typeof v === 'string') bad = INVISIBLE_RE.test(v); else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x); };
  walk(p);
  return bad ? 'the statement contains invisible or direction-changing characters.' : null;
}

/**
 * Every free-text value a page shows (agent id, approval channels, team rules, policy rule lines, list entries,
 * token symbol, ...): strings in the payload except times, ids, hashes, keys and other machine values. An update that
 * changes any of them goes back to the owner.
 */
export function freeTextOf(payload) {
  const skip = new Set(['issued_at', 'expires_at', 'id', 'head', 'value', 'public_key', 'fingerprint', 'permission_hash', 'sha256', 'salt', 'extraData', 'wallet_commitments', 'type', 'alg', 'currency']); // alg and currency are fixed by the format (Ed25519, USD)
  const out = new Set();
  const walk = (v, k) => {
    if (skip.has(k)) return;
    if (typeof v === 'string') out.add(`${k}=${v}`);
    else if (Array.isArray(v)) v.forEach((x) => walk(x, k));
    else if (v && typeof v === 'object') for (const [kk, vv] of Object.entries(v)) walk(vv, kk);
  };
  walk(payload, '');
  return [...out].sort();
}

/* ---------------- badge ---------------- */
// Verdana 11px advance widths (the font badges use), tenths of a pixel, for the characters of the fixed texts only.
const W = { ' ': 38.7, G: 77.5, L: 55.6, a: 60.6, b: 62.3, d: 62.3, e: 59.6, i: 27.4, l: 27.4, n: 63.3, p: 62.3, r: 42.7, s: 52.1, u: 63.3, v: 59.2, w: 81.8, x: 59.2, y: 59.2, f: 35.2 };
const textWidth = (s) => Math.round([...s].reduce((n, c) => n + (W[c] ?? 62), 0) / 10);
/**
 * "Guarded by Leeway · verified" README badge as SVG. Fixed texts only (no slug, no name): nothing a member sends ever
 * ends up in the SVG. status: verified (green) | expired (grey) | invalid (red).
 */
export function badgeSvg(status) {
  const s = Object.hasOwn(BADGE_STATES, status) ? status : 'invalid';
  const color = BADGE_STATES[s];
  const lw = textWidth(BADGE_LABEL) + 12; const rw = textWidth(s) + 12; const w = lw + rw;
  const title = `${BADGE_LABEL} · ${s}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${title}"><title>${title}</title>`
    + '<linearGradient id="g" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>'
    + `<clipPath id="r"><rect width="${w}" height="20" rx="3" fill="#fff"/></clipPath>`
    + `<g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#16161d"/><rect x="${lw}" width="${rw}" height="20" fill="${color}"/><rect width="${w}" height="20" fill="url(#g)"/></g>`
    + '<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">'
    + `<text x="${lw / 2}" y="14" fill="#e7b94f" textLength="${lw - 12}">${BADGE_LABEL}</text>`
    + `<text x="${lw + rw / 2}" y="14" textLength="${rw - 12}">${s}</text></g></svg>\n`;
}

/** The owner's review code of a stored statement: the first 16 hex characters of its SHA-256 (AO P2-4). */
export const reviewCode = (statement) => crypto.createHash('sha256').update(String(statement)).digest('hex').slice(0, 16);

/* ---------------- the service ---------------- */
/** A real directory (a symlink or a file in its place is removed first): nothing in the served tree is a link. */
const realDir = (d) => {
  let st = null;
  try { st = fs.lstatSync(d); } catch { st = null; }
  if (st && !st.isDirectory()) fs.rmSync(d, { force: true });
  fs.mkdirSync(d, { recursive: true });
};
const writeAtomic = (file, text) => {
  realDir(path.dirname(file));
  const tmp = `${file}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  fs.renameSync(tmp, file);
};

/**
 * @param {object} o
 * @param {object} o.store      crew store (profiles table)
 * @param {string} o.dir        the directory served as leeway.icu/agent/ (CREW_PROFILES_DIR)
 * @param {string} [o.publicUrl] https://leeway.icu
 * @param {string} [o.denylistFile]
 */
export function createProfiles(o) {
  const { store } = o;
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const dir = path.resolve(o.dir);
  const publicUrl = String(o.publicUrl || 'https://leeway.icu').replace(/\/+$/, '');
  const denyFile = o.denylistFile || DEFAULT_DENYLIST;
  let deny = null; let denyKey = '';
  const denylist = () => {
    const st = fs.statSync(denyFile); const k = `${st.mtimeMs}:${st.size}`;
    if (k !== denyKey) { deny = loadDenylist(denyFile); denyKey = k; }
    return deny;
  };
  denylist();
  const files = (slug) => ({ json: path.join(dir, `${slug}.json`), badge: path.join(dir, 'badge', `${slug}.svg`) });
  const lastStatus = new Map(); // slug -> badge status written

  const urls = (slug) => ({
    page: `${publicUrl}/agent/${slug}`, query: `${publicUrl}/agent/?name=${slug}`, json: `${publicUrl}/agent/${slug}.json`,
    badge: `${publicUrl}/agent/badge/${slug}.svg`,
    snippet: `[![${BADGE_LABEL} · verified](${publicUrl}/agent/badge/${slug}.svg)](${publicUrl}/agent/${slug})`,
  });

  /** At most submitPerDay submissions and updates a day per Telegram user, kept in crew.db (survives a restart). */
  function limitSubmit(tgUserId) {
    const h = crypto.createHash('sha256').update(`leeway-crew-profile-limit:${tgUserId}`).digest('hex');
    if (!store.takeSubmitSlot(h, PROFILE_LIMITS.submitPerDay, 24 * 3600_000)) throw new ProfileError('LIMIT', `At most ${PROFILE_LIMITS.submitPerDay} profile submissions a day. Please try again tomorrow.`, { key: 'err.profileLimitDay', params: { n: String(PROFILE_LIMITS.submitPerDay) } });
  }

  /** Writes the profile JSON and its badge for a published profile. -> badge status */
  async function writeFiles(p) {
    const env = JSON.parse(p.statement);
    const r = await verifyStatement(env, { ...nodeAdapters, now: now(), pinnedKey: p.fingerprint });
    const status = statusOf(r);
    const doc = {
      type: PROFILE_TYPE, version: 1, slug: p.slug, name: p.name, issuer_fingerprint: p.fingerprint,
      published_at: new Date(p.publishedAt ?? now()).toISOString(), updated_at: new Date(p.updatedAt ?? p.publishedAt ?? now()).toISOString(),
      reviewed_at: new Date(p.reviewedAt ?? p.publishedAt ?? now()).toISOString(),
      statement: env,
    };
    const f = files(p.slug);
    writeAtomic(f.json, `${JSON.stringify(doc, null, 2)}\n`);
    writeAtomic(f.badge, badgeSvg(status));
    lastStatus.set(p.slug, status);
    return status;
  }
  function removeFiles(slug) {
    if (!SLUG_RE.test(slug)) return;
    const f = files(slug);
    for (const x of [f.json, f.badge]) { try { fs.rmSync(x, { force: true }); } catch (e) { log(`profiles: could not remove a file: ${String(e.message).slice(0, 120)}`); } }
    lastStatus.delete(slug);
  }

  /**
   * New profile from a crew member (the caller checks the pass). -> { profile, check } ; throws ProfileError /
   * CrewError with a message for the member.
   */
  async function submit({ member, slug, name, raw }) {
    const s = String(slug || '').toLowerCase(); const n = String(name || '').trim();
    const why = nameIssue(s, n, denylist());
    if (why) throw new ProfileError('NAME', why.text, why.i18n);
    if (store.getProfile(s)) throw new ProfileError('DUPLICATE', 'That name is taken. Pick another one.', { key: 'err.profileTaken' });
    if (store.profilesOf(member.id).length >= PROFILE_LIMITS.perMember) throw new ProfileError('LIMIT', `A member can have at most ${PROFILE_LIMITS.perMember} agent profiles (pending ones count). Delete one first: /profile delete <name>.`, { key: 'err.profileMax', params: { n: String(PROFILE_LIMITS.perMember) } });
    limitSubmit(member.tgUserId);
    const check = await checkStatement(raw, { now: now() });
    if (!check.ok) throw new ProfileError('STATEMENT', check.error);
    try {
      const profile = store.insertProfile({ slug: s, memberId: member.id, name: n, fingerprint: check.fingerprint, statement: JSON.stringify(check.env), expiresAt: check.expiresAt, max: PROFILE_LIMITS.perMember });
      store.noteProfileId(profile.slug, check.payload.id);
      return { profile, check, review: reviewCode(profile.statement) };
    } catch (e) { if (e instanceof CrewError) throw new ProfileError(e.code, e.message, e.i18n); throw e; }
  }

  /**
   * A renewed statement for one of the member's profiles: same issuer key (pinned) and the same agent. Live at once
   * when every free-text field is unchanged (or the profile is still pending); otherwise it waits for the owner.
   * -> { profile, check, mode: 'live' | 'pending' | 'replaced-pending' }
   */
  async function update({ member, slug, raw }) {
    const p = store.getProfile(String(slug || '').toLowerCase());
    if (!p || p.memberId !== member.id) throw new ProfileError('NOT_FOUND', 'You have no profile with that name. /profile lists yours.', { key: 'err.profileNone' });
    limitSubmit(member.tgUserId);
    const check = await checkStatement(raw, { now: now(), pinnedKey: p.fingerprint });
    if (!check.ok) throw new ProfileError('STATEMENT', check.error);
    const cur = JSON.parse(p.statement).payload;
    if (check.payload.subject.agent_id !== cur.subject.agent_id) throw new ProfileError('STATEMENT', `This statement is for agent "${String(check.payload.subject.agent_id).slice(0, 60)}", the profile shows agent "${String(cur.subject.agent_id).slice(0, 60)}". Submit a new profile for another agent.`, { key: 'err.profileOtherAgent', params: { agent: String(check.payload.subject.agent_id).slice(0, 60), current: String(cur.subject.agent_id).slice(0, 60) } });
    if (check.payload.id === cur.id) throw new ProfileError('STATEMENT', 'That is the statement the profile already shows. Issue a fresh one (leeway-mcp verified issue) and send it.', { key: 'err.profileSame' });
    // an id this profile ever carried is refused: an approval can never be steered onto a swapped statement (AO P2-4)
    if (store.profileIdSeen(p.slug, check.payload.id)) throw new ProfileError('STATEMENT', 'That statement id was already used for this profile. Issue a fresh statement (leeway-mcp verified issue) and send it.', { key: 'err.profileIdSeen' });
    if (Date.parse(check.payload.issued_at) < Date.parse(cur.issued_at)) throw new ProfileError('STATEMENT', 'That statement is older than the one the profile shows.', { key: 'err.profileOlder' });
    const statement = JSON.stringify(check.env);
    store.noteProfileId(p.slug, check.payload.id);
    if (p.status === 'pending') { store.updateProfileStatement(p.slug, { statement, expiresAt: check.expiresAt, pending: false }); return { profile: store.getProfile(p.slug), check, mode: 'replaced-pending', review: reviewCode(statement) }; }
    const same = JSON.stringify(freeTextOf(check.payload)) === JSON.stringify(freeTextOf(cur));
    store.updateProfileStatement(p.slug, { statement, expiresAt: check.expiresAt, pending: !same });
    const profile = store.getProfile(p.slug);
    if (same) await writeFiles(profile);
    return { profile, check, mode: same ? 'live' : 'pending', review: same ? null : reviewCode(statement) };
  }

  /**
   * Owner: publish a new profile or a pending update, after re-checking its statement now. Bound to the exact statement
   * the owner reviewed (red team AO P2-4): the review code is the first 16 hex characters of the SHA-256 of the stored
   * statement, computed here (never chosen by the member) and shown in the review notice and /queue; the statement id
   * must match too. A statement swapped after the review has another code, so an old approval never publishes it.
   * -> { profile, status, kind }
   */
  async function approve(slug, statementId, code) {
    const p = store.getProfile(String(slug || '').toLowerCase());
    if (!p || (p.status !== 'pending' && !p.pendingStatement)) throw new ProfileError('NOT_FOUND', 'Nothing waits for review under that name. /queue lists what does.');
    const candidate = p.status === 'pending' ? p.statement : p.pendingStatement;
    const waiting = JSON.parse(candidate).payload?.id;
    if (!statementId || !code) throw new ProfileError('USAGE', `Name the statement and the review code you reviewed: copy the /approve line from the review notice or from /queue (/approve ${p.slug} <statement id> <review code>).`);
    if (String(statementId) !== waiting || String(code).toLowerCase() !== reviewCode(candidate)) throw new ProfileError('MISMATCH', `Not published: the statement waiting for ${p.slug} is not the one you approved. It changed after that review; review it again (/queue).`);
    const check = await checkStatement(candidate, { now: now(), pinnedKey: p.fingerprint });
    if (!check.ok) throw new ProfileError('STATEMENT', `Not published: ${check.error}`);
    const why = nameProblem(p.slug, p.name, denylist());
    if (why) throw new ProfileError('NAME', `Not published: the denylist now refuses this name (${why})`);
    const profile = store.approveProfile(p.slug, { expect: candidate });
    if (!profile) throw new ProfileError('MISMATCH', `Not published: the statement waiting for ${p.slug} changed while it was checked; review it again (/queue).`);
    const status = await writeFiles(profile);
    return { profile, status, kind: p.status === 'pending' ? 'new' : 'update' };
  }
  /** Owner: refuse a new profile (deleted) or a pending update (dropped; the published statement stays). */
  function reject(slug) {
    const p = store.getProfile(String(slug || '').toLowerCase());
    if (!p || (p.status !== 'pending' && !p.pendingStatement)) throw new ProfileError('NOT_FOUND', 'Nothing waits for review under that name. /queue lists what does.');
    if (p.status === 'pending') store.deleteProfile(p.slug, 'profile.reject');
    else { store.dropPendingUpdate(p.slug); store.audit('profile.reject_update', p.memberId); }
    return { profile: p, kind: p.status === 'pending' ? 'new' : 'update' };
  }
  /** Owner: take a published profile down (files and record). */
  function takedown(slug) {
    const p = store.getProfile(String(slug || '').toLowerCase());
    if (!p) throw new ProfileError('NOT_FOUND', 'No profile under that name.');
    removeFiles(p.slug); store.deleteProfile(p.slug, 'profile.takedown');
    return p;
  }
  /** Member: delete one of their profiles (pending or published): files and record at once. */
  function remove(member, slug) {
    const p = store.getProfile(String(slug || '').toLowerCase());
    if (!p || p.memberId !== member.id) throw new ProfileError('NOT_FOUND', 'You have no profile with that name. /profile lists yours.', { key: 'err.profileNone' });
    removeFiles(p.slug); store.deleteProfile(p.slug);
    return p;
  }
  /** /delete: every profile of a member, files first. -> number removed */
  function removeAllOf(memberId) {
    const list = store.profilesOf(memberId);
    for (const p of list) { removeFiles(p.slug); store.deleteProfile(p.slug); }
    return list.length;
  }

  /** What waits for the owner: new profiles and updates, oldest first. */
  const queue = () => store.allProfiles().filter((p) => p.status === 'pending' || p.pendingStatement)
    .map((p) => { const raw = p.status === 'pending' ? p.statement : p.pendingStatement; return { ...p, kind: p.status === 'pending' ? 'new' : 'update', candidate: JSON.parse(raw), review: reviewCode(raw) }; })
    .sort((a, b) => (a.kind === 'new' ? a.submittedAt : a.pendingAt) - (b.kind === 'new' ? b.submittedAt : b.pendingAt));

  /**
   * Nothing in the served directory may be a symbolic link (the web server would follow it) or anything but a regular
   * file (and the badge directory): removes what is not. -> number removed
   */
  function dropLinks() {
    let n = 0;
    const rm = (f, st) => { try { fs.rmSync(f, { force: true, recursive: !st.isSymbolicLink() }); n++; } catch (e) { log(`profiles: could not remove ${path.basename(f)}: ${String(e.message).slice(0, 80)}`); } };
    for (const d of [dir, path.join(dir, 'badge')]) {
      let st;
      try { st = fs.lstatSync(d); } catch { continue; }
      if (d !== dir && !st.isDirectory()) { rm(d, st); continue; }
      if (st.isSymbolicLink()) continue; // the configured directory itself is the operator's choice
      for (const name of fs.readdirSync(d)) {
        const f = path.join(d, name);
        let s2; try { s2 = fs.lstatSync(f); } catch { continue; }
        if (s2.isSymbolicLink() || !(s2.isFile() || (d === dir && name === 'badge' && s2.isDirectory()))) rm(f, s2);
      }
    }
    return n;
  }

  /**
   * Hourly: rewrite each published profile's files when its badge status changed (or a file is missing), drop
   * submissions and updates whose statement expired before review, remove files of profiles that no longer exist.
   * -> { rewritten, expiredPending: [{ slug, memberId, kind }], strays }
   */
  async function refresh() {
    const out = { rewritten: 0, expiredPending: [], strays: 0, links: dropLinks() };
    const t = now();
    const published = new Set();
    for (const p of store.allProfiles()) {
      if (p.status === 'pending' && p.expiresAt <= t) { store.deleteProfile(p.slug, 'profile.expired_in_review'); out.expiredPending.push({ slug: p.slug, memberId: p.memberId, kind: 'new' }); continue; }
      if (p.pendingStatement && p.pendingExpiresAt <= t) { store.dropPendingUpdate(p.slug); out.expiredPending.push({ slug: p.slug, memberId: p.memberId, kind: 'update' }); }
      if (p.status !== 'published') continue;
      published.add(p.slug);
      const f = files(p.slug);
      const r = await verifyStatement(JSON.parse(p.statement), { ...nodeAdapters, now: t, pinnedKey: p.fingerprint });
      const status = statusOf(r);
      if (status !== lastStatus.get(p.slug) || !fs.existsSync(f.json) || !fs.existsSync(f.badge)) { await writeFiles(p); out.rewritten++; }
    }
    for (const [sub, re] of [['.', /^([a-z0-9-]+)\.json$/], ['badge', /^([a-z0-9-]+)\.svg$/]]) {
      const d = path.join(dir, sub);
      let names = [];
      try { names = fs.readdirSync(d); } catch { continue; }
      for (const n of names) {
        const m = re.exec(n);
        if (m && !published.has(m[1])) { try { fs.rmSync(path.join(d, n), { force: true }); out.strays++; } catch { /* next run */ } }
        else if (/\.tmp-[0-9a-f]+$/.test(n)) { try { fs.rmSync(path.join(d, n), { force: true }); } catch { /* next run */ } }
      }
    }
    return out;
  }

  return { submit, update, approve, reject, takedown, remove, removeAllOf, queue, refresh, dropLinks, urls, writeFiles, files, dir, reviewCode, nameProblem: (s, n) => nameProblem(s, n, denylist()), nameIssue: (s, n) => nameIssue(s, n, denylist()) };
}
