// Static checks of .github/workflows/release.yml, the job that publishes server/server.json to the official MCP Registry
// (publish-mcp-registry) and its manual dry run (validate-mcp-registry), plus the version and name fields the registry
// compares. Offline: reads files only, starts nothing, touches no HOME. The workflow is parsed with a small YAML reader
// below (no new dependency); it refuses anchors, aliases, tags and tabs instead of guessing, and its result is
// cross-checked against the raw text so a parser slip cannot hide a step.
// What it asserts (TASKS 1.1, docs/REGISTRY.md):
//   - id-token: write appears only on publish-mcp-registry (never at the top level or on another job);
//   - that job runs only for a pushed plain vX.Y.Z tag, checks that the tag's commit is on main and that the tag equals
//     every version field, waits (bounded) for npm to serve leeway-mcp@<version> with the right mcpName, downloads a
//     pinned mcp-publisher, checks its sha256 and its Sigstore bundle with cosign before extracting it, then
//     login github-oidc -> validate -> publish, and finally fails unless the registry API lists the version;
//   - the workflow_dispatch dry run only validates: no login, no publish, no id-token;
//   - every action in every workflow is pinned by a full commit SHA, and no workflow uses pull_request_target;
//   - server.json, package.json, the bundle manifest and the Claude Code plugin agree on name, versions and repository.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

