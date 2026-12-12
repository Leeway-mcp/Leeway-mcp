// Docker image claims (offline): the committed site and docs say no image is published yet, the phrasings that
// claimed the 1.0.0 image was published are caught, and the honest wording passes.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkImageClaims, imageClaims, imageClaimFiles, currentChangelogSections } from '../scripts/image-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// 1. the committed files pass (unless the run says an image is published)
const rows = checkImageClaims(root, { published: '' });
const bad = rows.filter(([, ok]) => !ok);
check(`committed site and docs claim no published image (${rows.length} files)`, rows.length >= 5 && bad.length === 0, bad.map(([n, , e]) => `${n}: ${e}`).join('; '));
const names = imageClaimFiles(root).files.map((f) => f.file);
for (const must of ['README.md', 'docs/ISOLATION.md', 'docs/ROADMAP.md', 'docs/THREAT_MODEL.md', 'docs/security/OWASP-MCP.md', 'docs/distribution/LISTINGS.md', 'site/developers.html'])
  check(`checked: ${must}`, names.includes(must));
check('checked: the unreleased CHANGELOG section', names.some((n) => /^CHANGELOG\.md \(/.test(n)));

// 2. what the 1.0.0 docs said (all false: nothing was pushed) is caught
const FALSE = [
  ['docs/releases/v1.0.0.md', '- **Docker image:** `.github/workflows/docker-image.yml` publishes `ghcr.io/leeway-mcp/leeway-mcp` (amd64 + arm64, provenance, SBOM) from the `v1.0.0` tag. [docs/ISOLATION.md](../ISOLATION.md)'],
  ['README.md', 'The image `ghcr.io/leeway-mcp/leeway-mcp:<version>` is pushed by a tag-triggered workflow (amd64 + arm64, provenance, SBOM); `1.0.0` is the first version published this way (for older versions, build it yourself as above).'],
  ['ISOLATION.md', '_The image is `ghcr.io/leeway-mcp/leeway-mcp:<version>` (and `:latest`), built for linux/amd64 and linux/arm64 and pushed by\n[`.github/workflows/docker-image.yml`](../.github/workflows/docker-image.yml) when a `v*` tag is pushed. `1.0.0` is the first version\npublished this way'],
  ['CHANGELOG', 'The first image is pushed by the `v1.0.0` tag; README, ISOLATION.md and the compose file say that no image exists before it'],
  ['compose', 'The image is ghcr.io/leeway-mcp/leeway-mcp:<version>, built and pushed by .github/workflows/docker-image.yml on each\nv* tag (linux/amd64 + arm64, provenance, SBOM); 1.0.0 is the first version published this way.'],
  ['ROADMAP', '| Docker image | `.github/workflows/docker-image.yml` publishes `ghcr.io/leeway-mcp/leeway-mcp` from the `v1.0.0` tag | ✅ 1.0.0 |'],
  ['pull', 'Run `docker pull ghcr.io/leeway-mcp/leeway-mcp:1.0.0` to get it.'],
];
for (const [where, text] of FALSE) check(`caught: the old ${where} wording`, imageClaims(text).length > 0, text.slice(0, 80));
const oldDocsHtml = '<li><b>Docker</b> <span class="fade">(image <code>ghcr.io/leeway-mcp/leeway-mcp:1.0.0</code>, published by the release tag with provenance and an SBOM; or build it from <code>server/Dockerfile</code>)</span></li>';
check('caught: the old site/docs.html wording (HTML)', imageClaims(oldDocsHtml, { html: true }).length > 0);

// 3. the honest wording passes
const TRUE = [
  'The image workflow is in place; the 1.0.0 image was not published because the workflow\'s smoke test failed; it will be published from the next tagged release (until then, build it yourself: `docker build -t leeway-mcp server/`).',
  '_No image is published yet. The image workflow (linux/amd64 + linux/arm64 to `ghcr.io/leeway-mcp/leeway-mcp:<version>`, on a `v*` tag) is in place._',
  'Build it yourself from a tagged commit, or, once images are published, verify the provenance attestation.',
  'The npm package is published on the registry.',
];
for (const t of TRUE) check(`passes: "${t.slice(0, 60)}…"`, imageClaims(t).length === 0, imageClaims(t).join(' | '));

// the changelog sections a reader takes as current: this version's and an unreleased one, nothing older
const LOG = '# Changelog\n\n## Server\n\n### 1.4.0 (unreleased)\n\nA.\n\n#### Added\n\nB.\n\n### 1.3.0 · title (2026-12-XX)\n\nC.\n\n### 1.2.0 · old\n\nD.\n';
const secs = currentChangelogSections(LOG, '1.3.0');
check('changelog: the unreleased section (with its subsections) and the current version, not older ones',
  secs.length === 2 && /A\.[\s\S]*B\./.test(secs[0].text) && !secs[0].text.includes('C.') && secs[1].text.includes('C.') && !secs.some((s) => s.text.includes('D.')), JSON.stringify(secs));

// 4. an owner who has published one can say so
check('LEEWAY_IMAGE_PUBLISHED skips the check', checkImageClaims(root, { published: '1.0.1' }).every(([, ok]) => ok));

console.log(failed ? `\n${failed} image claim check(s) failed` : '\nall image claim checks passed');
process.exitCode = failed ? 1 : 0;
