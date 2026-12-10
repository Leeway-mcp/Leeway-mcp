// Which jobs of this repository can mint a GitHub OIDC token. The official MCP Registry accepts ANY GitHub OIDC token of
// the Leeway-mcp account for the whole io.github.Leeway-mcp/* namespace (docs/REGISTRY.md), so every job with
// id-token: write is, in effect, a registry publisher. Offline: reads .github/workflows only.
// What it asserts:
//   - no workflow grants id-token at the top level, and no workflow or job uses a blanket permissions value
//     (write-all / read-all) that would include it
//   - only the (workflow, job) pairs in ALLOW below request id-token, each with its exact permissions, its exact
//     job keys, its exact `if`, and its exact step list (name, action pinned by full SHA, keys): a new step, a new
//     action or a changed condition in any of them fails here and needs a deliberate review of this list
//   - none of those jobs sets continue-on-error, a shell override or defaults, and none runs npm, npx or pip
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

// The jobs that may request id-token, why, and exactly what they run. Steps: [name or null, uses or null, keys, if].
// Residual risk of each one is written down in docs/REGISTRY.md ("Which jobs can mint an OIDC token").
const ALLOW = {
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
    check(`${f} ${jn}: no npm, npx, pip or pipe-to-shell in its run scripts`, !/\bnpx\b|\bnpm\b|\bpip3?\b|\|\s*(sudo\s+)?(ba|z|da)?sh\b|\beval\b/.test(runs));
  }
}
const listed = Object.entries(ALLOW).flatMap(([f, js]) => Object.keys(js).map((jn) => `${f}:${jn}`)).sort();
check('every allowlisted job still exists and still requests id-token (the list is not stale)', JSON.stringify(found.sort()) === JSON.stringify(listed), `found ${found.join(', ')}`);
check('npm-publish.yml requests no id-token (the owner publishes to npm by hand)', !found.some((x) => x.startsWith('npm-publish.yml:')));
check('the npm-publish install skips install scripts', /npm ci --omit=dev --ignore-scripts/.test(fs.readFileSync(path.join(wfDir, 'npm-publish.yml'), 'utf8')));
check('docs/REGISTRY.md lists every job that can mint an OIDC token', (() => { const d = fs.readFileSync(path.join(root, 'docs', 'REGISTRY.md'), 'utf8'); return listed.every((x) => { const [f, jn] = x.split(':'); return d.includes(`\`${f}\` → \`${jn}\``); }); })());

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
