// Rule 11d of check-site-claims.mjs (offline): a "npm publish pending" or "not on npm yet" label is stale once npm has
// the version it labels. The label is found in any of its common shapes (hands-on review 1.5.0, N2): after the version,
// before it, in parentheses, wrapped in a <span>; and the committed site pages and READMEs carry no stale label.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { npmLabels, staleNpmLabels, npmLabelFiles, plainText } from '../scripts/npm-label-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const reg = (...vs) => Object.fromEntries(vs.map((v) => [v, {}]));
const NPM_140 = reg('1.0.4', '1.2.0', '1.3.0', '1.4.0', '1.5.0-rc.1'); // npm today (a prerelease never counts)
const NPM_150 = reg('1.0.4', '1.2.0', '1.3.0', '1.4.0', '1.5.0'); // 1.5.0 published
const staleIn = (html, npm) => staleNpmLabels(html, npm, { html: true }).map((l) => l.version);

// 1. the shapes the matcher missed before (hands-on review 1.5.0, N2), with 1.5.0 published: each is stale now
const MISSED = [
  'New in 1.5.0 (not on npm yet).',
  'New in 1.5.0 <span class="fade">(not on npm yet)</span>',
  'not on npm yet (1.5.0)',
  'Not on npm yet: 1.5.0 adds the export manifest.',
  '<li>Pin the list <span class="fade">(not on npm yet, <b>1.5.0</b>)</span></li>',
  'New in <code>1.5.0</code><br><small>(npm publish pending)</small>',
];
for (const line of MISSED) check(`stale with 1.5.0 on npm: ${line}`, staleIn(line, NPM_150).join() === '1.5.0', JSON.stringify(npmLabels(plainText(line))));
// the same shape for a version npm has today
check('stale with 1.4.0 on npm: New in 1.4.0 (npm publish pending)', staleIn('New in 1.4.0 (npm publish pending)', NPM_140).join() === '1.4.0');

// 2. the shapes that were already caught still are
for (const line of ['v1.5.0: npm publish pending', '(1.5.0, npm publish pending)', 'Coming in 1.5.0 — not on npm yet', '<span class="fade">(1.5.0, not on npm yet: available from 1.5.0)</span>'])
  check(`still caught with 1.5.0 on npm: ${line}`, staleIn(line, NPM_150).join() === '1.5.0');

// 3. a label for a version npm does not have yet passes (a prerelease of it does not count as published)
for (const line of [...MISSED, '(1.5.0, not on npm yet: available from 1.5.0)'])
  check(`passes while npm has only 1.4.0: ${line}`, staleIn(line, NPM_140).length === 0, staleIn(line, NPM_140).join());
check('a later release counts: a 1.4.1 label is stale once 1.5.0 is on npm', staleIn('Fixed in 1.4.1 (not on npm yet)', NPM_150).join() === '1.4.1');

// 4. the version a label speaks of is its own, not one further away
check('the version right after the label wins over an older one before it', staleIn('Works since 1.4.0. The pin is not on npm yet (1.5.0).', NPM_140).length === 0, JSON.stringify(npmLabels('Works since 1.4.0. The pin is not on npm yet (1.5.0).')));
check('an IP address is not a version', npmLabels('Bind 127.0.0.1 (not on npm yet)')[0]?.version === null, JSON.stringify(npmLabels('Bind 127.0.0.1 (not on npm yet)')));
check('Markdown: a version in another table cell is not the label\'s when the label\'s cell names its own', staleNpmLabels('| since 1.2.0 | the list pin (1.6.0, not on npm yet) |', NPM_150).length === 0);
check('Markdown: a version on the line before is not the label\'s', staleNpmLabels('Since 1.2.0.\nNew feature, npm publish pending.', NPM_150).length === 0);
// hands-on review 1.5.1, P3-C: a wrapped list item and a table cell with no version of its own
const MD_STALE = [
  ['a list item wrapped onto an indented line', '- OpenTelemetry (new in 1.5.0,\n  npm publish pending)'],
  ['a list item wrapped onto a tab-indented line', '* The pin (1.5.0,\n\tnot on npm yet)'],
  ['a numbered item wrapped (CRLF)', '1. Export manifest, new in 1.5.0,\r\n   not on npm yet.'],
  ['a table cell with no version of its own: the row\'s version', '| 1.5.0 | not on npm yet |'],
  ['a table cell: the version after the label in the row', '| not on npm yet | 1.5.0 |'],
  ['a table row inside a table', '| Version | npm |\n|---|---|\n| 1.5.0 | npm publish pending |'],
];
for (const [what, md] of MD_STALE) {
  check(`Markdown, stale with 1.5.0 on npm: ${what}`, staleNpmLabels(md, NPM_150).map((l) => l.version).join() === '1.5.0', JSON.stringify(npmLabels(md, { markdown: true })));
  check(`Markdown, passes while npm has only 1.4.0: ${what}`, staleNpmLabels(md, NPM_140).length === 0);
}
check('Markdown: a nested list item is not joined to the item before it', staleNpmLabels('- Since 1.2.0\n  - the pin, not on npm yet', NPM_150).length === 0, JSON.stringify(npmLabels('- Since 1.2.0\n  - the pin, not on npm yet', { markdown: true })));
check('Markdown: a row\'s version does not reach a label in the next row', staleNpmLabels('| 1.2.0 | shipped |\n| next | not on npm yet |', NPM_150).length === 0);
check('Markdown: the README shape is caught', staleNpmLabels('**OpenTelemetry export (new in 1.2.0, npm publish pending, opt-in):** set', NPM_140).map((l) => l.version).join() === '1.2.0');

// 5. the committed files: no stale label against npm as it is today (1.4.0), and docs.html's 1.5.0 labels are caught
//    once 1.5.0 is published (they go with the release, RELEASE-CHECKLIST step 6)
const files = npmLabelFiles(root);
check('checked: every site page, README.md and server/README.md', files.some((f) => f.name === 'docs.html') && files.some((f) => f.name === 'README.md') && files.some((f) => f.name === 'server/README.md'));
const now = files.map((f) => [f.name, staleNpmLabels(f.text, NPM_140, { html: f.html })]).filter(([, s]) => s.length);
check('no committed site page or README has a stale label against npm 1.4.0', now.length === 0, now.map(([n, s]) => `${n}: ${s.map((l) => `${l.version} ("${l.context}")`).join(' | ')}`).join('; '));
const docs = files.find((f) => f.name === 'docs.html');
const docsLabels = npmLabels(plainText(docs.text));
if (docsLabels.length) check(`docs.html: its ${docsLabels.length} pending label(s) are stale once 1.5.0 is on npm`, staleNpmLabels(docs.text, NPM_150, { html: true }).length === docsLabels.length, JSON.stringify(docsLabels));

console.log(failed ? `\n${failed} failed` : '\nall npm label checks passed');
process.exit(failed ? 1 : 0);
