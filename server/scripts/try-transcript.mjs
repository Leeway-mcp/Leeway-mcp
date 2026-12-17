#!/usr/bin/env node
// Records the transcript that site/try.html replays: one real `leeway-mcp try --yes --json` run and one real
// `leeway-mcp try --no --json` run (docs/TRY.md), saved together as site/try/transcript.json. Nothing in that file is
// written by hand: every string the page shows comes from these two runs.
//
// The runs go through the CLI (index.js -> trylaunch.js -> try.js), so the demo starts with its allow-listed
// environment and its own throwaway folder. This script only chooses the temp directory (a fresh folder under
// os.tmpdir(), removed afterwards) and then shows that directory as /tmp in the saved file, so no local path is
// published. Approval ids, times, hashes and the agent's address are kept as the run printed them.
//
//   node scripts/try-transcript.mjs           record both runs and write site/try/transcript.json
//   node scripts/try-transcript.mjs --check   record both runs and fail if the committed file differs from them,
//                                             after normalising what changes on every run (ids, times, hashes, the
//                                             random agent address, temp folder names, elapsed time, the minutes
//                                             in the session recap's item list)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TRANSCRIPT_FILE = path.resolve(serverDir, '..', 'site', 'try', 'transcript.json');
export const DECISIONS = { approve: '--yes', deny: '--no' };

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mapStrings = (v, f) => (typeof v === 'string' ? f(v) : Array.isArray(v) ? v.map((x) => mapStrings(x, f))
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)])) : v);

// the temp directory the run used, shown as /tmp (forward slashes for the rest of the path)
export function publicPaths(transcript, tmp) {
  const forms = [...new Set([tmp, tmp.replace(/\\/g, '/'), fs.realpathSync.native(tmp), fs.realpathSync.native(tmp).replace(/\\/g, '/')])];
  const re = new RegExp(`(?:${forms.map(escapeRe).join('|')})((?:[\\\\/][A-Za-z0-9._-]+)*)`, 'gi');
  return mapStrings(transcript, (s) => s.replace(re, (_, rest) => `/tmp${rest.replace(/\\/g, '/')}`));
}

