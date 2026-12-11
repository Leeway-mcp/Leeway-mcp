// Spender and counterparty checks for Wallet Watch.
//   - Leeway blocklist: a local JSON file (community/crew/watch-blocklist.json, or CREW_WATCH_BLOCKLIST), re-read when
//     it changes. Entries are added only with a public source; the file ships empty rather than with guesses.
//   - GoPlus address security, through the MCP server's own client (server/src/data.js addressSecurity: its rate-limit
//     spacing and 10-minute cache) and read the same way the server reads it: every field equal to "1" except
//     contract_address is a flag. Fail-safe: an error, a malformed answer or the lookup budget means "could not
//     check", never "clean".
//   - Contract code and age: eth_getCode now and youngContractBlocks ago. No code now: a plain wallet. Code now but
//     none a day ago: a brand-new contract. If the node cannot serve the old state, age stays unknown.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanError } from './rpc.mjs';

const lc = (s) => String(s ?? '').toLowerCase();
const ADDR = /^0x[0-9a-f]{40}$/;
export const DEFAULT_BLOCKLIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../watch-blocklist.json');

/** Parses the blocklist file: { version: 1, addresses: [{ address, label, source, added }] }. Throws when malformed. */
export function parseBlocklist(raw) {
  const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!j || j.version !== 1 || !Array.isArray(j.addresses)) throw new Error('blocklist: expected { "version": 1, "addresses": [...] }');
  const out = new Map();
  j.addresses.forEach((e, i) => {
    const a = lc(e?.address);
    if (!ADDR.test(a)) throw new Error(`blocklist: entry #${i + 1} has no valid address`);
    if (typeof e.source !== 'string' || !e.source.trim()) throw new Error(`blocklist: entry #${i + 1} needs a source (where the evidence is)`);
    out.set(a, { label: String(e.label || 'blocklisted').slice(0, 80), source: e.source.slice(0, 200) });
  });
  return out;
}

/** A blocklist that follows its file: reloaded when the modification time changes; a broken edit keeps the last good list. */
export function fileBlocklist(file = process.env.CREW_WATCH_BLOCKLIST || DEFAULT_BLOCKLIST, { log = () => {} } = {}) {
  let list = new Map(), mtime = null, lastError = null;
  return function current() {
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs !== mtime) {
        mtime = st.mtimeMs;
        list = parseBlocklist(fs.readFileSync(file, 'utf8'));
        lastError = null;
        log(`blocklist: ${list.size} address(es) loaded`);
      }
    } catch (e) {
      const msg = cleanError(e.message);
      if (msg !== lastError) log(`blocklist: not loaded (${msg}); keeping ${list.size} address(es)`);
      lastError = msg;
    }
    return list;
  };
}

/** GoPlus answer -> flag names, as server/src/tools.js reads it. */
export function goplusFlags(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r) || r.unavailable) throw new Error('malformed reputation answer');
  return Object.entries(r).filter(([k, v]) => v === '1' && k !== 'contract_address').map(([k]) => k.replace(/_/g, ' ').slice(0, 40));
}

/**
 * @param {object} o
 * @param {Function} o.addressSecurity  (address) => GoPlus result; throws when unavailable
 * @param {number} [o.lookupsPerPoll]   GoPlus lookups allowed per poll (its free tier allows about 30 a minute)
 */
export function makeSpenderCheck({ addressSecurity, lookupsPerPoll = 20, cacheMs = 10 * 60_000, now = Date.now }) {
  const cache = new Map();
  let budget = lookupsPerPoll;
  return {
    newPoll() { budget = lookupsPerPoll; },
    /** @returns {Promise<{blocklisted:string|null, goplus:{status:'flagged'|'clean'|'unavailable', flags:string[], reason?:string}, kind:'contract'|'wallet'|'delegated'|'unknown', young:boolean|null}>} */
    async check(c, rpc, spender, block, blocklist) {
      const a = lc(spender);
      const key = `${c.key}:${a}`;
      const hit = cache.get(key);
      const bl = blocklist.get(a)?.label ?? null;
      if (hit && now() - hit.at < cacheMs) return { ...hit.v, blocklisted: bl };
      let goplus;
      if (budget <= 0) goplus = { status: 'unavailable', flags: [], reason: 'lookup budget used up' };
      else {
        budget--;
        try {
          const flags = goplusFlags(await addressSecurity(a));
          goplus = flags.length ? { status: 'flagged', flags } : { status: 'clean', flags: [] };
        } catch (e) { goplus = { status: 'unavailable', flags: [], reason: cleanError(e?.message, 100) }; }
      }
      let kind = 'unknown', young = null;
      try {
        const codeNow = lc(await rpc.call('eth_getCode', [a, '0x' + block.toString(16)]));
        if (codeNow === '0x' || codeNow === '') kind = 'wallet';
        else if (codeNow.startsWith('0xef0100') && codeNow.length === 48) kind = 'delegated';
        else {
          kind = 'contract';
          try {
            const old = lc(await rpc.call('eth_getCode', [a, '0x' + Math.max(0, block - c.youngContractBlocks).toString(16)]));
            young = old === '0x' || old === '';
          } catch { young = null; } // old state not served (pruned node): age unknown
        }
      } catch { kind = 'unknown'; }
      const v = { goplus, kind, young };
      if (goplus.status !== 'unavailable') { cache.set(key, { at: now(), v }); if (cache.size > 5000) cache.delete(cache.keys().next().value); }
      return { ...v, blocklisted: bl };
    },
  };
}
