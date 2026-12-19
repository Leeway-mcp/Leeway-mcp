// Static checks of .github/workflows/release.yml, the job that publishes server/server.json to the official MCP Registry
// (publish-mcp-registry) and its manual dry run (validate-mcp-registry), plus the version and name fields the registry
// compares. Offline: reads files only, starts nothing, touches no HOME. The workflow is parsed with a small YAML reader
// below (no new dependency); it refuses anchors, aliases, tags and tabs instead of guessing, and its result is
// cross-checked against the raw text so a parser slip cannot hide a step.
// What it asserts (TASKS 1.1, docs/REGISTRY.md):
//   - id-token: write appears only on publish-mcp-registry (never at the top level or on another job);
//   - three jobs, each with an exact condition, exact keys and an exact step list (name, action, keys), with no
//     continue-on-error, shell override, defaults or extra action anywhere: registry-checks (no id-token) checks the tag
//     shape before printing it, that it equals every version field and that its commit is on main, waits (bounded) for
//     npm to serve leeway-mcp@<version> with the right mcpName and a gitHead of this commit (or, for a tarball from
//     npm-publish.yml's trusted publishing, npm provenance of that workflow at this tag and commit), downloads a pinned
//     mcp-publisher, checks its sha256 and its Sigstore bundle with cosign, validates, and hands the archive and
//     server.json over; publish-mcp-registry (id-token only) checks both sha256 values again, then login github-oidc ->
//     publish -> logout and nothing else; verify-mcp-registry fails unless the registry API lists the version;
//   - the workflow_dispatch dry run only validates: no login, no publish, no id-token;
//   - every action in every workflow is pinned by a full commit SHA, and no workflow uses pull_request_target;
//   - server.json, package.json, the bundle manifest and the Claude Code plugin agree on name, versions and repository.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './workflow-yaml.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

/* ---------------- the reader itself, on a fixture ---------------- */
{
  const fx = parseYaml([
    'name: T # comment',
    'on:',
    '  push:',
    "    tags: ['a*', \"b\"]",
    '  workflow_dispatch:',
    'jobs:',
    '  j:',
    '    if: a == \'x\' && b # trailing',
    '    with: { node-version: 22, flag: false }',
    '    steps:',
    '      - uses: o/r@0123456789abcdef0123456789abcdef01234567 # v1',
    '        with:',
    '          k: v',
    '      - name: s',
    '        run: |',
    '          echo "a: b" # kept',
    '',
    '          echo c',
    '      - plain',
  ].join('\n'), 'fixture');
  check('YAML reader: mappings, flow values, comments, quoted scalars', fx.name === 'T' && fx.on.workflow_dispatch === null && JSON.stringify(fx.on.push.tags) === '["a*","b"]' && fx.jobs.j.if === "a == 'x' && b" && fx.jobs.j.with['node-version'] === 22 && fx.jobs.j.with.flag === false);
  check('YAML reader: sequences of mappings and block scalars keep "#" inside run text', fx.jobs.j.steps.length === 3 && fx.jobs.j.steps[0].with.k === 'v' && fx.jobs.j.steps[1].run === 'echo "a: b" # kept\n\necho c\n' && fx.jobs.j.steps[2] === 'plain');
  let threw = 0;
  for (const bad of ['a: &x 1\nb: *x', 'a:\n\tb: 1', 'a: 1\na: 2', 'a: !tag x', "a: 'open"]) { try { parseYaml(bad, 'bad'); } catch { threw++; } }
  check('YAML reader refuses anchors, aliases, tags, tabs, duplicate keys and broken quotes', threw === 5, `${threw}/5`);
}

