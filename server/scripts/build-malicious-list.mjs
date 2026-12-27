// Builds the bundled malicious-address list (src/malicious-addresses.json) from local copies of its public sources, and
// rewrites the MALICIOUS_PIN block of src/sanctions.js to match: the code checks the shipped file against that pin at start,
// so commit both files together. Offline: download the sources yourself, check them, then run this. Review the diff
// before committing (an address that disappears left a source, one that appears was added to one).
//
//   node scripts/build-malicious-list.mjs --fbi <psa250226.html> --fbi-fetched <YYYY-MM-DD> \
//        --mew <addresses-darklist.json> --mew-commit <40-hex commit> --mew-license <LICENSE> [--date <YYYY-MM-DD>] [--out <file>]
//
// Sources (each one's licence was read from its own text, docs/SCREENING.md "Malicious-address list"):
//   - FBI IC3 Public Service Announcement I-022625-PSA (2025-02-26), the Ethereum addresses FBI lists as holding or having
//     held assets from the Bybit theft: https://www.ic3.gov/PSA/2025/PSA250226. A work of the U.S. federal government:
//     not subject to copyright in the United States (17 U.S.C. 105).
//   - MyEtherWallet ethereum-lists, src/addresses/addresses-darklist.json, at a pinned commit:
//     https://github.com/MyEtherWallet/ethereum-lists. MIT licence (its text is carried in the bundled file).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
const need = (name) => { const v = arg(name); if (!v) throw new Error(`--${name} is required`); return v; };
import { sourcesCanonical } from '../src/sanctions-core.js';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const ADDR = /^0x[0-9a-f]{40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const digestOf = (xs) => sha([...new Set(xs)].sort().join('\n'));

try {
  const fbiFile = need('fbi'), mewFile = need('mew'), commit = need('mew-commit'), licFile = need('mew-license');
  const fetched = need('fbi-fetched');
  const date = arg('date') ?? new Date().toISOString().slice(0, 10);
  if (!DATE.test(fetched) || !DATE.test(date)) throw new Error('--fbi-fetched and --date are YYYY-MM-DD');
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('--mew-commit must be the 40-hex commit the darklist was read at');

  // FBI PSA: every 0x address of the page's address list (the page names no other 0x string)
  const html = fs.readFileSync(fbiFile);
  const text = html.toString('utf8');
  if (!/I-022625-PSA/.test(text)) throw new Error(`${fbiFile} is not IC3 PSA I-022625-PSA`);
  const fbi = [...new Set([...text.matchAll(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g)].map((m) => m[0].toLowerCase()))];
  if (fbi.length < 40) throw new Error(`${fbiFile}: ${fbi.length} addresses, expected about 51 (the page changed?)`);

  // MEW darklist: [{address, comment, date}]
  const mewBuf = fs.readFileSync(mewFile);
  const mewDoc = JSON.parse(mewBuf.toString('utf8'));
  if (!Array.isArray(mewDoc) || !mewDoc.length) throw new Error(`${mewFile} is not the darklist array`);
  const mewAll = mewDoc.map((x) => String(x?.address ?? '').trim().toLowerCase());
  const bad = mewAll.filter((a) => !ADDR.test(a));
  if (bad.length) throw new Error(`${mewFile}: ${bad.length} entries are not 0x addresses`);
  const mewLast = mewDoc.map((x) => String(x?.date ?? '')).filter((d) => DATE.test(d)).sort().at(-1);
  // the years its reports were made: a card shows them, so the list's last change is not read as the date of a flag
  const mewYears = mewDoc.map((x) => String(x?.date ?? '').slice(0, 4)).filter((y) => /^\d{4}$/.test(y)).sort();
  const mewReports = mewYears.length ? (mewYears[0] === mewYears.at(-1) ? mewYears[0] : `${mewYears[0]}–${mewYears.at(-1)}`) : null;
  const license = fs.readFileSync(licFile, 'utf8').replace(/\r\n/g, '\n').trim();
  if (!/^MIT License/.test(license) || !/Permission is hereby granted, free of charge/.test(license)) throw new Error(`${licFile} is not the MIT licence text`);

  // one source per address: the FBI list first (a newer, specific attribution), then the darklist
  const seen = new Set();
  const take = (xs) => { const out = []; for (const a of xs) if (!seen.has(a)) { seen.add(a); out.push(a); } return out.sort(); };
  const fbiAddrs = take(fbi), mewAddrs = take(mewAll);
  const all = [...fbiAddrs, ...mewAddrs];
  const entries = [...fbiAddrs.map((a) => `${a} fbi-ic3-i-022625`), ...mewAddrs.map((a) => `${a} mew-darklist`)].sort();
  const doc = {
    format: 'leeway-malicious/v1',
    list: 'Leeway malicious-address list',
    list_date: date,
    notice: 'Addresses public sources name as holding stolen funds or collecting for scams. A hit is a deny ("counterparty is flagged as malicious"), like a GoPlus malicious flag; LEEWAY_MALICIOUS_LIST=off in the environment turns it off. Not a complete list: an address missing here is not cleared. docs/SCREENING.md',
    sources: [
      {
        id: 'fbi-ic3-i-022625', name: 'FBI IC3 PSA I-022625-PSA', published: '2025-02-26', url: 'https://www.ic3.gov/PSA/2025/PSA250226',
        description: 'Ethereum addresses FBI lists as holding or having held assets from the Bybit theft (TraderTraitor)',
        license: 'U.S. federal government work: not subject to copyright in the United States (17 U.S.C. 105)',
        fetched_at: fetched, page_sha256: sha(html), count: fbiAddrs.length, addresses_sha256: digestOf(fbiAddrs),
      },
      {
        id: 'mew-darklist', name: 'MyEtherWallet darklist', published: mewLast, ...(mewReports && { reports: mewReports }), url: `https://github.com/MyEtherWallet/ethereum-lists/blob/${commit}/src/addresses/addresses-darklist.json`,
        description: 'Addresses MyEtherWallet marks for a warning: phishing, scam and stolen-funds reports, 2017-2020 (MyEtherWallet says it may occasionally get one wrong; last changed upstream on the published date)',
        license: 'MIT', license_text: license, commit, file_sha256: sha(mewBuf), upstream_entries: mewDoc.length,
        count: mewAddrs.length, addresses_sha256: digestOf(mewAddrs),
      },
    ],
    count: all.length,
    addresses_sha256: digestOf(all),
    entries_sha256: sha(entries.join('\n')),
    sources_sha256: null, // set below, over the sources as written
    addresses: { 'fbi-ic3-i-022625': fbiAddrs, 'mew-darklist': mewAddrs },
  };
  doc.sources_sha256 = sha(sourcesCanonical(doc.sources));
  const out = arg('out') ?? path.join(SRC, 'malicious-addresses.json');
  const json = `${JSON.stringify(doc, null, 1)}\n`;
  fs.writeFileSync(out, json);
  console.log(`wrote ${out}: ${doc.count} addresses (${fbiAddrs.length} FBI, ${mewAddrs.length} MyEtherWallet), ${Buffer.byteLength(json)} bytes`);
  console.log(`addresses sha256 ${doc.addresses_sha256} · entries sha256 ${doc.entries_sha256}`);
  if (!arg('out')) {
    const js = path.join(SRC, 'sanctions.js');
    const src = fs.readFileSync(js, 'utf8');
    const block = `export const MALICIOUS_PIN = {\n  list_date: '${doc.list_date}',\n  count: ${doc.count},\n  addresses_sha256: '${doc.addresses_sha256}',\n  entries_sha256: '${doc.entries_sha256}',\n  sources_sha256: '${doc.sources_sha256}',\n};`;
    const next = src.replace(/export const MALICIOUS_PIN = \{[\s\S]*?\n\};/, block);
    if (next === src && !src.includes(block)) throw new Error('MALICIOUS_PIN not found in src/sanctions.js');
    fs.writeFileSync(js, next);
    console.log(next === src ? 'src/sanctions.js: MALICIOUS_PIN already matches' : 'src/sanctions.js: MALICIOUS_PIN rewritten to match (commit it with the list)');
  }
} catch (e) {
  console.error(`build-malicious-list: ${e.message}. Nothing was written.`);
  process.exit(1);
}
