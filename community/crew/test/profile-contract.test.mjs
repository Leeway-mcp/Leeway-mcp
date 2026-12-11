// The public agent profile contract (docs/specs/agent-profile-v1.md), checked against the shared vectors
// (docs/specs/vectors/agent-profile-v1.json): the same file Leeway Guard's extension/test/badge.test.mjs runs, so the
// producer here and the consumers (the site page, Guard) cannot drift apart. Offline, no bot token, files in a temp dir.
//   - producer: lib/profiles.mjs accepts the canonical statement and writes /agent/<slug>.json byte-identical to the
//     vectors' profile_text (keys, order, no wallet salts), the badge in the vector's state, the contract's URLs;
//   - verdicts: every statement vector verifies with verified-core (the bot's and the page's code, with the approved key
//     pinned) to the contract's verified / expired / invalid; every profile-stage vector is refused by the profile check
//     (server/scripts/agent-claims.mjs profileProblem);
//   - the page: site/agent/agent.js fetches /agent/<slug>.json, applies the same profile check and pins the key; its
//     slug rule is the contract's;
//   - Caddy: every slug the vectors accept is routed to the files (<slug>.json, badge/<slug>.svg) and the page.
// Usage: node crew/test/profile-contract.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLUG_RE, PROFILE_TYPE, badgeSvg, checkStatement, createProfiles, nodeAdapters, statusOf } from '../lib/profiles.mjs';
import { verifyStatement } from '../../../server/src/verified-core.js';
import { profileProblem } from '../../../server/scripts/agent-claims.mjs';
import { makeChecker, tmpRoot } from './m45-world.mjs';

const t = makeChecker('agent profile contract');
const { check } = t;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// CRLF to LF: a Windows checkout (core.autocrlf) writes the Markdown spec with CRLF, CI checks it out with LF
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const vec = JSON.parse(read('docs/specs/vectors/agent-profile-v1.json'));
const NOW = Date.parse(vec.now);
const [canon, expiredVec] = vec.vectors;
const doc = canon.profile;

/* ---------------- the producer writes exactly the contract's document ---------------- */
{
  const ok = await checkStatement(JSON.stringify(doc.statement), { now: NOW });
  check('the canonical statement passes the producer\'s submission check, with the profile\'s key fingerprint', ok.ok && ok.fingerprint === doc.issuer_fingerprint, ok.error);
  const salted = await checkStatement({ ...doc.statement, disclosures: { wallets: [{ address: '0x' + '12'.repeat(20), salt: 'ab'.repeat(16) }] } }, { now: NOW });
  check('wallet salts sent with a statement never reach the stored statement (privacy, spec section 7)', salted.ok && !('disclosures' in salted.env) && JSON.stringify(salted.env) === JSON.stringify(doc.statement));

  const dir = path.join(tmpRoot(), 'agent');
  let clock = NOW;
  const profiles = createProfiles({ store: {}, dir, now: () => clock });
  const rec = { slug: doc.slug, name: doc.name, fingerprint: doc.issuer_fingerprint, statement: JSON.stringify(ok.env), publishedAt: Date.parse(doc.published_at), updatedAt: Date.parse(doc.updated_at), reviewedAt: Date.parse(doc.reviewed_at) };
  const status = await profiles.writeFiles(rec);
  const f = profiles.files(doc.slug);
  const text = fs.readFileSync(f.json, 'utf8');
  check('writeFiles writes /agent/<slug>.json byte-identical to the vectors\' profile_text', text === vec.profile_text, text.slice(0, 120));
  check('the canonical profile_text is the first vector\'s profile, type leeway.agent.profile v1', JSON.stringify(JSON.parse(vec.profile_text)) === JSON.stringify(doc) && doc.type === PROFILE_TYPE && doc.version === 1);
  check('a current profile gets the verified badge', status === canon.expect.verdict && fs.readFileSync(f.badge, 'utf8') === badgeSvg('verified'));
  clock = Date.parse(expiredVec.now);
  const st2 = await profiles.writeFiles(rec);
  check('after the expiry the same profile gets the expired badge, as the contract\'s expired vector says', st2 === expiredVec.expect.verdict && fs.readFileSync(f.badge, 'utf8') === badgeSvg('expired'));
  const u = profiles.urls(doc.slug);
  check('the published URLs are the contract\'s: page, profile document, badge', u.page === vec.urls.profile_page && u.json === vec.urls.profile_json && u.badge === vec.urls.badge_svg);
}

