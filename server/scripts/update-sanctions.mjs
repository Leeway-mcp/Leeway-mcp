// Refreshes the pinned recipient-screening list (src/sanctions-ofac-sdn.json) from the U.S. Treasury OFAC SDN list.
// The file records the source URL, the list's publish date, the SHA-256 of the SDN.XML it was extracted from and the
// SHA-256 of the address list; only this script (or `leeway-mcp sanctions update`) changes it. When the bundled file is
// rewritten, the BUNDLED_PIN block of src/sanctions.js (date, count, both digests) is rewritten with it: the code checks
// the shipped file against that pin at start, so commit both files together. Review the diff before committing: an
// address that disappears was delisted, one that appears was designated.
//   npm run update-sanctions                       download SDN.XML from OFAC's Sanctions List Service
//   npm run update-sanctions -- --from <file>      use an SDN.XML you downloaded yourself
//   npm run update-sanctions -- --out <file>       write somewhere else (then point LEEWAY_SANCTIONS_FILE at it); the pin is left alone
//   npm run update-sanctions -- --allow-older      accept a list dated before the one being replaced
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateSanctions, pinBundled, OFAC_SDN_URL } from '../src/sanctions-update.js';

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const bundled = path.join(SRC, 'sanctions-ofac-sdn.json');
const out = arg('out') ?? bundled;
try {
  const r = await updateSanctions({ out, from: arg('from'), allowOlder: process.argv.includes('--allow-older') });
  console.log(`wrote ${path.relative(process.cwd(), r.out) || r.out}: ${r.count} addresses, OFAC SDN list dated ${r.list_date}, ${r.record_count} SDN entries${r.previous ? ` (replaced the list dated ${r.previous.list_date}, ${r.previous.count} addresses)` : ''}`);
  console.log(`source ${r.from}`);
  console.log(`SDN.XML sha256 ${r.sha256} (${r.bytes} bytes)${r.digest_checked ? ', matches the server\'s Digest header' : ''}`);
  console.log(`digital currency id types seen: ${Object.entries(r.id_types_seen).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  if (path.resolve(out) === path.resolve(bundled)) {
    const changed = pinBundled(path.join(SRC, 'sanctions.js'), r);
    console.log(changed ? 'src/sanctions.js: BUNDLED_PIN rewritten to match (commit it with the list)' : 'src/sanctions.js: BUNDLED_PIN already matches');
  }
} catch (e) {
  console.error(`update-sanctions: ${e.message}. Nothing was written (source: ${arg('from') ?? OFAC_SDN_URL}).`);
  process.exit(1);
}