/* ---------------- every workflow: SHA-pinned actions, no pull_request_target ---------------- */
const wfDir = path.join(root, '.github', 'workflows');
const wfFiles = fs.readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f)).sort();
check('workflows found', wfFiles.length > 0 && wfFiles.includes('release.yml'), wfFiles.join(', '));
const SHA_PIN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/;
const allUses = (wf) => Object.values(wf.jobs ?? {}).flatMap((j) => [...(j.uses ? [j.uses] : []), ...(j.steps ?? []).map((s) => s.uses).filter(Boolean)]);
for (const f of wfFiles) {
  const text = fs.readFileSync(path.join(wfDir, f), 'utf8');
  check(`${f}: no pull_request_target anywhere (not even in a comment)`, !/pull_request_target/.test(text));
  let wf = null;
  try { wf = parseYaml(text, f); } catch (e) { check(`${f} parses`, false, e.message); continue; }
  const on = wf.on ?? wf.true;
  const triggers = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
  check(`${f}: triggers exclude pull_request_target`, triggers.length > 0 && !triggers.includes('pull_request_target'), triggers.join(', '));
  const uses = allUses(wf);
  const local = uses.filter((u) => u.startsWith('./'));
  const bad = uses.filter((u) => !u.startsWith('./') && !SHA_PIN.test(u));
  check(`${f}: every action is pinned by a full commit SHA (${uses.length - local.length} uses)`, bad.length === 0, bad.join(', '));
  const rawUses = text.split('\n').filter((l) => /^\s*(-\s+)?uses:/.test(l)).length;
  check(`${f}: the reader saw every "uses:" line (${rawUses})`, rawUses === uses.length, `${uses.length} parsed`);
}

/* ---------------- release.yml ---------------- */
const relText = read('.github', 'workflows', 'release.yml');
const rel = parseYaml(relText, 'release.yml');
const jobs = rel.jobs ?? {};
const A = jobs['registry-checks'] ?? {};
const PUB = jobs['publish-mcp-registry'] ?? {};
const C = jobs['verify-mcp-registry'] ?? {};
const DRY = jobs['validate-mcp-registry'] ?? {};
const SERVER_NAME = 'io.github.Leeway-mcp/leeway-mcp';
const REG_JOBS = [['registry-checks', A], ['publish-mcp-registry', PUB], ['verify-mcp-registry', C], ['validate-mcp-registry', DRY]];
check('release.yml has the registry-checks, publish-mcp-registry, verify-mcp-registry and validate-mcp-registry jobs', REG_JOBS.every(([, j]) => Object.keys(j).length > 0), Object.keys(jobs).join(', '));
check('release.yml runs on pushed v* tags and on workflow_dispatch', (rel.on?.push?.tags ?? []).includes('v*') && Object.hasOwn(rel.on ?? {}, 'workflow_dispatch'));
const rawSteps = relText.split('\n').filter((l) => /^\s*-\s+(name|uses|run):/.test(l)).length;
const parsedSteps = Object.values(jobs).reduce((n, j) => n + (j.steps?.length ?? 0), 0);
check(`release.yml: the reader saw every step (${rawSteps})`, rawSteps === parsedSteps, `${parsedSteps} parsed`);

// permissions: the top level is read-only; id-token: write exists only on publish-mcp-registry
check('top-level permissions are exactly contents: read', JSON.stringify(rel.permissions) === '{"contents":"read"}', JSON.stringify(rel.permissions));
check('no workflow-level defaults (a default shell or working directory for every step)', rel.defaults === undefined);
const withIdToken = Object.entries(jobs).filter(([, j]) => j.permissions && typeof j.permissions === 'object' && Object.hasOwn(j.permissions, 'id-token')).map(([k]) => k);
check('id-token appears on exactly one job, publish-mcp-registry', JSON.stringify(withIdToken) === '["publish-mcp-registry"]', withIdToken.join(', '));
check('no job uses a blanket permissions value (write-all / read-all)', Object.values(jobs).every((j) => j.permissions === undefined || typeof j.permissions === 'object') && typeof rel.permissions === 'object');
check('registry-checks permissions are exactly contents: read (no id-token)', JSON.stringify(A.permissions) === '{"contents":"read"}', JSON.stringify(A.permissions));
check('publish-mcp-registry permissions are exactly id-token: write (nothing else, not even contents)', JSON.stringify(PUB.permissions) === '{"id-token":"write"}', JSON.stringify(PUB.permissions));
check('verify-mcp-registry has no permissions at all', JSON.stringify(C.permissions) === '{}', JSON.stringify(C.permissions));
check('validate-mcp-registry permissions are exactly contents: read (no id-token)', JSON.stringify(DRY.permissions) === '{"contents":"read"}', JSON.stringify(DRY.permissions));
check('exactly one line of release.yml sets id-token (to write)', relText.split('\n').filter((l) => /^\s*id-token\s*:/.test(l)).length === 1 && /^\s*id-token:\s*write\b/m.test(relText));

