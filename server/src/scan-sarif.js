// `leeway-mcp scan --repo <dir> --format sarif` / `--sarif <file>`: the report as SARIF 2.1.0, for GitHub code scanning
// and other SARIF viewers. Pure: report in, text out.
//
//   - one result per finding of severity low or above (informational notes become tool execution notifications)
//   - stable rule ids (LW001 ...) with a help link into docs/SCAN.md; a result's partialFingerprints is a hash of the
//     rule, the file and the finding's subject, never of a secret value
//   - repository-relative URIs only (uriBaseId %SRCROOT%): no absolute path of the machine that ran the scan
//   - no snippet, no region text: a secret appears only as its kind and fingerprint. Every value from the report (file
//     names and messages) is redacted as raw text first, then escaped or percent-encoded: a secret in a file name never
//     reaches a URI in an encoded form that redaction would miss
//   - file names, server names and package names come from the repository: message.text is plain text with control and
//     bidi characters replaced, brackets escaped (SARIF embedded-link syntax) and < > replaced, and no message carries
//     markdown (only the fixed rule help does)
// Deterministic: the same repository gives the same bytes (no timestamps).
import crypto from 'node:crypto';
import { RULES, RULE_BY_ID, DOCS } from './scan-analyze.js';
import { makeRedactor } from './scan-core.js';

export const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
export const SARIF_VERSION = '2.1.0';
const LEVEL = { critical: 'error', high: 'error', medium: 'warning', low: 'note' };
const PROBLEM = { critical: 'error', high: 'error', medium: 'warning', low: 'recommendation' };
export const SARIF_RULES = RULES.filter((r) => r.sev !== 'info');
const INDEX = new Map(SARIF_RULES.map((r, i) => [r.id, i]));
export const helpUri = (id) => `${DOCS}#${id.toLowerCase()}`;

/** Plain text for a SARIF message: one line, no control or bidi character, no embedded link, no HTML tag. */
export function sarifText(s) {
  return String(s)
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u200e\u200f‪-‮⁦-⁩]/g, '?')
    .replace(/\\(?=[[\]])/g, '\\\\')
    .replace(/([[\]])/g, '\\$1')
    .replace(/</g, '‹').replace(/>/g, '›');
}
/** A repository-relative path as a URI reference: each segment percent-encoded, forward slashes. */
export const sarifUri = (rel) => String(rel).split('/').map((seg) => encodeURIComponent(seg)).join('/');

const ruleObject = (r) => ({
  id: r.id,
  name: r.name,
  shortDescription: { text: r.title },
  fullDescription: { text: r.text },
  helpUri: helpUri(r.id),
  help: { text: `${r.text} What to do: ${helpUri(r.id)}`, markdown: `${r.text}\n\nWhat it means and what to do: [${r.id} in docs/SCAN.md](${helpUri(r.id)})` },
  defaultConfiguration: { level: LEVEL[r.sev] },
  properties: { tags: ['security', 'leeway', 'agent-payments'], precision: r.precision, 'security-severity': r.score, 'problem.severity': PROBLEM[r.sev] },
});

const subjectHash = (f) => crypto.createHash('sha256').update(JSON.stringify([f.ruleId, f.file, f.server ?? '', f.skill ?? '', f.name ?? '', f.fingerprint ?? '', f.secretKind ?? ''])).digest('hex').slice(0, 32);

/**
 * @param {object} report  a repository report (runRepoScan)
 * @param {{toolVersion?: string|null}} o
 * @returns {string} the SARIF document, redacted, with a final newline
 */
export function renderSarif(report, { toolVersion = null } = {}) {
  const results = [];
  const notifications = [];
  const R = makeRedactor(report._secrets ?? []);
  for (const raw of report.findings) {
    const f = { ...raw, file: raw.file == null ? raw.file : R(raw.file), title: R(raw.title), what: R(raw.what), fix: R(raw.fix), server: raw.server == null ? raw.server : R(raw.server), skill: raw.skill == null ? raw.skill : R(raw.skill), name: raw.name == null ? raw.name : R(raw.name) };
    const r = RULE_BY_ID.get(f.ruleId);
    if (!r || f.severity === 'info' || !INDEX.has(r.id) || !f.file) {
      if (['scan-incomplete', 'symlink-skipped', 'hardlink-skipped', 'too-large-skipped', 'unreadable', 'parse-error', 'skipped-folders', 'path-not-checked'].includes(f.kind)) {
        notifications.push({ level: f.kind === 'scan-incomplete' ? 'warning' : 'note', message: { text: sarifText(`${f.title}${f.file ? ` (${f.file}${f.line ? `, line ${f.line}` : ''})` : ''}: ${f.what}`) } });
      }
      continue;
    }
    const region = Number.isInteger(f.line) && f.line >= 1 ? { region: { startLine: f.line } } : {};
    results.push({
      ruleId: r.id,
      ruleIndex: INDEX.get(r.id),
      level: LEVEL[f.severity],
      message: { text: sarifText(`${f.title}. ${f.what} Fix: ${f.fix}`) },
      locations: [{ physicalLocation: { artifactLocation: { uri: sarifUri(f.file), uriBaseId: '%SRCROOT%' }, ...region } }],
      partialFingerprints: { 'leewayFindingHash/v1': subjectHash(f) },
      properties: {
        severity: f.severity,
        kind: f.kind,
        ...(f.secretKind && { secretKind: f.secretKind }),
        ...(f.fingerprint && { fingerprint: f.fingerprint }),
      },
    });
  }
  const doc = {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [{
      tool: {
        driver: {
          name: 'Leeway scan',
          fullName: 'leeway-mcp scan --repo',
          informationUri: DOCS,
          ...(toolVersion && { version: toolVersion, semanticVersion: toolVersion }),
          rules: SARIF_RULES.map(ruleObject),
        },
      },
      columnKind: 'utf16CodeUnits',
      results,
      invocations: [{ executionSuccessful: true, ...(notifications.length && { toolExecutionNotifications: notifications }) }],
      properties: { complete: report.summary.complete !== false, filesRead: report.summary.filesRead ?? null, offline: true, readOnly: true },
    }],
  };
  // ##[ is the runner's legacy command marker: written as ##[ it is the same JSON value but never a log command. The
  // values are redacted already; a 64-hex run cannot appear in the fixed parts.
  return JSON.stringify(doc, null, 2).replace(/##\[/g, '##\\u005b') + '\n';
}
