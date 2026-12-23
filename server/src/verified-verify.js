#!/usr/bin/env node
// Leeway Verified v1: standalone verifier for statements, attestations and key documents
// (docs/specs/leeway-verified-v1.md, docs/VERIFIED.md). Not a certification: a verdict is never stronger than "valid".
//
//   node server/src/verified-verify.js <file|url> [--key <public key or fingerprint>] [--keys <key document file|url>]
//                                      [--fetch-keys] [--ledger <file|url>] [--statement <file|url>]
//                                      [--wallet 0x... [--salt <hex>]] [--rpc <url>] [--offline] [--json]
//   npx leeway-mcp verified verify <file|url> [same options]
//
// Needs no Leeway configuration, no wallet and no owner key: it reads the document, checks the Ed25519 signature,
// the signing key (against --key, or against the owner's key document given with --keys: role, rotation, revocation),
// the expiry, internal consistency, and, for a statement, the on-chain permission through a public RPC (read-only
// eth_call; skipped with --offline or when the owner did not disclose it), a ledger export (--ledger) and a wallet
// binding (--wallet); for an attestation, the ledger export and the statement it names (--statement). No network at
// all with --offline, except that --keys <https url> or --fetch-keys (the URL the document itself names) reads the key
// document over https, without redirects. Exit 0 when valid, 1 when invalid, 2 on usage errors.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { verifyDocument, PUBLIC_RPC, ATTESTATION_TYPE, KEYS_TYPE } from './verified-core.js';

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
/**
 * Reads a local file or an https URL (statements and ledger exports). A URL: https only, redirects never followed (a
 * redirect answer is an error, and a response that says it came from elsewhere is refused), the body streamed and cut
 * at 4 MB before it is read to the end.
 */
export async function readSource(src, { fetchImpl = fetch } = {}) {
  if (/^https:\/\//i.test(src)) {
    let res;
    try { res = await fetchImpl(src, { signal: AbortSignal.timeout(15000), redirect: 'error' }); } catch (e) {
      throw new Error(`${src}: ${/redirect/i.test(`${e?.message} ${e?.cause?.message ?? ''}`) ? 'the server redirected; redirects are not followed (use the final https URL)' : e?.message ?? e}`);
    }
    let from = null;
    try { from = res.url ? new URL(res.url) : null; } catch { from = null; }
    if (res.redirected || (res.status >= 300 && res.status < 400) || (from && (from.protocol !== 'https:' || from.host !== new URL(src).host))) throw new Error(`${src}: the server redirected; redirects are not followed (use the final https URL)`);
    if (!res.ok) throw new Error(`${src}: HTTP ${res.status}`);
    const reader = res.body?.getReader?.();
    if (!reader) { const t = await res.text(); if (Buffer.byteLength(t) > MAX_BYTES) throw new Error(`${src} is larger than 4 MB`); return t; }
    const chunks = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > MAX_BYTES) { reader.cancel().catch(() => {}); throw new Error(`${src} is larger than 4 MB`); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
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
export async function verify(statement, { key, keys, ledger, statement: stmt, wallet, walletSalt, rpc, rpcUrl, offline = false, now, fetchImpl } = {}) {
  let env = statement;
  if (typeof statement === 'string') {
    try { env = JSON.parse(statement); } catch { return { ok: false, verdict: 'invalid', checks: [{ id: 'format', status: 'fail', detail: 'not JSON' }], summary: null, payload: null, kind: 'unknown' }; }
  }
  const oc = env?.payload?.type === ATTESTATION_TYPE || env?.payload?.type === KEYS_TYPE ? null : env?.payload?.onchain;
  let client = rpc ?? null;
  if (!client && !offline && oc?.disclosed) {
    const url = rpcUrl || PUBLIC_RPC[oc.chain_id];
    if (url) client = httpRpc(url, { fetchImpl });
  }
  const hashPermission = oc?.disclosed ? await permissionHasher().catch(() => null) : null;
  return verifyDocument(env, { now, pinnedKey: key, keys, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex, rpc: client, ledger, statement: stmt, wallet, walletSalt, hashPermission });
}

const MARK = { pass: '✓', fail: '✗', warn: '!', skip: '·' };
// the report quotes the checked document (ids, fingerprints, approvers, details): a control, format or line-separator
// character in it is shown as a \u escape, so a document cannot add rows to the report or drive the terminal
const printable = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}/gu, (c) => `\\u${c.codePointAt(0).toString(16).padStart(4, '0')}`);
const KIND_LABEL = { statement: 'statement', attestation: 'attestation', keys: 'key document', unknown: 'document' };
/** Plain-text report. */
export function formatResult(r) {
  const head = r.verdict === 'valid' ? 'VALID' : r.verdict === 'valid-with-warnings' ? 'VALID, WITH WARNINGS' : 'INVALID';
  const kind = KIND_LABEL[r.kind] ?? 'statement';
  const lines = [`Leeway Verified ${kind}: ${head}`];
  const p = r.payload;
  const signed = r.signed ?? r.checks?.some((c) => c.id === 'signature' && c.status === 'pass');
  if (r.summary) lines.push(`  ${r.summary}`);
  else if (p && !signed) lines.push(`  The values in this ${kind} are claimed, NOT verified: its signature does not verify, so nobody signed them.`);
  if (r.kind !== 'attestation' && r.kind !== 'keys' && signed && p?.approval?.team) {
    const t = p.approval.team;
    lines.push(`  Team approvals: quorum ${t.quorum.join(', ')}; ${t.approvers_active} active approver(s); a deny ${t.deny_veto ? 'by one approver denies the request' : 'is one vote'}; Telegram votes ${t.telegram_votes ? 'count' : 'do not count'}${t.via_key_rules.length ? ` (except under ${t.via_key_rules.join(', ')}: key-signed votes only)` : ''}; decision links can only deny; no owner signature is required.`);
  }
  if (r.kind !== 'attestation' && r.kind !== 'keys' && signed && p?.subject?.shared_wallet) lines.push('  Shared wallet: every agent of this server pays from the same wallet, so a wallet binding cannot tell this agent\'s payments from another agent\'s (docs/VERIFIED.md).');
  if (r.kind === 'attestation' && signed && p?.decision?.approval?.team) {
    for (const v of p.decision.approval.team.votes) lines.push(`  vote: ${v.approver} ${v.decision} via ${v.via}${v.fingerprint ? ` (key ${v.fingerprint})` : ' (key not known)'}`);
  }
  for (const c of r.checks) lines.push(`  ${MARK[c.status] ?? '?'} ${c.id.padEnd(12)} ${c.detail}`);
  if (r.kind === 'attestation') lines.push('  Proves what the issuing server\'s ledger recorded about this one payment and which policy guarded it. It does not prove the payment was wise, that the host was uncompromised, or that anyone audited anything: not a certification (docs/VERIFIED.md).');
  else if (r.kind === 'keys') lines.push('  Proves which keys the holder of this owner key declares valid, rotated out or revoked. Trust in the owner key itself comes from a fingerprint published out of band: not a certification.');
  else lines.push('  Proves what the owner configured and signed, and the ledger head when it was issued. It does not prove that the agent has no other wallet, or how it behaves later: not a certification (docs/VERIFIED.md).');
  return lines.map(printable).join('\n') + '\n';
}

