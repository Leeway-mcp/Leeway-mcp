// Copies isomorphic modules into the site so the browser runs the exact code the MCP server and Leeway Guard run:
//   server/src/onchain.js       -> site/js/onchain.js        (guard core for the playground)
//   server/src/verified-core.js -> site/js/verified-core.js  (Leeway Verified verifier for site/verify.html)
//   extension/background.js     -> site/js/guard/background.js   (Leeway Guard's decoder and verdicts, with every module
//   extension/lib/*.js          -> site/js/guard/lib/*.js         it imports, for site/sign-or-dont.html)
// `node scripts/sync-site.mjs --check` fails if any copy drifted, or if site/js/guard/ holds a file the extension does not.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const check = process.argv.includes('--check');

const copies = [];
for (const name of ['onchain.js', 'verified-core.js']) copies.push({ from: `server/src/${name}`, to: `site/js/${name}` });
// Leeway Guard: background.js and its whole lib/ folder (background.js imports from most of it; lib/ imports only lib/)
const libDir = path.join(root, 'extension', 'lib');
const guardFiles = ['background.js', ...fs.readdirSync(libDir).filter((f) => f.endsWith('.js')).sort().map((f) => `lib/${f}`)];
for (const f of guardFiles) copies.push({ from: `extension/${f}`, to: `site/js/guard/${f}` });

let bad = 0;
for (const { from, to } of copies) {
  const src = path.join(root, from);
  const dst = path.join(root, to);
  const want = `// GENERATED from ${from} by \`npm run sync-site\`. Do not edit here.\n` + fs.readFileSync(src, 'utf8');
  if (check) {
    const have = fs.existsSync(dst) ? fs.readFileSync(dst, 'utf8') : '';
    if (have !== want) { console.error(`${to} is out of date: run \`npm run sync-site\``); bad++; } else console.log(`${to} is in sync`);
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, want);
    console.log(`synced ${from} → ${to}`);
  }
}

// nothing else may sit in site/js/guard/: a module the extension dropped must not keep being served from the site
const guardDir = path.join(root, 'site', 'js', 'guard');
const wanted = new Set(guardFiles.map((f) => path.normalize(f)));
const walk = (dir, rel = '') => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), path.join(rel, e.name)) : [path.join(rel, e.name)])) : []);
for (const extra of walk(guardDir).filter((f) => !wanted.has(path.normalize(f)))) {
  const shown = `site/js/guard/${extra.replace(/\\/g, '/')}`;
  if (check) { console.error(`${shown} is not a file of extension/: run \`npm run sync-site\``); bad++; } else {
    fs.rmSync(path.join(guardDir, extra));
    console.log(`removed ${shown} (not in extension/)`);
  }
}
if (bad) process.exit(1);