/* ---------------- verdicts: the same verifier as the page and Guard, with the approved key pinned ---------------- */
{
  const bad = [];
  for (const v of vec.vectors) {
    const at = Date.parse(v.now ?? vec.now);
    const shape = await profileProblem(`${v.slug}.json`, JSON.stringify(v.profile));
    if (v.expect.stage === 'profile') { if (!/not a leeway\.agent\.profile v1/.test(shape ?? '')) bad.push(`${v.name}: the profile check accepted it (${shape})`); continue; }
    const r = await verifyStatement(v.profile.statement, { ...nodeAdapters, now: at, pinnedKey: v.profile.issuer_fingerprint });
    const okChecks = Object.entries(v.expect.checks || {}).every(([id, s]) => r.checks.find((c) => c.id === id)?.status === s);
    const okAgent = !('agent' in v.expect) || r.payload?.subject?.agent_id === v.expect.agent;
    if (statusOf(r) !== v.expect.verdict || !okChecks || !okAgent) bad.push(`${v.name}: ${statusOf(r)} ${JSON.stringify(r.checks.map((c) => `${c.id}:${c.status}`))}`);
  }
  check(`all ${vec.vectors.length} vectors: verified / expired / invalid as the contract says, profile-stage ones refused before verification`, bad.length === 0, bad.join(' | '));
}

/* ---------------- the page reads the same document the same way ---------------- */
{
  const js = read('site/agent/agent.js');
  const spec = read('docs/specs/agent-profile-v1.md');
  const contractRe = /```\n(\^\(\?!\.\*--\).+\$)\n```/.exec(spec)?.[1];
  const pageRe = /const SLUG_RE = \/(.+)\/;/.exec(js)?.[1];
  check('one slug rule: the spec, lib/profiles.mjs and site/agent/agent.js', contractRe && contractRe === SLUG_RE.source && pageRe === SLUG_RE.source, `${contractRe} · ${pageRe}`);
  check('the page fetches /agent/<slug>.json without redirects or cookies', /fetch\(`\/agent\/\$\{slug\}\.json`, \{[^}]*credentials: 'omit'[^}]*redirect: 'error'/.test(js));
  check('the page applies the contract\'s profile check (type, version, slug, name, issuer_fingerprint, statement object)', /doc\.type !== 'leeway\.agent\.profile' \|\| doc\.version !== 1 \|\| doc\.slug !== slug \|\| typeof doc\.name !== 'string' \|\| !doc\.name \|\| doc\.name\.length > 80 \|\| typeof doc\.issuer_fingerprint !== 'string' \|\| !doc\.issuer_fingerprint \|\| !doc\.statement \|\| typeof doc\.statement !== 'object' \|\| Array\.isArray\(doc\.statement\)/.test(js));
  check('the page pins the statement to the profile\'s issuer_fingerprint', /verifyStatement\(doc\.statement, \{ \.\.\.adapters, pinnedKey: doc\.issuer_fingerprint \}\)/.test(js));
  const pageSlug = (href) => { const m = /^\/agent\/([^/]+?)\/?$/.exec(new URL(href).pathname); return m && SLUG_RE.test(m[1]) ? m[1] : null; };
  const wrong = vec.links.filter((l) => l.slug !== null && pageSlug(l.href) !== l.slug);
  check(`every profile link the contract accepts (${vec.links.filter((l) => l.slug).length}) opens that profile on the page`, wrong.length === 0, wrong.map((l) => l.href).join(' '));
}

/* ---------------- Caddy routes every contract slug to the files and the page ---------------- */
{
  const caddy = read('deploy/leeway-web/Caddyfile');
  const data = new RegExp(/@agentdata path_regexp agentdata (\S+)/.exec(caddy)[1]);
  const page = new RegExp(/@agentpage path_regexp agentpage (\S+)/.exec(caddy)[1]);
  const slugs = vec.links.map((l) => l.slug).filter(Boolean);
  const miss = slugs.filter((s) => !data.test(`/agent/${s}.json`) || !data.test(`/agent/badge/${s}.svg`) || !page.test(`/agent/${s}`) || !page.test(`/agent/${s}/`));
  check('Caddy serves /agent/<slug>.json and /agent/badge/<slug>.svg from agent-files and /agent/<slug> as the page, for every contract slug', miss.length === 0, miss.join(' '));
  check('Caddy has no /agent/<slug>/statement.json route (the statement lives inside the profile document)', !data.test('/agent/research-agent/statement.json') && !/statement\.json/.test(caddy));
  check('Caddy sends the contract\'s cache and safety headers for the files', /header_down Cache-Control "public, max-age=300"/.test(caddy) && /header_down X-Content-Type-Options nosniff/.test(caddy) && /sandbox"/.test(caddy));
  const ops = read('docs/OPS-DEPLOY.md');
  check('OPS-DEPLOY C6b points to the contract', /docs\/specs\/agent-profile-v1\.md/.test(ops));
}

t.done();
