#!/usr/bin/env node
// npm provenance of leeway-mcp: was leeway-mcp@<version> built by this repository's npm-publish.yml from this commit?
//
//   node scripts/npm-provenance.mjs verify <version> [--registry <url>]
//       exit 0 when npm's SLSA provenance for leeway-mcp@<version> names
//         - the subject pkg:npm/leeway-mcp@<version> with the sha512 npm serves for that version (dist.integrity),
//         - the GitHub Actions workflow build type, on a GitHub-hosted runner, from a push event,
//         - the repository $GITHUB_REPOSITORY, the workflow file .github/workflows/npm-publish.yml, the ref
//           refs/tags/v<version>, and the commit $GITHUB_SHA;
//         - when set (GitHub Actions sets both), the numeric $GITHUB_REPOSITORY_ID and $GITHUB_REPOSITORY_OWNER_ID: a
//           repository deleted and re-created under the same name, or a renamed account, has other ids;
//       exit 1 otherwise (no provenance, another repository, workflow, ref or commit, a digest mismatch).
//
// Why: npm trusted publishing (docs/ops/TRUSTED-PUBLISHING.md) publishes the tarball the pack job of npm-publish.yml
// packed from the tag's checkout. `npm publish <tarball>` records no gitHead, so the registry-checks job of release.yml
// cannot use gitHead to prove "published from this commit"; the provenance statement carries the same fact (and more:
// the workflow and the tag). Like gitHead, the statement is read from the npm registry over HTTPS; its Sigstore signature
// is checked by npm when the version is published and by `npm audit signatures` on install, not here.
// Node built-ins only (global fetch, Node 18+). Network: registry.npmjs.org (or --registry).
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const PACKAGE = 'leeway-mcp';
export const WORKFLOW_PATH = '.github/workflows/npm-publish.yml';
export const SLSA_V1 = 'https://slsa.dev/provenance/v1';
export const GHA_BUILD_TYPE = 'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1';
export const HOSTED_RUNNER = 'https://github.com/actions/runner/github-hosted';
const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/* ---------- pure helpers (tested in scripts/test/npm-provenance.test.mjs) ---------- */

/** The hex sha512 inside an npm integrity string (sha512-<base64>), or null. */
export function integrityHex(integrity) {
  const m = /^sha512-([A-Za-z0-9+/]{86}==)$/.exec(String(integrity ?? ''));
  return m ? Buffer.from(m[1], 'base64').toString('hex') : null;
}