// one real run of `leeway-mcp try <flag> --json`
export function record(decision) {
  const flag = DECISIONS[decision];
  if (!flag) throw new Error(`unknown decision ${decision}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-try-rec-'));
  try {
    const env = { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp };
    const r = spawnSync(process.execPath, ['src/index.js', 'try', flag, '--json'], { cwd: serverDir, env, encoding: 'utf8', timeout: 120_000 });
    if (r.status !== 0) throw new Error(`leeway-mcp try ${flag} --json exited with ${r.status ?? r.signal}: ${r.stderr || r.error?.message || ''}`);
    const t = JSON.parse(r.stdout);
    if (t.decision !== decision) throw new Error(`leeway-mcp try ${flag} recorded decision ${t.decision}`);
    return publicPaths(t, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

export function buildDoc(runs) {
  return {
    replay: {
      of: 'leeway-mcp try',
      commands: Object.fromEntries(Object.entries(DECISIONS).map(([d, f]) => [d, `leeway-mcp try ${f} --json`])),
      paths: 'the run\'s temp directory is shown as /tmp',
      regenerate: 'node server/scripts/try-transcript.mjs (checked in npm test by test/try-page.js)',
    },
    runs,
  };
}

export const recordDoc = () => buildDoc({ approve: record('approve'), deny: record('deny') });

// The item list of a session recap line ("Bought under S…: 10 payments, $2.50 in all · last 9, newest first (UTC):
// news.example $0.25 14:33 ×9; +1 more", sessiontext.js recapText) carries the UTC minute of each payment, and the demo's
// ten covered calls can cross a minute boundary (one run reads "… 14:33 ×9", another "… 14:33 ×3; … 14:32 ×6"). The list
// is compared as the items it names in order, each merchant and amount with its count and no minute; the head (payment
// count and total, how many listed) and the "+N more" tail are compared as they are.
export function stableRecapList(list) {
  const runs = [];
  for (const item of list.split('; ')) {
    const m = /^(.*?) (\$\S+)(?: (?:\d\d-\d\d )?\d\d:\d\d)?(?: ×(\d+))?$/.exec(item);
    const t = m ? `${m[1]} ${m[2]} <hh:mm>` : item, k = m?.[3] ? Number(m[3]) : 1;
    if (runs.at(-1)?.t === t) runs.at(-1).k += k; else runs.push({ t, k });
  }
  return runs.map((r) => `${r.t} ×${r.k}`).join('; ');
}
const recapLine = (x) => (x.startsWith('Bought under ') ? x.replace(/( newest first \(UTC\): )(.*?)((?:; \+\d+ more)?)$/, (_, a, list, tail) => `${a}${stableRecapList(list)}${tail}`) : x);

// What changes on every run, replaced by placeholders numbered in order of appearance (per run, so the two runs and a
// fresh recording line up): approval and session ids, 64-hex hashes and their 16-hex prefixes, ISO times, dates, "HH:MM UTC",
// the minutes in a session recap's item list (stableRecapList), the agent address (a key made for each run), temp
// folder names and elapsed_ms.
export function normalise(doc) {
  const out = structuredClone(doc);
  for (const [name, run] of Object.entries(out.runs ?? {})) {
    const payers = new Set();
    (function walk(v) { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === 'payer' && typeof x === 'string') payers.add(x); else walk(x); } })(run);
    const maps = { id: new Map(), hash: new Map(), hex: new Map(), addr: new Map() };
    const tok = (kind, v) => { const m = maps[kind]; if (!m.has(v)) m.set(v, m.size + 1); return `<${kind}${m.get(v)}>`; };
    const s = (str) => {
      let x = recapLine(str);
      for (const p of payers) x = x.split(p).join(tok('addr', p));
      x = x.replace(/\b[0-9a-f]{64}\b/g, (h) => tok('hash', h));
      x = x.replace(/\b[0-9a-f]{16}\b/g, (h) => { for (const full of maps.hash.keys()) if (full.startsWith(h)) return `${tok('hash', full)}:16`; return tok('hex', h); });
      x = x.replace(/\bS([0-9A-F]{16})\b/g, (_, h) => `S${tok('id', h)}`); // budget session ids
      x = x.replace(/\b[0-9A-F]{16}\b/g, (h) => tok('id', h));
      x = x.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<time>').replace(/\b\d{4}-\d\d-\d\d\b/g, '<date>').replace(/\b\d\d:\d\d UTC\b/g, '<hh:mm> UTC');
      return x.replace(/leeway-try-[A-Za-z0-9]{6}/g, 'leeway-try-<tmp>');
    };
    // hashes first, in document order, so a 16-hex prefix printed before its full hash still maps to it
    (function seed(v) { if (typeof v === 'string') { for (const h of v.match(/\b[0-9a-f]{64}\b/g) ?? []) tok('hash', h); } else if (v && typeof v === 'object') Object.values(v).forEach(seed); })(run);
    const n = mapStrings(run, s);
    if (typeof n.elapsed_ms === 'number') n.elapsed_ms = 0;
    out.runs[name] = n;
  }
  return out;
}

// first difference between two values, as a path, or null
export function firstDiff(a, b, p = '') {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object' || Array.isArray(a) !== Array.isArray(b)) return { path: p || '(root)', a, b };
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  for (const k of keys) { const d = firstDiff(a[k], b[k], `${p}.${k}`); if (d) return d; }
  return null;
}

export function checkSync(committed, fresh) {
  return firstDiff(normalise(committed), normalise(fresh));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const fresh = recordDoc();
  if (process.argv.includes('--check')) {
    const committed = JSON.parse(fs.readFileSync(TRANSCRIPT_FILE, 'utf8'));
    const d = checkSync(committed, fresh);
    if (d) {
      console.error(`site/try/transcript.json is out of date at ${d.path}:\n  committed ${JSON.stringify(d.a)?.slice(0, 200)}\n  fresh run ${JSON.stringify(d.b)?.slice(0, 200)}\nrun: node scripts/try-transcript.mjs`);
      process.exit(1);
    }
    console.log('site/try/transcript.json matches a fresh `leeway-mcp try --yes/--no --json` run');
  } else {
    fs.mkdirSync(path.dirname(TRANSCRIPT_FILE), { recursive: true });
    fs.writeFileSync(TRANSCRIPT_FILE, JSON.stringify(fresh, null, 1) + '\n');
    console.log(`wrote ${path.relative(path.resolve(serverDir, '..'), TRANSCRIPT_FILE)} (approve and deny runs)`);
  }
}
