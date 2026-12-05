// Verifies the deployed SpendPermissionManager bytecode against its verified source, on Base and Base Sepolia.
// Read-only: eth_getCode / eth_call against public RPCs, Sourcify's API, GitHub raw files. Nothing is signed or sent.
//
//   node scripts/verify-spend-permission-manager.mjs [--chain base|base-sepolia] [--recompile] [--json]
//
// What it checks, per chain:
//   1. the runtime code at 0xf85210B21cC50302F477BA56686d2019dC9b67Ad, read from two independent RPCs (must agree)
//   2. Sourcify v2 says "exact_match" for runtime and creation code, and its stored on-chain code = what we read
//   3. every verified source file hashes (keccak256) to the value pinned in the compiler metadata
//   4. src/SpendPermissionManager.sol and src/PublicERC6492Validator.sol equal the official repo
//      github.com/coinbase/spend-permissions at commit ff1689c (the deploy commit)
//   5. the compiled runtime code (Sourcify's recompilation, or with --recompile our own solc-js 0.8.28 build
//      from the verified standard-JSON input), with the immutables filled in with values WE compute (manager
//      address, chain id, EIP-712 name/version hashes and domain separator, PublicERC6492Validator, MagicSpend),
//      is byte-for-byte the on-chain code. The metadata hash (CBOR, IPFS) at the end is part of that comparison.
//   6. across chains: the same compiled code, so the different codehashes come only from those immutables.
// --recompile needs solc-js 0.8.28: `npm i --no-save solc@0.8.28` here, or LEEWAY_SOLCJS=<dir with node_modules/solc>.
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, keccak256, toHex, encodeAbiParameters, getAddress } from 'viem';

const MANAGER = '0xf85210B21cC50302F477BA56686d2019dC9b67Ad';
const VALIDATOR = '0xcfCE48B757601F3f351CB6f434CB0517aEEE293D';
const MAGIC_SPEND = '0x011A61C07DbF256A68256B1cB51A5e246730aB92';
const REPO = 'coinbase/spend-permissions';
const DEPLOY_COMMIT = 'ff1689c5f1'; // matches the verified source exactly; `main` later only renamed the magic-spend import path
const SOLC = '0.8.28+commit.7893614a';
const CHAINS = {
  base: { id: 8453, rpcs: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'], explorer: 'https://basescan.org' },
  'base-sepolia': { id: 84532, rpcs: ['https://base-sepolia-rpc.publicnode.com', 'https://sepolia.base.org'], explorer: 'https://sepolia.basescan.org' },
};

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : null; };
const asJson = args.includes('--json');
const recompile = args.includes('--recompile');
const chains = opt('chain') ? [opt('chain')] : Object.keys(CHAINS);
const log = (...a) => { if (!asJson) console.log(...a); };
const results = [];
const check = (chain, name, ok, evidence = '') => { results.push({ chain, name, ok, evidence }); log(`${ok ? '✓' : '✕'} [${chain}] ${name}${evidence ? `\n    ${evidence}` : ''}`); };

async function getJSON(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}
async function getText(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
}

/** The immutables the compiler leaves as placeholders, computed from first principles for this chain. */
function expectedImmutables(chainId) {
  const nameHash = keccak256(toHex('Spend Permission Manager'));
  const versionHash = keccak256(toHex('1'));
  const domainTypehash = keccak256(toHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'));
  const sep = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }], [domainTypehash, nameHash, versionHash, BigInt(chainId), MANAGER]));
  const w = (v) => `0x${BigInt(v).toString(16).padStart(64, '0')}`;
  return {
    'address(this) (Solady EIP712 _cachedThis)': w(MANAGER),
    'chain id (_cachedChainId)': w(chainId),
    'keccak256("Spend Permission Manager") (_cachedNameHash)': nameHash,
    'keccak256("1") (_cachedVersionHash)': versionHash,
    'EIP-712 domain separator (_cachedDomainSeparator)': sep,
    'PUBLIC_ERC6492_VALIDATOR': w(VALIDATOR),
    'MAGIC_SPEND': w(MAGIC_SPEND),
  };
}

/**
 * Fills each immutable reference group with the expected value that the on-chain code holds there.
 * Returns { filled, mapping, problems }. A group whose on-chain value is not one of the expected values
 * (or two groups claiming the same value) is a problem, so the comparison cannot be satisfied by copying.
 */
