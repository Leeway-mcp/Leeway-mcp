#!/usr/bin/env node
// Builds community/crew/lib/miniapp/allowancewatch.gen.mjs: leeway-mcp's allowance watchdog (server/src/allowancewatch.js),
// copied whole and byte for byte below its import lines, so Allowance Guard in the Mini App finds, reads and rates
// allowances exactly the way `leeway-mcp allowances` and the allowance alerts do (candidate tiers, live reads, assess()).
//
// Why a copy and not an import: allowancewatch.js imports viem, and on the crew host only community/node_modules is
// installed (deploy/leeway-crew: /repo is read-only, server/node_modules does not exist), so `import 'viem'` from
// server/src cannot resolve there. The copy imports viem from community/node_modules (the same pinned version family).
// leeway-mcp 1.9.1 (main today) keeps the log scan inside allowancewatch.js; from 1.10 it imports the shared scanner
// from ./logscan.js, which the copy then imports from server/src/logscan.js itself (it has no imports). Both are known.
//
//   node community/crew/scripts/sync-miniapp-allowances.mjs          rewrite the file
//   node community/crew/scripts/sync-miniapp-allowances.mjs --check  exit 1 when the file is not what this script writes
// community/crew/test/miniapp-allowances.test.mjs runs the --check form, so a change in allowancewatch.js fails the
// tests until the copy is regenerated (and looked at).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../../..');
export const OUT = path.join(ROOT, 'community/crew/lib/miniapp/allowancewatch.gen.mjs');
export const SRC = path.join(ROOT, 'server/src/allowancewatch.js');

// the import lines the source may have, and what each becomes in the copy (the logscan line from leeway-mcp 1.10 on)
export const IMPORTS = [
  ["import { encodeFunctionData, keccak256, toBytes, formatUnits, hexToString } from 'viem';", "import { encodeFunctionData, keccak256, toBytes, formatUnits, hexToString } from 'viem';"],
  ["import { classifyLogError, scanLogs } from './logscan.js';", "import { classifyLogError, scanLogs } from '../../../../server/src/logscan.js';"],
];

const PREAMBLE = `// GENERATED from server/src/allowancewatch.js by community/crew/scripts/sync-miniapp-allowances.mjs.
// Do not edit here: change leeway-mcp and regenerate. Everything below the import lines is copied byte for byte; the
// imports differ only in where they resolve from (viem from community/node_modules, logscan.js, if any, from server/src).
`;

/** The generated text for a given source text. Throws when the source's imports are not the expected ones. */
export function build(src) {
  const text = src.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const importLines = lines.map((l, i) => [l, i]).filter(([l]) => /^import\s/.test(l));
  if (!importLines.length || importLines.length > IMPORTS.length) throw new Error(`allowancewatch.js has ${importLines.length} import line(s), expected 1 to ${IMPORTS.length}: update IMPORTS in this script`);
  if (importLines[0][0] !== IMPORTS[0][0]) throw new Error(`allowancewatch.js: the first import line is not viem's: ${importLines[0][0]}`);
  const out = [...lines];
  for (const [l, i] of importLines) {
    const pair = IMPORTS.find(([from]) => from === l);
    if (!pair) throw new Error(`allowancewatch.js: unexpected import line: ${l}`);
    out[i] = pair[1];
  }
  // the source's own header comment stays (it documents the logic); the generated notice goes first
  return PREAMBLE + out.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const want = build(fs.readFileSync(SRC, 'utf8'));
  if (process.argv.includes('--check')) {
    const have = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    // a Windows checkout may carry CRLF in both files: compare the text, not the line endings
    if (have.replace(/\r\n/g, '\n') !== want.replace(/\r\n/g, '\n')) { console.error(`${path.relative(ROOT, OUT)} is out of date: run node community/crew/scripts/sync-miniapp-allowances.mjs`); process.exit(1); }
    console.log(`${path.relative(ROOT, OUT)} matches server/src/allowancewatch.js`);
  } else {
    fs.writeFileSync(OUT, want);
    console.log(`wrote ${path.relative(ROOT, OUT)} (${want.length} bytes)`);
  }
}
