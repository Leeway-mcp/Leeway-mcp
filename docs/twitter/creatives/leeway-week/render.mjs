#!/usr/bin/env node
// Renders the Leeway Week creative for one ISO week, in two formats at device scale 2:
//   leeway-week-<week>-1x1.png   1080x1080 (2160x2160)
//   leeway-week-<week>-16x9.png  1600x900  (3200x1800)
// Data: the "card" object of `node community/digest/digest.mjs --json`, written to leeway-week-data.js next to the page.
// Usage:
//   node docs/twitter/creatives/leeway-week/render.mjs [--week 2026-W50] [--ref main] [--data digest.json] [--offline] [--out dir]
// env: SHOT  path to the twitter skill's shot.js (headless Chrome screenshot; default: ~/.claude/skills/twitter/scripts/shot.js)
//      PWM   path to playwright-core (passed through to shot.js)
//      CHROME path to Chrome or Edge (passed through to shot.js)
// One browser at a time: the formats render one after the other.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..', '..');
const FORMATS = [['1x1', 1080, 1080], ['16x9', 1600, 900]];

const { values: o } = parseArgs({ args: process.argv.slice(2), strict: true, options: {
  week: { type: 'string' }, ref: { type: 'string' }, data: { type: 'string' }, offline: { type: 'boolean', default: false }, out: { type: 'string' },
} });

let digest;
if (o.data) digest = JSON.parse(fs.readFileSync(o.data, 'utf8'));
else {
  const args = [path.join(ROOT, 'community/digest/digest.mjs'), '--json', ...(o.week ? ['--week', o.week] : []), ...(o.ref ? ['--ref', o.ref] : []), ...(o.offline ? ['--offline'] : [])];
  digest = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] }));
}
if (!digest || !digest.card || !digest.week) throw new Error('not a digest: expected the JSON of community/digest/digest.mjs --json');
if (o.week && digest.week !== o.week) throw new Error(`the data is for ${digest.week}, not ${o.week}`);

fs.writeFileSync(path.join(HERE, 'leeway-week-data.js'), `// Written by render.mjs from community/digest/digest.mjs --json (${digest.week}, generated ${digest.generatedAt}). Do not edit by hand.\nwindow.LEEWAY_WEEK = ${JSON.stringify(digest.card, null, 2)};\n`);

const shot = process.env.SHOT || path.join(os.homedir(), '.claude', 'skills', 'twitter', 'scripts', 'shot.js');
if (!fs.existsSync(shot)) throw new Error(`shot.js not found at ${shot}: set SHOT`);
const outDir = path.resolve(o.out || HERE);
fs.mkdirSync(outDir, { recursive: true });
for (const [name, w, h] of FORMATS) {
  const file = path.join(outDir, `leeway-week-${digest.week}-${name}.png`);
  const res = execFileSync(process.execPath, [shot, path.join(HERE, 'leeway-week.html'), file, String(w), String(h), '2'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  process.stdout.write(res);
  if (/page errors: /.test(res)) throw new Error(`page errors while rendering ${name}`);
}
