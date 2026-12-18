// Offline tests of scripts/release-pack.mjs (the pack-first release, docs/releases/PACK-FIRST.md): the INTEGRITY pin
// edit of actions/leeway-scan/src/main.mjs, reading a pin back, and the file-by-file tarball comparison.
// Run: node --test scripts/test/release-pack.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pinIntegrityText, pinnedIntegrity, compareFiles, SCAN_MAIN } from '../release-pack.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const I1 = `sha512-${'A'.repeat(86)}==`;
const I2 = `sha512-${'B'.repeat(86)}==`;
const table = (lines) => `const X = 1;\nexport const INTEGRITY = Object.freeze({\n${lines.join('\n')}\n});\nconst Y = 2;\n`;

test('pin: a new version goes last, the rest of the file is unchanged', () => {
  const before = table([`  '1.5.1': '${I1}',`]);
  const after = pinIntegrityText(before, '1.5.3', I2);
  assert.equal(after, table([`  '1.5.1': '${I1}',`, `  '1.5.3': '${I2}',`]));
  assert.equal(pinnedIntegrity(after, '1.5.3'), I2);
  assert.equal(pinnedIntegrity(after, '1.5.1'), I1);
  assert.equal(pinnedIntegrity(after, '1.6.0'), null);
});

test('pin: an existing version is replaced in place, never duplicated', () => {
  const after = pinIntegrityText(table([`  '1.5.1': '${I1}',`, `  '1.5.2': '${I1}',`]), '1.5.1', I2);
  assert.equal(after, table([`  '1.5.1': '${I2}',`, `  '1.5.2': '${I1}',`]));
  assert.equal(pinIntegrityText(after, '1.5.1', I2), after);
});

test('pin: an empty table gets its first entry', () => {
  assert.equal(pinIntegrityText('export const INTEGRITY = Object.freeze({\n});\n', '1.0.0', I1), `export const INTEGRITY = Object.freeze({\n  '1.0.0': '${I1}',\n});\n`);
});

test('pin: refuses a malformed version or integrity, a missing table, and lines it does not understand', () => {
  const t = table([`  '1.5.1': '${I1}',`]);
  assert.throws(() => pinIntegrityText(t, '1.5', I1), /X\.Y\.Z/);
  assert.throws(() => pinIntegrityText(t, '1.5.3-rc.1', I1), /X\.Y\.Z/);
  assert.throws(() => pinIntegrityText(t, '1.5.3', 'sha256-abc'), /sha512/);
  assert.throws(() => pinIntegrityText(t, '1.5.3', `sha512-${'A'.repeat(85)}==`), /sha512/);
  assert.throws(() => pinIntegrityText('const INTEGRITY = {};', '1.5.3', I1), /no INTEGRITY table/);
  assert.throws(() => pinIntegrityText(table([`  '1.5.1': '${I1}', // comment`]), '1.5.3', I2), /by hand/);
});

test('pin: works on the real actions/leeway-scan/src/main.mjs and keeps every existing pin', () => {
  const real = fs.readFileSync(path.join(ROOT, SCAN_MAIN), 'utf8');
  const after = pinIntegrityText(real, '9.9.9', I1);
  assert.equal(pinnedIntegrity(after, '9.9.9'), I1);
  for (const v of ['1.4.0', '1.5.1']) assert.equal(pinnedIntegrity(after, v), pinnedIntegrity(real, v));
  assert.equal(after.replace(`\n  '9.9.9': '${I1}',`, ''), real);
});

test('compare: same files pass, line endings aside (a Windows clone packs .md and .json with CRLF)', () => {
  const want = { 'package.json': Buffer.from('{\n  "a": 1\n}\n'), 'src/x.js': Buffer.from('x\n') };
  assert.deepEqual(compareFiles({ 'package.json': Buffer.from('{\r\n  "a": 1\r\n}\r\n'), 'src/x.js': Buffer.from('x\n') }, want), []);
});

test('compare: a missing, an extra or a changed file is reported', () => {
  const want = { 'a.js': Buffer.from('a\n'), 'b.js': Buffer.from('b\n') };
  assert.deepEqual(compareFiles({ 'a.js': Buffer.from('a\n'), 'c.js': Buffer.from('c\n') }, want), ['missing from the tarball: b.js', 'not expected in the tarball: c.js']);
  assert.deepEqual(compareFiles({ 'a.js': Buffer.from('A\n'), 'b.js': Buffer.from('b\n') }, want), ['differs: a.js']);
});

test('compare: binary files are compared byte for byte (no line-ending folding)', () => {
  const bin = Buffer.from([0, 13, 10, 1]);
  assert.deepEqual(compareFiles({ 'i.bin': Buffer.from([0, 10, 1]) }, { 'i.bin': bin }), ['differs: i.bin']);
});
