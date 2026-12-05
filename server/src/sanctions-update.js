// Refreshes a recipient-screening list (sanctions.js) from the U.S. Treasury OFAC SDN list.
//
// Source: SDN.XML, the base XML edition of the Specially Designated Nationals list, as linked from OFAC's Sanctions List
// Service download page (https://sanctionslist.ofac.treas.gov/Home/static/sdn.html):
//   https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML
// The service answers with a redirect to a short-lived signed URL on its AWS GovCloud bucket
// (wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com, the one bucket observed); only those two hosts, over
// https, are followed. A HEAD request to the export URL returns a `Digest: sha-256<hex>` header; when present, the
// downloaded file must hash to it. The body is streamed with a running size cap (MAX_BYTES).
//
// Format (namespace https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML, schema XML.xsd next
// to the export): <sdnList><publshInformation><Publish_Date>MM/DD/YYYY</Publish_Date><Record_Count>N</Record_Count>
// </publshInformation><sdnEntry><uid/><firstName/>?<lastName/>…<idList><id><uid/><idType>Digital Currency Address - ETH
// </idType><idNumber>0x…</idNumber></id>…</idList></sdnEntry>…</sdnList>. Every id whose type is "Digital Currency
// Address - <ticker>" and whose number is a 0x address (ETH, USDT, USDC, ETC, ARB, BSC … on EVM chains) is kept. The
// <sdnEntry> and <id> blocks are found with indexOf (linear in the file size, whatever the content).
// Checks before anything is written: the root element, a valid publish date, Record_Count equal to the number of
// entries (a truncated download fails), at least one address, and, against the list being replaced: no older publish
// date (unless `allowOlder`) and at least MIN_KEEP_RATIO of its address count (a format change that loses most
// addresses fails).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FORMAT, addressesDigest, parseList } from './sanctions.js';

export const OFAC_SDN_URL = 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML';
export const OFAC_NAMESPACE = 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML';
/** A refreshed list must keep at least this share of the previous list's addresses. */
export const MIN_KEEP_RATIO = 0.6;
const MAX_BYTES = 200 * 1024 * 1024;
export const OFAC_BUCKET_HOST = 'wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com';
const HOSTS = ['sanctionslistservice.ofac.treas.gov', OFAC_BUCKET_HOST];

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const text = (s) => String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e.toLowerCase()] ?? m)).trim();
const tag = (block, name) => { const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(block); return m ? text(m[1]) : null; };
/** The inner texts of every <name>…</name> block of `s`, found with indexOf: linear, an unclosed tag ends the scan. */
function blocks(s, name) {
  const open = `<${name}>`, close = `</${name}>`, out = [];
  let i = 0;
  for (;;) {
    const a = s.indexOf(open, i);
    if (a < 0) break;
    const b = s.indexOf(close, a + open.length);
    if (b < 0) break;
    out.push(s.slice(a + open.length, b));
    i = b + close.length;
  }
  return out;
}

/**
 * Extracts the 0x digital currency addresses from SDN.XML text. Throws when the text is not the expected format.
 * @returns {{publishDate: string, recordCount: number, entriesSeen: number, namespace: string|null, addresses: object[], idTypes: Record<string, number>}}
 */
export function extractOfac(xml) {
  const s = String(xml);
  const root = /<sdnList\b([^>]*)>/.exec(s);
  if (!root) throw new Error('not an OFAC SDN.XML file: no <sdnList> root element');
  const namespace = /\bxmlns="([^"]*)"/.exec(root[1])?.[1] ?? null;
  const pub = blocks(s, 'publshInformation')[0];
  if (pub == null) throw new Error('no <publshInformation> block (the format changed: check the schema before trusting this file)');
  const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(tag(pub, 'Publish_Date') ?? '');
  const publishDate = d ? `${d[3]}-${d[1]}-${d[2]}` : null;
  if (!publishDate || !Number.isFinite(Date.parse(`${publishDate}T00:00:00Z`)) || new Date(`${publishDate}T00:00:00Z`).toISOString().slice(0, 10) !== publishDate) throw new Error('no valid <Publish_Date> (MM/DD/YYYY)');
  const recordCount = Number(tag(pub, 'Record_Count'));
  const byAddr = new Map(), idTypes = {};
  let entriesSeen = 0;
  for (const e of blocks(s, 'sdnEntry')) {
    entriesSeen++;
    const head = e.split(/<(?:sdnType|programList|akaList|idList)>/)[0];
    const uid = Number(tag(head, 'uid'));
    const name = [tag(head, 'firstName'), tag(head, 'lastName')].filter(Boolean).join(' ');
    for (const id of blocks(e, 'id')) {
      const type = tag(id, 'idType') ?? '';
      const ct = /^Digital Currency Address - ([A-Za-z0-9]{1,12})$/.exec(type);
      if (!ct) continue;
      idTypes[ct[1]] = (idTypes[ct[1]] ?? 0) + 1;
      const num = (tag(id, 'idNumber') ?? '').trim();
      if (!/^0x[0-9a-fA-F]{40}$/.test(num)) continue;
      const a = num.toLowerCase();
      const prev = byAddr.get(a);
      byAddr.set(a, { address: a, types: [...new Set([...(prev?.types ?? []), ct[1].toUpperCase()])].sort(), ...(Number.isSafeInteger(prev?.sdn_uid ?? uid) && { sdn_uid: prev?.sdn_uid ?? uid }), ...((prev?.name ?? name) && { name: (prev?.name ?? name).slice(0, 120) }) });
    }
  }
  if (!Number.isSafeInteger(recordCount) || recordCount <= 0) throw new Error('no valid <Record_Count>');
  if (entriesSeen !== recordCount) throw new Error(`Record_Count says ${recordCount} entries, the file has ${entriesSeen} (truncated or damaged download)`);
  const addresses = [...byAddr.values()].sort((x, y) => x.address.localeCompare(y.address));
  if (!addresses.length) throw new Error('no 0x digital currency addresses found: the format may have changed, nothing written');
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

