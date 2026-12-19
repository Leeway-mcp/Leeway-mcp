// Which jobs of this repository can mint a GitHub OIDC token. The official MCP Registry accepts ANY GitHub OIDC token of
// the Leeway-mcp account for the whole io.github.Leeway-mcp/* namespace (docs/REGISTRY.md), so every job with
// id-token: write is, in effect, a registry publisher. Offline: reads .github/workflows only.
// What it asserts:
//   - no workflow grants id-token at the top level, and no workflow or job uses a blanket permissions value
//     (write-all / read-all) that would include it
//   - only the (workflow, job) pairs in ALLOW below request id-token, each with its exact permissions, its exact
//     job keys, its exact `if`, and its exact step list (name, action pinned by full SHA, keys): a new step, a new
//     action or a changed condition in any of them fails here and needs a deliberate review of this list
//   - none of those jobs sets continue-on-error, a shell override or defaults, and none runs npm, npx or pip, except the
//     npm trusted-publishing job, whose only npm commands are the exact lines in its `npm` list (npm --version and
//     npm stage publish of the handed-over tarball: staged, live only after the owner's npm 2FA approval), never npm
//     publish, ci, install, exec or npx
//   - a job that only calls a reusable workflow (jobs.<id>.uses) never gets id-token
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './workflow-yaml.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const CHECKOUT = 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262';
const DOWNLOAD = 'actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093';
const UPLOAD = 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02';
const PYPI = 'pypa/gh-action-pypi-publish@7245906fb61fa33a13554f9d5fb856fe61758086';
const SETUP_NODE = 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020';

// The jobs that may request id-token, why, and exactly what they run. Steps: [name or null, uses or null, keys, if].
// Residual risk of each one is written down in docs/REGISTRY.md ("Which jobs can mint an OIDC token").
const ALLOW = {
  'npm-publish.yml': {
    publish: {
      why: 'npm trusted publishing (OIDC) with provenance, staged only (the owner approves on npm with 2FA); behind the npm environment (required reviewer) and the LEEWAY_NPM_TRUSTED_PUBLISH switch',
      permissions: { 'id-token': 'write', contents: 'read' },
      if: "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && vars.LEEWAY_NPM_TRUSTED_PUBLISH == 'true' && needs.pack.outputs.on-npm == 'false'",
      keys: ['name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'environment', 'permissions', 'env', 'steps'],
      environment: 'npm',
      steps: [
        ['Download the tarball from the pack job', DOWNLOAD, ['name', 'uses', 'with']],
        ['Check the tag and the tarball again', null, ['name', 'working-directory', 'run']],
        ['Node.js 24 with npm 11.21 (staged trusted publishing needs npm 11.15.0 or later)', SETUP_NODE, ['name', 'uses', 'with']],
        ['npm is new enough for staged trusted publishing', null, ['name', 'run']],
        ['Stage with provenance (OIDC, no token; live only after the owner\'s npm 2FA approval)', null, ['name', 'working-directory', 'run']],
      ],
      // every line of its run scripts that runs npm (echo text left out), exactly; nothing else may mention npm
      npm: [
        /^N="\$\(npm --version\)"$/,
        /^\*-\*\) npm stage publish "\.\/leeway-mcp-\$\{V\}\.tgz" --provenance --access public --tag next ;;$/,
        /^\*\) npm stage publish "\.\/leeway-mcp-\$\{V\}\.tgz" --provenance --access public ;;$/,
      ],
    },
  },
  'release.yml': {
    'publish-mcp-registry': {
      why: 'mcp-publisher login github-oidc (the MCP Registry publish itself)',
      permissions: { 'id-token': 'write' },
      if: "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && !contains(github.ref_name, '-') && needs.registry-checks.outputs.listed == 'false'",
      keys: ['name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'environment', 'concurrency', 'permissions', 'env', 'steps'],
      environment: 'mcp-registry',
      steps: [
        ['Download the handover from the checks job', DOWNLOAD, ['name', 'uses', 'with']],
        ['Check the handover again and extract mcp-publisher', null, ['name', 'working-directory', 'run']],
        ['Log in to the MCP Registry (GitHub OIDC, no secret)', null, ['name', 'working-directory', 'run']],
        ['Publish server.json', null, ['name', 'working-directory', 'run']],
        ['Log out of the MCP Registry', null, ['name', 'if', 'working-directory', 'run'], 'always()'],
      ],
    },
  },
  'pypi.yml': {
    'publish-pypi': {
      why: 'PyPI Trusted Publishing and PEP 740 attestations; behind the pypi environment (required reviewers)',
      permissions: { 'id-token': 'write' },
      if: "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/leeway-guard-v')",
      keys: ['if', 'needs', 'runs-on', 'environment', 'permissions', 'steps'],
      environment: 'pypi',
      steps: [
        [null, DOWNLOAD, ['uses', 'with']],
        ['Publish to PyPI', PYPI, ['name', 'uses']],
      ],
    },
    'publish-testpypi': {
      why: 'TestPyPI Trusted Publishing (manual runs); behind the testpypi environment',
      permissions: { 'id-token': 'write' },
      if: "github.event_name == 'workflow_dispatch'",
      keys: ['if', 'needs', 'runs-on', 'environment', 'permissions', 'steps'],
      environment: 'testpypi',
      steps: [
        [null, DOWNLOAD, ['uses', 'with']],
        ['Publish to TestPyPI', PYPI, ['name', 'uses', 'with']],
      ],
    },
  },
  'scorecard.yml': {
    analysis: {
      why: 'publish_results: the signed Scorecard results behind the README badge',
      permissions: { 'security-events': 'write', 'id-token': 'write', contents: 'read', actions: 'read' },
      if: undefined,
      keys: ['name', 'runs-on', 'permissions', 'steps'],
      steps: [
        ['Checkout', CHECKOUT, ['name', 'uses', 'with']],
        ['Run analysis', 'ossf/scorecard-action@fa7117db83c52d787ae5a89f350999701505d78e', ['name', 'uses', 'with']],
        ['Upload artifact', UPLOAD, ['name', 'uses', 'with']],
        ['Upload to code scanning', 'github/codeql-action/upload-sarif@33d7b85da1a04171e211befe2c739303b9a4c066', ['name', 'uses', 'with']],
      ],
    },
  },
  'docker-image.yml': {
    publish: {
      why: 'Sigstore signing of the GitHub build attestation (actions/attest-build-provenance); behind the ghcr environment',
      permissions: { contents: 'read', packages: 'write', 'id-token': 'write', attestations: 'write' },
      if: undefined,
      keys: ['needs', 'runs-on', 'timeout-minutes', 'environment', 'permissions', 'steps'],
      environment: 'ghcr',
      steps: [
        [null, CHECKOUT, ['uses', 'with']],
        ['Version from server/package.json; tags to push', null, ['name', 'id', 'env', 'run']],
        [null, 'docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1', ['uses', 'with']],
        [null, 'docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069', ['uses']],
        [null, 'docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550', ['uses', 'with']],
        ['Build and push (linux/amd64 + linux/arm64) with provenance and SBOM', 'docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc', ['name', 'id', 'uses', 'with']],
        ['GitHub build attestation for the pushed digest', 'actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8', ['name', 'uses', 'with']],
        ['How to verify this image', null, ['name', 'env', 'run']],
      ],
    },
  },
};