function fillImmutables(reference, onchain, refs, expected) {
  const hex = reference.slice(2).split('');
  const on = onchain.slice(2);
  const byValue = new Map(Object.entries(expected).map(([k, v]) => [v.toLowerCase(), k]));
  const used = new Set(), mapping = {}, problems = [];
  for (const [id, places] of Object.entries(refs)) {
    const vals = places.map(({ start, length }) => `0x${on.slice(start * 2, (start + length) * 2)}`.toLowerCase());
    if (new Set(vals).size !== 1) { problems.push(`immutable ${id}: different values at its ${places.length} offsets`); continue; }
    const name = byValue.get(vals[0]);
    if (!name) { problems.push(`immutable ${id} @${places.map((p) => p.start).join(',')}: unexpected value ${vals[0]}`); continue; }
    if (used.has(name)) problems.push(`immutable ${id}: value ${name} used twice`);
    used.add(name); mapping[name] = { offsets: places.map((p) => p.start), value: vals[0] };
    for (const { start, length } of places) for (let i = 0; i < length * 2; i++) hex[start * 2 + i] = vals[0][2 + i];
  }
  for (const k of Object.keys(expected)) if (!used.has(k)) problems.push(`expected immutable not found: ${k}`);
  return { filled: `0x${hex.join('')}`, mapping, problems };
}

