#!/usr/bin/env node
// What is live after a release: a report, never a gate (TASKS 1.3). It asks fixed public endpoints, read-only:
//   1. npm: the `latest` version of leeway-mcp and its mcpName (the reference version when --version is not given);
//   2. the official MCP Registry: which versions of io.github.Leeway-mcp/leeway-mcp it lists, and which is latest;
//   3. Glama: whether the server page exists, and what Glama's automated score badge says;
//   4. PyPI: the published version of leeway-guard, against python/leeway-guard/pyproject.toml;
//   5. GHCR: whether ghcr.io/leeway-mcp/leeway-mcp:<version> (and :latest) can be pulled anonymously
//      (anonymous pull token, then a manifest HEAD; no login, nothing downloaded);
//   6. the GitHub Release of the tag: leeway-mcp.mcpb, leeway-mcp-<version>.mcpb and leeway-mcp.mcpb.sha256, the
//      checksum file against the asset digest GitHub reports, and where the site's stable download link lands.
// It reads no secret and no token from the environment (GitHub's API is asked anonymously), sends no user data, and
// writes nothing except the job summary when GITHUB_STEP_SUMMARY is set. Every request has a timeout. When no
// endpoint can be reached (no network), it says so and exits 0. It always exits 0, except 2 for a bad argument.
// Usage: node server/scripts/check-listings.mjs [--version X.Y.Z] [--markdown|--json] [--timeout <ms>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCPB_ASSET, MCPB_URL, mcpbVersionedAsset } from './mcpb-config.mjs';

export const SERVER_NAME = 'io.github.Leeway-mcp/leeway-mcp';
export const NPM_PACKAGE = 'leeway-mcp';
export const PYPI_PACKAGE = 'leeway-guard';
export const IMAGE = 'leeway-mcp/leeway-mcp'; // ghcr.io/<IMAGE>
export const REPO = 'Leeway-mcp/Leeway-mcp';
export const SHA256_ASSET = `${MCPB_ASSET}.sha256`;
export const URLS = Object.freeze({
  npm: `https://registry.npmjs.org/${NPM_PACKAGE}/latest`,
  registry: `https://registry.modelcontextprotocol.io/v0.1/servers?search=${encodeURIComponent(SERVER_NAME)}&limit=100`,
  registryPage: `https://registry.modelcontextprotocol.io/v0.1/servers?search=${SERVER_NAME}`,
  glamaPage: `https://glama.ai/mcp/servers/${REPO}`,
  glamaBadge: `https://glama.ai/mcp/servers/${REPO}/badges/score.svg`,
  pypi: `https://pypi.org/pypi/${PYPI_PACKAGE}/json`,
  ghcrToken: `https://ghcr.io/token?scope=repository:${IMAGE}:pull&service=ghcr.io`,
  ghcrManifest: (tag) => `https://ghcr.io/v2/${IMAGE}/manifests/${tag}`,
  releaseByTag: (tag) => `https://api.github.com/repos/${REPO}/releases/tags/${tag}`,
  releaseLatest: `https://api.github.com/repos/${REPO}/releases/latest`,
  stableMcpb: MCPB_URL,
});
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const USER_AGENT = 'leeway-check-listings';
const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const MAX_BODY = 2 * 1024 * 1024;

/* ---------------- parsers (pure, tested with fixtures in test/check-listings.js) ---------------- */

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const str = (v) => (typeof v === 'string' ? v : null);
const parseJson = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
export const cmpSemver = (a, b) => {
  const x = String(a).split(/[.-]/), y = String(b).split(/[.-]/);
  for (let k = 0; k < 3; k++) { const d = Number(x[k]) - Number(y[k]); if (d) return d; }
  return 0;
};

/** npm `/<pkg>/latest` document → { version, mcpName } or null. */
export function parseNpmLatest(text) {
  const j = obj(parseJson(text));
  const version = str(j?.version);
  return version && VERSION_RE.test(version) ? { version, mcpName: str(j.mcpName) } : null;
}