const allowedHost = (u) => u.protocol === 'https:' && HOSTS.includes(u.hostname.toLowerCase());

// reads a response body in chunks, refusing past `max` bytes before the rest is read
async function readCapped(res, max) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > max) throw new Error(`the file is larger than ${max / 1024 / 1024} MB`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { try { await reader.cancel(); } catch { /* closing */ } throw new Error(`the file is larger than ${max / 1024 / 1024} MB (download stopped)`); }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, size);
}

/**
 * Downloads SDN.XML: https only, redirects followed by hand (at most 3, allowed hosts only), the body streamed with a
 * running cap of MAX_BYTES, and, when the export URL publishes a Digest header, the SHA-256 must match it.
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
    if (!allowedHost(target)) throw new Error(`refusing to download from ${target.protocol}//${target.host} (allowed: https on sanctionslistservice.ofac.treas.gov and its GovCloud bucket ${OFAC_BUCKET_HOST})`);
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
    const buf = await readCapped(res, MAX_BYTES);
    const sha = createHash('sha256').update(buf).digest('hex');
    if (digest && digest !== sha) throw new Error(`the download hashes to ${sha}, the server's Digest header says ${digest}`);
    return { buf, sha256: sha, digest, finalHost: target.host };
  }
  throw new Error('too many redirects');
}

/** The list a refresh replaces (`out` as it is now), or null when there is none or it does not parse. */
function previousList(out, now) {
  try { return parseList(fs.readFileSync(out, 'utf8'), out, { now }).list; } catch { return null; }
}

/**
 * Downloads (or reads `from`), extracts, checks and writes the list to `out` (atomically). Returns a summary.
 * Against the list `out` holds now: an older publish date is refused unless `allowOlder`, and fewer than MIN_KEEP_RATIO
 * of its addresses is refused (a format change, a damaged file). The written file is parsed back with sanctions.js
 * parseList before it replaces the old one.
 */
export async function updateSanctions({ out, from = null, url = OFAC_SDN_URL, fetchImpl, allowOlder = false, now = Date.now() } = {}) {
  if (!out) throw new Error('no output file');
  const got = from ? { buf: fs.readFileSync(from), digest: null, finalHost: null } : await downloadSdn({ url, ...(fetchImpl && { fetchImpl }) });
  const doc = buildList(got.buf, { url, fetchedAt: new Date(now).toISOString() });
  const prev = previousList(out, now);
  if (prev) {
    if (doc.list_date < prev.list_date && !allowOlder) throw new Error(`the downloaded list is dated ${doc.list_date}, older than the list ${out} holds now (${prev.list_date}): refusing the downgrade (add --allow-older to replace it anyway)`);
    const min = Math.ceil(prev.count * MIN_KEEP_RATIO);
    if (doc.count < min) throw new Error(`the downloaded list has ${doc.count} addresses, the list ${out} holds now has ${prev.count}: fewer than ${Math.round(MIN_KEEP_RATIO * 100)}% kept, the format may have changed; nothing written`);
  }
  const json = JSON.stringify(doc, null, 1) + '\n';
  const check = parseList(json, out, { now });
  if (check.errors.length) throw new Error(`the generated list does not parse: ${check.errors[0]}`);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  const tmp = `${out}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, json);
  fs.renameSync(tmp, out);
  return { out, list_date: doc.list_date, count: doc.count, sha256: doc.sha256, addresses_sha256: doc.addresses_sha256, bytes: doc.bytes, record_count: doc.record_count, digest_checked: Boolean(got.digest), id_types_seen: doc.id_types_seen, from: from ?? url, previous: prev ? { list_date: prev.list_date, count: prev.count } : null };
}

/**
 * Rewrites the BUNDLED_PIN block of src/sanctions.js for a refreshed bundled list (scripts/update-sanctions.mjs), so the
 * shipped file and the pin the code checks it against change together.
 */
export function pinBundled(sanctionsJsFile, { list_date, count, sha256, addresses_sha256 }) {
  const src = fs.readFileSync(sanctionsJsFile, 'utf8');
  const block = `export const BUNDLED_PIN = {\n  list_date: '${list_date}',\n  count: ${count},\n  sha256: '${sha256}',\n  addresses_sha256: '${addresses_sha256}',\n};`;
  const next = src.replace(/export const BUNDLED_PIN = \{[\s\S]*?\n\};/, block);
  if (next === src && !src.includes(block)) throw new Error(`BUNDLED_PIN not found in ${sanctionsJsFile}`);
  if (next !== src) fs.writeFileSync(sanctionsJsFile, next);
  return next !== src;
}
