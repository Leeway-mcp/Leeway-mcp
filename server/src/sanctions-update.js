// Refreshes a recipient-screening list (sanctions.js) from the U.S. Treasury OFAC SDN list.
//
// Source: SDN.XML, the base XML edition of the Specially Designated Nationals list, as linked from OFAC's Sanctions List
// Service download page (https://sanctionslist.ofac.treas.gov/Home/static/sdn.html):
//   https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML
// The service answers with a redirect to a short-lived signed URL on its AWS GovCloud bucket
// (*.s3.us-gov-west-1.amazonaws.com); only those two hosts, over https, are followed. A HEAD request to the export URL
// returns a `Digest: sha-256<hex>` header; when present, the downloaded file must hash to it.
//
// Format (namespace https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML, schema XML.xsd next
// to the export): <sdnList><publshInformation><Publish_Date>MM/DD/YYYY</Publish_Date><Record_Count>N</Record_Count>
// </publshInformation><sdnEntry><uid/><firstName/>?<lastName/>…<idList><id><uid/><idType>Digital Currency Address - ETH
// </idType><idNumber>0x…</idNumber></id>…</idList></sdnEntry>…</sdnList>. Every id whose type is "Digital Currency
// Address - <ticker>" and whose number is a 0x address (ETH, USDT, USDC, ETC, ARB, BSC … on EVM chains) is kept.
// Checks before anything is written: the root element, a valid publish date, Record_Count equal to the number of
// entries (a truncated download fails), and at least MIN_ADDRESSES addresses.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FORMAT, addressesDigest, parseList } from './sanctions.js';

export const OFAC_SDN_URL = 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML';
export const OFAC_NAMESPACE = 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML';
const MIN_ADDRESSES = 10;
const MAX_BYTES = 200 * 1024 * 1024;
const HOSTS = [/^sanctionslistservice\.ofac\.treas\.gov$/, /^[a-z0-9.-]+\.s3\.us-gov-west-1\.amazonaws\.com$/, /^s3\.us-gov-west-1\.amazonaws\.com$/];

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const text = (s) => String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e.toLowerCase()] ?? m)).trim();
const tag = (block, name) => { const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(block); return m ? text(m[1]) : null; };

/**
 * Extracts the 0x digital currency addresses from SDN.XML text. Throws when the text is not the expected format.
 * @returns {{publishDate: string, recordCount: number, entriesSeen: number, namespace: string|null, addresses: object[], idTypes: Record<string, number>}}
 */
export function extractOfac(xml) {
  const s = String(xml);
  const root = /<sdnList\b([^>]*)>/.exec(s);
  if (!root) throw new Error('not an OFAC SDN.XML file: no <sdnList> root element');
  const namespace = /\bxmlns="([^"]*)"/.exec(root[1])?.[1] ?? null;
  const pub = /<publshInformation>([\s\S]*?)<\/publshInformation>/.exec(s);
  if (!pub) throw new Error('no <publshInformation> block (the format changed: check the schema before trusting this file)');
  const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(tag(pub[1], 'Publish_Date') ?? '');
  const publishDate = d ? `${d[3]}-${d[1]}-${d[2]}` : null;
  if (!publishDate || !Number.isFinite(Date.parse(`${publishDate}T00:00:00Z`)) || new Date(`${publishDate}T00:00:00Z`).toISOString().slice(0, 10) !== publishDate) throw new Error('no valid <Publish_Date> (MM/DD/YYYY)');
  const recordCount = Number(tag(pub[1], 'Record_Count'));
  const byAddr = new Map(), idTypes = {};
  let entriesSeen = 0;
  for (const m of s.matchAll(/<sdnEntry>([\s\S]*?)<\/sdnEntry>/g)) {
    entriesSeen++;
    const e = m[1];
    const head = e.split(/<(?:sdnType|programList|akaList|idList)>/)[0];
    const uid = Number(tag(head, 'uid'));
    const name = [tag(head, 'firstName'), tag(head, 'lastName')].filter(Boolean).join(' ');
    for (const idm of e.matchAll(/<id>([\s\S]*?)<\/id>/g)) {
      const type = tag(idm[1], 'idType') ?? '';
      const ct = /^Digital Currency Address - ([A-Za-z0-9]{1,12})$/.exec(type);
      if (!ct) continue;
      idTypes[ct[1]] = (idTypes[ct[1]] ?? 0) + 1;
      const num = (tag(idm[1], 'idNumber') ?? '').trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(num)) continue;
      const a = num.toLowerCase();
      const prev = byAddr.get(a);
      byAddr.set(a, { address: a, types: [...new Set([...(prev?.types ?? []), ct[1].toUpperCase()])].sort(), ...(Number.isSafeInteger(prev?.sdn_uid ?? uid) && { sdn_uid: prev?.sdn_uid ?? uid }), ...((prev?.name ?? name) && { name: (prev?.name ?? name).slice(0, 120) }) });
    }
  }
  if (!Number.isSafeInteger(recordCount) || recordCount <= 0) throw new Error('no valid <Record_Count>');
  if (entriesSeen !== recordCount) throw new Error(`Record_Count says ${recordCount} entries, the file has ${entriesSeen} (truncated or damaged download)`);
  const addresses = [...byAddr.values()].sort((x, y) => x.address.localeCompare(y.address));
  if (addresses.length < MIN_ADDRESSES) throw new Error(`only ${addresses.length} 0x addresses found (expected at least ${MIN_ADDRESSES}): the format may have changed, nothing written`);
  return { publishDate, recordCount, entriesSeen, namespace, addresses, idTypes };
}

