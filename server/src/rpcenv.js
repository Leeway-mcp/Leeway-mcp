// Per-chain RPC overrides: LEEWAY_RPC_<CHAIN> points one chain at another JSON-RPC endpoint (a local fork, a
// benchmark's trial RPC, a paid node). Environment only: a config file cannot set one (configfile.js ENV_ONLY),
// because the RPC decides which chain state Leeway reads, simulates and prices against, and where signed
// transactions go. When an override is set, that chain uses it and nothing else: there is no fallback to the
// built-in public RPC.
//
// Validation (an invalid value is a configuration error: the server refuses to start, naming the variable and
// never the URL, which may carry an API key):
//   - an absolute http:// or https:// URL, nothing else (no ws://, file://, data: ...), at most 2048 characters;
//   - over plain http, no user name or password in the URL: credentials would cross the network in the clear;
//   - an unknown LEEWAY_RPC_* name (a typo, or a chain Leeway does not know) is an error too, so a mistyped
//     override can never fall back silently to the public RPC.
// What is shown (doctor, errors) is the host and port only, with a host label that looks like a key masked (some
// providers carry the API key in a subdomain: <key>.rpc.example.com).

/** The variable for each chain. Every chain in data.js CHAINS has one (test/rpc-override.js checks it). */
export const RPC_ENV = Object.freeze({
  ethereum: 'LEEWAY_RPC_ETHEREUM',
  base: 'LEEWAY_RPC_BASE',
  arbitrum: 'LEEWAY_RPC_ARBITRUM',
  optimism: 'LEEWAY_RPC_OPTIMISM',
  polygon: 'LEEWAY_RPC_POLYGON',
  bsc: 'LEEWAY_RPC_BSC',
  avalanche: 'LEEWAY_RPC_AVALANCHE',
  robinhood: 'LEEWAY_RPC_ROBINHOOD',
  gnosis: 'LEEWAY_RPC_GNOSIS',
  celo: 'LEEWAY_RPC_CELO',
  mode: 'LEEWAY_RPC_MODE',
  hyperevm: 'LEEWAY_RPC_HYPEREVM',
  elysium: 'LEEWAY_RPC_ELYSIUM',
  'base-sepolia': 'LEEWAY_RPC_BASE_SEPOLIA',
  sepolia: 'LEEWAY_RPC_SEPOLIA',
  'polygon-amoy': 'LEEWAY_RPC_POLYGON_AMOY',
  'elysium-testnet': 'LEEWAY_RPC_ELYSIUM_TESTNET',
});
const PREFIX = RPC_ENV.ethereum.slice(0, -'ETHEREUM'.length); // the shared prefix, spelled once above
const MAX_LEN = 2048;

// Shannon entropy of a string, in bits per character
const entropy = (s) => { const n = new Map(); for (const ch of s) n.set(ch, (n.get(ch) ?? 0) + 1); let h = 0; for (const c of n.values()) { const p = c / s.length; h -= p * Math.log2(p); } return h; };
/**
 * Whether one host label looks like a key rather than a name: at least 16 characters mixing letters and digits with at
 * least 3 bits of entropy per character, or at least 24 characters with 3.5 (a 32-hex project id, a random token).
 * Names (eth-mainnet, base-sepolia-rpc, nd-123-456-789) are not.
 */
export const keyLikeLabel = (l) => { const s = String(l); return s.length >= 16 && ((/\d/.test(s) && /[a-z]/i.test(s) && entropy(s) >= 3) || (s.length >= 24 && entropy(s) >= 3.5)); };
/**
 * A host (and port) for display: every label but the last two (the provider's own domain) that looks like a key is
 * replaced with "…" (red team AM, info 4). IP literals and the port are kept.
 */
export function maskKeyHost(host) {
  const s = String(host ?? '');
  if (!s || s.startsWith('[')) return s;
  const m = /^(.*?)(:\d{1,5})?$/.exec(s);
  const labels = m[1].split('.');
  if (labels.length < 3 || labels.every((x) => /^\d{1,3}$/.test(x))) return s;
  return [...labels.slice(0, -2).map((x) => (keyLikeLabel(x) ? '…' : x)), ...labels.slice(-2)].join('.') + (m[2] ?? '');
}
/** Host (and port) of an RPC URL, for display; never the path, query or credentials, and no key-like subdomain. */
export function rpcHost(url) {
  try { return maskKeyHost(new URL(url).host) || '(no host)'; } catch { return '(invalid URL)'; }
}

/**
 * One override value: `{ url }` when valid, `{ unset: true }` when empty, `{ error }` otherwise. The error names the variable and the rule, never
 * the value (it may hold a key).
 */
export function parseRpcOverride(name, value) {
  const v = String(value ?? '').trim();
  if (!v) return { unset: true }; // an empty value counts as unset, as for every setting (MCP Bundle forms send "")
  if (v.length > MAX_LEN) return { error: `${name} is longer than ${MAX_LEN} characters` };
  if (/[\s\u0000-\u001f\u007f]/.test(v)) return { error: `${name} contains whitespace or control characters` };
  let u;
  try { u = new URL(v); } catch { return { error: `${name} is not a valid URL (expected http:// or https://)` }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: `${name} must be an http:// or https:// URL (got ${u.protocol.replace(/:$/, '')})` };
  if (!u.hostname) return { error: `${name} has no host` };
  if (u.protocol === 'http:' && (u.username || u.password)) return { error: `${name} carries credentials in the URL over plain http (${u.host}): use https, or a local endpoint without credentials` };
  return { url: u.href };
}

/**
 * Every LEEWAY_RPC_* in `env`, checked against `chains` (names). Unknown names and invalid values are errors.
 * @returns {{ overrides: Record<string, string>, errors: string[] }}
 */
export function rpcOverrides(chains, env = process.env) {
  const overrides = {}, errors = [];
  const byName = new Map(Object.entries(RPC_ENV).filter(([c]) => chains.includes(c)).map(([c, n]) => [n, c]));
  // red team AL-6: Windows environment names are case-insensitive, but only the upper-case spelling is read here: an
  // override spelled in another case would silently leave the chain on its public RPC, so it is an error instead
  for (const name of Object.keys(env).filter((k) => !k.startsWith(PREFIX) && k.toUpperCase().startsWith(PREFIX)).sort()) {
    if (String(env[name] ?? '').trim()) errors.push(`${name} is not read: RPC overrides are spelled in upper case (${name.toUpperCase()})`);
  }
  for (const name of Object.keys(env).filter((k) => k.startsWith(PREFIX)).sort()) {
    const chain = byName.get(name);
    if (!chain && String(env[name] ?? '').trim()) {
      const known = [...byName.keys()].sort();
      errors.push(`${name} is not a known RPC override: use one of ${known.join(', ')}`);
      continue;
    }
    if (!chain) continue;
    const r = parseRpcOverride(name, env[name]);
    if (r.error) errors.push(r.error);
    else if (r.url) overrides[chain] = r.url;
  }
  return { overrides, errors };
}
