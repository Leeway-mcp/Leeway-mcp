// The templates `leeway-mcp new` copies (server/templates) must ship exactly their tracked files. Run by prepack before
// every `npm pack` / `npm publish`, and by test/new.js:
//
//   node scripts/check-templates.mjs           check; exit 1 on any problem (nothing is changed)
//   node scripts/check-templates.mjs --write   rewrite templates/manifest.json from the files git tracks
//
// The checks:
//   - templates/manifest.json lists every template of new.js TEMPLATES, and nothing else; every template folder has an
//     entry and every entry a folder
//   - each template folder holds exactly the files its manifest entry lists, with those SHA-256 values, and no
//     dot-entry, node_modules, lockfile, log or state folder (new.js readTemplate, the same code `new` runs)
//   - nothing else sits in templates/ (only manifest.json, .npmignore, README.md and the template folders)
//   - in a git checkout: every file under templates/ is tracked (an untracked or ignored file, such as a .env or a
//     state/ folder left by a demo run, stops the pack)
//   - no key, token, passphrase, webhook URL or seed phrase in any template file (secretFindings below)
// Node built-ins only, plus the BIP-39 English word list from the server's own dependencies when it is installed.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { TEMPLATES, TEMPLATES_DIR, MANIFEST_FILE, JUNK_RE, readManifest, readTemplate } from '../src/new.js';

/** Files allowed in templates/ besides the template folders. */
export const TOP_LEVEL = Object.freeze([MANIFEST_FILE, '.npmignore', 'README.md']);

