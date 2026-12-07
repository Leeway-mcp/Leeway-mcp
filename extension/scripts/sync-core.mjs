// Copies the isomorphic parts of the server into the extension, so Leeway Guard makes exactly the same decisions as the
// MCP server, from the same code and the same data:
//   server/src/onchain.js                 → extension/lib/onchain.js          the simulation and risk core
//   server/src/verified-core.js           → extension/lib/verified-core.js    the Leeway Verified verifier (badge check)
//   server/src/sanctions-core.js          → extension/lib/sanctions-core.js   the screening logic (calldata at every byte
//                                                                             offset, typed data, messages, revoke shapes)
//   server/src/eip7702-core.js            → extension/lib/eip7702-core.js     EIP-7702 facts: authorization lists, the
//                                                                             0x05 pre-image, the known delegates
//   server/src/lookalike-core.js          → extension/lib/lookalike-core.js   the address-poisoning rule (look-alike recipients:
//                                                                             same first and last hex characters, the diff)
//   server/src/sanctions-ofac-sdn.json    → extension/lib/sanctions-list.js   the bundled OFAC SDN address list, as a module,
//     + the server's curated ERC-20 set     (KNOWN_ERC20)                      so approve(x, 0) is a revoke on the same contracts
// `node scripts/sync-core.mjs --check` fails if any copy has drifted.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = (f) => path.join(root, 'server', 'src', f);
const dst = (f) => path.join(root, 'extension', 'lib', f);
const header = (from) => `// GENERATED from server/src/${from} by extension/scripts/sync-core.mjs. Do not edit here.\n`;
const lc = (s) => String(s ?? '').toLowerCase();

/** The server's known ERC-20 contracts (sanctions.js KNOWN_ERC20: the curated token list and the pinned x402 USDC, every chain). */
async function knownErc20() {
  const { TOKENS } = await import(pathToFileURL(src('onchain.js')).href);
  const { X402_USDC } = await import(pathToFileURL(src('data.js')).href);
  return [...new Set([...Object.values(TOKENS).flatMap((t) => Object.values(t).map(([a]) => lc(a))), ...Object.values(X402_USDC).map((u) => lc(u.address))])].sort();
}

/** The bundled sanctions list as an ES module: addresses lower-case and deduplicated, with the list's pin and digests. */
async function sanctionsModule() {
  const d = JSON.parse(fs.readFileSync(src('sanctions-ofac-sdn.json'), 'utf8'));
  const addresses = [...new Set(d.addresses.map((x) => String(typeof x === 'string' ? x : x?.address ?? '').toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)))].sort();
  const digest = crypto.createHash('sha256').update(addresses.join('\n')).digest('hex');
  if (d.count != null && d.count !== addresses.length) throw new Error(`sanctions list: "count" says ${d.count}, the file lists ${addresses.length} addresses`);
  if (d.addresses_sha256 && d.addresses_sha256 !== digest) throw new Error('sanctions list: "addresses_sha256" does not match the addresses');
  const list = { format: d.format, list: d.list, list_date: d.list_date, url: d.url ?? null, sha256: d.sha256 ?? null, count: addresses.length, addresses_sha256: digest, addresses };
  return `${header('sanctions-ofac-sdn.json')}// ${d.list} digital currency addresses (0x form), list dated ${d.list_date}; ${addresses.length} addresses. Same pin as server/src/sanctions.js.\nexport const SANCTIONS = ${JSON.stringify(list, null, 1)};\n// The server's known ERC-20 contracts: approve(x, 0) on one of them is a plain revoke; on any other contract the spender is screened.\nexport const KNOWN_ERC20 = ${JSON.stringify(await knownErc20(), null, 1)};\n`;
}

const wanted = [
  [dst('onchain.js'), header('onchain.js') + fs.readFileSync(src('onchain.js'), 'utf8')],
  [dst('verified-core.js'), header('verified-core.js') + fs.readFileSync(src('verified-core.js'), 'utf8')],
  [dst('sanctions-core.js'), header('sanctions-core.js') + fs.readFileSync(src('sanctions-core.js'), 'utf8')],
  [dst('eip7702-core.js'), header('eip7702-core.js') + fs.readFileSync(src('eip7702-core.js'), 'utf8')],
  [dst('lookalike-core.js'), header('lookalike-core.js') + fs.readFileSync(src('lookalike-core.js'), 'utf8')],
  [dst('sanctions-list.js'), await sanctionsModule()],
];

if (process.argv.includes('--check')) {
  let drift = false;
  for (const [file, want] of wanted) {
    const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (have !== want) { console.error(`${path.relative(root, file)} is out of date: run \`node extension/scripts/sync-core.mjs\``); drift = true; }
  }
  if (drift) process.exit(1);
  console.log('extension/lib/onchain.js, verified-core.js, sanctions-core.js, eip7702-core.js, lookalike-core.js and sanctions-list.js are in sync');
} else {
  fs.mkdirSync(dst(''), { recursive: true });
  for (const [file, want] of wanted) { fs.writeFileSync(file, want); console.log(`synced → ${path.relative(root, file)}`); }
}
