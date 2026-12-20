// Docker image claims (offline): the site and the public docs must not say the Leeway image IS published on GHCR
// until one really is. The 1.0.0 image was never pushed (the publish workflow's smoke test failed), so "published",
// "pushed by the tag", "first version published", `docker pull ghcr.io/...` and the like are false until the owner
// confirms a published version with LEEWAY_IMAGE_PUBLISHED=<version> (or --image-published) when running the check.
// Used by check-site-claims.mjs and test/image-claims.js.
import fs from 'node:fs';
import path from 'node:path';

// a sentence that states an image exists on the registry
const CLAIMS = [
  /\b(?:is|are|was|were|has been|have been|gets|got)\s+(?:now\s+|also\s+|already\s+)?(?:published|pushed)\b/i,
  /\bpublish(?:es|ed)\s+(?:it\s+as\s+)?`?ghcr\.io\//i,
  /\bfirst\s+(?:version|image|release)\s+(?:published|pushed)\b/i,
  /\bpublished\s+(?:by|from|on)\s+(?:the\s+|each\s+)?(?:release\s+)?(?:`?v[\d.*x]+`?\s+)?tag\b/i,
  /\bpushed\s+by\s+\S*docker-image\.yml\S*\s+(?:on|when|from)\b/i,
  /\bdocker\s+pull\s+ghcr\.io\//i,
  /\bimage\s+`?ghcr\.io\/[\w./-]+:\d+\.\d+\.\d+`?\s*,\s*published\b/i,
];
// a sentence that says the image is NOT there (yet)
const NEGATIONS = /\b(?:not|never)\s+(?:yet\s+)?(?:been\s+)?(?:published|pushed)\b|(?<![a-z])no image\b|\bset up to\b|\bnot published\b|\bwill be published\b|\bonce images? (?:is |are )?published\b|\bunpublished\b/i;
const ABOUT_IMAGE = /ghcr\.io|\bimage\b|docker/i;

export const stripHtml = (s) => s.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/** `text` split into sentences (and list items, table rows, paragraphs), whitespace collapsed. */
export function sentences(text, { html = false } = {}) {
  const plain = html ? stripHtml(text) : text;
  return plain.split(/(?<=[.;!?])\s+|\r?\n\s*\r?\n|\r?\n(?=\s*(?:[-*|#>]|\d+\.)\s)/)
    .map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** Sentences of `text` that claim a published image. `html` strips tags first. */
export function imageClaims(text, { html = false } = {}) {
  return sentences(text, { html }).filter((s) => ABOUT_IMAGE.test(s) && !NEGATIONS.test(s) && CLAIMS.some((re) => re.test(s)));
}

/** The CHANGELOG sections a reader takes as current: the one for `version` and any "(unreleased)" one above it. */
export function currentChangelogSections(log, version) {
  const out = [];
  const heads = [...log.matchAll(/^### (\S+)(.*)$/gm)];
  heads.forEach((m, i) => {
    if (m[1] !== version && !/\(unreleased\)/i.test(m[2])) return;
    const end = i + 1 < heads.length ? heads[i + 1].index : log.length;
    out.push({ file: `CHANGELOG.md (${m[1]})`, text: log.slice(m.index + 4, end) });
  });
  return out;
}

/** The files a reader sees: the site pages, README, the isolation guide, the roadmap, the threat model and OWASP
 * mapping, the listing copy, this release's notes, the changelog sections for this release and an unreleased one,
 * and the compose file's comments. */
export function imageClaimFiles(root) {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'server', 'package.json'), 'utf8')).version;
  const read = (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } };
  const files = [];
  for (const f of fs.readdirSync(path.join(root, 'site')).filter((n) => n.endsWith('.html')).sort()) files.push({ file: `site/${f}`, text: read(`site/${f}`), html: true });
  // translated homepages live one level down (site/zh/index.html, site/ko/index.html, docs/i18n.md)
  for (const f of ['zh/index.html', 'ko/index.html']) { const text = read(`site/${f}`); if (text != null) files.push({ file: `site/${f}`, text, html: true }); }
  for (const rel of ['README.md', 'server/README.md', 'docs/ISOLATION.md', 'docs/ROADMAP.md', 'docs/THREAT_MODEL.md', 'docs/security/OWASP-MCP.md', 'docs/distribution/LISTINGS.md', `docs/releases/v${version}.md`]) {
    const text = read(rel);
    if (text != null) files.push({ file: rel, text });
  }
  const log = read('CHANGELOG.md');
  if (log) files.push(...currentChangelogSections(log, version));
  const compose = read('deploy/docker/docker-compose.yml');
  if (compose) files.push({ file: 'deploy/docker/docker-compose.yml (comments)', text: compose.split(/\r?\n/).filter((l) => /^\s*#/.test(l)).map((l) => l.replace(/^\s*#\s?/, '')).join('\n') });
  return { version, files };
}

/** [name, ok, extra] rows, like the other site-claims checks. */
export function checkImageClaims(root, { published = process.env.LEEWAY_IMAGE_PUBLISHED || (process.argv.includes('--image-published') ? 'yes' : '') } = {}) {
  const { files } = imageClaimFiles(root);
  if (published) return [[`Docker image claims: not checked, LEEWAY_IMAGE_PUBLISHED=${published} says an image is published`, true, '']];
  return files.map(({ file, text, html }) => {
    const found = imageClaims(text, { html });
    return [`${file} does not claim a published Docker image (none is published yet)`, found.length === 0, found.map((s) => `"${s.slice(0, 160)}"`).join(' | ')];
  });
}
