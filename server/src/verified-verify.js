#!/usr/bin/env node
// Leeway Verified v0: standalone verifier (docs/spec/leeway-verified-v0.md, docs/VERIFIED.md).
//
//   node server/src/verified-verify.js <file|url> [--key <owner public key or fingerprint>] [--ledger <file|url>]
//                                      [--wallet 0x... [--salt <hex>]] [--rpc <url>] [--offline] [--json]
//   npx leeway-mcp verified verify <file|url> [same options]
//
// Needs no Leeway configuration, no wallet and no owner key: it reads the statement, checks the Ed25519 signature,
// the issuer key (against --key when given), the expiry, internal consistency, the on-chain permission through a
// public RPC (read-only eth_call; skipped with --offline or when the owner did not disclose it), a ledger export
// (--ledger) and a wallet binding (--wallet). Exit 0 when the statement is valid, 1 when it is not, 2 on usage errors.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { verifyStatement, PUBLIC_RPC } from './verified-core.js';

export const nodeVerifyEd25519 = async (spki, msg, sig) => {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return crypto.verify(null, Buffer.from(msg), key, Buffer.from(sig));
  } catch { return false; }
};
export const nodeSha256Hex = async (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');

/** A read-only JSON-RPC client over fetch. Only the four methods the verifier needs are allowed. */
export function httpRpc(url, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const ALLOWED = new Set(['eth_chainId', 'eth_getCode', 'eth_call', 'eth_getBlockByNumber']);
  let id = 0;
  return async (method, params) => {
    if (!ALLOWED.has(method)) throw new Error(`verifier RPC: ${method} is not a read-only method it uses`);
    const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(timeoutMs) });
    const j = await res.json();
    if (j.error) throw new Error(`RPC error ${j.error.code}: ${j.error.message}`);
    return j.result;
  };
}

const MAX_BYTES = 4 * 1024 * 1024;
/** Reads a local file or an https URL (statements and ledger exports). */
export async function readSource(src, { fetchImpl = fetch } = {}) {
  if (/^https:\/\//i.test(src)) {
    const res = await fetchImpl(src, { signal: AbortSignal.timeout(15000), redirect: 'follow' });
    if (!res.ok) throw new Error(`${src}: HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_BYTES) throw new Error(`${src} is larger than 4 MB`);
    return text;
  }
  if (/^[a-z]+:\/\//i.test(src)) throw new Error(`${src}: only https URLs and local files are read`);
  const st = fs.statSync(src);
  if (st.size > MAX_BYTES) throw new Error(`${src} is larger than 4 MB`);
  return fs.readFileSync(src, 'utf8');
}

/** Local EIP-712 hash of a disclosed permission (viem, loaded only when a permission is disclosed). */
async function permissionHasher() {
  const { hashTypedData } = await import('viem');
  const { typedData, buildPermission } = await import('./onchainLimits.js');
  return (q, chainId) => hashTypedData(typedData(buildPermission(q), chainId));
}

/**
 * Verifies a statement (object or JSON text). Options: key, ledger (text), wallet, rpc (function), rpcUrl, offline,
 * now, fetchImpl. Without rpc/rpcUrl and not offline, a disclosed on-chain permission is checked through the public
 * RPC of its chain.
 */
export async function verify(statement, { key, ledger, wallet, walletSalt, rpc, rpcUrl, offline = false, now, fetchImpl } = {}) {
  let env = statement;
  if (typeof statement === 'string') {
    try { env = JSON.parse(statement); } catch { return { ok: false, verdict: 'invalid', checks: [{ id: 'format', status: 'fail', detail: 'not JSON' }], summary: null, payload: null }; }
  }
  const oc = env?.payload?.onchain;
  let client = rpc ?? null;
  if (!client && !offline && oc?.disclosed) {
    const url = rpcUrl || PUBLIC_RPC[oc.chain_id];
    if (url) client = httpRpc(url, { fetchImpl });
  }
  const hashPermission = oc?.disclosed ? await permissionHasher().catch(() => null) : null;
  return verifyStatement(env, { now, pinnedKey: key, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex, rpc: client, ledger, wallet, walletSalt, hashPermission });
}

const MARK = { pass: '✓', fail: '✗', warn: '!', skip: '·' };
/** Plain-text report. */
export function formatResult(r) {
  const head = r.verdict === 'valid' ? 'VALID' : r.verdict === 'valid-with-warnings' ? 'VALID, WITH WARNINGS' : 'INVALID';
  const lines = [`Leeway Verified statement: ${head}`];
  if (r.summary) lines.push(`  ${r.summary}`);
  for (const c of r.checks) lines.push(`  ${MARK[c.status] ?? '?'} ${c.id.padEnd(12)} ${c.detail}`);
  lines.push('  Proves what the owner configured and signed, and the ledger head when it was issued. It does not prove that the agent has no other wallet, or how it behaves later (docs/VERIFIED.md).');
  return lines.join('\n') + '\n';
}

/** CLI entry: argv without the command words. Returns the exit code. */
export async function verifyMain(args, { out = process.stdout, err = process.stderr } = {}) {
  const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
  const valued = new Set(['--key', '--ledger', '--wallet', '--salt', '--rpc']);
  const pos = args.filter((a, i) => !a.startsWith('--') && !valued.has(args[i - 1]));
  if (!pos[0] || args.includes('--help')) {
    err.write('usage: leeway-mcp verified verify <statement file|https url> [--key <owner public key|fingerprint>] [--ledger <ledger.jsonl|url>] [--wallet 0x... [--salt <hex>]] [--rpc <url>] [--offline] [--json]\n');
    return 2;
  }
  let text, ledger;
  try {
    text = await readSource(pos[0]);
    if (opt('ledger')) ledger = await readSource(opt('ledger'));
  } catch (e) { err.write(`${e.message}\n`); return 2; }
  const r = await verify(text, { key: opt('key'), ledger, wallet: opt('wallet'), walletSalt: opt('salt'), rpcUrl: opt('rpc'), offline: args.includes('--offline') });
  out.write(args.includes('--json') ? JSON.stringify(r, null, 2) + '\n' : formatResult(r));
  return r.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  process.exitCode = await verifyMain(process.argv.slice(2));
}
