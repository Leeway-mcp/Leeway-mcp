#!/usr/bin/env node
// Builds community/crew/lib/miniapp/x402-core.gen.mjs: the x402 reading code of leeway-mcp (server/src/execute.js and
// server/src/mpp.js), copied declaration by declaration, byte for byte, so "Check before you pay" in the Mini App reads a
// 402 exactly the way x402_quote and x402_pay do (which option is paid, why one is not).
//
// Why a copy and not an import: execute.js and mpp.js import viem, and on the crew host only community/node_modules is
// installed (deploy/leeway-crew: /repo is read-only, server/node_modules does not exist), so `import 'viem'` from
// server/src cannot resolve there. execute.js also loads the whole policy engine and the ledger, which the crew service
// must not open. The declarations copied below use nothing but the names the preamble provides.
//
//   node community/crew/scripts/sync-miniapp-check.mjs          rewrite the file
//   node community/crew/scripts/sync-miniapp-check.mjs --check  exit 1 when the file is not what this script writes
// community/crew/test/miniapp-check.test.mjs runs the --check form, so a change in execute.js fails the tests until the
// copy is regenerated (and looked at).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../../..');
export const OUT = path.join(ROOT, 'community/crew/lib/miniapp/x402-core.gen.mjs');
const SRC = (f) => path.join(ROOT, 'server/src', f);

// [file, declaration names] in the order they are written out
export const PICK = [
  ['mpp.js', ['UNSAFE', 'cleanText']],
  ['execute.js', [
    'lc', 'ZERO_ADDRESS', 'x402Chain', 'unb64', 'x402VersionOf',
    'PAID_SCHEMES', 'PAYS_ONLY', 'BATCH_REFUSAL', 'AUTH_CAPTURE_REFUSAL', 'schemeRefusal',
    'readPaymentRequired', 'redirectProblem', 'redirectTarget',
    'atomicAmount', 'atomicOf', 'pinOf', 'usdOf', 'settleable', 'optionProblem', 'supportedOption',
    'noOptionReason', 'merchantText', 'schemeNet', 'X402_TEXT_NOTE', 'discard', 'NO_REQUIREMENTS',
  ]],
];

const PREAMBLE = `// GENERATED from server/src/execute.js and server/src/mpp.js by community/crew/scripts/sync-miniapp-check.mjs.
// Do not edit here: change leeway-mcp and regenerate. Every declaration below is copied byte for byte.
import { isAddress } from 'viem';
import { X402_USDC, pinSymbol, pinSchemes, pinVersions } from '../../../../server/src/data.js';
import { X402_NETWORKS, x402AssetsText } from '../../../../server/src/x402-networks.js';
import { isGatewayOption, gatewayOptionProblem } from '../../../../server/src/circle.js';
// payees.js neverAPayee (built as 1.12, first on npm in 1.14.0): the pay-tos that are never paid (burn addresses, Leeway's pinned
// contracts, pinned stablecoins, public executors). payees.js imports no package, only server/src and node: modules
import { neverAPayee } from '../../../../server/src/payees.js';
import { DEFAULT_LIMITS } from './limits.mjs';

// execute.js reads the hard cap from policy.js (\`policy as limits\`); here: leeway-mcp's default (no LEEWAY_HARD_CAP_USD)
const limits = { hardCapUsd: DEFAULT_LIMITS.hardCapUsd };
`;
const EXPORTS = 'export { cleanText, lc, x402Chain, x402VersionOf, schemeRefusal, readPaymentRequired, redirectProblem, redirectTarget, atomicAmount, atomicOf, pinOf, usdOf, settleable, optionProblem, supportedOption, noOptionReason, merchantText, X402_TEXT_NOTE, discard, NO_REQUIREMENTS, PAID_SCHEMES };\n';

/** The source text of one top-level declaration (`const`/`function`, exported or not), without its `export` keyword. */
export function declaration(text, name, file = '') {
  const lines = text.split('\n');
  const head = new RegExp(`^(export )?(const ${name} =|(async )?function ${name}\\()`);
  const i = lines.findIndex((l) => head.test(l));
  if (i < 0) throw new Error(`${file}: no top-level declaration "${name}"`);
  const first = lines[i].replace(/^export /, '');
  if (/^(async )?function /.test(first)) {
    const end = lines.findIndex((l, j) => j > i && l === '}');
    if (end < 0) throw new Error(`${file}: function ${name} has no closing brace at column 0`);
    return [first, ...lines.slice(i + 1, end + 1)].join('\n');
  }
  // a const: one line in the copied files; refuse anything that is not, so a reformatted source fails loudly
  if (!/;( \/\/.*)?$/.test(first)) throw new Error(`${file}: const ${name} is not a one-line declaration any more`);
  return first;
}

export function build() {
  const parts = [PREAMBLE];
  for (const [file, names] of PICK) {
    const text = fs.readFileSync(SRC(file), 'utf8').replace(/\r\n/g, '\n');
    parts.push(`\n// ---- server/src/${file} ----`);
    for (const n of names) parts.push(declaration(text, n, file));
  }
  parts.push('', EXPORTS);
  return parts.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const want = build();
  if (process.argv.includes('--check')) {
    const got = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : '';
    if (got !== want) { console.error(`${path.relative(ROOT, OUT)} is out of date: run node community/crew/scripts/sync-miniapp-check.mjs`); process.exit(1); }
    console.log(`${path.relative(ROOT, OUT)} is up to date`);
  } else {
    fs.writeFileSync(OUT, want);
    console.log(`wrote ${path.relative(ROOT, OUT)}`);
  }
}
