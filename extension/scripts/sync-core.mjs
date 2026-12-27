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
//   server/src/malicious-addresses.json   → extension/lib/malicious-list.js   the bundled malicious-address list (FBI IC3,
//                                                                             MyEtherWallet darklist), checked here with the
//                                                                             server's own parser against its MALICIOUS_PIN
// Both lists are checked against the server's pins (BUNDLED_PIN, MALICIOUS_PIN in server/src/sanctions.js) before they
// are written: a source file that does not match its pin stops the sync. Both pins are written into the modules
// (SANCTIONS_PIN, MALICIOUS_PIN), and lib/lists.js checks the lists against them again on load.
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
  const { X402_USDC_ONLY } = await import(pathToFileURL(src('data.js')).href);
  return [...new Set([...Object.values(TOKENS).flatMap((t) => Object.values(t).map(([a]) => lc(a))), ...Object.values(X402_USDC_ONLY).map(lc)])].sort();
}

/** The bundled sanctions list as an ES module: addresses lower-case and deduplicated, with the list's pin and digests. */
async function sanctionsModule() {
  const d = JSON.parse(fs.readFileSync(src('sanctions-ofac-sdn.json'), 'utf8'));
  const addresses = [...new Set(d.addresses.map((x) => String(typeof x === 'string' ? x : x?.address ?? '').toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)))].sort();
  const digest = crypto.createHash('sha256').update(addresses.join('\n')).digest('hex');
  if (d.count != null && d.count !== addresses.length) throw new Error(`sanctions list: "count" says ${d.count}, the file lists ${addresses.length} addresses`);
  if (d.addresses_sha256 && d.addresses_sha256 !== digest) throw new Error('sanctions list: "addresses_sha256" does not match the addresses');
  const list = { format: d.format, list: d.list, list_date: d.list_date, url: d.url ?? null, sha256: d.sha256 ?? null, count: addresses.length, addresses_sha256: digest, addresses };
  const { BUNDLED_PIN } = await serverPins();
  const pin = { list_date: BUNDLED_PIN.list_date, count: BUNDLED_PIN.count, sha256: BUNDLED_PIN.sha256, addresses_sha256: BUNDLED_PIN.addresses_sha256 };
  return `${header('sanctions-ofac-sdn.json')}// ${d.list} digital currency addresses (0x form), list dated ${d.list_date}; ${addresses.length} addresses. Same pin as server/src/sanctions.js.\n// The server's BUNDLED_PIN: lib/lists.js checks the list against it on load.\nexport const SANCTIONS_PIN = ${JSON.stringify(pin, null, 1)};\nexport const SANCTIONS = ${JSON.stringify(list, null, 1)};\n// The server's known ERC-20 contracts: approve(x, 0) on one of them is a plain revoke; on any other contract the spender is screened.\nexport const KNOWN_ERC20 = ${JSON.stringify(await knownErc20(), null, 1)};\n`;
}

/** The server's pinned list checks (server/src/sanctions.js): the same parser and pins the server loads its bundled lists with. */
async function serverPins() {
  const m = await import(pathToFileURL(src('sanctions.js')).href);
  return { BUNDLED_PIN: m.BUNDLED_PIN, MALICIOUS_PIN: m.MALICIOUS_PIN, parseList: m.parseList, parseMaliciousList: m.parseMaliciousList };
}

/** The bundled OFAC file must be the one the server pins (the generated module itself is unchanged). */
async function checkSanctionsPin() {
  const { BUNDLED_PIN, parseList } = await serverPins();
  const r = parseList(fs.readFileSync(src('sanctions-ofac-sdn.json'), 'utf8'), 'server/src/sanctions-ofac-sdn.json', { required: true, pin: BUNDLED_PIN });
  if (!r.list) throw new Error(`sanctions list: ${r.errors.join('; ')}`);
}

