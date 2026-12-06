// Copies the isomorphic parts of the server into the extension, so Leeway Guard makes exactly the same decisions as the
// MCP server, from the same code and the same data:
//   server/src/onchain.js                 → extension/lib/onchain.js          the simulation and risk core
//   server/src/verified-core.js           → extension/lib/verified-core.js    the Leeway Verified verifier (badge check)
//   server/src/sanctions-ofac-sdn.json    → extension/lib/sanctions-list.js   the bundled OFAC SDN address list, as a module
// `node scripts/sync-core.mjs --check` fails if any copy has drifted. Node built-ins only.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = (f) => path.join(root, 'server', 'src', f);
const dst = (f) => path.join(root, 'extension', 'lib', f);
const header = (from) => `// GENERATED from server/src/${from} by extension/scripts/sync-core.mjs. Do not edit here.\n`;

/** The bundled sanctions list as an ES module: addresses lower-case and deduplicated, with the list's pin and digests. */
function sanctionsModule() {
  const d = JSON.parse(fs.readFileSync(src('sanctions-ofac-sdn.json'), 'utf8'));
  const addresses = [...new Set(d.addresses.map((x) => String(typeof x === 'string' ? x : x?.address ?? '').toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)))].sort();
  const digest = crypto.createHash('sha256').update(addresses.join('\n')).digest('hex');
  if (d.count != null && d.count !== addresses.length) throw new Error(`sanctions list: "count" says ${d.count}, the file lists ${addresses.length} addresses`);
  if (d.addresses_sha256 && d.addresses_sha256 !== digest) throw new Error('sanctions list: "addresses_sha256" does not match the addresses');
  const list = { format: d.format, list: d.list, list_date: d.list_date, url: d.url ?? null, sha256: d.sha256 ?? null, count: addresses.length, addresses_sha256: digest, addresses };
  return `${header('sanctions-ofac-sdn.json')}// ${d.list} digital currency addresses (0x form), list dated ${d.list_date}; ${addresses.length} addresses. Same pin as server/src/sanctions.js.\nexport const SANCTIONS = ${JSON.stringify(list, null, 1)};\n`;
}

const wanted = [
  [dst('onchain.js'), header('onchain.js') + fs.readFileSync(src('onchain.js'), 'utf8')],
  [dst('verified-core.js'), header('verified-core.js') + fs.readFileSync(src('verified-core.js'), 'utf8')],
  [dst('sanctions-list.js'), sanctionsModule()],
];

if (process.argv.includes('--check')) {
  let drift = false;
  for (const [file, want] of wanted) {
    const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (have !== want) { console.error(`${path.relative(root, file)} is out of date: run \`node extension/scripts/sync-core.mjs\``); drift = true; }
  }
  if (drift) process.exit(1);
  console.log('extension/lib/onchain.js, verified-core.js and sanctions-list.js are in sync');
} else {
  fs.mkdirSync(dst(''), { recursive: true });
  for (const [file, want] of wanted) { fs.writeFileSync(file, want); console.log(`synced → ${path.relative(root, file)}`); }
}