/** CLI entry: argv without the command words. Returns the exit code. */
export async function verifyMain(args, { out = process.stdout, err = process.stderr } = {}) {
  const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
  const valued = new Set(['--key', '--keys', '--ledger', '--statement', '--wallet', '--salt', '--rpc']);
  const pos = args.filter((a, i) => !a.startsWith('--') && !valued.has(args[i - 1]));
  if (!pos[0] || args.includes('--help')) {
    err.write('usage: leeway-mcp verified verify <statement|attestation|key document file|https url> [--key <public key|fingerprint>] [--keys <key document file|url>] [--fetch-keys] [--ledger <ledger.jsonl|url>] [--statement <statement.json|url>] [--wallet 0x... [--salt <hex>]] [--rpc <url>] [--offline] [--json]\n');
    return 2;
  }
  let text, ledger, keys, stmt;
  const offline = args.includes('--offline');
  const isUrl = (s) => /^[a-z]+:\/\//i.test(String(s ?? ''));
  if (offline && (args.includes('--fetch-keys') || [pos[0], opt('ledger'), opt('statement'), opt('keys')].some(isUrl))) { err.write('--offline: nothing is read from the network (no URLs, no --fetch-keys); save the files and pass them\n'); return 2; }
  try {
    text = await readSource(pos[0]);
    if (opt('ledger')) ledger = await readSource(opt('ledger'));
    if (opt('statement')) stmt = await readSource(opt('statement'));
    if (opt('keys')) keys = await readSource(opt('keys'));
    else if (args.includes('--fetch-keys')) {
      // the only network the verifier opens on its own: the key document at the https URL the document names, no redirects.
      // Only with the owner fingerprint pinned: the URL comes from the document itself, so an attacker's document points
      // at an attacker's key document, which lists the attacker's keys
      if (!opt('key')) { err.write('--fetch-keys needs --key <owner fingerprint>: the document names its own key document URL, and that document is only worth the key the owner published\n'); return 2; }
      let url = null;
      try { url = JSON.parse(text)?.payload?.issuer?.keys ?? null; } catch { /* reported by the verifier */ }
      if (!url) { err.write('--fetch-keys: the document names no issuer.keys URL\n'); return 2; }
      if (!/^https:\/\//i.test(url)) { err.write(`--fetch-keys: ${url} is not an https URL\n`); return 2; }
      keys = await readSource(url);
    }
  } catch (e) { err.write(`${e.message}\n`); return 2; }
  const r = await verify(text, { key: opt('key'), keys, ledger, statement: stmt, wallet: opt('wallet'), walletSalt: opt('salt'), rpcUrl: opt('rpc'), offline });
  out.write(args.includes('--json') ? JSON.stringify(r, null, 2) + '\n' : formatResult(r));
  return r.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  process.exitCode = await verifyMain(process.argv.slice(2));
}