// who can trigger them: the exact job conditions
const TAG_IF = "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') && !contains(github.ref_name, '-')";
check('registry-checks: exact job condition (a pushed plain v* tag)', A.if === TAG_IF, A.if);
check('publish-mcp-registry: exact job condition (the same tag condition, and registry-checks found the version not listed)', PUB.if === `${TAG_IF} && needs.registry-checks.outputs.listed == 'false'`, PUB.if);
check('verify-mcp-registry: exact job condition (after a successful publish, or a skip because it was listed)', C.if === `always() && ${TAG_IF} && needs.registry-checks.result == 'success' && (needs.publish-mcp-registry.result == 'success' || needs.publish-mcp-registry.result == 'skipped')`, C.if);
check('validate-mcp-registry runs only on workflow_dispatch', String(DRY.if ?? '') === "github.event_name == 'workflow_dispatch'", DRY.if);
check('the job chain: publish needs registry-checks; verify needs both', PUB.needs === 'registry-checks' && JSON.stringify(C.needs) === '["registry-checks","publish-mcp-registry"]');
check('registry-checks hands over listed and the server.json sha256 as outputs', JSON.stringify(A.outputs) === JSON.stringify({ listed: '${{ steps.listed.outputs.listed }}', 'server-json-sha256': '${{ steps.handover.outputs.server-json-sha256 }}' }), JSON.stringify(A.outputs));

