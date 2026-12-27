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
//   server/src/payees.js, x402index.js,   → extension/lib/payees-data.js     never a payee (1.12): the burn rule (isBurnPayTo,
//     data.js, circle.js, onchain.js,                                          burnPayToName and neverAPayee, as the server's
//     onchainLimits.js                                                         own function text), the pinned infrastructure
//                                                                              and stablecoin table, the pinned payment tokens
//                                                                              (symbol, decimals, chain id), Circle's
//                                                                              GatewayWallet, the x402 upto proxy and Coinbase's
//                                                                              SpendPermissionManager: data computed here, so
//                                                                              the browser never imports data.js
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
/**
 * Never a payee and the pinned payment data, as an ES module with no imports (lib/payees-data.js). The burn rule and
 * neverAPayee are the server's own functions (their source text, read from the loaded modules), over the server's own
 * tables; nothing here is retyped. The module is then loaded and compared with the server on a corpus of every listed
 * address, the low range edges and look-alikes of them: any difference stops the sync.
 */
async function payeesModule() {
  const P = await import(pathToFileURL(src('payees.js')).href);
  const X = await import(pathToFileURL(src('x402index.js')).href);
  const D = await import(pathToFileURL(src('data.js')).href);
  const C = await import(pathToFileURL(src('circle.js')).href);
  const { TOKENS } = await import(pathToFileURL(src('onchain.js')).href);
  const OL = await import(pathToFileURL(src('onchainLimits.js')).href);
  const lf = (s) => String(s).replace(/\r\n/g, '\n');
  // what neverAPayee uses that payees.js does not export: the declarations, as written there (the constant and the `lc`
  // helper), and the INFRA table, which payees.js exports as NEVER_A_PAYEE (emitted from that export below)
  const payeesSrc = lf(fs.readFileSync(src('payees.js'), 'utf8'));
  const hint = payeesSrc.match(/^const NOT_CREDITED_HINT = ('(?:[^'\\\n]|\\.)*');$/m);
  if (!hint) throw new Error('server/src/payees.js: NOT_CREDITED_HINT not found (neverAPayee changed: update sync-core.mjs)');
  const lcDecl = payeesSrc.match(/^const lc = \(s\) => [^\n]+;$/m);
  if (!lcDecl) throw new Error('server/src/payees.js: `const lc = (s) => …;` not found (neverAPayee changed: update sync-core.mjs)');
  if (!/^export const NEVER_A_PAYEE = INFRA;$/m.test(payeesSrc)) throw new Error('server/src/payees.js: NEVER_A_PAYEE is no longer INFRA (neverAPayee changed: update sync-core.mjs)');
  const chainIds = { ...D.CHAINS, ...C.ARC_CHAINS };
  const idOf = (chain) => (chainIds[chain]?.id != null ? Number(chainIds[chain].id) : null);
  // the pinned payment tokens: every x402 pin (USDC, USDG on Robinhood Chain, USDC on Arc whether or not the Circle
  // preview is on) and the curated USDC, USDT and DAI: the stablecoin set of payees.js, with symbol and decimals
  const tokens = new Map();
  const add = (address, chain, symbol, decimals, x402) => {
    const a = lc(address);
    if (!/^0x[0-9a-f]{40}$/.test(a)) return;
    const list = tokens.get(a) ?? [];
    if (!list.some((t) => t.chain === chain)) list.push({ chain, chainId: idOf(chain), symbol, decimals: Number(decimals), ...(x402 && { x402: true }) });
    tokens.set(a, list);
  };
  for (const [chain, p] of Object.entries({ ...D.X402_USDC, ...C.ARC_X402_USDC })) add(p.address, chain, D.pinSymbol(p), p.decimals, true);
  for (const [chain, list] of Object.entries(TOKENS)) for (const sym of ['USDC', 'USDT', 'DAI']) if (list[sym]) add(list[sym][0], chain, sym, list[sym][1], false);
  const payTokens = Object.fromEntries([...tokens].sort(([a], [b]) => (a < b ? -1 : 1)).map(([a, list]) => [a, list.sort((x, y) => (x.chain < y.chain ? -1 : 1))]));
  const gateway = Object.fromEntries(Object.entries(C.GATEWAY_WALLETS).map(([chain, a]) => [chain, { address: lc(a), chainId: idOf(chain) }]).sort(([a], [b]) => (a < b ? -1 : 1)));
  // Coinbase's SpendPermissionManager: the address, the EIP-712 domain and the struct, from the type string the server hashes
  const spDomain = OL.domain(1);
  const spFields = OL.SPEND_PERMISSION_TYPE.match(/^SpendPermission\((.*)\)$/)[1].split(',').map((f) => { const [type, name] = f.trim().split(/\s+/); return { name, type }; });
  const spend = { manager: lc(OL.SPEND_PERMISSION_MANAGER), name: spDomain.name, version: spDomain.version, type: OL.SPEND_PERMISSION_TYPE, fields: spFields, native: lc(OL.NATIVE_TOKEN) };
  // one entry per line: readable, and a change shows as one line in a diff
  const rows = (list) => `[\n${list.map((e) => ` ${JSON.stringify(e)}`).join(',\n')}\n]`;
  const fn = (f, name) => { const s = lf(f.toString()); if (!s.startsWith(name.startsWith('function') ? name : '(')) throw new Error(`unexpected source for ${name}`); return s; };
  const text = `${header('payees.js')}`
    + '// Never a payee (1.12) and the pinned payment data, from server/src/payees.js, x402index.js, data.js, circle.js, onchain.js\n'
    + '// and onchainLimits.js, computed when the extension is synced: no imports, nothing read from the network. The three\n'
    + '// functions below are the server\'s own (their source text); the tables are the server\'s pins.\n'
    + `export const PERMIT2_ADDRESS = ${JSON.stringify(lc(P.PERMIT2_ADDRESS))};\n`
    + `/** The x402 upto proxy (x402UptoPermit2Proxy): the Permit2 spender of an x402 "upto" payment; it pays witness.to. */\n`
    + `export const X402_UPTO_PROXY = ${JSON.stringify(lc(P.X402_UPTO_PROXY))};\n`
    + `const BURN_PAY_TO_SOLANA = ${JSON.stringify(X.BURN_PAY_TO_SOLANA)};\n`
    + `const BURN_PAY_TO_EXACT = ${JSON.stringify(X.BURN_PAY_TO_EXACT)};\n`
    + `export const BURN_PAY_TO_HINT = ${JSON.stringify(X.BURN_PAY_TO_HINT)};\n`
    + `${hint[0]}\n`
    + `${lcDecl[0]}\n`
    + `/** The never-a-payee contracts (payees.js NEVER_A_PAYEE): lower-case address -> { kind: 'infrastructure' | 'stablecoin', name }. */\n`
    + `export const NEVER_A_PAYEE = new Map(${rows([...P.NEVER_A_PAYEE])});\n`
    + 'const INFRA = NEVER_A_PAYEE;\n'
    + `export const isBurnPayTo = ${fn(X.isBurnPayTo, '(')};\n`
    + `export const burnPayToName = ${fn(X.burnPayToName, '(')};\n`
    + `export ${fn(P.neverAPayee, 'function neverAPayee')}\n`
    + '/** The pinned payment tokens: lower-case address -> [{ chain, chainId, symbol, decimals, x402? }]. */\n'
    + `export const PAY_TOKENS = Object.fromEntries(${rows(Object.entries(payTokens))});\n`
    + `/** Circle Gateway (circle.js): the EIP-712 domain name and version of a batched USDC payment, the pinned GatewayWallet per chain. */\n`
    + `export const GATEWAY = { name: ${JSON.stringify(C.GATEWAY_NAME)}, version: ${JSON.stringify(C.GATEWAY_VERSION)}, wallets: Object.fromEntries(${rows(Object.entries(gateway))}) };\n`
    + '/** Coinbase SpendPermissionManager (onchainLimits.js): address, EIP-712 domain, the signed struct, the native-token marker. */\n'
    + `export const SPEND_PERMISSION = {\n${Object.entries(spend).map(([k, v]) => ` ${k}: ${JSON.stringify(v)}`).join(',\n')}\n};\n`;
  // the generated module must decide exactly as the server does
  const mod = await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`);
  const corpus = [...P.NEVER_A_PAYEE.keys(), ...X.BURN_PAY_TO_EXACT, ...X.BURN_PAY_TO_SOLANA, '0x000000000000000000000000000000000000dEaD',
    ...[0, 1, 0x11, 0x12, 0x64, 0x100, 0xfffe, 0xffff, 0x10000, 0x1000000].map((n) => `0x${n.toString(16).padStart(40, '0')}`),
    ...[...P.NEVER_A_PAYEE.keys()].map((a) => `${a.slice(0, -1)}${a.endsWith('0') ? '1' : '0'}`), '0x' + '4'.repeat(40), 'not an address', null, undefined, 100, 0x64, {}, [], true];
  // each string as written, upper case, and in the shapes a change to `lc` (trim, normalise) would read differently
  const shapes = (a) => (typeof a !== 'string' ? [a] : [a, a.toUpperCase().replace(/^0X/, '0x'), a.replace(/^0x/, '0X'), ` ${a}`, `${a}\n`, `${a}\t`, `\u200b${a}`, `${a}\u00a0`, a.normalize('NFKC'), `\uff10x${a.slice(2)}`]);
  for (const a of corpus) {
    for (const v of shapes(a)) {
      if (JSON.stringify(mod.neverAPayee('base', v)) !== JSON.stringify(P.neverAPayee('base', v))) throw new Error(`payees-data.js: neverAPayee(${v}) differs from the server`);
      if (mod.isBurnPayTo(v) !== X.isBurnPayTo(v)) throw new Error(`payees-data.js: isBurnPayTo(${v}) differs from the server`);
    }
  }
  return text;
}

const wanted = [
  [dst('onchain.js'), header('onchain.js') + fs.readFileSync(src('onchain.js'), 'utf8')],
  [dst('verified-core.js'), header('verified-core.js') + fs.readFileSync(src('verified-core.js'), 'utf8')],
  [dst('sanctions-core.js'), header('sanctions-core.js') + fs.readFileSync(src('sanctions-core.js'), 'utf8')],
  [dst('eip7702-core.js'), header('eip7702-core.js') + fs.readFileSync(src('eip7702-core.js'), 'utf8')],
  [dst('lookalike-core.js'), header('lookalike-core.js') + fs.readFileSync(src('lookalike-core.js'), 'utf8')],
  [dst('sanctions-list.js'), await sanctionsModule()],
  [dst('malicious-list.js'), await maliciousModule()],
  [dst('payees-data.js'), await payeesModule()],
];

if (process.argv.includes('--check')) {
  let drift = false;
  for (const [file, want] of wanted) {
    const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (have !== want) { console.error(`${path.relative(root, file)} is out of date: run \`node extension/scripts/sync-core.mjs\``); drift = true; }
  }
  if (drift) process.exit(1);
  console.log('extension/lib/onchain.js, verified-core.js, sanctions-core.js, eip7702-core.js, lookalike-core.js, sanctions-list.js, malicious-list.js and payees-data.js are in sync');
} else {
  fs.mkdirSync(dst(''), { recursive: true });
  for (const [file, want] of wanted) { fs.writeFileSync(file, want); console.log(`synced → ${path.relative(root, file)}`); }
}