/** Registry `/v0.1/servers?search=` answer → { versions, latest, npmVersions } for exactly `name`, or null if malformed. */
export function parseRegistry(text, name = SERVER_NAME) {
  const j = obj(parseJson(text));
  if (!j || !Array.isArray(j.servers)) return null;
  const hits = j.servers.map((e) => ({ s: obj(obj(e)?.server), meta: obj(obj(obj(e)?._meta)?.['io.modelcontextprotocol.registry/official']) }))
    .filter(({ s }) => s && s.name === name && typeof s.version === 'string');
  const versions = [...new Set(hits.map(({ s }) => s.version))].sort(cmpSemver);
  const flagged = hits.filter(({ meta }) => meta?.isLatest === true).map(({ s }) => s.version);
  const latest = flagged[0] ?? versions[versions.length - 1] ?? null;
  const status = Object.fromEntries(hits.map(({ s, meta }) => [s.version, str(meta?.status) ?? 'unknown']));
  const npmVersions = Object.fromEntries(hits.map(({ s }) => {
    const pk = (Array.isArray(s.packages) ? s.packages : []).map(obj).find((p) => p?.registryType === 'npm' && p.identifier === NPM_PACKAGE);
    return [s.version, str(pk?.version)];
  }));
  return { versions, latest, status, npmVersions, more: Boolean(str(obj(j.metadata)?.nextCursor)) };
}

/** Glama's score badge (SVG) → { listed, rating, title }; `listed` is null when the badge says neither. */
export function parseGlamaBadge(svg) {
  const title = String(svg ?? '').match(/<title>([^<]{0,300})<\/title>/i)?.[1]?.trim() ?? null;
  if (!title) return { listed: null, rating: null, title: null };
  if (/not listed/i.test(title)) return { listed: false, rating: null, title };
  const rating = title.match(/\brated\s+([A-F][+-]?)\b/)?.[1] ?? null;
  return { listed: rating ? true : null, rating, title };
}

/** PyPI `/pypi/<pkg>/json` → { version, versions, yanked } or null. */
export function parsePypi(text) {
  const j = obj(parseJson(text));
  const version = str(obj(j?.info)?.version);
  if (!version) return null;
  const releases = obj(j.releases) ?? {};
  const versions = Object.keys(releases).filter((v) => Array.isArray(releases[v]) && releases[v].length > 0);
  const yanked = (releases[version] ?? []).length > 0 && releases[version].every((f) => obj(f)?.yanked === true);
  return { version, versions, yanked };
}

/** GHCR anonymous token answer → { token } (public repository) or { denied } / { error }. The token is never printed. */
export function parseGhcrToken(status, text) {
  if (status === 200) {
    const token = str(obj(parseJson(text))?.token);
    return token ? { token } : { error: 'token answer without a token' };
  }
  if (status === 401 || status === 403) return { denied: true };
  return { error: `HTTP ${status}` };
}

/** Manifest HEAD status → 'pullable' | 'missing' (no such tag) | 'denied' (private or no such image) | 'unknown'. */
export function classifyManifest(status) {
  if (status === 200) return 'pullable';
  if (status === 404) return 'missing';
  if (status === 401 || status === 403) return 'denied';
  return 'unknown';
}

/** GitHub release JSON → { tag, prerelease, draft, assets: { name: { size, digest, url } } } or null. */
export function parseRelease(text) {
  const j = obj(parseJson(text));
  const tag = str(j?.tag_name);
  if (!tag) return null;
  const assets = {};
  for (const a of Array.isArray(j.assets) ? j.assets : []) {
    const name = str(obj(a)?.name);
    if (name) assets[name] = { size: Number(a.size) || 0, digest: str(a.digest), url: str(a.browser_download_url) };
  }
  return { tag, prerelease: j.prerelease === true, draft: j.draft === true, assets };
}

/** `sha256sum` output → { fileName: hex }. Lines that are not "<64 hex>  <name>" are ignored. */
export function parseSha256File(text) {
  const out = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.match(/^([0-9a-fA-F]{64}) [ *]([^\s/\\]+)\s*$/);
    if (m) out[m[2]] = m[1].toLowerCase();
  }
  return out;
}