/** Secret patterns: name and regular expression. A template file must match none of them. */
export const SECRET_PATTERNS = Object.freeze([
  ['32-byte hex value (private key) with 0x', /0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/],
  ['32-byte hex value (private key) without 0x', /(?<![0-9a-fA-Fx])[0-9a-fA-F]{64}(?![0-9a-fA-F])/],
  // NAME=value (an env file or a shell line), and NAME: 'value' / NAME = "value" (code); a variable as the value is fine
  ['key, token or secret (NAME=value)', /^\s*(?:export\s+)?\w*(PRIVATE_KEY|SECRET|TOKEN|API_KEY|APIKEY|ACCESS_KEY|AUTH)\w*\s*=\s*['"]?[^\s'"#]{8,}/im],
  ['key, token or secret (quoted value)', /(PRIVATE_KEY|SECRET|TOKEN|API_KEY|APIKEY|ACCESS_KEY|AUTH)\w*['"]?\s*[=:]\s*['"`][^'"`\s]{8,}['"`]/i],
  ['passphrase, password, mnemonic or seed (NAME=value)', /^\s*(?:export\s+)?\w*(PASSPHRASE|PASSWORD|PASSWD|MNEMONIC|SEED_PHRASE|SEED)\w*\s*=\s*['"]?[^\s'"#]/im],
  ['passphrase, password, mnemonic or seed (quoted value)', /(PASSPHRASE|PASSWORD|PASSWD|MNEMONIC|SEED_PHRASE|SEED)\w*['"]?\s*[=:]\s*['"`][^'"`]{3,}['"`]/i],
  ['agent key assignment', /LEEWAY_AGENT_KEY\s*[=:]\s*['"]?0x/i],
  ['Stripe key', /\b[rsp]k_(live|test)_[A-Za-z0-9]{8,}/],
  ['OpenAI / Anthropic style key', /\bsk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}/],
  ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})/],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['AWS access key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Telegram bot token', /\b\d{6,12}:[A-Za-z0-9_-]{30,}/],
  ['webhook URL', /(hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/webhooks\/|webhook\.office\.com\/|hooks\.zapier\.com\/)/i],
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
]);

/** The BIP-39 English word list (a Set), or null when @scure/bip39 is not installed. */
export async function loadWordlist() {
  for (const spec of ['@scure/bip39/wordlists/english', '@scure/bip39/wordlists/english.js']) {
    try {
      const m = await import(spec);
      const list = m.wordlist ?? m.default?.wordlist ?? m.default;
      if (Array.isArray(list) && list.length === 2048) return new Set(list);
    } catch { /* next */ }
  }
  return null;
}

/** The longest run of BIP-39 words separated only by spaces / commas / newlines (12 or more reads as a seed phrase). */
export function longestWordRun(text, words) {
  if (!words) return 0;
  let best = 0, run = 0;
  for (const tok of String(text).split(/([A-Za-z]+)/)) {
    if (!tok) continue;
    if (/^[A-Za-z]+$/.test(tok)) { if (words.has(tok.toLowerCase())) { run++; best = Math.max(best, run); } else run = 0; } else if (!/^[\s,"'`]+$/.test(tok)) run = 0;
  }
  return best;
}

/** Names of the secret patterns `text` matches, plus 'seed phrase' for 12 or more BIP-39 words in a row. */
export function secretFindings(text, words = null) {
  const out = SECRET_PATTERNS.filter(([, re]) => re.test(text)).map(([n]) => n);
  if (longestWordRun(text, words) >= 12) out.push('seed phrase (12 or more BIP-39 words in a row)');
  return out;
}

/** Every file and folder under `dir`, raw (dot-entries, node_modules, links included): relative, forward slashes. */
function rawTree(dir) {
  const out = [];
  const walk = (abs, rel) => { for (const n of fs.readdirSync(abs).sort()) { const a = path.join(abs, n), r = rel ? `${rel}/${n}` : n; const st = fs.lstatSync(a); if (st.isDirectory() && !st.isSymbolicLink()) { out.push(`${r}/`); walk(a, r); } else out.push(r); } };
  walk(dir, '');
  return out;
}

/** The files git tracks under `dir` (relative to it, forward slashes), or null outside a git checkout. */
function gitTracked(dir) {
  const inside = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dir, encoding: 'utf8', windowsHide: true });
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') return null;
  const r = spawnSync('git', ['ls-files', '-z', '--full-name', '--', '.'], { cwd: dir, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  const prefix = spawnSync('git', ['rev-parse', '--show-prefix'], { cwd: dir, encoding: 'utf8', windowsHide: true }).stdout.trim();
  return r.stdout.split('\0').filter(Boolean).map((f) => (f.startsWith(prefix) ? f.slice(prefix.length) : f));
}

/** All problems with the templates under `dir` (empty: fine). */
export async function checkTemplates(dir = TEMPLATES_DIR, { templates = TEMPLATES, git = true } = {}) {
  const problems = [];
  let manifest = {};
  try { manifest = readManifest(dir); } catch (e) { return [e.message]; }
  const names = Object.keys(templates).sort();
  const folders = fs.readdirSync(dir).filter((n) => fs.lstatSync(path.join(dir, n)).isDirectory()).sort();
  if (JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(names)) problems.push(`${MANIFEST_FILE} lists ${Object.keys(manifest).sort().join(', ') || 'nothing'}; new.js ships ${names.join(', ')}`);
  if (JSON.stringify(folders) !== JSON.stringify(names)) problems.push(`template folders ${folders.join(', ')} differ from new.js TEMPLATES ${names.join(', ')}`);
  for (const n of fs.readdirSync(dir)) if (!TOP_LEVEL.includes(n) && !names.includes(n)) problems.push(`templates/${n} is not a template, ${MANIFEST_FILE}, .npmignore or README.md`);
  const words = await loadWordlist();
  for (const name of names.filter((n) => folders.includes(n))) {
    const tdir = path.join(dir, name);
    try { readTemplate(tdir, manifest[name]); } catch (e) { problems.push(`${name}: ${e.message}`); }
    for (const r of rawTree(tdir)) {
      if (r.split('/').some((p) => p && JUNK_RE.test(p))) problems.push(`${name}/${r}: never belongs in a template`);
      if (r.endsWith('/')) continue;
      const a = path.join(tdir, ...r.split('/'));
      if (!fs.lstatSync(a).isFile()) continue;
      const found = secretFindings(fs.readFileSync(a, 'utf8'), words);
      if (found.length) problems.push(`${name}/${r}: looks like a secret (${found.join('; ')})`);
    }
  }
  if (git) {
    const tracked = gitTracked(dir);
    if (tracked) {
      const t = new Set(tracked);
      for (const r of rawTree(dir).filter((x) => !x.endsWith('/'))) if (!t.has(r)) problems.push(`templates/${r} is not tracked by git (untracked or ignored): it would ship in the package`);
    }
  }
  return [...new Set(problems)];
}

/** Rewrite templates/manifest.json from the files git tracks in each template folder. */
export function writeManifest(dir = TEMPLATES_DIR, templates = TEMPLATES) {
  const tracked = gitTracked(dir);
  if (!tracked) throw new Error('--write needs a git checkout (the manifest lists tracked files only)');
  const out = {};
  for (const name of Object.keys(templates).sort()) {
    const files = tracked.filter((f) => f.startsWith(`${name}/`)).map((f) => f.slice(name.length + 1)).sort();
    out[name] = Object.fromEntries(files.map((r) => [r, sha256File(path.join(dir, name, ...r.split('/')))]));
  }
  fs.writeFileSync(path.join(dir, MANIFEST_FILE), JSON.stringify(out, null, 2) + '\n');
  return out;
}

const sha256File = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes('--write')) {
    const m = writeManifest();
    console.error(`check-templates: wrote ${MANIFEST_FILE} (${Object.entries(m).map(([n, f]) => `${n}: ${Object.keys(f).length} files`).join(', ')})`);
  }
  const problems = await checkTemplates();
  if (problems.length) {
    console.error(`check-templates: ${problems.length} problem(s), the package must not be built:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exit(1);
  }
  console.error(`check-templates: ${Object.keys(TEMPLATES).join(', ')} ship exactly their tracked files`); // stderr: keeps `npm pack --json` clean
}
