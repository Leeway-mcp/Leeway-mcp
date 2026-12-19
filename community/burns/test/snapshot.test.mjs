// Offline tests of community/burns/snapshot.mjs withIndexFallback: a burn refresh writes the homepage's static burn
// figures together with site/token/burns.json, the way server/scripts/check-site-claims.mjs (check 4) reads them.
// Run: node burns/test/snapshot.test.mjs (from community/)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexFallback, withIndexFallback } from '../snapshot.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'site', 'index.html'), 'utf8');
const snap = JSON.parse(fs.readFileSync(path.join(ROOT, 'site', 'token', 'burns.json'), 'utf8'));
// the five figures as check-site-claims.mjs reads them
const grab = (h) => ({
  heroBurnPct: /id="heroBurnPct">([^<]*)</.exec(h)?.[1], burnTotal: /id="burnTotal">([^<]*)</.exec(h)?.[1], burnPct: /id="burnPct">([^<]*)</.exec(h)?.[1],
  burnCount: /id="burnCount">([^<]*)</.exec(h)?.[1], bar: /class="burns__bar"[^>]*><span style="--p:([^"]*)"/.exec(h)?.[1],
});
const blank = (h) => h.replace(/(id="(?:heroBurnPct|burnTotal|burnPct|burnCount)">)[^<]*</g, '$1<').replace(/(class="burns__bar"[^>]*><span style="--p:)[^"]*"/, '$1"');

test('the committed index.html and burns.json agree: applying the snapshot changes nothing', () => {
  assert.equal(withIndexFallback(html, snap), html);
});

test('a new snapshot sets exactly the five figures, with the formulas of check-site-claims check 4', () => {
  const next = { ...snap, count: snap.count + 1, burned: (BigInt(snap.burned) + 1_234_567n * 10n ** 18n).toString() };
  const out = withIndexFallback(html, next);
  const pct = (Number(BigInt(next.burned) * 1000000n / BigInt(next.totalSupply)) / 10000).toFixed(2) + '%';
  const total = (BigInt(next.burned) / 10n ** 18n).toLocaleString('en-US');
  assert.deepEqual(grab(out), { heroBurnPct: pct, burnTotal: total, burnPct: pct, burnCount: String(next.count), bar: pct });
  assert.deepEqual(indexFallback(next), { pct, total, count: String(next.count) });
  assert.equal(blank(out), blank(html), 'nothing else in the page changed');
});

test('a figure missing or present twice is refused, nothing guessed', () => {
  assert.throws(() => withIndexFallback(html.replace('id="burnCount"', 'id="burnCountX"'), snap), /burnCount appears 0 times/);
  assert.throws(() => withIndexFallback(html.replace('<b id="burnPct">', '<b id="burnPct">7%</b><b id="burnPct">'), snap), /burnPct appears 2 times/);
});
