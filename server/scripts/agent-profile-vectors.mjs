#!/usr/bin/env node
// Generates the "Guarded by Leeway" agent profile test vectors (docs/specs/vectors/agent-profile-v1.json, the contract
// in docs/specs/agent-profile-v1.md) from fixed throwaway keys and a fixed clock, then re-checks every statement verdict
// with the reference verifier (server/src/verified-core.js). Both sides of the contract load the same file: the producer
// (community/crew/lib/profiles.mjs writes /agent/<slug>.json) and the consumers (site/agent/agent.js, Leeway Guard's
// extension/lib/badge.js), so the URL, the JSON shape and the verdicts cannot drift apart again.
//
//   node server/scripts/agent-profile-vectors.mjs           # rewrite the vectors file
//   node server/scripts/agent-profile-vectors.mjs --check   # verify the committed file is what this script produces
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as C from '../src/verified-core.js';
import { nodeVerifyEd25519, nodeSha256Hex } from '../src/verified-verify.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(root, 'docs', 'specs', 'vectors', 'agent-profile-v1.json');
const NOW = '2026-12-06T12:00:00.000Z';
const T = Date.parse(NOW);
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86400e3, HOUR = 3600e3;
const ORIGIN = 'https://leeway.icu';

// Ed25519 keys from 32-byte seeds (PKCS#8 = fixed prefix + seed), as in verified-vectors.mjs
const PKCS8_PREFIX = '302e020100300506032b657004220420';
const keyFromSeed = (seedHex) => {
  const priv = crypto.createPrivateKey({ key: Buffer.from(PKCS8_PREFIX + seedHex, 'hex'), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).toString('base64');
  return { priv, pub, fp: C.fingerprintFromHex(crypto.createHash('sha256').update(Buffer.from(pub, 'base64')).digest('hex')), seed: seedHex };
};
const K = { owner: keyFromSeed('66'.repeat(32)), stranger: keyFromSeed('77'.repeat(32)) };
const sign = (payload, k) => ({ payload, signature: { alg: 'Ed25519', public_key: k.pub, value: crypto.sign(null, Buffer.from(C.signingBytes(payload)), k.priv).toString('base64') } });
const clone = (v) => JSON.parse(JSON.stringify(v));

/** A Leeway Verified v1 statement as `leeway-mcp verified issue` writes it (no wallet salts: a profile never has them). */
const statementPayload = ({ issuedAt = T - DAY, days = 7, agent = 'research', key = K.owner } = {}) => ({
  type: C.STATEMENT_TYPE, version: 1, id: `lv_${crypto.createHash('sha256').update(`${agent}:${issuedAt}:${key.seed}`).digest('hex').slice(0, 16)}`,
  issued_at: iso(issuedAt), expires_at: iso(issuedAt + days * DAY),
  issuer: { alg: 'Ed25519', public_key: key.pub, fingerprint: key.fp, role: 'owner' },
  subject: { agent_id: agent, mode: 'single-agent' },
  limits: { currency: 'USD', per_tx_usd: 25, daily_usd: 50, hard_cap_usd: 500, micro_allowance_usd: 1, velocity: { max_tx_per_hour: 20, max_micro_per_hour: 10 } },
  approval: { mode: 'above-micro-allowance', required_above_usd: 1, denied_above_usd: 500, owner_signature_required: true, channels: ['owner-key-cli', 'telegram'] },
  lists: null, policy_file: null, ledger: { seq: 12, head: 'ab'.repeat(32) }, onchain: null, disclosed: [],
});

/**
 * The profile document exactly as the Crew service writes it (community/crew/lib/profiles.mjs writeFiles): the same
 * keys in the same order, served as JSON.stringify(doc, null, 2) + "\n".
 */
const PUBLISHED = T - 3 * DAY, UPDATED = T - DAY, REVIEWED = T - 3 * DAY;
const profileDoc = ({ slug = 'research-agent', name = 'Research Agent', fingerprint = K.owner.fp, statement }) => ({
  type: 'leeway.agent.profile', version: 1, slug, name, issuer_fingerprint: fingerprint,
  published_at: iso(PUBLISHED), updated_at: iso(UPDATED), reviewed_at: iso(REVIEWED),
  statement,
});

const good = sign(statementPayload(), K.owner);
const canonical = profileDoc({ statement: good });

const tampered = clone(good); tampered.payload.limits.per_tx_usd = 24; // after signing
const strangers = sign(statementPayload({ key: K.stranger }), K.stranger);
const future = sign(statementPayload({ issuedAt: T + 2 * DAY }), K.owner);
const without = (k) => { const d = clone(canonical); delete d[k]; return d; };
const withField = (k, v) => ({ ...clone(canonical), [k]: v });

// expect.verdict: verified | expired | invalid (the badge SVG states); expect.stage: where an invalid profile fails
// ("profile": the document is refused before any signature is checked; "statement": verified-core says no)
const vectors = [
  { name: 'a current profile: verified, the agent id is the statement\'s own (not the slug)', slug: 'research-agent', profile: canonical, expect: { verdict: 'verified', stage: 'statement', checks: { format: 'pass', signature: 'pass', issuer: 'pass', time: 'pass', consistency: 'pass' }, agent: 'research', fingerprint: K.owner.fp, expires_at: good.payload.expires_at } },
  { name: 'the same profile after its statement expired: expired, never verified', slug: 'research-agent', now: iso(Date.parse(good.payload.expires_at) + HOUR), profile: canonical, expect: { verdict: 'expired', stage: 'statement', checks: { signature: 'pass', issuer: 'pass', time: 'fail' }, agent: 'research', fingerprint: K.owner.fp } },
  { name: 'a statement changed after signing: invalid (signature)', slug: 'research-agent', profile: profileDoc({ statement: tampered }), expect: { verdict: 'invalid', stage: 'statement', checks: { signature: 'fail' } } },
  { name: 'a statement signed by another key than the one the profile was approved with: invalid (pinned issuer)', slug: 'research-agent', profile: profileDoc({ statement: strangers }), expect: { verdict: 'invalid', stage: 'statement', checks: { signature: 'pass', issuer: 'fail' } } },
  { name: 'a statement issued in the future: invalid, not expired', slug: 'research-agent', profile: profileDoc({ statement: future }), expect: { verdict: 'invalid', stage: 'statement', checks: { time: 'fail' } } },
  { name: 'a profile fetched for another slug than it names: invalid (profile)', slug: 'other-agent', profile: canonical, expect: { verdict: 'invalid', stage: 'profile' } },
  { name: 'another document type: invalid (profile)', slug: 'research-agent', profile: withField('type', 'leeway.verified.statement'), expect: { verdict: 'invalid', stage: 'profile' } },
  { name: 'another profile version: invalid (profile)', slug: 'research-agent', profile: withField('version', 2), expect: { verdict: 'invalid', stage: 'profile' } },
  { name: 'no issuer_fingerprint (nothing to pin): invalid (profile)', slug: 'research-agent', profile: without('issuer_fingerprint'), expect: { verdict: 'invalid', stage: 'profile' } },
  { name: 'no display name: invalid (profile)', slug: 'research-agent', profile: withField('name', ''), expect: { verdict: 'invalid', stage: 'profile' } },
  { name: 'the statement as a string, not an object: invalid (profile)', slug: 'research-agent', profile: withField('statement', JSON.stringify(good)), expect: { verdict: 'invalid', stage: 'profile' } },
];

// Profile links a page can carry ("Guarded by Leeway" badge target) -> the slug, or null when it is not a profile link
const S32 = 'a'.repeat(15) + '-' + 'b'.repeat(16);
const links = [
  [`${ORIGIN}/agent/research-agent`, 'research-agent'],
  [`${ORIGIN}/agent/research-agent/`, 'research-agent'],
  [`${ORIGIN}/agent/research-agent?ref=readme`, 'research-agent'],
  [`${ORIGIN}/agent/research-agent#top`, 'research-agent'],
  [`${ORIGIN}/agent/r2d`, 'r2d'],
  [`${ORIGIN}/agent/${S32}`, S32],
  [`${ORIGIN}/agent/ab`, null],
  [`${ORIGIN}/agent/${S32}c`, null],
  [`${ORIGIN}/agent/Research-Agent`, null],
  [`${ORIGIN}/agent/research_agent`, null],
  [`${ORIGIN}/agent/research.agent`, null],
  [`${ORIGIN}/agent/research--agent`, null],
  [`${ORIGIN}/agent/-research`, null],
  [`${ORIGIN}/agent/research-`, null],
  [`${ORIGIN}/agent/research-agent.json`, null],
  [`${ORIGIN}/agent/research-agent/statement.json`, null],
  [`${ORIGIN}/agent/badge/research-agent.svg`, null],
  [`${ORIGIN}/agent/`, null],
  [`${ORIGIN}/agents/research-agent`, null],
  ['http://leeway.icu/agent/research-agent', null],
  ['https://leeway.icu.example/agent/research-agent', null],
  ['https://example.com/agent/research-agent', null],
].map(([href, slug]) => ({ href, slug }));

const file = {
  spec: 'docs/specs/agent-profile-v1.md',
  generated_by: 'server/scripts/agent-profile-vectors.mjs',
  now: NOW,
  note: 'Throwaway keys from fixed seeds (PKCS#8 = 302e020100300506032b657004220420 + seed). Check every vector at the file\'s `now` (or the vector\'s own `now`): fetch-free, the `profile` is the parsed body of /agent/<slug>.json for the vector\'s `slug`. `profile_text` is the exact file the Crew service writes for the first vector. Nothing here is certified by anyone.',
  urls: { profile_page: `${ORIGIN}/agent/research-agent`, profile_json: `${ORIGIN}/agent/research-agent.json`, badge_svg: `${ORIGIN}/agent/badge/research-agent.svg` },
  keys: Object.fromEntries(Object.entries(K).map(([n, k]) => [n, { seed: k.seed, public_key: k.pub, fingerprint: k.fp }])),
  profile_text: `${JSON.stringify(canonical, null, 2)}\n`,
  vectors,
  links,
};
const text = `${JSON.stringify(file, null, 2)}\n`;

/* ---------------- self-check: every statement verdict with the reference verifier ---------------- */
const statusOf = (r) => {
  const fails = r.checks.filter((c) => c.status === 'fail');
  if (!fails.length) return 'verified';
  if (fails.length === 1 && fails[0].id === 'time' && /^expired at /.test(fails[0].detail)) return 'expired';
  return 'invalid';
};
let bad = 0;
for (const v of vectors) {
  if (v.expect.stage !== 'statement') { console.log(`· ${v.name} (refused before verification)`); continue; }
  const r = await C.verifyStatement(v.profile.statement, { verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex, now: Date.parse(v.now ?? NOW), pinnedKey: v.profile.issuer_fingerprint });
  const wrong = [];
  if (statusOf(r) !== v.expect.verdict) wrong.push(`verdict ${statusOf(r)} (expected ${v.expect.verdict})`);
  for (const [id, st] of Object.entries(v.expect.checks || {})) { const c = r.checks.find((x) => x.id === id); if (c?.status !== st) wrong.push(`${id}: ${c?.status ?? 'missing'} (expected ${st})${c ? `: ${c.detail}` : ''}`); }
  if (wrong.length) { bad++; console.error(`✕ ${v.name}\n    ${wrong.join('\n    ')}`); } else console.log(`✓ ${v.name}`);
}
if (bad) { console.error(`${bad} vector(s) do not verify as expected`); process.exit(1); }
if (process.argv.includes('--check')) {
  const have = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : '';
  if (have !== text) { console.error(`${path.relative(root, OUT)} is out of date: run node server/scripts/agent-profile-vectors.mjs`); process.exit(1); }
  console.log(`${path.relative(root, OUT)} is up to date (${vectors.length} vectors, ${links.length} links)`);
} else {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text);
  console.log(`wrote ${path.relative(root, OUT)} (${vectors.length} vectors, ${links.length} links)`);
}
