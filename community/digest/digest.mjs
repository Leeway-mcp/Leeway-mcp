#!/usr/bin/env node
// Leeway Week digest (see README.md next to this file). Prints the X thread, the Telegram post and the claims table for
// one ISO week; posts nothing.
//   node community/digest/digest.mjs [--week 2026-W50] [--json] [--offline] [--caption] [--ref HEAD] [--out dir]
//                                    [--refresh-burns] [--round round-1]
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { npmLatest } from '../announce/lib.mjs';
import { readBurns } from '../burns/snapshot.mjs';
import { buildDigest, claimsMarkdown, currentWeek, gitSource, parseWeek, renderText } from './lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const USAGE = `Usage: node community/digest/digest.mjs [--week YYYY-Www] [--json] [--offline] [--caption] [--ref HEAD] [--out dir] [--refresh-burns] [--round round-1]
  --week           ISO week (UTC, Monday to Sunday); default: the current week
  --json           print the whole digest as JSON (the creative reads it)
  --offline        do not read the npm registry: every "on npm" claim is left out
  --caption        fit the Telegram post into an image caption (1024) instead of a message (4096)
  --ref            git ref to read (default HEAD; the workflow reads main)
  --out            also write digest.json, x-thread.txt, telegram.html and claims.md into this directory
  --refresh-burns  read the burns live from Robinhood Chain (community/burns/snapshot.mjs) instead of site/token/burns.json
  --round          Break Leeway round id (default round-1)`;

export async function main(argv, io = {}) {
  const out = io.out || ((s) => process.stdout.write(s + '\n'));
  const err = io.err || ((s) => process.stderr.write(s + '\n'));
  try {
    const { values: o } = parseArgs({ args: argv, strict: true, options: {
      week: { type: 'string' }, json: { type: 'boolean', default: false }, offline: { type: 'boolean', default: false }, caption: { type: 'boolean', default: false },
      ref: { type: 'string', default: 'HEAD' }, out: { type: 'string' }, 'refresh-burns': { type: 'boolean', default: false }, round: { type: 'string', default: 'round-1' },
      help: { type: 'boolean', short: 'h', default: false },
    } });
    if (o.help) { out(USAGE); return 0; }
    const now = io.now ?? Date.now();
    const week = o.week || currentWeek(now);
    parseWeek(week);
    if (!/^round-[1-9]\d{0,3}$/.test(o.round)) throw new Error(`not a round id: ${o.round}`);
    const fetchImpl = io.fetchImpl || globalThis.fetch;
    let npm = { mode: 'offline' };
    if (!o.offline) {
      try { npm = { mode: 'ok', latest: await npmLatest({ fetchImpl }), checkedAt: new Date(now).toISOString() }; } catch (e) { npm = { mode: 'unknown', error: e.message }; err(`npm registry: ${e.message}; "on npm" claims left out`); }
    }
    const burnsDoc = o['refresh-burns'] ? await readBurns({ fetchImpl }) : undefined;
    const source = io.source || gitSource({ root: io.root || ROOT, ref: o.ref });
    // the owner key fingerprint the Break Leeway files must be signed with (Z-D3): the pinned constant, or a workflow
    // variable LEEWAY_OWNER_KEY_SHA256 after a key rotation
    const env = io.env || process.env;
    const pin = String(env.LEEWAY_OWNER_KEY_SHA256 || '').trim().toLowerCase();
    if (pin && !/^[0-9a-f]{64}$/.test(pin)) throw new Error('LEEWAY_OWNER_KEY_SHA256 must be 64 hex characters (sha256 of the DER SPKI owner key)');
    const d = buildDigest({ source, week, now, npm, caption: o.caption, burnsDoc, round: o.round, ...(pin && { ownerKeyPin: pin }) });
    if (o.out) {
      const dir = path.resolve(o.out);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'digest.json'), JSON.stringify(d, null, 2) + '\n');
      fs.writeFileSync(path.join(dir, 'x-thread.txt'), d.x.join('\n\n----------\n\n') + '\n');
      fs.writeFileSync(path.join(dir, 'telegram.html'), d.telegram.text + '\n');
      fs.writeFileSync(path.join(dir, 'claims.md'), `# ${d.label} · ${d.dates}: claims\n\n${claimsMarkdown(d.claims)}\n`);
    }
    out(o.json ? JSON.stringify(d, null, 2) : renderText(d));
    for (const w of d.warnings) err(`warning: ${w}`);
    return 0;
  } catch (e) {
    err(`error: ${e && e.message ? e.message : e}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