/** The in-toto statement of the SLSA v1 provenance attestation in npm's attestations document, or null. */
export function provenanceStatement(attestationsDoc) {
  const list = Array.isArray(attestationsDoc?.attestations) ? attestationsDoc.attestations : [];
  const slsa = list.filter((a) => a?.predicateType === SLSA_V1);
  if (slsa.length !== 1) return null;
  const env = slsa[0]?.bundle?.dsseEnvelope;
  if (!env || env.payloadType !== 'application/vnd.in-toto+json' || typeof env.payload !== 'string') return null;
  try { return JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8')); } catch { return null; }
}

/**
 * Problems with a provenance statement for <version> of PACKAGE (or want.pkg) (an empty list means it passes).
 * want: { version, integrity (npm dist.integrity), repository ('owner/name'), sha (40 hex), workflowPath, pkg,
 *         repositoryId, ownerId (numeric strings; compared only when given) }
 */
export function checkStatement(st, want) {
  const bad = [];
  const { version, integrity, repository, sha, workflowPath = WORKFLOW_PATH, pkg = PACKAGE, repositoryId, ownerId } = want;
  if (!VERSION_RE.test(String(version))) return [`not a version: ${version}`];
  if (!/^[0-9a-f]{40}$/.test(String(sha))) return ['no 40-hex commit to compare with (GITHUB_SHA)'];
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repository))) return ['no owner/name repository to compare with (GITHUB_REPOSITORY)'];
  const hex = integrityHex(integrity);
  if (!hex) return ['npm serves no sha512 integrity for this version'];
  if (!st || typeof st !== 'object') return ['no SLSA v1 provenance statement'];
  if (st._type !== 'https://in-toto.io/Statement/v1') bad.push(`statement type ${st._type}`);
  if (st.predicateType !== SLSA_V1) bad.push(`predicate type ${st.predicateType}`);
  const subj = Array.isArray(st.subject) ? st.subject : [];
  if (subj.length !== 1) bad.push(`${subj.length} subjects, expected 1`);
  else {
    if (subj[0]?.name !== `pkg:npm/${pkg}@${version}`) bad.push(`subject ${subj[0]?.name}`);
    if (subj[0]?.digest?.sha512 !== hex) bad.push('the subject sha512 is not the tarball npm serves (dist.integrity)');
  }
  const bd = st.predicate?.buildDefinition ?? {};
  if (bd.buildType !== GHA_BUILD_TYPE) bad.push(`build type ${bd.buildType}`);
  const wf = bd.externalParameters?.workflow ?? {};
  const repoUrl = `https://github.com/${repository}`;
  if (String(wf.repository ?? '').toLowerCase() !== repoUrl.toLowerCase()) bad.push(`repository ${wf.repository}`);
  if (wf.path !== workflowPath) bad.push(`workflow ${wf.path}`);
  if (wf.ref !== `refs/tags/v${version}`) bad.push(`ref ${wf.ref}`);
  const gh = bd.internalParameters?.github ?? {};
  if (gh.event_name !== 'push') bad.push(`event ${gh.event_name}`);
  if (repositoryId && String(gh.repository_id) !== String(repositoryId)) bad.push(`repository id ${gh.repository_id}`);
  if (ownerId && String(gh.repository_owner_id) !== String(ownerId)) bad.push(`owner id ${gh.repository_owner_id}`);
  const deps = Array.isArray(bd.resolvedDependencies) ? bd.resolvedDependencies : [];
  const src = deps[0] ?? {};
  if (src.digest?.gitCommit !== sha) bad.push(`commit ${src.digest?.gitCommit}`);
  if (String(src.uri ?? '').toLowerCase() !== `git+${repoUrl}@refs/tags/v${version}`.toLowerCase()) bad.push(`source ${src.uri}`);
  if (st.predicate?.runDetails?.builder?.id !== HOSTED_RUNNER) bad.push(`builder ${st.predicate?.runDetails?.builder?.id}`);
  return bad;
}

/* ---------- network ---------- */

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

export async function verifyPublished(version, { registry = 'https://registry.npmjs.org/', env = process.env } = {}) {
  if (!VERSION_RE.test(String(version))) return [`not a version: ${version}`];
  const base = registry.endsWith('/') ? registry : `${registry}/`;
  const meta = await getJson(`${base}${PACKAGE}/${version}`);
  const prov = meta?.dist?.attestations;
  if (prov?.provenance?.predicateType !== SLSA_V1) return [`npm ${PACKAGE}@${version} has no SLSA v1 provenance`];
  const expectUrl = `${base}-/npm/v1/attestations/${PACKAGE}@${version}`;
  if (prov.url !== expectUrl) return [`unexpected attestations URL ${prov.url}`];
  const st = provenanceStatement(await getJson(expectUrl));
  return checkStatement(st, {
    version, integrity: meta.dist.integrity, repository: env.GITHUB_REPOSITORY, sha: env.GITHUB_SHA,
    repositoryId: env.GITHUB_REPOSITORY_ID || undefined, ownerId: env.GITHUB_REPOSITORY_OWNER_ID || undefined,
  });
}

/* ---------- CLI ---------- */

async function main(args) {
  const [cmd, version] = args;
  const ri = args.indexOf('--registry');
  const registry = ri >= 0 ? args[ri + 1] : undefined;
  if (cmd !== 'verify' || !version) {
    console.error('usage: node scripts/npm-provenance.mjs verify <version> [--registry <url>]');
    return 2;
  }
  let bad;
  try { bad = await verifyPublished(version, registry ? { registry } : {}); } catch (e) { bad = [e.message]; }
  if (bad.length) {
    console.error(`npm ${PACKAGE}@${version}: provenance does not show a build of ${WORKFLOW_PATH} at refs/tags/v${version} from ${process.env.GITHUB_SHA ?? '(no GITHUB_SHA)'}:`);
    for (const b of bad) console.error(`  - ${b}`);
    return 1;
  }
  console.log(`npm ${PACKAGE}@${version}: provenance shows ${WORKFLOW_PATH} at refs/tags/v${version}, commit ${process.env.GITHUB_SHA}, on a GitHub-hosted runner; the subject digest is the tarball npm serves`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
