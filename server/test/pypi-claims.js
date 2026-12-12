// PyPI claims (offline): the committed site and docs never say the Python package `leeway-guard` is on PyPI (no
// release is there yet), the phrasings that would say so are caught, and the honest wording passes.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPypiClaims, pypiClaims, pypiClaimFiles } from '../scripts/pypi-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// 1. the committed files pass (unless the run says a release is on PyPI)
const rows = checkPypiClaims(root, { published: '' });
const bad = rows.filter(([, ok]) => !ok);
check(`committed site and docs do not claim leeway-guard is on PyPI (${rows.length} files)`, rows.length >= 20 && bad.length === 0, bad.map(([n, , e]) => `${n}: ${e}`).join('; '));
const names = pypiClaimFiles(root).files.map((f) => f.file);
for (const must of ['python/leeway-guard/README.md', 'README.md', 'docs/tutorials/pydantic-ai.md', 'server/templates/pydantic-ai/README.md', 'site/docs.html'])
  check(`checked: ${must}`, names.includes(must));
check('checked: the unreleased CHANGELOG section', names.some((n) => /^CHANGELOG\.md \(/.test(n)));

// 2. phrasings that claim a release on PyPI are caught
const FALSE = [
  // the package README's install block as it was before 1.4.0 (the PyPI commands first, no qualifier in the block)
  '## Install\n\n```bash\npip install leeway-guard                     # core\npip install "leeway-guard[openai-agents]"    # + the OpenAI Agents SDK\n```',
  'Install the Python guard: `pip install leeway-guard`.',
  'python -m pip install "leeway-guard[pydantic-ai]==0.2.0"',
  'uv add leeway-guard',
  '`leeway-guard` is now on PyPI.',
  'The Python package leeway-guard 0.2.0 is available on PyPI.',
  'leeway-guard is published to PyPI with Trusted Publishing.',
  'Get it from PyPI: the `leeway-guard` package.',
];
for (const t of FALSE) check(`caught: "${t.replace(/\s+/g, ' ').slice(0, 70)}…"`, pypiClaims(t).length > 0);
check('caught: an HTML claim', pypiClaims('<p><code>leeway-guard</code> is <b>available on PyPI</b>.</p>', { html: true }).length > 0);

// 3. the honest wording passes
const TRUE = [
  'The guard is the `leeway-guard` package (preview, not on PyPI yet), `leeway_guard.pydantic_ai`.',
  'The first PyPI release (0.2.0) is pending: until <https://pypi.org/project/leeway-guard/> lists it, install from a checkout of the repository.',
  'Once the package is on PyPI, the same extras install by name, for example `pip install "leeway-guard[openai-agents]"`.',
  '```bash\ngit clone https://github.com/Leeway-mcp/Leeway-mcp\npip install "./Leeway-mcp/python/leeway-guard[pydantic-ai]"\n```',
  '# leeway-guard is not on PyPI yet (its first release is pending). Until it is, install it from a checkout',
  '- Maintainers: how this package is published to PyPI, [docs/PYPI.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/PYPI.md)',
  'The official [`mcp`](https://pypi.org/project/mcp/) SDK (1.30+ or 2.x).',
  'Install Leeway Guard from the Chrome Web Store: https://chromewebstore.google.com/detail/leeway-guard/mncjmdkjmljpanbjlagocncjbcagilon',
];
for (const t of TRUE) check(`passes: "${t.replace(/\s+/g, ' ').slice(0, 70)}…"`, pypiClaims(t).length === 0, pypiClaims(t).join(' | '));

// 4. an owner who has published a release can say so
check('LEEWAY_PYPI_PUBLISHED skips the check', checkPypiClaims(root, { published: '0.2.0' }).every(([, ok]) => ok));

console.log(failed ? `\n${failed} PyPI claim check(s) failed` : '\nall PyPI claim checks passed');
process.exitCode = failed ? 1 : 0;
