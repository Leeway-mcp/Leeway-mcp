// Copies isomorphic server modules into the site so the browser runs the exact code the MCP server runs:
//   server/src/onchain.js       -> site/js/onchain.js        (guard core for the playground)
//   server/src/verified-core.js -> site/js/verified-core.js  (Leeway Verified verifier for site/verify.html)
// `node scripts/sync-site.mjs --check` fails if they drifted.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let bad = 0;
for (const name of ['onchain.js', 'verified-core.js']) {
  const src = path.join(root, 'server', 'src', name);
  const dst = path.join(root, 'site', 'js', name);
  const want = `// GENERATED from server/src/${name} by \`npm run sync-site\`. Do not edit here.\n` + fs.readFileSync(src, 'utf8');
  if (process.argv.includes('--check')) {
    const have = fs.existsSync(dst) ? fs.readFileSync(dst, 'utf8') : '';
    if (have !== want) { console.error(`site/js/${name} is out of date: run \`npm run sync-site\``); bad++; } else console.log(`site/js/${name} is in sync`);
  } else {
    fs.writeFileSync(dst, want);
    console.log(`synced ${path.relative(root, src)} → ${path.relative(root, dst)}`);
  }
}
if (bad) process.exit(1);