/** The pinned list document for an SDN.XML download. */
export function buildList(buf, { url = OFAC_SDN_URL, fetchedAt = new Date().toISOString() } = {}) {
  const x = extractOfac(buf.toString('utf8'));
  return {
    format: FORMAT,
    list: 'OFAC SDN',
    source: 'U.S. Department of the Treasury, Office of Foreign Assets Control: Specially Designated Nationals and Blocked Persons List (SDN.XML), digital currency addresses in 0x form',
    url,
    list_date: x.publishDate,
    fetched_at: fetchedAt,
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
    record_count: x.recordCount,
    namespace: x.namespace,
    id_types_seen: x.idTypes,
    count: x.addresses.length,
    addresses_sha256: addressesDigest(x.addresses.map((a) => a.address)),
    notice: 'Convenience screening data, not legal advice. Lists change: refresh with `npm run update-sanctions` (maintainers) or `leeway-mcp sanctions update --out <file>` plus LEEWAY_SANCTIONS_FILE. docs/SCREENING.md',
    addresses: x.addresses,
  };
}

const allowedHost = (u) => u.protocol === 'https:' && HOSTS.some((re) => re.test(u.hostname));

/**
 * Downloads SDN.XML: https only, redirects followed by hand (at most 3, allowed hosts only), at most MAX_BYTES, and,
 * when the export URL publishes a Digest header, the SHA-256 must match it.
 */
export async function downloadSdn({ url = OFAC_SDN_URL, fetchImpl = globalThis.fetch, timeoutMs = 180_000 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let digest = null;
  try {
    const h = await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal });
    const m = /sha-?256[=:]?\s*([0-9a-f]{64})/i.exec(h.headers.get('digest') ?? '');
    if (m) digest = m[1].toLowerCase();
  } catch { /* the digest is a cross-check only */ }
  let target = new URL(url);
  for (let hop = 0; hop <= 3; hop++) {
    if (!allowedHost(target)) throw new Error(`refusing to download from ${target.protocol}//${target.host} (allowed: https on sanctionslistservice.ofac.treas.gov and its GovCloud bucket)`);
    const res = await fetchImpl(target.href, { redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`HTTP ${res.status} without a Location header`);
      target = new URL(loc, target);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${target.host}`);
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > MAX_BYTES) throw new Error(`the file is larger than ${MAX_BYTES / 1024 / 1024} MB`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error(`the file is larger than ${MAX_BYTES / 1024 / 1024} MB`);
    const sha = createHash('sha256').update(buf).digest('hex');
    if (digest && digest !== sha) throw new Error(`the download hashes to ${sha}, the server's Digest header says ${digest}`);
    return { buf, sha256: sha, digest, finalHost: target.host };
  }
  throw new Error('too many redirects');
}

/**
 * Downloads (or reads `from`), extracts, checks and writes the list to `out` (atomically). Returns a summary.
 * The written file is parsed back with sanctions.js parseList before it replaces the old one.
 */
export async function updateSanctions({ out, from = null, url = OFAC_SDN_URL, fetchImpl, now = Date.now() } = {}) {
  if (!out) throw new Error('no output file');
  const got = from ? { buf: fs.readFileSync(from), digest: null, finalHost: null } : await downloadSdn({ url, ...(fetchImpl && { fetchImpl }) });
  const doc = buildList(got.buf, { url, fetchedAt: new Date(now).toISOString() });
  const json = JSON.stringify(doc, null, 1) + '\n';
  const check = parseList(json, out, { now });
  if (check.errors.length) throw new Error(`the generated list does not parse: ${check.errors[0]}`);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  const tmp = `${out}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, json);
  fs.renameSync(tmp, out);
  return { out, list_date: doc.list_date, count: doc.count, sha256: doc.sha256, bytes: doc.bytes, record_count: doc.record_count, digest_checked: Boolean(got.digest), id_types_seen: doc.id_types_seen, from: from ?? url };
}
