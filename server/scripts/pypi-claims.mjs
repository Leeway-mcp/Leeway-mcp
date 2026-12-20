// PyPI claims (offline): the site and the public docs must not say the Python package `leeway-guard` IS on PyPI, or
// tell a reader to `pip install leeway-guard` as if that worked, until a release is really there. Until then a
// `pip install leeway-guard` fails, or installs whatever someone else uploaded under the name (a pending publisher
// does not reserve it, docs/PYPI.md). Lines that say "not on PyPI yet", "once it is on PyPI", "until …" or "pending"
// pass. The owner confirms a published version with LEEWAY_PYPI_PUBLISHED=<version> (or --pypi-published).
// Used by check-site-claims.mjs and test/pypi-claims.js.
import fs from 'node:fs';
import path from 'node:path';
import { sentences, currentChangelogSections } from './image-claims.mjs';

// a sentence that states the package is on PyPI, or installs it by name from the index
const CLAIMS = [
  /\b(?:pip3?|pipx|uv\s+pip|python3?\s+-m\s+pip)\s+install\s+(?:-U\s+|--upgrade\s+|--pre\s+)*["']?leeway-guard\b/i,
  /\b(?:uv|poetry)\s+add\s+["']?leeway-guard\b/i,
  /\bleeway-guard`?\s+(?:\S+\s+){0,4}?(?:is|are|was|has been)\s+(?:now\s+|also\s+)?(?:on|available\s+on|published\s+(?:on|to)|released\s+(?:on|to))\s+PyPI\b/i,
  /\b(?:available|published|released|live)\s+(?:on|to)\s+PyPI\b/i,
  /\b(?:install(?:ed|s)?|get it)\s+from\s+PyPI\b/i,
  /\bon\s+PyPI\s+(?:now|today)\b/i,
];
// a sentence that says it is NOT there (yet), or speaks of a future release
const NEGATIONS = /\bnot\s+(?:yet\s+)?(?:on|in|published|released|available|uploaded)\b|\bnot on PyPI\b|\bonce\b|\buntil\b|\bpending\b|\bwill be\b|\bafter (?:the|its) first (?:publish|release|upload)\b|\bnever\b|\bhow (?:this|the|it) (?:package )?(?:is|gets) published\b/i;
const ABOUT_PACKAGE = /leeway[-_]guard|\bPyPI\b/i;

/** Sentences of `text` that claim `leeway-guard` is on PyPI. `html` strips tags first. */
export function pypiClaims(text, { html = false } = {}) {
  return sentences(text, { html }).filter((s) => ABOUT_PACKAGE.test(s) && !NEGATIONS.test(s) && CLAIMS.some((re) => re.test(s)));
}

/** The files a reader sees: the site pages, README, the package README (PyPI's long description), the Python
 * tutorials and examples, the Python template, the roadmap, the adapters guide, the listing copy, this release's notes
 * and the current changelog sections. Not the maintainer runbooks (docs/PYPI.md, MAINTAINERS.md): their install
 * lines are steps to run after a publish. */
export function pypiClaimFiles(root) {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'server', 'package.json'), 'utf8')).version;
  const read = (rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } };
  const files = [];
  for (const f of fs.readdirSync(path.join(root, 'site')).filter((n) => n.endsWith('.html')).sort()) files.push({ file: `site/${f}`, text: read(`site/${f}`), html: true });
  // translated homepages live one level down (site/zh/index.html, site/ko/index.html, docs/i18n.md)
  for (const f of ['zh/index.html', 'ko/index.html']) { const text = read(`site/${f}`); if (text != null) files.push({ file: `site/${f}`, text, html: true }); }
  const rels = ['README.md', 'server/README.md', 'python/leeway-guard/README.md', 'docs/ADAPTERS.md', 'docs/ROADMAP.md',
    'docs/distribution/LISTINGS.md', 'examples/adapters/python/README.md', 'server/templates/pydantic-ai/README.md',
    'server/templates/pydantic-ai/requirements.txt', `docs/releases/v${version}.md`];
  for (const f of fs.readdirSync(path.join(root, 'docs', 'tutorials')).filter((n) => n.endsWith('.md')).sort()) rels.push(`docs/tutorials/${f}`);
  for (const rel of rels) {
    const text = read(rel);
    if (text != null) files.push({ file: rel, text });
  }
  const log = read('CHANGELOG.md');
  if (log) files.push(...currentChangelogSections(log, version));
  return { version, files };
}

/** [name, ok, extra] rows, like the other site-claims checks. */
export function checkPypiClaims(root, { published = process.env.LEEWAY_PYPI_PUBLISHED || (process.argv.includes('--pypi-published') ? 'yes' : '') } = {}) {
  const { files } = pypiClaimFiles(root);
  if (published) return [[`PyPI claims: not checked, LEEWAY_PYPI_PUBLISHED=${published} says leeway-guard is on PyPI`, true, '']];
  return files.map(({ file, text, html }) => {
    const found = pypiClaims(text, { html });
    return [`${file} does not claim leeway-guard is on PyPI (it is not yet)`, found.length === 0, found.map((s) => `"${s.slice(0, 160)}"`).join(' | ')];
  });
}