const wfDir = path.join(root, '.github', 'workflows');
const wfFiles = fs.readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).sort();
check('workflows found', wfFiles.length > 0, wfFiles.join(', '));
const sorted = (o) => JSON.stringify(Object.keys(o ?? {}).sort());
const blanket = (p) => typeof p === 'string';
const found = [];
for (const f of wfFiles) {
  const text = fs.readFileSync(path.join(wfDir, f), 'utf8');
  let wf;
  try { wf = parseYaml(text, f); } catch (e) { check(`${f} parses`, false, e.message); continue; }
  check(`${f}: top-level permissions are a mapping without id-token`, wf.permissions !== undefined && !blanket(wf.permissions) && !Object.hasOwn(wf.permissions ?? {}, 'id-token'), JSON.stringify(wf.permissions));
  const jobs = wf.jobs ?? {};
  for (const [jn, j] of Object.entries(jobs)) {
    if (blanket(j.permissions)) { check(`${f} ${jn}: no blanket permissions value`, false, j.permissions); continue; }
    const has = j.permissions && Object.hasOwn(j.permissions, 'id-token');
    if (!has) continue;
    found.push(`${f}:${jn}`);
    const want = ALLOW[f]?.[jn];
    check(`${f} ${jn}: may request id-token (allowlisted: ${want?.why ?? 'NOT ALLOWLISTED'})`, Boolean(want));
    if (!want) continue;
    check(`${f} ${jn}: id-token is write, and the permissions are exactly the listed ones`, JSON.stringify(j.permissions) === JSON.stringify(want.permissions), JSON.stringify(j.permissions));
    check(`${f} ${jn}: exactly the listed job keys (no continue-on-error, defaults, container, services; uses no reusable workflow)`, sorted(j) === JSON.stringify([...want.keys].sort()), sorted(j));
    check(`${f} ${jn}: exact job condition`, j.if === want.if, String(j.if));
    if (want.environment) check(`${f} ${jn}: runs in the ${want.environment} environment (the owner can require reviewers there)`, (typeof j.environment === 'string' ? j.environment : j.environment?.name) === want.environment, JSON.stringify(j.environment));
    const shape = (s) => [s.name ?? null, s.uses ?? null, Object.keys(s).sort(), s.if];
    const got = (j.steps ?? []).map(shape);
    const exp = want.steps.map(([n, u, k, i]) => [n, u, [...k].sort(), i]);
    check(`${f} ${jn}: exactly ${want.steps.length} steps, in order, each with its exact name, SHA-pinned action and keys`, JSON.stringify(got) === JSON.stringify(exp), JSON.stringify(got).slice(0, 500));
    check(`${f} ${jn}: no continue-on-error, shell override or defaults anywhere in the job`, !/"continue-on-error"|"shell"|"defaults"/.test(JSON.stringify(j)));
    const runs = (j.steps ?? []).map((s) => String(s.run ?? '')).join('\n');
    if (want.npm) {
      // the npm trusted-publishing job: npm only on the listed lines; echo texts are not commands
      const npmLines = runs.replace(/echo "[^"\n]*"/g, 'echo ""').split('\n').map((l) => l.trim()).filter((l) => /\bnpm\b/.test(l));
      check(`${f} ${jn}: npm runs only as the listed commands (${want.npm.length}), each exactly once`, npmLines.length === want.npm.length && want.npm.every((re) => npmLines.filter((l) => re.test(l)).length === 1), npmLines.join(' | '));
      check(`${f} ${jn}: no npx, npm ci/install/exec, pip or pipe-to-shell in its run scripts`, !/\bnpx\b|\bnpm\s+(ci|i|install|exec|run|x)\b|\bpip3?\b|\|\s*(sudo\s+)?(ba|z|da)?sh\b|\beval\b/.test(runs));
    } else {
      check(`${f} ${jn}: no npm, npx, pip or pipe-to-shell in its run scripts`, !/\bnpx\b|\bnpm\b|\bpip3?\b|\|\s*(sudo\s+)?(ba|z|da)?sh\b|\beval\b/.test(runs));
    }
  }
}
const listed = Object.entries(ALLOW).flatMap(([f, js]) => Object.keys(js).map((jn) => `${f}:${jn}`)).sort();
check('every allowlisted job still exists and still requests id-token (the list is not stale)', JSON.stringify(found.sort()) === JSON.stringify(listed), `found ${found.join(', ')}`);
check('npm-publish.yml: only the publish job requests id-token (the pack, verify and SBOM jobs never do)', JSON.stringify(found.filter((x) => x.startsWith('npm-publish.yml:'))) === '["npm-publish.yml:publish"]');
{
  // the npm trusted-publishing job (docs/ops/TRUSTED-PUBLISHING.md): no checkout, no secret, no cache, an exact Node.js
  // whose bundled npm is new enough, the tarball and its digest from the pack job only
  const text = fs.readFileSync(path.join(wfDir, 'npm-publish.yml'), 'utf8');
  const wf = parseYaml(text, 'npm-publish.yml');
  const pub = wf.jobs?.publish ?? {};
  const setup = (pub.steps ?? []).find((s) => s.uses === SETUP_NODE) ?? {};
  check('npm-publish.yml: triggers only on pushed v*.*.* tags and manual runs (pack only)', JSON.stringify(wf.on) === JSON.stringify({ push: { tags: ['v*.*.*'] }, workflow_dispatch: null }), JSON.stringify(wf.on));
  const J = wf.jobs ?? {};
  check('npm-publish.yml: the publish and SBOM jobs run only for a pushed tag (a manual run packs and tests, nothing more)', /^github\.event_name == 'push' && /.test(String(pub.if)) && /^github\.event_name == 'push' && /.test(String(J.sbom?.if)) && /^github\.event_name == 'push' && /.test(String(J['attach-sbom']?.if)) && J['verify-npm']?.if === "needs.publish.result == 'success'");
  check('npm-publish.yml: exactly the jobs pack, publish, verify-npm, sbom, attach-sbom', JSON.stringify(Object.keys(J).sort()) === JSON.stringify(['attach-sbom', 'pack', 'publish', 'sbom', 'verify-npm']), Object.keys(J).join(', '));
  check('npm-publish.yml: only attach-sbom can write contents; pack and sbom read; verify-npm has no permissions', JSON.stringify(J['attach-sbom']?.permissions) === '{"contents":"write"}' && JSON.stringify(J.pack?.permissions) === '{"contents":"read"}' && JSON.stringify(J.sbom?.permissions) === '{"contents":"read"}' && JSON.stringify(J['verify-npm']?.permissions) === '{}');
  const att = J['attach-sbom']?.steps ?? [];
  const attRuns = att.map((x) => String(x.run ?? '')).join('\n');
  check('npm-publish.yml attach-sbom: no checkout and no action but download-artifact; its scripts run no npm, npx, node or git', att.filter((x) => x.uses).map((x) => x.uses).join() === DOWNLOAD && !/\bnpm\b|\bnpx\b|\bnode\b|\bgit\b/.test(attRuns) && /gh release upload/.test(attRuns));
  const sb = J.sbom?.steps ?? [];
  check('npm-publish.yml sbom: the generator comes from the committed lockfile in .github/sbom-tool (npm ci --ignore-scripts), never npx', sb.some((x) => x['working-directory'] === '.github/sbom-tool' && /^npm ci --ignore-scripts\b/.test(String(x.run ?? ''))) && !/\bnpx\b/.test(JSON.stringify(sb)) && fs.existsSync(path.join(root, '.github', 'sbom-tool', 'package-lock.json')));
  const pk = J.pack?.steps ?? [];
  const onMain = pk.find((x) => /git merge-base --is-ancestor "\$GITHUB_SHA" refs\/remotes\/origin\/main/.test(String(x.run ?? '')));
  check('npm-publish.yml pack: on a tag push the commit must be on main (full history, fetch main, merge-base, exit 1)', Boolean(onMain) && onMain.if === "github.event_name == 'push'" && /git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main/.test(onMain.run) && /exit 1/.test(onMain.run) && pk[0]?.with?.['fetch-depth'] === 0 && pk.indexOf(onMain) < pk.findIndex((x) => /npm pack/.test(String(x.run ?? ''))));
  check('npm-publish.yml pack: npm ci without install scripts, and an exact Node.js', pk.some((x) => String(x.run ?? '').trim() === 'npm ci --ignore-scripts') && /^\d+\.\d+\.\d+$/.test(String(pk.find((x) => x.uses === SETUP_NODE)?.with?.['node-version'] ?? '')));
  check('npm-publish.yml: concurrency keyed by event and ref, never cancelling', wf.concurrency?.group === 'npm-publish-${{ github.event_name }}-${{ github.ref }}' && wf.concurrency['cancel-in-progress'] === false);
  check('npm-publish.yml: no job reads a secret, NPM_TOKEN or NODE_AUTH_TOKEN (trusted publishing needs none)', !/secrets\.|NPM_TOKEN|NODE_AUTH_TOKEN/.test(JSON.stringify(wf.jobs)));
  check('npm-publish.yml publish: needs only the pack job and reads only TAG and the tarball sha512 from it', pub.needs === 'pack' && JSON.stringify(pub.env) === JSON.stringify({ TAG: '${{ github.ref_name }}', TARBALL_SHA512: '${{ needs.pack.outputs.sha512 }}' }), JSON.stringify(pub.env));
  check('npm-publish.yml publish: an exact Node.js 24 (bundled npm >= 11.15.0), the npm registry URL, no cache', JSON.stringify(setup.with) === JSON.stringify({ 'node-version': '24.24.0', 'registry-url': 'https://registry.npmjs.org' }), JSON.stringify(setup.with));
  check('npm-publish.yml publish: no checkout in the id-token job', !(pub.steps ?? []).some((s) => /^actions\/checkout@/.test(s.uses ?? '')));
  check('npm-publish.yml publish: the tarball digest is checked before anything runs npm', /sha512sum -c -/.test(String((pub.steps ?? [])[1]?.run ?? '')));
}
check('the npm-publish install skips install scripts', /npm ci --omit=dev --ignore-scripts/.test(fs.readFileSync(path.join(wfDir, 'npm-publish.yml'), 'utf8')));
check('docs/REGISTRY.md lists every job that can mint an OIDC token', (() => { const d = fs.readFileSync(path.join(root, 'docs', 'REGISTRY.md'), 'utf8'); return listed.every((x) => { const [f, jn] = x.split(':'); return d.includes(`\`${f}\` → \`${jn}\``); }); })());

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
