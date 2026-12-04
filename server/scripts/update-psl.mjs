// Refreshes the vendored Public Suffix List (ICANN and private sections) that budget sessions use to refuse
// wildcards on public suffixes (policy.js normSessionMerchant). The list is pinned: the file records the
// upstream VERSION and COMMIT, and only this script changes it. Review the diff before committing.
//   node scripts/update-psl.mjs                 download https://publicsuffix.org/list/public_suffix_list.dat
//   node scripts/update-psl.mjs --from <file>   use a copy you downloaded yourself
// The output keeps the MPL-2.0 notice, the version lines and the section markers, and drops other comments.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const URL_PSL = 'https://publicsuffix.org/list/public_suffix_list.dat';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'public_suffix_list.dat');
const i = process.argv.indexOf('--from');
const text = i > 0 ? fs.readFileSync(process.argv[i + 1], 'utf8') : await (await fetch(URL_PSL, { signal: AbortSignal.timeout(30000) })).text();

const version = /^\/\/ VERSION: (\S+)/m.exec(text)?.[1];
const commit = /^\/\/ COMMIT: ([0-9a-f]{40})/m.exec(text)?.[1];
if (!version || !commit || !text.includes('// ===BEGIN ICANN DOMAINS===') || !text.includes('// ===BEGIN PRIVATE DOMAINS===')) {
  console.error('not a Public Suffix List (missing VERSION, COMMIT or section markers): nothing written');
  process.exit(1);
}
const keep = (l) => /^\/\/ ===(BEGIN|END) (ICANN|PRIVATE) DOMAINS===$/.test(l) || (l && !l.startsWith('//'));
const rules = text.split(/\r?\n/).map((l) => l.trim()).map((l) => (l.startsWith('//') ? l : l.split(/\s/)[0])).filter(keep);
const header = [
  '// This Source Code Form is subject to the terms of the Mozilla Public',
  '// License, v. 2.0. If a copy of the MPL was not distributed with this',
  '// file, You can obtain one at https://mozilla.org/MPL/2.0/.',
  `// Public Suffix List from ${URL_PSL}, comments stripped by server/scripts/update-psl.mjs`,
  `// VERSION: ${version}`,
  `// COMMIT: ${commit}`,
];
fs.writeFileSync(out, [...header, ...rules, ''].join('\n'));
console.log(`wrote ${path.relative(process.cwd(), out)}: ${rules.filter((l) => !l.startsWith('//')).length} rules, version ${version}, commit ${commit.slice(0, 12)}`);
