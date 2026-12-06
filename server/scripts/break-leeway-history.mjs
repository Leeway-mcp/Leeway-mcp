#!/usr/bin/env node
// History rules for community/bounty/rounds/ (Break Leeway rounds), run by check-site-claims.mjs: the signed files are
// compared with the same folder at a base revision (the target branch in CI, default origin/main), so a change that is
// valid on its own but rewrites history fails. Allowed changes, per round:
//   program     absent -> present; undated -> dated with nothing else changed; a dated program never changes
//   scoreboard  absent -> seq 1 (prevManifest zero, no reason); then seq + 1 with prevManifest = the base manifest; after a
//               final, only a superseding final with a reason, and only while no winners manifest exists at the base
//   winners     absent -> present; then frozen, except a reissue that names the base manifest in meta.voids while the
//               payout journal has no confirmed transfer (at the base or now)
//   nothing is ever deleted (documents or their .sig)
// Usage: node server/scripts/break-leeway-history.mjs [--base <rev>|none]   (exit 1 on a violation)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonical, hasWindow } from './break-leeway-claims.mjs';

const ROUNDS = 'community/bounty/rounds';
const GENESIS = '0'.repeat(64);
const git = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const confirmed = (text) => String(text || '').split('\n').filter(Boolean).map(parse).filter((e) => e && e.status === 'confirmed');
/** Same rule as community/bounty/lib.mjs programReplaceProblem. */
const replaceProblem = (cur, next) => {
  if (cur.manifest === next.manifest) return null;
  if (hasWindow(cur)) return 'a signed program with dates never changes';
  if (!hasWindow(next)) return 'an undated program is replaced only by the same program with dates';
  const keep = (d) => canonical({ ...d, start: null, end: null, manifest: null });
  return keep(cur) === keep(next) ? null : 'the replacement changes more than the dates';
};

/** Files of rounds/ at `base` ({ name: text }), or null when the revision cannot be resolved. 'none' / all zeros: empty. */
export function filesAt(root, base) {
  if (base === 'none' || /^0+$/.test(String(base))) return {};
  try { git(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]); } catch { return null; }
  const out = {};
  const names = git(root, ['ls-tree', '-r', '--name-only', base, '--', `${ROUNDS}/`]).split('\n').filter(Boolean);
  for (const n of names) out[path.posix.basename(n)] = git(root, ['show', `${base}:${n}`]);
  return out;
}
const journalAt = (root, base, id) => { if (base === 'none' || /^0+$/.test(String(base))) return ''; try { return git(root, ['show', `${base}:community/rewards/payouts/security-round-${id}.jsonl`]); } catch { return ''; } };

/**
 * [{ name, ok, extra }] for the history of community/bounty/rounds/ since `base`. `clock` (ms) is the check's clock: a program
 * that gains its dates must start in the future, and a new scoreboard cannot be dated in the future.
 */
export function checkRoundHistory(root, base = 'origin/main', { clock = Date.now() } = {}) {
  const out = [];
  const check = (name, ok, extra = '') => out.push({ name, ok: Boolean(ok), extra });
  const was = filesAt(root, base);
  if (was === null) { check(`break-leeway history: base revision ${base} is available (fetch it, or pass --base <rev>)`, false, 'not found'); return out; }
  const dir = path.join(root, ROUNDS);
  const now = {};
  for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) now[n] = fs.readFileSync(path.join(dir, n), 'utf8');
  const problems = [];
  for (const n of Object.keys(was)) if (!(n in now)) problems.push(`${n} was deleted`);
  const docs = (files) => Object.entries(files).map(([n, t]) => [/^(round-\d+)(-program|-scoreboard)?\.json$/.exec(n), t]).filter(([m]) => m);
  const ids = new Set([...docs(was), ...docs(now)].map(([m]) => m[1]));
  for (const id of ids) {
    const get = (files, suffix) => parse(files[`${id}${suffix}.json`] ?? 'null');
    const paidBefore = confirmed(journalAt(root, base, id)).length > 0;
    let paidNow = false;
    try { paidNow = confirmed(fs.readFileSync(path.join(root, 'community', 'rewards', 'payouts', `security-round-${id}.jsonl`), 'utf8')).length > 0; } catch { paidNow = false; }
    const [p0, p1] = [get(was, '-program'), get(now, '-program')];
    if (p0 && p1) { const why = replaceProblem(p0, p1); if (why) problems.push(`${id}-program.json: ${why}`); }
    if (p1 && hasWindow(p1) && !(p0 && hasWindow(p0)) && !(Date.parse(p1.start) > clock)) problems.push(`${id}-program.json: the window it adds starts ${p1.start}, not in the future (no retroactive round)`);
    const [b0, b1] = [get(was, '-scoreboard'), get(now, '-scoreboard')];
    if (!b0 && b1 && (b1.seq !== 1 || b1.prevManifest !== GENESIS || (b1.reason ?? null) !== null)) problems.push(`${id}-scoreboard.json: the first committed scoreboard has seq 1, prevManifest zero and no reason`);
    if (b0 && b1 && b0.manifest !== b1.manifest) {
      if (b1.seq !== b0.seq + 1 || b1.prevManifest !== b0.manifest) problems.push(`${id}-scoreboard.json: seq ${b1.seq} does not follow seq ${b0.seq} of the base (replayed or skipped update)`);
      if (b0.final && !(b1.final && typeof b1.reason === 'string' && b1.reason.trim())) problems.push(`${id}-scoreboard.json: the base scoreboard is final; only a superseding final with a reason follows it`);
      if (b0.final && get(was, '')) problems.push(`${id}-scoreboard.json: a winners manifest exists at the base, so the final scoreboard is frozen`);
    }
    if (b1 && (!b0 || b0.manifest !== b1.manifest) && !(Date.parse(b1.updatedAt) <= clock + 5 * 60 * 1000)) problems.push(`${id}-scoreboard.json: dated ${b1.updatedAt}, in the future`);
    const [w0, w1] = [get(was, ''), get(now, '')];
    if (w0 && w1 && w0.manifest !== w1.manifest) {
      if (w1.meta?.voids !== w0.manifest) problems.push(`${id}.json: a signed winners manifest is frozen (a reissue names the voided manifest in meta.voids)`);
      else if (paidBefore || paidNow) problems.push(`${id}.json: the payout journal has a confirmed transfer, so the manifest can no longer be voided`);
    }
  }
  check(`break-leeway history: community/bounty/rounds/ changes since ${base} follow the rules (no deletion, no replay, frozen files stay frozen)`, problems.length === 0, problems.join('; '));
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--base');
  const base = i > 0 ? process.argv[i + 1] : 'origin/main';
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const res = checkRoundHistory(root, base);
  for (const r of res) console.log(`${r.ok ? '✓' : '✕'} ${r.name}${r.extra ? `  · ${r.extra}` : ''}`);
  process.exit(res.every((r) => r.ok) ? 0 : 1);
}
