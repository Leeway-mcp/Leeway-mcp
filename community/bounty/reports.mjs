#!/usr/bin/env node
// Break Leeway: the public list of every report of a round (site/break-leeway/<round>-reports.json), built from a PRIVATE
// source that only the maintainers hold (default data/<round>.reports.source.json, gitignored). Holds no key, sends nothing.
//
//   node bounty/reports.mjs build [--source <private source.json>] [--round round-1]
//
// Disclosure rule (docs/BREAK_LEEWAY.md sections 4 and 7): a report whose bug is still open in the latest leeway-mcp release
// on npm is published as a withheld row: number, time, hunter, verdict, severity, points, duplicate link and status, and
// nothing else (no summary, no component, no fix version, no advisory). A row is public when it is
//   - valid or partial with `fixedIn` at or before `latestRelease` (the release with the complete fix is on npm),
//   - a duplicate of a public row,
//   - not a bug (invalid), or out of scope with `openExploit: false`.
// Disclosing a row after a release is one line in the source: its "fixedIn" (or "openExploit": false), with "latestRelease"
// moved once the release is on npm. Points are published only once the round has a signed scoreboard, and must add up to
// it per hunter; the claims check (server/scripts/break-leeway-claims.mjs reportsProblems) enforces all of this in CI.
//
// Source format: { id, latestRelease, reports: [{ n, advisory, advisoryPublished, reportedAt, handle, inWindow, component,
// summary, verdict, severity, points, duplicateOf, fixedIn, openExploit? }] } (summaries are ours, neutral, never the
// reporter's text).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPORTS_KIND, readRoundFiles, reportsProblems, semverCmp } from '../../server/scripts/break-leeway-claims.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SEMVER = /^\d+\.\d+\.\d+$/;

/** Whether a source row may be shown in full, given the rows by number and the latest npm release. */
function disclosable(r, byN, latest, seen = new Set()) {
  if (r.verdict === 'invalid') return r.withhold !== true;
  if (r.verdict === 'out-of-scope') return r.openExploit === false;
  if (r.verdict === 'duplicate') {
    const o = byN.get(r.duplicateOf);
    if (!o || seen.has(r.n)) return false;
    return disclosable(o, byN, latest, new Set([...seen, r.n]));
  }
  return typeof r.fixedIn === 'string' && SEMVER.test(r.fixedIn) && semverCmp(r.fixedIn, latest) <= 0;
}
const rootOf = (r, byN) => { let o = r; const seen = new Set(); while (o?.verdict === 'duplicate' && !seen.has(o.n)) { seen.add(o.n); o = byN.get(o.duplicateOf); } return o ?? r; };

/**
 * The public reports file from the private source. `scoreboard`: the signed scoreboard of the round or null (points are
 * then withheld). Throws when the points do not add up to it, or the result breaks a claims rule. Pure.
 */
export function buildReports(source, { scoreboard = null, program = null, serverVersion = null } = {}) {
  const latest = String(source?.latestRelease ?? '');
  if (!SEMVER.test(latest)) throw new Error('source: latestRelease must be the x.y.z of the latest leeway-mcp release on npm');
  const rows = [...(source.reports || [])].sort((a, b) => a.n - b.n);
  const byN = new Map(rows.map((r) => [r.n, r]));
  const reports = rows.map((r) => {
    const show = disclosable(r, byN, latest);
    const base = rootOf(r, byN);
    const fixed = ['valid', 'partial', 'duplicate'].includes(r.verdict) && typeof base.fixedIn === 'string' && SEMVER.test(base.fixedIn) && semverCmp(base.fixedIn, latest) <= 0;
    const status = r.verdict === 'invalid' ? 'not-a-bug' : r.verdict === 'out-of-scope' ? 'out-of-scope' : fixed ? 'fixed' : 'fix-in-progress';
    return {
      n: r.n, reportedAt: r.reportedAt, handle: r.handle, inWindow: r.inWindow === true, public: show,
      component: show ? base.component : null,
      summary: show ? (r.verdict === 'duplicate' ? `Same root cause as report ${String(r.duplicateOf).padStart(2, '0')}.` : r.summary) : null,
      verdict: r.verdict, severity: r.severity, points: scoreboard ? Number(r.points) || 0 : null,
      duplicateOf: r.verdict === 'duplicate' ? r.duplicateOf : null, status,
      fixedIn: show && r.verdict !== 'invalid' && typeof base.fixedIn === 'string' ? base.fixedIn : null,
      advisory: show && r.advisoryPublished === true ? r.advisory : null,
    };
  });
  const doc = { kind: REPORTS_KIND, id: String(source.id), latestRelease: latest, scoreboardManifest: scoreboard?.manifest ?? null, reports };
  const errs = reportsProblems(doc, { id: doc.id, program, scoreboard, serverVersion });
  if (errs.length) throw new Error(`the reports file would break the claims check: ${errs.slice(0, 5).join('; ')}`);
  return doc;
}

/** Fixed key order, one report per line block: easy to read in a diff. */
export const reportsJson = (doc) => `${JSON.stringify(doc, ['kind', 'id', 'latestRelease', 'scoreboardManifest', 'reports', 'n', 'reportedAt', 'handle', 'inWindow', 'public', 'component', 'summary', 'verdict', 'severity', 'points', 'duplicateOf', 'status', 'fixedIn', 'advisory'], 2)}\n`;

const isMain = () => { try { return path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url); } catch { return false; } };
if (isMain()) {
  try {
    const argv = process.argv.slice(2);
    const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
    if (argv[0] !== 'build') { console.error('usage: node bounty/reports.mjs build [--source <private source.json>] [--round round-1]'); process.exit(2); }
    const id = opt('round', 'round-1');
    if (!/^round-[1-9]\d{0,3}$/.test(id)) throw new Error('--round must be round-<n>');
    const sourceFile = path.resolve(opt('source', path.join(HERE, 'data', `${id}.reports.source.json`)));
    if (!fs.existsSync(sourceFile)) throw new Error(`no private source at ${sourceFile}`);
    const source = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
    if (source.id !== id) throw new Error(`${sourceFile} is the source of ${source.id}, not ${id}`);
    const files = readRoundFiles(ROOT);
    if (files.problems.length) throw new Error(`community/bounty/rounds/ does not verify: ${files.problems.join('; ')}`);
    const serverVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'package.json'), 'utf8')).version;
    const doc = buildReports(source, { scoreboard: files.scoreboards.get(id) ?? null, program: files.programs.get(id) ?? null, serverVersion });
    const out = path.join(ROOT, 'site', 'break-leeway', `${id}-reports.json`);
    fs.writeFileSync(out, reportsJson(doc));
    const shown = doc.reports.filter((r) => r.public).length;
    console.log(`✓ ${id}: ${doc.reports.length} reports, ${shown} public, ${doc.reports.length - shown} withheld until their fix is on npm (latest ${doc.latestRelease}); points ${doc.scoreboardManifest ? `from signed scoreboard ${doc.scoreboardManifest.slice(0, 12)}…` : 'withheld (no signed scoreboard yet)'} → ${out}`);
  } catch (e) {
    console.error(`✕ ${String(e.message).split('\n')[0]}`);
    process.exit(1);
  }
}
