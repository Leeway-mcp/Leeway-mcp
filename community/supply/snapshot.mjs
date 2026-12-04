#!/usr/bin/env node
// $LEEWAY public supply endpoints, computed only from Robinhood Chain data (no estimates, no off-chain input
// except the excluded-address list in community/supply/excluded.json, which the owner fills with public sources).
//
// Method (all reads pinned to one block, so every number refers to the same chain state):
//   onchainTotal = token.totalSupply()                                  (already net of burn() calls, if any)
//   burned       = balanceOf(0x…dEaD) + balanceOf(0x0)                  (tokens nobody can move)
//   total        = onchainTotal − burned                                (CoinGecko's "Total Supply")
//   excluded     = Σ balanceOf(a) for a in excluded.json                (locked / team / treasury, publicly sourced)
//   circulating  = total − excluded
//
// Writes:
//   site/api/supply/total.txt, circulating.txt    plain number, whole tokens with all 18 decimals, no newline
//   site/api/supply/total.json, circulating.json  the same number as a bare JSON value (CoinGecko asks for JSON)
//   site/api/supply.json                          full detail: method, block, timestamp, every balance read
//
// Usage: node community/supply/snapshot.mjs [--out-dir site]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RPC, TOKEN, DEAD, DEPLOY_BLOCK } from '../burns/snapshot.mjs';

export const ZERO = '0x0000000000000000000000000000000000000000';
export const CHAIN_ID = 4663;
export const DECIMALS = 18;
export const BURN_ADDRESSES = [DEAD, ZERO];
const EXPLORER = 'https://robinhoodchain.blockscout.com';
const SITE = 'https://leeway.icu';
const ADDR = /^0x[0-9a-fA-F]{40}$/;

async function rpc(method, params, { rpcUrl = RPC, fetchImpl = globalThis.fetch } = {}) {
  for (let i = 0; i < 5; i++) {
    const r = await fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 800 * (i + 1))); continue; }
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  }
  throw new Error(`${method}: rate limited`);
}

const word = (hex) => {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(hex)) throw new Error(`bad eth_call result: ${hex}`);
  return BigInt(hex);
};
const balanceData = (a) => '0x70a08231' + a.slice(2).toLowerCase().padStart(64, '0');

/** Base units -> "123.000000000000000000" (every decimal kept, no rounding, no thousands separators). */
export function formatUnits(v, decimals = DECIMALS) {
  if (typeof v !== 'bigint' || v < 0n) throw new Error('formatUnits: non-negative bigint required');
  const s = v.toString().padStart(decimals + 1, '0');
  return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
}

/** Validates excluded.json. Throws on anything ambiguous: we never guess an address's role. */
export function validateExcluded(doc) {
  const list = Array.isArray(doc) ? doc : doc?.addresses;
  if (!Array.isArray(list)) throw new Error('excluded.json: "addresses" must be an array');
  const seen = new Set();
  return list.map((e, i) => {
    const where = `excluded.json addresses[${i}]`;
    if (!e || typeof e !== 'object') throw new Error(`${where}: must be an object`);
    if (!ADDR.test(e.address ?? '')) throw new Error(`${where}: address must be 0x + 40 hex`);
    for (const k of ['label', 'reason', 'source']) if (typeof e[k] !== 'string' || !e[k].trim()) throw new Error(`${where}: "${k}" is required (public, checkable)`);
    const a = e.address.toLowerCase();
    if (BURN_ADDRESSES.some((b) => b.toLowerCase() === a)) throw new Error(`${where}: burn addresses are already subtracted from total`);
    if (a === TOKEN.toLowerCase()) throw new Error(`${where}: list the holder, not the token contract`);
    if (seen.has(a)) throw new Error(`${where}: duplicate address`);
    seen.add(a);
    return { address: a, label: e.label.trim(), reason: e.reason.trim(), source: e.source.trim() };
  });
}

