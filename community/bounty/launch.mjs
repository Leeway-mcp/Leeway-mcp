#!/usr/bin/env node
// Break Leeway Round 1: the owner's launch in one command (docs/ops/ROUND1-LAUNCH.md).
//
//   node bounty/launch.mjs [--owner-key-file <owner-key.json>]      (npm run round1:launch)
//
// Checks everything it can BEFORE asking for anything (the key file exists and is the pinned key, the dates are set and
// in the future), then runs the usual three steps: `round.mjs program build`, `round.mjs sign` (which prints what it
// signs, asks for a typed "yes" and the passphrase on this terminal) and `round.mjs publish`. It holds no key and adds no
// shortcut around those prompts. At the end it lists the files to send back: all public.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isMain, parseArgs } from '../rewards/lib.mjs';
import { BHERE, DEFAULT_BCONFIG, KIND_PROGRAM, NOT_PINNED, commas, hasWindow, loadContest, loadRoundConfig, programFileOf, programSignProblem, readSigned } from './lib.mjs';
import { ownerKeyFileProblem } from './round.mjs';

export const defaultOwnerKeyFile = (env = process.env) => env.LEEWAY_OWNER_KEY_FILE || path.join(os.homedir(), '.leeway-mcp', 'owner-key.json');

/** What stops the launch before any prompt, as one plain sentence, or null. Pure apart from reading the files. */
export function launchProblem({ cfg, contest, keyFile, now = Date.now() }) {
  if (!fs.existsSync(keyFile)) return `no owner key file at ${keyFile}. Create one first: npx leeway-mcp owner-key init (or pass --owner-key-file <path>)`;
  if (!cfg.ownerPublicKey) {
    let pub = '?'; try { pub = JSON.parse(fs.readFileSync(keyFile, 'utf8')).publicKey; } catch { /* reported below */ }
    return `${NOT_PINNED}. Send this public key to the maintainer, who pins it: ${pub}`;
  }
  try { ownerKeyFileProblem(keyFile, cfg.ownerPublicKey); } catch (e) { return e.message; }
  if (!contest.signable) return 'program.json has no prizes yet (prizes.first, second, third): ask the maintainer';
  if (!contest.announced) return 'program.json has no dates yet (start and end, ISO UTC): send the dates to the maintainer, who sets them';
  const why = programSignProblem({ start: contest.start, end: contest.end }, now);
  if (why) return `${why}. Agree new dates with the maintainer`;
  return null;
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const keyFile = path.resolve(typeof args['owner-key-file'] === 'string' ? args['owner-key-file'] : defaultOwnerKeyFile());
  const round = (...a) => spawnSync(process.execPath, [path.join(BHERE, 'round.mjs'), ...a], { stdio: 'inherit', cwd: path.resolve(BHERE, '..') });
  try {
    const cfg = loadRoundConfig(typeof args.config === 'string' ? args.config : DEFAULT_BCONFIG);
    const contest = loadContest(cfg.contestFile);
    const problem = launchProblem({ cfg, contest, keyFile });
    if (problem) throw new Error(problem);
    const signed = readSigned(programFileOf(cfg.roundsDir, contest.round), { kind: KIND_PROGRAM, id: contest.round, ownerPubkey: cfg.ownerPublicKey });
    console.log(`Break Leeway ${contest.round}: launch`);
    console.log(`  owner key   ${keyFile} (matches the pinned key)`);
    console.log(`  window      ${contest.start} → ${contest.end} (UTC)`);
    console.log(`  prizes      1st ${commas(contest.prizes.first)} · 2nd ${commas(contest.prizes.second)} · 3rd ${commas(contest.prizes.third)} $LEEWAY`);
    if (signed && hasWindow(signed)) {
      console.log('The dated program is already signed: nothing to sign. Publishing the page files again.');
    } else {
      console.log('\nStep 1 of 3: build the program file');
      if (round('program', 'build').status !== 0) throw new Error('program build failed (see above); nothing was signed');
      console.log('\nStep 2 of 3: sign it. Read the lines below, type yes, then your owner passphrase (it is not shown while you type).');
      if (round('sign', path.join('bounty', 'data', `${contest.round}-program.json`), '--owner-key-file', keyFile).status !== 0) throw new Error('nothing was signed (see the line above); run this command again when ready');
    }
    console.log('\nStep 3 of 3: update the page files from the signed program');
    if (round('publish').status !== 0) throw new Error('publish failed (see above)');
    const rel = (p) => path.relative(process.cwd(), p);
    console.log(`\n✓ Done. Send these four files to the maintainer (all public, safe to share):\n  ${rel(programFileOf(cfg.roundsDir, contest.round))}\n  ${rel(programFileOf(cfg.roundsDir, contest.round))}.sig\n  ${rel(path.resolve(BHERE, '..', '..', 'site', 'break-leeway.html'))}\n  ${rel(path.resolve(BHERE, '..', '..', 'site', 'break-leeway', `${contest.round}.json`))}\nNever send ${path.basename(keyFile)} or your passphrase: they stay on this computer.`);
  } catch (e) {
    console.error(`✕ ${String(e.message).split('\n')[0]}`);
    process.exitCode = 1;
  }
}