function loadSolc() {
  const bases = [process.env.LEEWAY_SOLCJS, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')].filter(Boolean);
  for (const b of bases) { try { return createRequire(path.join(b, 'noop.js'))('solc'); } catch { /* next */ } }
  return null;
}

const compiled = {};
for (const name of chains) {
  const c = CHAINS[name];
  if (!c) { console.error(`unknown chain ${name}: use ${Object.keys(CHAINS).join(' or ')}`); process.exit(1); }
  log(`\n=== ${name} (chain ${c.id}) · SpendPermissionManager ${MANAGER}`);

  // 1. on-chain code from two RPCs
  const codes = [];
  for (const rpc of c.rpcs) {
    try { codes.push({ rpc, code: (await createPublicClient({ transport: http(rpc, { timeout: 20_000, retryCount: 1 }) }).getCode({ address: MANAGER })) || '0x' }); } catch (e) { codes.push({ rpc, error: String(e.shortMessage || e.message).split('\n')[0] }); }
  }
  const good = codes.filter((x) => x.code && x.code !== '0x');
  const onchain = good[0]?.code?.toLowerCase();
  check(name, 'runtime code read from two RPCs, identical', good.length === 2 && good[0].code.toLowerCase() === good[1].code.toLowerCase(), codes.map((x) => `${x.rpc}: ${x.code ? `${(x.code.length - 2) / 2} bytes, codehash ${keccak256(x.code)}` : x.error}`).join(' | '));
  if (!onchain) continue;

  // 2. Sourcify
  let sc;
  try { sc = await getJSON(`https://sourcify.dev/server/v2/contract/${c.id}/${MANAGER}?fields=runtimeBytecode,creationBytecode,compilation,metadata,sources,deployment${recompile ? ',stdJsonInput' : ''}`); } catch (e) { check(name, 'Sourcify record', false, e.message); continue; }
  check(name, 'Sourcify v2: runtime and creation code verified as exact_match', sc.runtimeMatch === 'exact_match' && sc.creationMatch === 'exact_match', `match=${sc.match} runtime=${sc.runtimeMatch} creation=${sc.creationMatch} verifiedAt=${sc.verifiedAt} · https://repo.sourcify.dev/${c.id}/${MANAGER}`);
  check(name, 'Sourcify stored on-chain code = code we read', sc.runtimeBytecode.onchainBytecode.toLowerCase() === onchain);
  const cs = sc.compilation;
  check(name, `compiler ${SOLC}, optimizer on, 999999 runs, EVM cancun`, cs.compilerVersion === SOLC && cs.compilerSettings.optimizer?.enabled === true && cs.compilerSettings.optimizer?.runs === 999999 && cs.compilerSettings.evmVersion === 'cancun' && cs.fullyQualifiedName === 'src/SpendPermissionManager.sol:SpendPermissionManager', `${cs.compilerVersion} · ${JSON.stringify(cs.compilerSettings.optimizer)} · ${cs.compilerSettings.evmVersion} · ${cs.fullyQualifiedName} · deploy tx ${sc.deployment?.transactionHash} block ${sc.deployment?.blockNumber}`);

  // 3. sources vs metadata
  const ms = sc.metadata.sources;
  // every file the compiler used (metadata.sources) must be present and hash right; Sourcify also stores
  // remapping aliases of the same files (the standard-JSON input lists both), which the compiler did not use
  const bad = Object.entries(ms).filter(([p, m]) => !sc.sources[p] || keccak256(toHex(sc.sources[p].content)) !== m.keccak256).map(([p]) => p);
  const aliases = Object.keys(sc.sources).filter((p) => !ms[p]).length;
  check(name, `all ${Object.keys(ms).length} source files the compiler used hash to the keccak256 pinned in the metadata`, bad.length === 0, bad.length ? `missing or different: ${bad.join(', ')}` : `(+${aliases} remapping aliases in the record, not compiled)`);

  // 4. official repo
  for (const f of ['src/SpendPermissionManager.sol', 'src/PublicERC6492Validator.sol']) {
    try {
      const gh = await getText(`https://raw.githubusercontent.com/${REPO}/${DEPLOY_COMMIT}/${f}`);
      check(name, `${f} = github.com/${REPO} @ ${DEPLOY_COMMIT}`, gh === sc.sources[f]?.content, `keccak256 ${keccak256(toHex(gh))}`);
    } catch (e) { check(name, `${f} = github.com/${REPO} @ ${DEPLOY_COMMIT}`, false, e.message); }
  }

  // 5. compiled code + our immutables = on-chain code
  let reference = sc.runtimeBytecode.recompiledBytecode.toLowerCase();
  let refs = sc.runtimeBytecode.immutableReferences;
  let source = 'Sourcify recompilation';
  if (recompile) {
    const solc = loadSolc();
    if (!solc) { check(name, 'local recompilation (solc-js)', false, 'solc-js not found: run `npm i --no-save solc@0.8.28` in server/ or set LEEWAY_SOLCJS'); }
    else if (!solc.version().startsWith(SOLC)) { check(name, 'local recompilation (solc-js)', false, `solc-js is ${solc.version()}, need ${SOLC}`); }
    else {
      const input = sc.stdJsonInput;
      input.settings.outputSelection = { 'src/SpendPermissionManager.sol': { SpendPermissionManager: ['evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences'] } };
      const out = JSON.parse(solc.compile(JSON.stringify(input)));
      const errs = (out.errors || []).filter((e) => e.severity === 'error');
      const k = out.contracts?.['src/SpendPermissionManager.sol']?.SpendPermissionManager;
      if (errs.length || !k) check(name, 'local recompilation (solc-js)', false, errs.map((e) => e.message).join('; '));
      else {
        const local = `0x${k.evm.deployedBytecode.object}`.toLowerCase();
        check(name, `local solc-js ${solc.version()} build of the verified input = Sourcify recompilation`, local === reference, `${(local.length - 2) / 2} bytes, keccak256 ${keccak256(local)}`);
        reference = local; refs = k.evm.deployedBytecode.immutableReferences; source = 'our own solc-js build';
      }
    }
  }
  const exp = expectedImmutables(c.id);
  const { filled, mapping, problems } = fillImmutables(reference, onchain, refs, exp);
  const diffAt = [];
  if (filled !== onchain) for (let i = 2; i < Math.max(filled.length, onchain.length) && diffAt.length < 5; i += 2) if (filled.slice(i, i + 2) !== onchain.slice(i, i + 2)) diffAt.push((i - 2) / 2);
  check(name, `${source} with the immutables we compute = on-chain code, byte for byte (incl. the CBOR metadata hash)`, problems.length === 0 && filled === onchain,
    problems.length ? problems.join('; ') : filled === onchain ? Object.entries(mapping).map(([k, v]) => `${k} @${v.offsets.join('/')}`).join(' · ') : `first differing bytes at ${diffAt.join(', ')}`);
  const cbor = sc.runtimeBytecode.cborAuxdata?.['1']?.value;
  if (cbor) log(`    metadata (CBOR, IPFS hash + solc version): ${cbor}, at the end of the on-chain code: ${onchain.endsWith(cbor.slice(2).toLowerCase())}`);
  compiled[name] = reference;
}

// 6. cross-chain
if (compiled.base && compiled['base-sepolia']) check('both', 'same compiled runtime code on Base and Base Sepolia (codehashes differ only through the immutables: chain id, domain separator)', compiled.base === compiled['base-sepolia'], `keccak256(compiled) ${keccak256(compiled.base)}`);

const failed = results.filter((r) => !r.ok).length;
if (asJson) console.log(JSON.stringify({ manager: MANAGER, verdict: failed ? 'MISMATCH_OR_UNVERIFIED' : 'MATCH', results }, null, 2));
else console.log(`\n${failed ? `${failed} check(s) failed: NOT verified` : 'MATCH: the deployed SpendPermissionManager is exactly the verified source (coinbase/spend-permissions @ ' + DEPLOY_COMMIT + ') on every checked chain'}`);
process.exitCode = failed ? 1 : 0;