/**
 * The bundled malicious-address list as an ES module: checked with the server's parser against MALICIOUS_PIN, addresses
 * lower case and sorted per source, each source with its name, date, URL, licence (and licence text: the MIT notice of
 * the MyEtherWallet darklist travels with its addresses) and count, the pin and both digests.
 */
async function maliciousModule() {
  const { MALICIOUS_PIN, parseMaliciousList } = await serverPins();
  const text = fs.readFileSync(src('malicious-addresses.json'), 'utf8');
  const r = parseMaliciousList(text, 'server/src/malicious-addresses.json', { pin: MALICIOUS_PIN });
  if (!r.list) throw new Error(`malicious-address list: ${r.errors.join('; ')}`);
  const d = JSON.parse(text);
  const addresses = Object.fromEntries(r.list.sources.map((s) => [s.id, [...r.list.entries].filter(([, e]) => e.source === s.id).map(([a]) => a).sort()]));
  const raw = new Map(d.sources.map((s) => [s.id, s]));
  const sources = r.list.sources.map((s) => ({ id: s.id, name: s.name, published: s.published, ...(raw.get(s.id)?.reports != null && { reports: raw.get(s.id).reports }), url: s.url, description: raw.get(s.id)?.description ?? null, license: s.license, ...(raw.get(s.id)?.license_text && { license_text: raw.get(s.id).license_text }), count: s.count }));
  const list = { format: d.format, list: r.list.list, list_date: r.list.list_date, count: r.list.count, addresses_sha256: r.list.addresses_sha256, entries_sha256: r.list.entries_sha256, sources_sha256: r.list.sources_sha256, sources, addresses };
  const pin = { list_date: MALICIOUS_PIN.list_date, count: MALICIOUS_PIN.count, addresses_sha256: MALICIOUS_PIN.addresses_sha256, entries_sha256: MALICIOUS_PIN.entries_sha256, sources_sha256: MALICIOUS_PIN.sources_sha256 };
  return `${header('malicious-addresses.json')}// ${list.list}, snapshot dated ${list.list_date}; ${list.count} addresses from ${sources.length} public sources (${sources.map((s) => `${s.name}, ${s.published}: ${s.count}`).join('; ')}).\n// Same file and pin as server/src/sanctions.js (MALICIOUS_PIN); lib/lists.js checks both again on load.\nexport const MALICIOUS_PIN = ${JSON.stringify(pin, null, 1)};\nexport const MALICIOUS = ${JSON.stringify(list, null, 1)};\n`;
}

await checkSanctionsPin();
const wanted = [
  [dst('onchain.js'), header('onchain.js') + fs.readFileSync(src('onchain.js'), 'utf8')],
  [dst('verified-core.js'), header('verified-core.js') + fs.readFileSync(src('verified-core.js'), 'utf8')],
  [dst('sanctions-core.js'), header('sanctions-core.js') + fs.readFileSync(src('sanctions-core.js'), 'utf8')],
  [dst('eip7702-core.js'), header('eip7702-core.js') + fs.readFileSync(src('eip7702-core.js'), 'utf8')],
  [dst('lookalike-core.js'), header('lookalike-core.js') + fs.readFileSync(src('lookalike-core.js'), 'utf8')],
  [dst('sanctions-list.js'), await sanctionsModule()],
  [dst('malicious-list.js'), await maliciousModule()],
];

if (process.argv.includes('--check')) {
  let drift = false;
  for (const [file, want] of wanted) {
    const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (have !== want) { console.error(`${path.relative(root, file)} is out of date: run \`node extension/scripts/sync-core.mjs\``); drift = true; }
  }
  if (drift) process.exit(1);
  console.log('extension/lib/onchain.js, verified-core.js, sanctions-core.js, eip7702-core.js, lookalike-core.js, sanctions-list.js and malicious-list.js are in sync');
} else {
  fs.mkdirSync(dst(''), { recursive: true });
  for (const [file, want] of wanted) { fs.writeFileSync(file, want); console.log(`synced → ${path.relative(root, file)}`); }
}