// exact job shapes: keys, step lists, step keys; no continue-on-error, no shell override, no defaults
const JOB_KEYS = {
  'registry-checks': ['name', 'if', 'runs-on', 'timeout-minutes', 'permissions', 'outputs', 'env', 'steps'],
  'publish-mcp-registry': ['name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'environment', 'concurrency', 'permissions', 'env', 'steps'],
  'verify-mcp-registry': ['name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'permissions', 'env', 'steps'],
};
const CHECKOUT = 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262';
const COSIGN = 'sigstore/cosign-installer@6f9f17788090df1f26f669e9d70d6ae9567deba6';
const UPLOAD = 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02';
const DOWNLOAD = 'actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093';
// [name or null, uses or null, the step's exact keys, its exact `if` or undefined]
const STEPS = {
  'registry-checks': [
    [null, CHECKOUT, ['uses', 'with']],
    ['The tag matches every version field and the server name', null, ['name', 'run']],
    ["The tag's commit is on main", null, ['name', 'run']],
    ['Wait until npm serves leeway-mcp@<version> with the server name', null, ['name', 'run']],
    ["npm's leeway-mcp@<version> was published from this commit", null, ['name', 'env', 'run']],
    ['Is this version already listed?', null, ['name', 'id', 'run']],
    ['Install cosign', COSIGN, ['name', 'uses']],
    ['Download mcp-publisher and verify its Sigstore bundle', null, ['name', 'run']],
    ['Validate server.json', null, ['name', 'working-directory', 'run']],
    ['Hand over the checked archive and server.json', null, ['name', 'id', 'run']],
    ['Upload the handover for the publish job', UPLOAD, ['name', 'uses', 'with']],
  ],
  'publish-mcp-registry': [
    ['Download the handover from the checks job', DOWNLOAD, ['name', 'uses', 'with']],
    ['Check the handover again and extract mcp-publisher', null, ['name', 'working-directory', 'run']],
    ['Log in to the MCP Registry (GitHub OIDC, no secret)', null, ['name', 'working-directory', 'run']],
    ['Publish server.json', null, ['name', 'working-directory', 'run']],
    ['Log out of the MCP Registry', null, ['name', 'if', 'working-directory', 'run'], 'always()'],
  ],
  'verify-mcp-registry': [
    ['The registry API lists this version', null, ['name', 'run']],
  ],
};
const keysOf = (o) => JSON.stringify(Object.keys(o ?? {}).sort());
for (const [jn, want] of Object.entries(STEPS)) {
  const j = jobs[jn] ?? {};
  check(`${jn}: exactly the expected job keys (no continue-on-error, defaults, environment, services or container)`, keysOf(j) === JSON.stringify([...JOB_KEYS[jn]].sort()), keysOf(j));
  const got = j.steps ?? [];
  const shape = (s) => [s.name ?? null, s.uses ?? null, Object.keys(s).sort(), s.if];
  const wantShape = want.map(([n, u, k, i]) => [n, u, [...k].sort(), i]);
  check(`${jn}: exactly ${want.length} steps, in order, each with its exact name, action and keys (no extra action, no step if, no continue-on-error, no shell)`, JSON.stringify(got.map(shape)) === JSON.stringify(wantShape), JSON.stringify(got.map(shape)).slice(0, 600));
}
check('no registry job or step anywhere sets continue-on-error, shell or defaults', REG_JOBS.every(([, j]) => !/"continue-on-error"|"shell"|"defaults"/.test(JSON.stringify(j))));
check('no "continue-on-error", "shell:" or "defaults:" line in release.yml at all', !/^\s*(-\s+)?(continue-on-error|shell|defaults)\s*:/m.test(relText));
check('only checkout, cosign-installer, upload-artifact (A) and download-artifact (B) are used by the registry jobs', REG_JOBS.flatMap(([, j]) => (j.steps ?? []).map((s) => s.uses).filter(Boolean)).every((u) => [CHECKOUT, COSIGN, UPLOAD, DOWNLOAD].includes(u)));
check('publish-mcp-registry uses no action but download-artifact, and no checkout', (PUB.steps ?? []).filter((s) => s.uses).map((s) => s.uses).join() === DOWNLOAD);
const allRuns = REG_JOBS.flatMap(([, j]) => (j.steps ?? []).map((s) => String(s.run ?? ''))).join('\n');
check('no registry run script pipes into a shell, evals, or installs anything (curl | sh, bash <(), eval, npx, npm install, pip)', !/\|\s*(sudo\s+)?(ba|z|da)?sh\b|<\(\s*curl|\beval\b|\bnpx\b|npm (i|install|ci)\b|pip3? install|\bsource\b/.test(allRuns));
const hosts = [...allRuns.matchAll(/https?:\/\/([^/"'\s$]+)/g)].map((m) => m[1]);
check('registry run scripts reach only github.com, registry.npmjs.org, registry.modelcontextprotocol.io and token.actions.githubusercontent.com', hosts.every((h) => ['github.com', 'registry.npmjs.org', 'registry.modelcontextprotocol.io', 'token.actions.githubusercontent.com'].includes(h)), [...new Set(hosts)].join(', '));
check('registry-checks has a timeout; publish-mcp-registry a short one and a non-cancelling concurrency group', Number(A['timeout-minutes']) > 0 && Number(A['timeout-minutes']) <= 120 && Number(PUB['timeout-minutes']) > 0 && Number(PUB['timeout-minutes']) <= 15 && PUB.concurrency?.group === 'mcp-registry-publish' && PUB.concurrency['cancel-in-progress'] === false);
check('no registry job uses secrets or a GitHub token', !REG_JOBS.some(([, j]) => /secrets\.|github\.token|GITHUB_TOKEN/.test(JSON.stringify(j))));
check('publish-mcp-registry runs in the mcp-registry environment (the owner can require a reviewer); no other registry job has one', PUB.environment === 'mcp-registry' && [A, C, DRY].every((j) => j.environment === undefined));

// job A: the steps, in order
const steps = A.steps ?? [];
const runOf = (s) => String(s.run ?? '');
const idx = (pred) => steps.findIndex(pred);
const iCheckout = idx((s) => /^actions\/checkout@/.test(s.uses ?? ''));
const iVersion = idx((s) => /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/.test(runOf(s)));
const iOnMain = idx((s) => /git merge-base --is-ancestor "\$GITHUB_SHA" refs\/remotes\/origin\/main/.test(runOf(s)));
const iNpm = idx((s) => /npm view "leeway-mcp@\$\{V\}" mcpName/.test(runOf(s)));
const iHead = idx((s) => /npm view "leeway-mcp@\$\{V\}" gitHead/.test(runOf(s)));
const iListed = idx((s) => s.id === 'listed');
const iCosign = idx((s) => /^sigstore\/cosign-installer@[0-9a-f]{40}$/.test(s.uses ?? ''));
const iVerify = idx((s) => /cosign verify-blob/.test(runOf(s)));
const iValidate = idx((s) => /mcp-publisher" validate\s*$/.test(runOf(s)));
const iHandover = idx((s) => s.id === 'handover');
const iUpload = idx((s) => (s.uses ?? '') === UPLOAD);
const order = { iCheckout, iVersion, iOnMain, iNpm, iHead, iListed, iCosign, iVerify, iValidate, iHandover, iUpload };
check('every expected step of registry-checks is present', Object.values(order).every((n) => n >= 0), JSON.stringify(order));
check('order: checkout, tag/version check (before anything prints the tag), on-main, npm wait, npm gitHead, already-listed, cosign, verify, validate, handover, upload', Object.values(order).every((n, k, a) => k === 0 || n > a[k - 1]), JSON.stringify(order));

const co = steps[iCheckout] ?? {};
check('checkout keeps no credentials and fetches full history (for the on-main and gitHead checks)', JSON.stringify(co.with) === '{"persist-credentials":false,"fetch-depth":0}');
const ver = runOf(steps[iVersion] ?? {});
check('the tag shape is checked first, and its error does not print the tag', /^set -euo pipefail\nif ! \[\[ "\$TAG" =~ \^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$ \]\]; then echo "::error::the tag is not a plain vX\.Y\.Z tag[^"$]*"; exit 1; fi\n/.test(ver));
check('no step of registry-checks before the tag check mentions $TAG', steps.slice(0, iVersion).every((s) => !/\$TAG|\$\{TAG/.test(runOf(s))));
check('the on-main check fetches main and fails the job when the commit is not on it', /git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main/.test(runOf(steps[iOnMain] ?? {})) && /exit 1/.test(runOf(steps[iOnMain] ?? {})));
check('the version check compares the tag with package.json, both server.json versions, the bundle manifest, mcpName and the server name', ['p.version !== v', 's.version !== v', 'pk.version !== v', 'm.version !== v', 'pk.identifier !== p.name', 's.name !== name', 'p.mcpName !== name'].every((x) => ver.includes(x)) && /"\$\{TAG#v\}" "\$SERVER_NAME"/.test(ver));

const npmRun = runOf(steps[iNpm] ?? {});
const tries = Number(npmRun.match(/for i in \$\(seq 1 (\d+)\)/)?.[1] ?? 0);
const pause = Number(npmRun.match(/sleep (\d+)/)?.[1] ?? 0);
check('the npm wait is bounded (a counted loop, no while-true) and gives up within the job timeout', tries > 0 && pause > 0 && tries * pause <= Number(A['timeout-minutes']) * 60 - 300 && !/while\s+(true|:)/.test(npmRun), `${tries} x ${pause}s`);
check('the npm wait compares mcpName with the server name, never prints what npm answered, and fails at the end', /\[ "\$GOT" = "\$SERVER_NAME" \]/.test(npmRun) && !/echo[^\n]*attempt[^\n]*\$\{?GOT/.test(npmRun) && /exit 1\s*$/.test(npmRun) && /--registry=https:\/\/registry\.npmjs\.org\//.test(npmRun));
const headRun = runOf(steps[iHead] ?? {});
check('npm gitHead: 40 hex checked before use, equal to GITHUB_SHA, or an ancestor with an identical server/ folder; anything else fails', /\[\[ "\$HEAD_NPM" =~ \^\[0-9a-f\]\{40\}\$ \]\]/.test(headRun) && /\[ "\$HEAD_NPM" = "\$GITHUB_SHA" \]/.test(headRun) && /git merge-base --is-ancestor "\$HEAD_NPM" "\$GITHUB_SHA"/.test(headRun) && /git diff --quiet "\$HEAD_NPM" "\$GITHUB_SHA" -- server/.test(headRun) && /exit 1\s*$/.test(headRun) && headRun.indexOf('=~') < headRun.indexOf('echo "npm'));
// pack-first (docs/releases/PACK-FIRST.md): a version without gitHead passes only with the repository variable
// LEEWAY_PACK_FIRST = true, and then only through release-pack.mjs verify-published (the pinned integrity and the files)
const headEnv = (steps[iHead] ?? {}).env ?? {};
check('npm gitHead step: its only env is PACK_FIRST from the repository variable LEEWAY_PACK_FIRST (no secret)', JSON.stringify(headEnv) === JSON.stringify({ PACK_FIRST: '${{ vars.LEEWAY_PACK_FIRST }}' }), JSON.stringify(headEnv));
const packFirst = /\n( *)if \[ -z "\$HEAD_NPM" \] && \[ "\$\{PACK_FIRST:-\}" = "true" \]; then\n\1  if node scripts\/release-pack\.mjs verify-published "\$V"; then exit 0; fi\n\1  echo "::error::[^"\n]*"\n\1  exit 1\n\1fi\n/.exec(headRun);
// npm trusted publishing (npm-publish.yml): a version without gitHead also passes when scripts/npm-provenance.mjs finds
// npm provenance of this repository's npm-publish.yml, this tag and this commit (GITHUB_SHA), digest = dist.integrity
const provLine = /\n( *)if \[ -z "\$HEAD_NPM" \] && node scripts\/npm-provenance\.mjs verify "\$V"; then exit 0; fi\n/.exec(headRun);
check('npm gitHead step: the provenance branch needs an empty gitHead and exits 0 only when npm-provenance.mjs verify passes; it comes before the pack-first and gitHead checks', Boolean(provLine) && provLine.index < headRun.indexOf('PACK_FIRST') && provLine.index < headRun.indexOf('=~') && (headRun.match(/npm-provenance\.mjs/g) ?? []).length === 1, headRun.slice(0, 600));
check('npm gitHead step: the pack-first branch needs an empty gitHead AND the switch, exits 0 only when verify-published passes, else fails; it comes before the gitHead checks', Boolean(packFirst) && packFirst.index < headRun.indexOf('=~') && (headRun.match(/verify-published/g) ?? []).length === 1 && (headRun.match(/PACK_FIRST/g) ?? []).length === 1, headRun.slice(0, 600));

const env = A.env ?? {};
check(`the jobs' SERVER_NAME is ${SERVER_NAME}`, env.SERVER_NAME === SERVER_NAME && C.env?.SERVER_NAME === SERVER_NAME && DRY.env?.SERVER_NAME === SERVER_NAME);
check('TAG comes from github.ref_name through env (no ${{ }} inside any run script of a registry job)', env.TAG === '${{ github.ref_name }}' && C.env?.TAG === '${{ github.ref_name }}' && REG_JOBS.every(([, j]) => (j.steps ?? []).every((s) => !/\$\{\{/.test(runOf(s)))));

// the publisher binary: pinned version, pinned sha256, Sigstore bundle verified before extraction; checked again in B
const pinV = String(env.MCP_PUBLISHER_VERSION ?? '');
check(`mcp-publisher is pinned to an exact release (${pinV}) and the dry run pins the same one`, /^v\d+\.\d+\.\d+$/.test(pinV) && DRY.env?.MCP_PUBLISHER_VERSION === pinV);
check('the archive sha256 is pinned and the same in registry-checks, publish-mcp-registry and the dry run', /^[0-9a-f]{64}$/.test(String(env.MCP_PUBLISHER_SHA256 ?? '')) && DRY.env?.MCP_PUBLISHER_SHA256 === env.MCP_PUBLISHER_SHA256 && PUB.env?.MCP_PUBLISHER_SHA256 === env.MCP_PUBLISHER_SHA256);
check('nothing downloads mcp-publisher from the mutable releases/latest URL', !/releases\/latest\/download\/mcp-publisher/.test(relText));
const verifySteps = [steps[iVerify], (DRY.steps ?? []).find((s) => /cosign verify-blob/.test(runOf(s)))];
for (const [label, s] of [['registry-checks', verifySteps[0]], ['dry run', verifySteps[1]]]) {
  const r = runOf(s ?? {});
  const at = (re) => r.search(re);
  check(`${label}: download URL is releases/download/\${MCP_PUBLISHER_VERSION}`, r.includes('base_url="https://github.com/modelcontextprotocol/registry/releases/download/${MCP_PUBLISHER_VERSION}"'));
  check(`${label}: cosign verify-blob with the bundle, the registry release workflow identity at the pinned tag and the GitHub OIDC issuer`, /--bundle "\$archive\.sigstore\.json"/.test(r) && r.includes('--certificate-identity "https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/${MCP_PUBLISHER_VERSION}"') && r.includes('--certificate-oidc-issuer "https://token.actions.githubusercontent.com"') && !/--certificate-identity-regexp|--insecure/.test(r));
  check(`${label}: sha256 and Sigstore checks run before tar extracts the binary, under set -e`, /^set -euo pipefail/m.test(r) && at(/sha256sum -c -/) >= 0 && at(/cosign verify-blob/) > at(/sha256sum -c -/) && at(/tar xzf/) > at(/cosign verify-blob/));
  check(`${label}: the binary lives in RUNNER_TEMP, not in the checkout`, /dir="\$RUNNER_TEMP\/mcp-publisher"/.test(r));
}
check('cosign is installed by a SHA-pinned sigstore/cosign-installer in both jobs that verify', (DRY.steps ?? []).some((s) => (s.uses ?? '') === COSIGN) && iCosign >= 0);
const hand = runOf(steps[iHandover] ?? {});
check('the handover holds the verified archive and server.json, and outputs the server.json sha256', /cp "\$RUNNER_TEMP\/mcp-publisher\/mcp-publisher_linux_amd64\.tar\.gz" "\$out\/"/.test(hand) && /cp server\/server\.json "\$out\/server\.json"/.test(hand) && /server-json-sha256=\$\(sha256sum "\$out\/server\.json"/.test(hand));
check('the upload keeps the handover one day, fails when empty', steps[iUpload]?.with?.name === 'mcp-registry-handover' && steps[iUpload]?.with?.['if-no-files-found'] === 'error' && steps[iUpload]?.with?.['retention-days'] === 1);

// job B: nothing but the handover, checked again, login, publish, logout
const B = PUB.steps ?? [];
check('publish-mcp-registry: SERVER_JSON_SHA256 comes from the registry-checks output', PUB.env?.SERVER_JSON_SHA256 === '${{ needs.registry-checks.outputs.server-json-sha256 }}' && keysOf(PUB.env) === '["MCP_PUBLISHER_SHA256","SERVER_JSON_SHA256"]');
check('publish-mcp-registry: downloads the handover by name into handover/', JSON.stringify(B[0]?.with) === '{"name":"mcp-registry-handover","path":"handover"}');
const reCheck = runOf(B[1] ?? {});
check('publish-mcp-registry: the archive and server.json sha256 are checked again, the file list is exact, before tar runs', /^set -euo pipefail/.test(reCheck) && /\[\[ "\$SERVER_JSON_SHA256" =~ \^\[0-9a-f\]\{64\}\$ \]\]/.test(reCheck) && /"mcp-publisher_linux_amd64\.tar\.gz server\.json "/.test(reCheck) && reCheck.indexOf('echo "${MCP_PUBLISHER_SHA256}  mcp-publisher_linux_amd64.tar.gz" | sha256sum -c -') > 0 && reCheck.indexOf('echo "${SERVER_JSON_SHA256}  server.json" | sha256sum -c -') > 0 && reCheck.indexOf('tar xzf') > reCheck.indexOf('server.json" | sha256sum -c -'));
check('publish-mcp-registry: exactly `login github-oidc`, `publish`, then `logout` (always), in handover/', runOf(B[2] ?? {}) === './mcp-publisher login github-oidc\n' && runOf(B[3] ?? {}) === './mcp-publisher publish\n' && runOf(B[4] ?? {}) === 'if [ -x ./mcp-publisher ]; then ./mcp-publisher logout || true; fi\n' && B.slice(1).every((s) => s['working-directory'] === 'handover'));
check('the only login in release.yml is `login github-oidc` (no --token, no PAT, no DNS key)', [...Object.values(jobs).flatMap((j) => (j.steps ?? []).map(runOf)).join('\n').matchAll(/mcp-publisher"? login ([^\n]*)/g)].map((m) => m[1].trim()).join('|') === 'github-oidc');
check('only publish-mcp-registry runs `mcp-publisher publish` or `login`', Object.entries(jobs).filter(([k]) => k !== 'publish-mcp-registry').every(([, j]) => (j.steps ?? []).every((s) => !/mcp-publisher[^\n]*\b(publish|login)\b/.test(runOf(s)))));

// job C
const regRun = runOf((C.steps ?? [])[0] ?? {});
check('verify-mcp-registry: bounded, matches name, version and the npm package, fails the job when missing', /for i in \$\(seq 1 \d+\)/.test(regRun) && /s\.name === name && s\.version === v/.test(regRun) && /pk\.identifier === "leeway-mcp" && pk\.version === v/.test(regRun) && /exit 1\s*$/.test(regRun) && /registry\.modelcontextprotocol\.io\/v0\.1\/servers\?search=\$\{SERVER_NAME\}&version=\$\{V\}/.test(regRun));
const listedRun = runOf(steps[iListed] ?? {});
check('the already-listed check asks the exact version endpoint and fails on anything but 200 or 404', /v0\.1\/servers\/\$\{SERVER_NAME\/\\\/\/%2F\}\/versions\/\$\{V\}/.test(listedRun) && /200\)/.test(listedRun) && /404\)/.test(listedRun) && /\*\) .*exit 1/.test(listedRun));

// the dry run
const dry = DRY.steps ?? [];
const dryCo = dry.find((s) => /^actions\/checkout@/.test(s.uses ?? '')) ?? {};
check('dry run: checkout keeps no credentials', dryCo.with?.['persist-credentials'] === false);
check('dry run: runs `mcp-publisher validate` in server/', dry.some((s) => /mcp-publisher" validate\s*$/.test(runOf(s)) && s['working-directory'] === 'server'));
check('dry run: never logs in or publishes', dry.every((s) => !/\b(login|publish)\b/.test(runOf(s).replace(/::warning::[^\n]*/g, ''))));

/* ---------------- version and name sync: server.json, package.json, bundle manifest, plugin ---------------- */
const pkg = JSON.parse(read('server', 'package.json'));
const sj = JSON.parse(read('server', 'server.json'));
const mcpb = JSON.parse(read('server', 'mcpb', 'manifest.json'));
const plugin = JSON.parse(read('claude-plugin', '.claude-plugin', 'plugin.json'));
const pluginMcp = JSON.parse(read('claude-plugin', '.mcp.json'));
const pk0 = sj.packages?.[0] ?? {};
check(`server.json version, packages[0].version, package.json and the bundle manifest are all ${pkg.version}`, sj.version === pkg.version && pk0.version === pkg.version && mcpb.version === pkg.version, `${sj.version} / ${pk0.version} / ${mcpb.version}`);
check(`server.json name = package.json mcpName = the workflow's SERVER_NAME (${SERVER_NAME})`, sj.name === SERVER_NAME && pkg.mcpName === SERVER_NAME);
check('server.json lists exactly one package: npm leeway-mcp over stdio', sj.packages?.length === 1 && pk0.registryType === 'npm' && pk0.identifier === pkg.name && pk0.transport?.type === 'stdio');
const repoUrl = 'https://github.com/Leeway-mcp/Leeway-mcp';
const normRepo = (u) => String(u ?? '').replace(/^git\+/, '').replace(/\.git$/, '');
check('server.json, package.json and plugin.json name the same repository and folder', sj.repository?.url === repoUrl && sj.repository?.source === 'github' && normRepo(pkg.repository?.url) === repoUrl && sj.repository?.subfolder === pkg.repository?.directory && plugin.repository === repoUrl);
// the plugin has its own version since 1.1.0; what must track the server is the npm version it starts
const SEMVER = /^\d+\.\d+\.\d+$/;
const pin = String(pluginMcp.mcpServers?.leeway?.args?.[1] ?? '').match(/^leeway-mcp@(\d+\.\d+\.\d+)$/)?.[1];
const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let k = 0; k < 3; k++) if (x[k] !== y[k]) return x[k] - y[k]; return 0; };
check(`plugin.json version is plain semver (${plugin.version}) and the plugin starts an exact leeway-mcp version no newer than ${pkg.version} (${pin})`, SEMVER.test(plugin.version ?? '') && !!pin && cmp(pin, pkg.version) <= 0);

/* ---------------- docs follow the workflow ---------------- */
const regDoc = read('docs', 'REGISTRY.md');
const distDoc = read('docs', 'distribution', 'README.md');
check('docs/REGISTRY.md cites the registry GitHub Actions page and names the pinned mcp-publisher version', regDoc.includes('https://modelcontextprotocol.io/registry/github-actions') && regDoc.includes(pinV));
check('docs/REGISTRY.md describes the publish-mcp-registry job and the dry run', regDoc.includes('publish-mcp-registry') && regDoc.includes('validate-mcp-registry'));
check('no doc tells the owner to download mcp-publisher from releases/latest', ![regDoc, distDoc].some((d) => /releases\/latest\/download\/mcp-publisher/.test(d)));
check('docs/distribution/README.md points at the workflow job', distDoc.includes('publish-mcp-registry'));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
