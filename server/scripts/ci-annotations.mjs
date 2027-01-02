// GitHub Actions annotations for a failed `npm test` step (scripts/run-tests.mjs). Check-run annotations can be read
// through the public API without admin rights, while job logs cannot, so a red run names the suite and its failing checks.
// What goes in an annotation: the step's command, its exit code, its duration and lines of the suite's own output. Every
// environment value of 8 or more characters is masked by name, and so are token-like strings and 64-hex-digit values.
// Control characters are removed, and each line is cut to a safe length.

const MAX_LINES = 20;
const MAX_LINE = 300;
const FAILURE = /✕|\bnot ok\b|\b(?:[A-Z][a-z]+)?Error\b|\bfailed\b|\bERR_[A-Z_]+/;

// GitHub's workflow-command escaping: message data escapes % \r \n; property values (title) also escape : and ,
const escapeData = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProperty = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

const TOKENS = [
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[token]'],
  [/\bnpm_[A-Za-z0-9]{20,}/g, '[token]'],
  [/\blwa_[A-Za-z0-9_-]{16,}/g, 'lwa_[redacted]'],
  [/\b\d{6,}:[A-Za-z0-9_-]{30,}/g, '[bot token]'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]*@/gi, '$1[redacted]@'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[private key]'],
  [/\b(0x)?[0-9a-fA-F]{64}\b/g, '[64 hex]'],
];

/** A function that masks every value of `env` (8+ characters, longest first) by its name, then token-like strings. */
export function makeMasker(env = process.env) {
  const values = Object.entries(env)
    .filter(([, v]) => typeof v === 'string' && v.length >= 8)
    .sort((a, b) => b[1].length - a[1].length);
  return (text) => {
    let s = String(text ?? '');
    for (const [k, v] of values) if (s.includes(v)) s = s.split(v).join(`[env:${k}]`);
    for (const [re, to] of TOKENS) s = s.replace(re, to);
    return s;
  };
}

// printable text: no control characters (ESC sequences included), no bidi or zero-width characters
const printable = (s) => String(s)
  .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ')
  .trimEnd();

/** The failing lines of a suite's output: the lines that mark a failure, else its last lines; at most MAX_LINES. */
export function failingLines(output) {
  const lines = String(output ?? '').split(/\r?\n/).map(printable).filter((l) => l.trim());
  const marked = lines.filter((l) => FAILURE.test(l));
  return (marked.length ? marked : lines.slice(-MAX_LINES)).slice(0, MAX_LINES);
}

/**
 * The annotation lines for a failed step, or [] unless `env.GITHUB_ACTIONS` is 'true'.
 * { n, total, step, code, seconds, output, env }
 */
export function failureAnnotations({ n, total, step, code, seconds, output = '', env = process.env }) {
  if (env.GITHUB_ACTIONS !== 'true') return [];
  const mask = makeMasker(env);
  const cut = (s) => (s.length > MAX_LINE ? `${s.slice(0, MAX_LINE - 1)}…` : s);
  const head = cut(printable(mask(`step ${n}/${total} ${step} exited ${code} after ${seconds}s`)));
  const out = [`::error title=${escapeProperty('npm test step failed')}::${escapeData(head)}`];
  for (const l of failingLines(output)) out.push(`::error title=${escapeProperty(`step ${n}`)}::${escapeData(cut(printable(mask(l))))}`);
  return out;
}