/** Reads every number at one pinned block and returns the supply document. */
export async function readSupply({ excluded = [], rpcUrl = RPC, fetchImpl = globalThis.fetch, now = () => new Date() } = {}) {
  const o = { rpcUrl, fetchImpl };
  const block = parseInt(await rpc('eth_blockNumber', [], o), 16);
  if (!Number.isSafeInteger(block) || block < DEPLOY_BLOCK) throw new Error(`bad head block ${block}`);
  const tag = '0x' + block.toString(16);
  const call = async (data) => word(await rpc('eth_call', [{ to: TOKEN, data }, tag], o));
  const blockInfo = await rpc('eth_getBlockByNumber', [tag, false], o);
  const decimals = Number(await call('0x313ce567'));
  if (decimals !== DECIMALS) throw new Error(`decimals() returned ${decimals}, expected ${DECIMALS}`);
  const onchainTotal = await call('0x18160ddd');

  const burnRows = [];
  for (const a of BURN_ADDRESSES) burnRows.push({ address: a, balance: await call(balanceData(a)) });
  const burned = burnRows.reduce((s, r) => s + r.balance, 0n);
  const exRows = [];
  for (const e of excluded) exRows.push({ ...e, balance: await call(balanceData(e.address)) });
  const excludedSum = exRows.reduce((s, r) => s + r.balance, 0n);

  if (burned > onchainTotal) throw new Error('burned balance exceeds totalSupply');
  const total = onchainTotal - burned;
  if (excludedSum > total) throw new Error('excluded balances exceed total supply');
  const circulating = total - excludedSum;

  const fmt = (v) => ({ raw: v.toString(), tokens: formatUnits(v) });
  return {
    token: TOKEN, symbol: 'LEEWAY', chain: 'Robinhood Chain', chainId: CHAIN_ID, decimals,
    block, blockTime: new Date(parseInt(blockInfo.timestamp, 16) * 1000).toISOString(), generatedAt: now().toISOString(),
    totalSupply: formatUnits(total),
    circulatingSupply: formatUnits(circulating),
    breakdown: {
      onchainTotalSupply: fmt(onchainTotal),
      burned: { ...fmt(burned), addresses: burnRows.map((r) => ({ address: r.address, ...fmt(r.balance) })) },
      total: fmt(total),
      excluded: { ...fmt(excludedSum), addresses: exRows.map((r) => ({ address: r.address, label: r.label, reason: r.reason, source: r.source, ...fmt(r.balance) })) },
      circulating: fmt(circulating),
    },
    method: [
      'All values are read from the token contract over the public Robinhood Chain RPC at the block above.',
      'onchainTotalSupply = totalSupply()',
      'burned = balanceOf(0x000000000000000000000000000000000000dEaD) + balanceOf(0x0000000000000000000000000000000000000000)',
      'total = onchainTotalSupply - burned',
      'excluded = sum of balanceOf(address) for every address in community/supply/excluded.json (each with label, reason and public source)',
      'circulating = total - excluded',
      'Amounts are whole tokens with all 18 decimals; "raw" is the integer in base units.',
    ],
    endpoints: {
      total: `${SITE}/api/supply/total.txt`, circulating: `${SITE}/api/supply/circulating.txt`,
      totalJson: `${SITE}/api/supply/total.json`, circulatingJson: `${SITE}/api/supply/circulating.json`,
      detail: `${SITE}/api/supply.json`, burnLedger: `${SITE}/token/burns.json`,
    },
    sources: {
      rpc: rpcUrl, contract: `${EXPLORER}/token/${TOKEN}`, deadAddress: `${EXPLORER}/address/${DEAD}`,
      code: 'https://github.com/Leeway-mcp/Leeway-mcp/blob/main/community/supply/snapshot.mjs',
      excludedList: 'https://github.com/Leeway-mcp/Leeway-mcp/blob/main/community/supply/excluded.json',
    },
  };
}

/** Writes the five public files under outDir (normally site/). */
export function writeSupply(doc, outDir) {
  const dir = path.join(outDir, 'api', 'supply');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'total.txt'), doc.totalSupply);
  fs.writeFileSync(path.join(dir, 'circulating.txt'), doc.circulatingSupply);
  fs.writeFileSync(path.join(dir, 'total.json'), doc.totalSupply);
  fs.writeFileSync(path.join(dir, 'circulating.json'), doc.circulatingSupply);
  fs.writeFileSync(path.join(outDir, 'api', 'supply.json'), JSON.stringify(doc, null, 2) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, '../..');
  const i = process.argv.indexOf('--out-dir');
  const outDir = i > 0 ? path.resolve(process.argv[i + 1]) : path.join(root, 'site');
  const excluded = validateExcluded(JSON.parse(fs.readFileSync(path.join(here, 'excluded.json'), 'utf8')));
  const doc = await readSupply({ excluded });
  writeSupply(doc, outDir);
  console.log(`block ${doc.block} · total ${doc.totalSupply} · circulating ${doc.circulatingSupply} · ${excluded.length} excluded address(es) → ${path.relative(root, outDir) || '.'}/api/`);
}
