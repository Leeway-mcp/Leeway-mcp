#!/usr/bin/env node
// Exports the treasury's leeway-mcp proof ledger as the public file the site renders.
//   node community/treasury/export.mjs <path/to/ledger.jsonl> [--out site/treasury/ledger.json] [--strict] [--dry-run]
// - refuses (exit 1, nothing written) when the ledger does not verify;
// - publishes each entry exactly as leeway-mcp hashed it, so the chain stays verifiable in the browser;
// - an entry with an unknown field or a memo that looks like a secret is published as a redacted stub
//   (seq, prev, hash only). --strict refuses instead. Each redaction is listed so the owner can review it.
// See docs/TREASURY.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonl, buildExport } from './lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const src = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--out');
if (!src || argv.includes('--help')) {
  console.error('usage: node community/treasury/export.mjs <ledger.jsonl> [--out site/treasury/ledger.json] [--strict] [--dry-run]');
  console.error(`  leeway-mcp keeps its ledger at ${path.join(os.homedir(), '.leeway-mcp', 'ledger.jsonl')} unless LEEWAY_LEDGER_LOG says otherwise`);
  process.exit(src ? 0 : 1);
}
const out = opt('out') || path.join(root, 'site', 'treasury', 'ledger.json');

let text;
try { text = fs.readFileSync(src, 'utf8'); } catch (e) { console.error(`cannot read ${src}: ${e.message}`); process.exit(1); }
let res;
try { res = buildExport(parseJsonl(text), { strict: argv.includes('--strict') }); } catch (e) { console.error(`refused: ${e.message}`); process.exit(1); }

const { doc, redactions } = res;
for (const r of redactions) console.warn(`redacted seq ${r.seq}: ${r.reason}`);
if (argv.includes('--dry-run')) console.log(`dry run: ${doc.count} entries, ${doc.redacted} redacted, head ${doc.head}`);
else {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
  console.log(`${doc.count} entries (${doc.redacted} redacted) · head ${doc.head.slice(0, 16)}… → ${path.relative(root, out) || out}`);
}
