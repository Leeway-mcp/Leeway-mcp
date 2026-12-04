// Treasury claims for check-site-claims.mjs (offline, no network):
//   - site/treasury/config.json: `address` is null or a valid 0x address, chains are well formed;
//   - site/treasury/ledger.json verifies (hash chain recomputed, count/head/redacted match, nothing unsafe);
//   - while the address is null, no treasury number is published: the ledger is empty, the page says
//     "Treasury setup in progress", the live block is hidden and every data-tnum placeholder holds no digit.
// checkTreasury() returns [name, ok, extra] rows so it can be tested without touching the real files.
import fs from 'node:fs';
import path from 'node:path';
import { verifyExport } from '../../community/treasury/lib.mjs';

const ADDR = /^0x[0-9a-fA-F]{40}$/;

export function checkTreasury({ config, ledger, html }) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);
  const addr = config?.address;
  add('treasury config: address is null or a valid address', addr === null || (typeof addr === 'string' && ADDR.test(addr)), String(addr));
  const chains = Array.isArray(config?.chains) ? config.chains : [];
  add('treasury config: chains listed with an https RPC', chains.length > 0 && chains.every((c) => /^https:\/\//.test(c?.rpc || '') && Number.isInteger(c?.chainId)), `${chains.length} chain(s)`);
  add('treasury config: token addresses are valid', chains.every((c) => (c.tokens || []).every((t) => ADDR.test(t?.address || '') && Number.isInteger(t?.decimals ?? 18))));

  const v = verifyExport(ledger);
  add('treasury ledger.json verifies (hash chain recomputed)', v.ok, v.ok ? `${v.count} entries, ${v.redacted} redacted, head ${String(v.head).slice(0, 12)}…` : `${v.firstBadSeq ? `entry ${v.firstBadSeq}: ` : ''}${v.error}`);

  if (addr == null) {
    add('treasury: no ledger entries published before the address is set', (ledger?.entries?.length ?? 0) === 0 && (ledger?.count ?? 0) === 0, `${ledger?.entries?.length ?? '?'} entries`);
    add('treasury page says "Treasury setup in progress"', /Treasury setup in progress/.test(html));
    const live = html.match(/<div class="tu-live" id="live"([^>]*)>/);
    add('treasury page: live numbers block is hidden by default', Boolean(live) && /\bhidden\b/.test(live[1]));
    const nums = [...html.matchAll(/<([a-z0-9]+)\b[^>]*\bdata-tnum\b[^>]*>([^<]*)</gi)].map((m) => m[2]);
    add('treasury page: no static treasury numbers before setup', nums.every((t) => !/\d/.test(t)), nums.join(' | '));
  } else {
    add('treasury page: has the live block for an address', /id="live"/.test(html));
  }
  return rows;
}

export function readTreasuryFiles(root) {
  const read = (p) => fs.readFileSync(path.join(root, 'site', p), 'utf8');
  return { config: JSON.parse(read('treasury/config.json')), ledger: JSON.parse(read('treasury/ledger.json')), html: read('treasury.html') };
}