/** Which of the expected bundle assets a release carries. */
export function checkReleaseAssets(release, version) {
  const want = [MCPB_ASSET, SHA256_ASSET, ...(version ? [mcpbVersionedAsset(version)] : [])];
  const present = want.filter((n) => release?.assets?.[n]);
  return { want, present, missing: want.filter((n) => !present.includes(n)) };
}

/* ---------------- HTTP with a timeout, and the error kinds that mean "no network" ---------------- */

export function errorKind(e) {
  const code = e?.cause?.code ?? e?.code;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') return 'timeout';
  return 'unreachable';
}

// Reads at most `max` bytes of a body and stops the download there (a huge or endless answer cannot fill memory).
export async function readCapped(res, max) {
  const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
  if (!reader) { const t = await res.text(); return t.length > max ? t.slice(0, max) : t; }
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = max - size;
    chunks.push(value.byteLength > room ? value.subarray(0, room) : value);
    size += Math.min(value.byteLength, room);
    if (size >= max) { await reader.cancel().catch(() => {}); break; }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
}

async function request(fetchImpl, url, { method = 'GET', headers = {}, timeoutMs, maxBody = MAX_BODY, redirect = 'follow' } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(Object.assign(new Error(`timed out after ${timeoutMs} ms`), { name: 'TimeoutError' })), timeoutMs);
  try {
    const res = await fetchImpl(url, { method, headers: { 'user-agent': USER_AGENT, ...headers }, redirect, signal: ctl.signal });
    let body = '';
    if (method !== 'HEAD') body = await readCapped(res, maxBody);
    return { ok: true, status: res.status, body, headers: res.headers, url: res.url || url };
  } catch (e) {
    const err = ctl.signal.aborted ? Object.assign(new Error(`timed out after ${timeoutMs} ms`), { name: 'TimeoutError' }) : e;
    return { ok: false, kind: errorKind(err), error: String(err?.cause?.code ?? err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
}

/** Hosts a GitHub release asset download may redirect to (one hop, https only). */
export const ASSET_REDIRECT_HOSTS = Object.freeze(['objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com']);

/**
 * A release asset URL from the GitHub API, parsed: https://github.com/<REPO>/releases/download/<tag>/<file> exactly (no
 * port, credentials, query, fragment, dot or encoded-slash segment), as a normalised string; null for anything else.
 */
export function releaseAssetUrl(u) {
  let x;
  try { x = new URL(String(u)); } catch { return null; }
  if (x.protocol !== 'https:' || x.hostname !== 'github.com' || x.port || x.username || x.password || x.search || x.hash) return null;
  const prefix = `/${REPO}/releases/download/`;
  if (!x.pathname.startsWith(prefix)) return null;
  const rest = x.pathname.slice(prefix.length).split('/');
  if (rest.length !== 2 || rest.some((p) => !p || p === '.' || p === '..' || /%2f|%5c|%2e%2e/i.test(p))) return null;
  return x.href;
}

/** The target of one redirect from a release asset download, if it is an https URL on a GitHub asset host; else null. */
export function assetRedirectTarget(location, from) {
  let x;
  try { x = new URL(String(location), from); } catch { return null; }
  return x.protocol === 'https:' && ASSET_REDIRECT_HOSTS.includes(x.hostname) && !x.port && !x.username && !x.password ? x.href : null;
}

// GET a release asset: the github.com URL with redirects handled by hand, at most one hop, to a GitHub asset host only
async function requestAsset(ctx, url, opts) {
  const first = await request(ctx.fetch, url, { ...opts, redirect: 'manual' });
  if (!first.ok || first.status < 300 || first.status > 399) return first;
  const to = assetRedirectTarget(first.headers?.get?.('location'), url);
  if (!to) return { ok: true, status: first.status, body: '', redirectRefused: true };
  return request(ctx.fetch, to, { ...opts, redirect: 'error' });
}

const netFail = (r) => ({ status: r.kind === 'timeout' ? 'timeout' : 'unreachable', detail: r.kind === 'timeout' ? 'timed out' : `unreachable (${r.error})` });

/* ---------------- the checks ---------------- */
// Each returns { id, label, status, detail, url }. status: ok | missing | differs | unknown | timeout | unreachable.

async function checkNpm(ctx) {
  const r = await request(ctx.fetch, URLS.npm, { timeoutMs: ctx.timeoutMs });
  const base = { id: 'npm', label: `npm ${NPM_PACKAGE} latest`, url: `https://www.npmjs.com/package/${NPM_PACKAGE}` };
  if (!r.ok) return { ...base, ...netFail(r) };
  if (r.status === 404) return { ...base, status: 'missing', detail: 'not on npm' };
  const p = r.status === 200 ? parseNpmLatest(r.body) : null;
  if (!p) return { ...base, status: 'unknown', detail: `HTTP ${r.status}, no version in the answer` };
  ctx.npmLatest = p.version;
  const mcp = p.mcpName === SERVER_NAME ? `mcpName ${p.mcpName}` : `mcpName ${p.mcpName ?? 'missing'} (the registry needs ${SERVER_NAME})`;
  const behind = ctx.wanted && ctx.wanted !== p.version ? ` · latest is not ${ctx.wanted}` : '';
  return { ...base, status: p.mcpName === SERVER_NAME && !behind ? 'ok' : 'differs', detail: `${p.version} · ${mcp}${behind}`, version: p.version };
}

async function checkRegistry(ctx) {
  const base = { id: 'registry', label: 'Official MCP Registry', url: URLS.registryPage };
  const r = await request(ctx.fetch, URLS.registry, { timeoutMs: ctx.timeoutMs, headers: { accept: 'application/json' } });
  if (!r.ok) return { ...base, ...netFail(r) };
  const p = r.status === 200 ? parseRegistry(r.body) : null;
  if (!p) return { ...base, status: 'unknown', detail: `HTTP ${r.status}, not a server list` };
  const want = ctx.version();
  if (!p.versions.length) return { ...base, status: 'missing', detail: `${SERVER_NAME} is not listed${want ? ` (expected ${want})` : ''}` };
  const listed = `listed: ${p.versions.join(', ')}${p.more ? ' (more pages)' : ''} · latest ${p.latest}`;
  if (want && !p.versions.includes(want)) return { ...base, status: 'differs', detail: `${listed} · ${want} is not listed` };
  if (want && p.npmVersions[want] !== want) return { ...base, status: 'differs', detail: `${listed} · ${want} points at npm ${p.npmVersions[want] ?? 'nothing'}` };
  return { ...base, status: 'ok', detail: listed };
}

async function checkGlama(ctx) {
  const base = { id: 'glama', label: 'Glama page', url: URLS.glamaPage };
  const [page, badge] = await Promise.all([
    request(ctx.fetch, URLS.glamaPage, { timeoutMs: ctx.timeoutMs, maxBody: 4096 }),
    request(ctx.fetch, URLS.glamaBadge, { timeoutMs: ctx.timeoutMs, maxBody: 16384 }),
  ]);
  if (!page.ok && !badge.ok) return { ...base, ...netFail(page) };
  const b = badge.ok && badge.status === 200 ? parseGlamaBadge(badge.body) : { listed: null, rating: null };
  const score = b.rating ? ` · Glama's automated score: ${b.rating}` : b.listed === false ? ' · badge: "not listed on Glama"' : '';
  if (page.ok && page.status === 200) return { ...base, status: 'ok', detail: `page live (HTTP 200)${score}` };
  if (page.ok && page.status === 404) return { ...base, status: 'missing', detail: `no page (HTTP 404)${score}` };
  if (!page.ok) return { ...base, status: b.listed === false ? 'missing' : 'unknown', detail: `page ${netFail(page).detail}${score}` };
  return { ...base, status: 'unknown', detail: `page answered HTTP ${page.status}${score}` };
}

async function checkPypi(ctx) {
  const base = { id: 'pypi', label: `PyPI ${PYPI_PACKAGE}`, url: `https://pypi.org/project/${PYPI_PACKAGE}/` };
  const r = await request(ctx.fetch, URLS.pypi, { timeoutMs: ctx.timeoutMs, headers: { accept: 'application/json' } });
  if (!r.ok) return { ...base, ...netFail(r) };
  const want = ctx.pythonVersion;
  if (r.status === 404) return { ...base, status: 'missing', detail: `not on PyPI${want ? ` (repository has ${want})` : ''}` };
  const p = r.status === 200 ? parsePypi(r.body) : null;
  if (!p) return { ...base, status: 'unknown', detail: `HTTP ${r.status}, no version in the answer` };
  const yanked = p.yanked ? ' (yanked)' : '';
  if (want && p.version !== want) return { ...base, status: 'differs', detail: `${p.version}${yanked} on PyPI · repository has ${want}${p.versions.includes(want) ? ' (published, not the newest)' : ' (not published)'}` };
  return { ...base, status: p.yanked ? 'differs' : 'ok', detail: `${p.version}${yanked}` };
}

async function checkGhcr(ctx) {
  const base = { id: 'ghcr', label: `GHCR ghcr.io/${IMAGE}`, url: `https://github.com/users/${REPO.split('/')[0]}/packages/container/package/leeway-mcp` };
  // no redirect for the token or the manifests (the token travels in the manifest requests)
  const t = await request(ctx.fetch, URLS.ghcrToken, { timeoutMs: ctx.timeoutMs, maxBody: 16384, redirect: 'error' });
  if (!t.ok) return { ...base, ...netFail(t) };
  const tok = parseGhcrToken(t.status, t.body);
  if (tok.denied) return { ...base, status: 'missing', detail: 'no anonymous pull: the package is private or does not exist' };
  if (!tok.token) return { ...base, status: 'unknown', detail: `pull token: ${tok.error}` };
  const want = ctx.version();
  const tags = [...(want ? [want] : []), 'latest'];
  const heads = await Promise.all(tags.map((tag) => request(ctx.fetch, URLS.ghcrManifest(tag), {
    method: 'HEAD', timeoutMs: ctx.timeoutMs, headers: { authorization: `Bearer ${tok.token}`, accept: MANIFEST_ACCEPT }, redirect: 'error',
  })));
  const rows = tags.map((tag, k) => {
    const h = heads[k];
    if (!h.ok) return { tag, state: h.kind };
    return { tag, state: classifyManifest(h.status), digest: h.headers?.get?.('docker-content-digest') ?? null, status: h.status };
  });
  const text = rows.map((x) => `:${x.tag} ${x.state === 'pullable' ? 'pullable' : x.state === 'missing' ? 'no such tag' : x.state === 'unknown' ? `HTTP ${x.status}` : x.state}`).join(' · ');
  const same = rows.length === 2 && rows.every((x) => x.digest) ? (rows[0].digest === rows[1].digest ? ' · :latest is the same image' : ' · :latest is a different image') : '';
  if (rows.every((x) => x.state === 'timeout' || x.state === 'unreachable')) return { ...base, ...netFail(heads[0]) };
  const first = rows[0];
  const status = first.state === 'pullable' ? 'ok' : first.state === 'missing' || first.state === 'denied' ? (rows.some((x) => x.state === 'pullable') ? 'differs' : 'missing') : 'unknown';
  return { ...base, status, detail: `${text}${same}` };
}

async function checkRelease(ctx) {
  const want = ctx.version();
  const tag = want ? `v${want}` : null;
  const base = { id: 'release', label: tag ? `GitHub Release ${tag} assets` : 'GitHub Release assets', url: tag ? `https://github.com/${REPO}/releases/tag/${tag}` : `https://github.com/${REPO}/releases` };
  const gh = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  const [rel, latest, stable] = await Promise.all([
    tag ? request(ctx.fetch, URLS.releaseByTag(tag), { timeoutMs: ctx.timeoutMs, headers: gh }) : Promise.resolve(null),
    request(ctx.fetch, URLS.releaseLatest, { timeoutMs: ctx.timeoutMs, headers: gh }),
    request(ctx.fetch, URLS.stableMcpb, { method: 'HEAD', timeoutMs: ctx.timeoutMs }),
  ]);
  const lat = latest.ok && latest.status === 200 ? parseRelease(latest.body) : null;
  const stableText = stable.ok ? `stable link ${stable.status === 200 ? 'downloads' : `answers HTTP ${stable.status}`}` : `stable link ${netFail(stable).detail}`;
  const latestText = lat ? ` · releases/latest is ${lat.tag}${/^v\d/.test(lat.tag) ? '' : ' (not a server release)'}` : '';
  const tail = ` · ${stableText}${latestText}`;
  const target = tag ? rel : latest;
  if (!target.ok) return { ...base, ...netFail(target) };
  if (target.status === 404) return { ...base, status: 'missing', detail: `${tag ? `no GitHub Release for ${tag}` : 'no release'}${tail}` };
  if (target.status === 403 || target.status === 429) return { ...base, status: 'unknown', detail: `GitHub API rate limit (HTTP ${target.status})${tail}` };
  const r = target.status === 200 ? parseRelease(target.body) : null;
  if (!r) return { ...base, status: 'unknown', detail: `HTTP ${target.status}, not a release${tail}` };
  const a = checkReleaseAssets(r, want);
  let sum = '';
  const sumAsset = r.assets[SHA256_ASSET], mcpb = r.assets[MCPB_ASSET];
  if (sumAsset?.url && mcpb) {
    const assetUrl = releaseAssetUrl(sumAsset.url);
    const s = assetUrl ? await requestAsset(ctx, assetUrl, { timeoutMs: ctx.timeoutMs, maxBody: 65536 }) : null;
    const hashes = s?.ok && s.status === 200 ? parseSha256File(s.body) : null;
    const listedHash = hashes?.[MCPB_ASSET];
    const digest = mcpb.digest?.startsWith('sha256:') ? mcpb.digest.slice(7).toLowerCase() : null;
    if (!assetUrl) sum = ' · checksum file URL is not a release download of this repository (not fetched)';
    else if (s?.redirectRefused) sum = ' · checksum file redirected off the GitHub asset hosts (not followed)';
    else if (!hashes) sum = ' · checksum file not readable';
    else if (!listedHash) sum = ` · checksum file has no line for ${MCPB_ASSET}`;
    else if (digest) sum = listedHash === digest ? ' · checksum matches the asset digest' : ' · checksum DIFFERS from the asset digest';
    else sum = ' · checksum file read (GitHub gave no asset digest to compare)';
  }
  const status = a.missing.length ? (a.present.length ? 'differs' : 'missing') : /DIFFERS|no line|not readable|not fetched|not followed/.test(sum) ? 'differs' : 'ok';
  const what = a.missing.length ? `${r.tag}: missing ${a.missing.join(', ')}${a.present.length ? `; has ${a.present.join(', ')}` : ''}` : `${r.tag}: ${a.present.join(', ')}`;
  return { ...base, status, detail: `${what}${sum}${tail}` };
}

/** Runs every check. `fetch` is injectable for tests; nothing else is read from the environment. */
export async function runChecks({ fetch: fetchImpl = globalThis.fetch, timeoutMs = 10000, version = null, pythonVersion = null } = {}) {
  if (version !== null && !VERSION_RE.test(version)) throw new Error(`not a version: ${version}`);
  const ctx = { fetch: fetchImpl, timeoutMs, pythonVersion, wanted: version, npmLatest: null, version: () => version ?? ctx.npmLatest };
  const npm = await checkNpm(ctx); // first: its version is the reference when --version is not given
  const rest = await Promise.all([checkRegistry, checkGlama, checkPypi, checkGhcr, checkRelease].map((f) => f(ctx).catch((e) => ({ id: f.name, label: f.name, status: 'unknown', detail: `check failed: ${e?.message ?? e}` }))));
  const results = [npm, ...rest];
  const offline = results.every((r) => r.status === 'unreachable' || r.status === 'timeout');
  return { version: ctx.version(), offline, results };
}

/* ---------------- output ---------------- */

const MARK = { ok: 'live', missing: 'missing', differs: 'differs', unknown: 'unknown', timeout: 'timed out', unreachable: 'unreachable' };

// Details carry strings from the answers (versions, names, tags, error texts): never trusted as markup or terminal input.
const MAX_CELL = 400;
/** For a terminal: control characters (ANSI escapes included) and bidi controls replaced, length capped. */
export const plain = (v, max = MAX_CELL) => {
  const t = String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '?');
  return t.length > max ? `${t.slice(0, max)}…` : t;
};
/** For GitHub Markdown: a code span (no link, image, HTML, emphasis or autolink can form inside), pipes escaped for the table. */
export const code = (v, max = MAX_CELL) => `\`${plain(v, max).replace(/`/g, "'").replace(/\|/g, '\\|')}\``;
/** For GitHub Markdown outside a code span: every punctuation character that Markdown or HTML could use, escaped. */
export const mdText = (v, max = MAX_CELL) => plain(v, max).replace(/[\\`*_{}[\]()<>#+!|~&"'=:/-]/g, (c) => `\\${c}`);

export function formatText(report, { now = new Date() } = {}) {
  if (report.offline) return `check-listings: no endpoint reachable (network off?): skipped, nothing checked.\n`;
  const w = Math.max(...report.results.map((r) => r.label.length));
  const lines = report.results.map((r) => `${MARK[r.status].padEnd(11)} ${plain(r.label, 80).padEnd(w)}  ${plain(r.detail)}`);
  return `Listings and assets, ${now.toISOString()} (version ${report.version ?? 'unknown'}; a report, never a gate)\n${lines.join('\n')}\n`;
}

export function formatMarkdown(report, { now = new Date() } = {}) {
  if (report.offline) return `### Listings and assets\n\nNo endpoint was reachable (network off?): skipped, nothing checked.\n`;
  // the label and the link are ours; the detail holds remote strings and is shown as code
  const rows = report.results.map((r) => `| ${mdText(r.label, 80)} | **${MARK[r.status] ?? 'unknown'}** | ${code(r.detail)} | ${r.url && /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~%/?=&:+-]*$/.test(r.url) ? `[link](${r.url})` : ''} |`);
  return [
    '### Listings and assets',
    '',
    `Checked ${now.toISOString()} against version ${VERSION_RE.test(String(report.version ?? '')) ? report.version : 'unknown'} by \`server/scripts/check-listings.mjs\` (read-only, a report, never a gate).`,
    '',
    '| Where | State | Detail | |',
    '|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

/* ---------------- CLI ---------------- */

export function parseArgs(argv) {
  const out = { version: null, format: 'text', timeoutMs: 10000 };
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === '--version') out.version = argv[++k] ?? '';
    else if (a.startsWith('--version=')) out.version = a.slice(10);
    else if (a === '--markdown') out.format = 'markdown';
    else if (a === '--json') out.format = 'json';
    else if (a === '--timeout') out.timeoutMs = Number(argv[++k]);
    else throw new Error(`unknown argument ${a}`);
  }
  if (out.version !== null && !VERSION_RE.test(out.version)) throw new Error(`--version wants X.Y.Z, got ${JSON.stringify(out.version)}`);
  if (!Number.isInteger(out.timeoutMs) || out.timeoutMs < 100 || out.timeoutMs > 120000) throw new Error('--timeout wants milliseconds between 100 and 120000');
  return out;
}

export function repoPythonVersion(root) {
  try { return fs.readFileSync(path.join(root, 'python', 'leeway-guard', 'pyproject.toml'), 'utf8').match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? null; } catch { return null; }
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(`check-listings: ${e.message}\nUsage: node server/scripts/check-listings.mjs [--version X.Y.Z] [--markdown|--json] [--timeout <ms>]`);
    process.exit(2);
  }
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const report = await runChecks({ version: args.version, timeoutMs: args.timeoutMs, pythonVersion: repoPythonVersion(root) });
    const now = new Date();
    const out = args.format === 'json' ? `${JSON.stringify({ checkedAt: now.toISOString(), ...report }, null, 2)}\n` : args.format === 'markdown' ? formatMarkdown(report, { now }) : formatText(report, { now });
    process.stdout.write(out);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) { try { fs.appendFileSync(summary, formatMarkdown(report, { now })); } catch { /* the summary is a convenience */ } }
  } catch (e) {
    console.log(`check-listings: could not finish (${e?.message ?? e}); this is a report only, nothing fails.`);
  }
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