/* ---------------- a small YAML reader for GitHub workflow files ---------------- */
// Block mappings and sequences, flow {..} and [..], quoted and plain scalars, | and > block scalars, comments.
// Anything else throws, so the test fails loudly instead of checking a half-read file.
function parseYaml(text, label = 'yaml') {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  const err = (msg) => { throw new Error(`${label} line ${i + 1}: ${msg}`); };
  const indentOf = (l) => l.match(/^ */)[0].length;
  const isBlank = (l) => /^\s*(#.*)?$/.test(l);
  const next = () => { while (i < lines.length && isBlank(lines[i])) i++; return i < lines.length; };
  const stripComment = (s) => {
    let q = null;
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      if (q) {
        if (q === '"' && c === '\\') { k++; continue; }
        if (c === q) { if (q === "'" && s[k + 1] === "'") { k++; continue; } q = null; }
        continue;
      }
      if ((c === "'" || c === '"') && (k === 0 || /[\s[{,:]/.test(s[k - 1]))) { q = c; continue; }
      if (c === '#' && (k === 0 || /\s/.test(s[k - 1]))) return s.slice(0, k).trimEnd();
    }
    if (q) err('unterminated quote');
    return s.trimEnd();
  };
  const unquote = (s) => {
    if (s.startsWith("'")) { if (!s.endsWith("'") || s.length < 2) err(`bad single-quoted scalar ${s}`); return s.slice(1, -1).replace(/''/g, "'"); }
    if (s.startsWith('"')) { try { return JSON.parse(s); } catch { err(`bad double-quoted scalar ${s}`); } }
    return s;
  };
  const scalar = (s) => {
    if (s === '' || s === '~' || s === 'null') return null;
    if (/^[&*!%@`]/.test(s)) err(`anchors, aliases, tags and reserved indicators are not supported: ${s}`);
    if (s[0] === '{' || s[0] === '[') return flow(s);
    if (s[0] === "'" || s[0] === '"') return unquote(s);
    if (s === 'true' || s === 'false') return s === 'true';
    if (/^-?\d+$/.test(s)) return Number(s);
    return s;
  };
  const flow = (src) => {
    let p = 0;
    const ws = () => { while (src[p] === ' ') p++; };
    const atom = (stopAtColon) => {
      ws();
      if (src[p] === "'" || src[p] === '"') {
        const q = src[p]; let k = p + 1;
        for (; k < src.length; k++) {
          if (q === '"' && src[k] === '\\') { k++; continue; }
          if (src[k] === q) { if (q === "'" && src[k + 1] === "'") { k++; continue; } break; }
        }
        if (k >= src.length) err('unterminated quote in flow value');
        const raw = src.slice(p, k + 1); p = k + 1; return raw;
      }
      let k = p;
      while (k < src.length && !',]}'.includes(src[k]) && !(stopAtColon && src[k] === ':')) k++;
      const raw = src.slice(p, k).trim(); p = k; return raw;
    };
    const val = () => {
      ws();
      if (src[p] === '{') {
        p++; const o = {}; ws();
        if (src[p] === '}') { p++; return o; }
        for (;;) {
          const k = unquote(atom(true)); ws();
          if (src[p] !== ':') err('expected ":" in flow mapping');
          p++;
          if (Object.hasOwn(o, k)) err(`duplicate key ${k}`);
          o[k] = val(); ws();
          if (src[p] === ',') { p++; continue; }
          if (src[p] === '}') { p++; return o; }
          err('expected "," or "}" in flow mapping');
        }
      }
      if (src[p] === '[') {
        p++; const a = []; ws();
        if (src[p] === ']') { p++; return a; }
        for (;;) {
          a.push(val()); ws();
          if (src[p] === ',') { p++; continue; }
          if (src[p] === ']') { p++; return a; }
          err('expected "," or "]" in flow sequence');
        }
      }
      return scalar(atom(false));
    };
    const v = val(); ws();
    if (p !== src.length) err(`trailing text after flow value: ${src.slice(p)}`);
    return v;
  };
  const splitKey = (s) => {
    if (s[0] === '{' || s[0] === '[' || s[0] === '-' && (s[1] === ' ' || s.length === 1)) return null;
    let q = null;
    for (let k = 0; k < s.length; k++) {
      const c = s[k];
      if (q) { if (c === q) q = null; continue; }
      if (k === 0 && (c === '"' || c === "'")) { q = c; continue; }
      if (c === ':' && (k + 1 === s.length || s[k + 1] === ' ')) return [unquote(s.slice(0, k).trim()), s.slice(k + 1).trim()];
    }
    return null;
  };
  const block = (header, parentIndent) => {
    const out = []; let bi = null;
    while (i < lines.length) {
      const l = lines[i];
      if (l.trim() === '') { out.push(''); i++; continue; }
      const ind = indentOf(l);
      if (ind <= parentIndent) break;
      if (/^ *\t/.test(l)) err('tab in indentation');
      if (bi === null) bi = ind;
      if (ind < bi) err('block scalar line less indented than its first line');
      out.push(l.slice(bi)); i++;
    }
    while (out.length && out[out.length - 1] === '') out.pop();
    const textOut = header[0] === '>' ? out.join(' ').replace(/ {2,}/g, ' ') : out.join('\n');
    return header.endsWith('-') ? textOut : `${textOut}\n`;
  };
  const value = (rest, indent) => {
    if (rest === '') {
      if (!next()) return null;
      const ind = indentOf(lines[i]);
      const s = lines[i].slice(ind);
      if (ind > indent) return node(ind);
      if (ind === indent && (s.startsWith('- ') || s.trimEnd() === '-')) return seq(indent);
      return null;
    }
    if (/^[|>][-+]?$/.test(rest)) return block(rest, indent);
    if (/^[|>]/.test(rest)) err(`unsupported block scalar header ${rest}`);
    return scalar(rest);
  };
  const map = (indent) => {
    const o = {};
    while (next()) {
      const l = lines[i]; const ind = indentOf(l);
      if (ind < indent) break;
      if (ind > indent) err('unexpected indentation');
      if (/^ *\t/.test(l)) err('tab in indentation');
      const s = stripComment(l.slice(indent));
      if (s.startsWith('- ') || s === '-') break;
      if (s === '---' || s === '...' || s.startsWith('? ')) err(`unsupported construct ${s}`);
      const kv = splitKey(s);
      if (!kv) err(`expected "key: value", got ${s}`);
      const [k, rest] = kv;
      if (Object.hasOwn(o, k)) err(`duplicate key ${k}`);
      i++;
      o[k] = value(rest, indent);
    }
    return o;
  };
  const seq = (indent) => {
    const a = [];
    while (next()) {
      const l = lines[i]; const ind = indentOf(l);
      if (ind < indent) break;
      if (ind > indent) err('unexpected indentation in sequence');
      const raw = l.slice(indent);
      if (!(raw.startsWith('- ') || raw.trimEnd() === '-')) break;
      const after = stripComment(raw.slice(1));
      const inner = after.trimStart();
      const innerIndent = indent + 1 + (after.length - inner.length);
      if (inner === '') { i++; a.push(value('', indent)); continue; }
      if (splitKey(inner) && inner[0] !== "'" && inner[0] !== '"') { lines[i] = ' '.repeat(innerIndent) + inner; a.push(map(innerIndent)); continue; }
      i++;
      a.push(/^[|>]/.test(inner) ? block(inner, indent) : scalar(inner));
    }
    return a;
  };
  const node = (indent) => {
    const s = lines[i].slice(indent);
    return s.startsWith('- ') || s.trimEnd() === '-' ? seq(indent) : map(indent);
  };
  if (!next()) return null;
  if (indentOf(lines[i]) !== 0) err('the document must start at column 0');
  const doc = node(0);
  if (next()) err('text after the document');
  return doc;
}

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
const PUB = jobs['publish-mcp-registry'] ?? {};
const DRY = jobs['validate-mcp-registry'] ?? {};
const SERVER_NAME = 'io.github.Leeway-mcp/leeway-mcp';
check('release.yml has the publish-mcp-registry and validate-mcp-registry jobs', Object.keys(PUB).length > 0 && Object.keys(DRY).length > 0, Object.keys(jobs).join(', '));
check('release.yml runs on pushed v* tags and on workflow_dispatch', (rel.on?.push?.tags ?? []).includes('v*') && Object.hasOwn(rel.on ?? {}, 'workflow_dispatch'));
const rawSteps = relText.split('\n').filter((l) => /^\s*-\s+(name|uses|run):/.test(l)).length;
const parsedSteps = Object.values(jobs).reduce((n, j) => n + (j.steps?.length ?? 0), 0);
check(`release.yml: the reader saw every step (${rawSteps})`, rawSteps === parsedSteps, `${parsedSteps} parsed`);

// permissions: the top level is read-only; id-token: write exists only on publish-mcp-registry
check('top-level permissions are exactly contents: read', JSON.stringify(rel.permissions) === '{"contents":"read"}', JSON.stringify(rel.permissions));
const withIdToken = Object.entries(jobs).filter(([, j]) => j.permissions && typeof j.permissions === 'object' && Object.hasOwn(j.permissions, 'id-token')).map(([k]) => k);
check('id-token appears on exactly one job, publish-mcp-registry', JSON.stringify(withIdToken) === '["publish-mcp-registry"]', withIdToken.join(', '));
check('no job uses a blanket permissions value (write-all / read-all)', Object.values(jobs).every((j) => j.permissions === undefined || typeof j.permissions === 'object') && typeof rel.permissions === 'object');
check('publish-mcp-registry permissions are exactly contents: read and id-token: write', JSON.stringify(PUB.permissions) === '{"contents":"read","id-token":"write"}', JSON.stringify(PUB.permissions));
check('validate-mcp-registry permissions are exactly contents: read (no id-token)', JSON.stringify(DRY.permissions) === '{"contents":"read"}', JSON.stringify(DRY.permissions));
check('exactly one line of release.yml sets id-token (to write)', relText.split('\n').filter((l) => /^\s*id-token\s*:/.test(l)).length === 1 && /^\s*id-token:\s*write\b/m.test(relText));

// who can trigger it
const pubIf = String(PUB.if ?? '');
check('publish-mcp-registry runs only on a push of a refs/tags/v* ref without a pre-release suffix', /github\.event_name == 'push'/.test(pubIf) && /startsWith\(github\.ref, 'refs\/tags\/v'\)/.test(pubIf) && /!contains\(github\.ref_name, '-'\)/.test(pubIf) && !/workflow_dispatch|\|\|/.test(pubIf), pubIf);
check('validate-mcp-registry runs only on workflow_dispatch', String(DRY.if ?? '') === "github.event_name == 'workflow_dispatch'", DRY.if);
check('publish-mcp-registry has a timeout and a non-cancelling concurrency group', Number(PUB['timeout-minutes']) > 0 && Number(PUB['timeout-minutes']) <= 120 && PUB.concurrency?.group && PUB.concurrency['cancel-in-progress'] === false);
check('no registry job declares secrets, an environment or a GitHub token', ![PUB, DRY].some((j) => /secrets\.|github\.token|GITHUB_TOKEN/.test(JSON.stringify(j))));

// the steps of publish-mcp-registry, in order
const steps = PUB.steps ?? [];
const runOf = (s) => String(s.run ?? '');
const idx = (pred) => steps.findIndex(pred);
const iCheckout = idx((s) => /^actions\/checkout@/.test(s.uses ?? ''));
const iOnMain = idx((s) => /git merge-base --is-ancestor "\$GITHUB_SHA" refs\/remotes\/origin\/main/.test(runOf(s)));
const iVersion = idx((s) => /\^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\$/.test(runOf(s)));
const iNpm = idx((s) => /npm view "leeway-mcp@\$\{V\}" mcpName/.test(runOf(s)));
const iListed = idx((s) => s.id === 'listed');
const iCosign = idx((s) => /^sigstore\/cosign-installer@[0-9a-f]{40}$/.test(s.uses ?? ''));
const iVerify = idx((s) => /cosign verify-blob/.test(runOf(s)));
const iLogin = idx((s) => /mcp-publisher" login github-oidc\s*$/.test(runOf(s)));
const iValidate = idx((s) => /mcp-publisher" validate\s*$/.test(runOf(s)));
const iPublish = idx((s) => /mcp-publisher" publish\s*$/.test(runOf(s)));
const iRegistry = idx((s) => /registry\.modelcontextprotocol\.io\/v0\.1\/servers\?search=\$\{SERVER_NAME\}&version=\$\{V\}/.test(runOf(s)));
const order = { iCheckout, iOnMain, iVersion, iNpm, iListed, iCosign, iVerify, iLogin, iValidate, iPublish, iRegistry };
check('every expected step of publish-mcp-registry is present', Object.values(order).every((n) => n >= 0), JSON.stringify(order));
check('order: checkout, on-main check, version check, npm wait, already-listed check, cosign, verify, login, validate, publish, registry check', Object.values(order).every((n, k, a) => k === 0 || n > a[k - 1]), JSON.stringify(order));

const co = steps[iCheckout] ?? {};
check('checkout keeps no credentials and fetches full history (for the on-main check)', co.with?.['persist-credentials'] === false && co.with?.['fetch-depth'] === 0);
check('the on-main check fetches main and fails the job when the commit is not on it', /git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main/.test(runOf(steps[iOnMain] ?? {})) && /exit 1/.test(runOf(steps[iOnMain] ?? {})));
const ver = runOf(steps[iVersion] ?? {});
check('the version check compares the tag with package.json, both server.json versions, the bundle manifest, mcpName and the server name', ['p.version !== v', 's.version !== v', 'pk.version !== v', 'm.version !== v', 'pk.identifier !== p.name', 's.name !== name', 'p.mcpName !== name'].every((x) => ver.includes(x)) && /"\$\{TAG#v\}" "\$SERVER_NAME"/.test(ver));

const npmRun = runOf(steps[iNpm] ?? {});
const tries = Number(npmRun.match(/for i in \$\(seq 1 (\d+)\)/)?.[1] ?? 0);
const pause = Number(npmRun.match(/sleep (\d+)/)?.[1] ?? 0);
check('the npm wait is bounded (a counted loop, no while-true) and gives up within the job timeout', tries > 0 && pause > 0 && tries * pause <= Number(PUB['timeout-minutes']) * 60 - 300 && !/while\s+(true|:)/.test(npmRun), `${tries} x ${pause}s`);
check('the npm wait compares mcpName with the server name and fails at the end', /\[ "\$GOT" = "\$SERVER_NAME" \]/.test(npmRun) && /exit 1\s*$/.test(npmRun) && /--registry=https:\/\/registry\.npmjs\.org\//.test(npmRun));

const env = PUB.env ?? {};
check(`the job's SERVER_NAME is ${SERVER_NAME}`, env.SERVER_NAME === SERVER_NAME && DRY.env?.SERVER_NAME === SERVER_NAME);
check('TAG comes from github.ref_name through env (no ${{ }} inside any run script of either registry job)', env.TAG === '${{ github.ref_name }}' && [...steps, ...(DRY.steps ?? [])].every((s) => !/\$\{\{/.test(runOf(s))));

// the publisher binary: pinned version, pinned sha256, Sigstore bundle verified before extraction
const pinV = String(env.MCP_PUBLISHER_VERSION ?? '');
check(`mcp-publisher is pinned to an exact release (${pinV}) and both registry jobs pin the same one`, /^v\d+\.\d+\.\d+$/.test(pinV) && DRY.env?.MCP_PUBLISHER_VERSION === pinV);
check('the archive sha256 is pinned and the same in both jobs', /^[0-9a-f]{64}$/.test(String(env.MCP_PUBLISHER_SHA256 ?? '')) && DRY.env?.MCP_PUBLISHER_SHA256 === env.MCP_PUBLISHER_SHA256);
check('nothing downloads mcp-publisher from the mutable releases/latest URL', !/releases\/latest\/download\/mcp-publisher/.test(relText));
const verifySteps = [steps[iVerify], (DRY.steps ?? []).find((s) => /cosign verify-blob/.test(runOf(s)))];
for (const [label, s] of [['publish', verifySteps[0]], ['dry run', verifySteps[1]]]) {
  const r = runOf(s ?? {});
  const at = (re) => r.search(re);
  check(`${label}: download URL is releases/download/\${MCP_PUBLISHER_VERSION}`, r.includes('base_url="https://github.com/modelcontextprotocol/registry/releases/download/${MCP_PUBLISHER_VERSION}"'));
  check(`${label}: cosign verify-blob with the bundle, the registry release workflow identity at the pinned tag and the GitHub OIDC issuer`, /--bundle "\$archive\.sigstore\.json"/.test(r) && r.includes('--certificate-identity "https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/${MCP_PUBLISHER_VERSION}"') && r.includes('--certificate-oidc-issuer "https://token.actions.githubusercontent.com"') && !/--certificate-identity-regexp|--insecure/.test(r));
  check(`${label}: sha256 and Sigstore checks run before tar extracts the binary, under set -e`, /^set -euo pipefail/m.test(r) && at(/sha256sum -c -/) >= 0 && at(/cosign verify-blob/) > at(/sha256sum -c -/) && at(/tar xzf/) > at(/cosign verify-blob/));
  check(`${label}: the binary lives in RUNNER_TEMP, not in the checkout`, /dir="\$RUNNER_TEMP\/mcp-publisher"/.test(r));
}
check('cosign is installed by a SHA-pinned sigstore/cosign-installer in both jobs', (DRY.steps ?? []).some((s) => /^sigstore\/cosign-installer@[0-9a-f]{40}$/.test(s.uses ?? '')) && iCosign >= 0);

// login, validate, publish
check('the only login is `login github-oidc` (no --token, no PAT, no DNS key)', [...relText.matchAll(/mcp-publisher" login ([^\n]*)/g)].map((m) => m[1].trim()).join('|') === 'github-oidc');
check('login and publish are skipped when the version is already listed; validate always runs', steps[iLogin]?.if === "steps.listed.outputs.listed == 'false'" && steps[iPublish]?.if === "steps.listed.outputs.listed == 'false'" && steps[iValidate]?.if === undefined);
check('validate and publish run in server/ (where server.json lives)', [iLogin, iValidate, iPublish].every((n) => steps[n]?.['working-directory'] === 'server'));
const listedRun = runOf(steps[iListed] ?? {});
check('the already-listed check asks the exact version endpoint and fails on anything but 200 or 404', /v0\.1\/servers\/\$\{SERVER_NAME\/\\\/\/%2F\}\/versions\/\$\{V\}/.test(listedRun) && /200\)/.test(listedRun) && /404\)/.test(listedRun) && /\*\) .*exit 1/.test(listedRun));
const regRun = runOf(steps[iRegistry] ?? {});
check('the registry check is bounded, matches name, version and the npm package, and fails the job when missing', /for i in \$\(seq 1 \d+\)/.test(regRun) && /s\.name === name && s\.version === v/.test(regRun) && /pk\.identifier === "leeway-mcp" && pk\.version === v/.test(regRun) && /exit 1\s*$/.test(regRun) && steps[iRegistry]?.if === undefined);
check('only publish-mcp-registry runs `mcp-publisher publish` or `login`', Object.entries(jobs).filter(([k]) => k !== 'publish-mcp-registry').every(([, j]) => (j.steps ?? []).every((s) => !/mcp-publisher[^\n]*\b(publish|login)\b/.test(runOf(s)))));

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
