// Data sources of @LeewayProBot's public commands, each cached and each allowed to fail:
//   burns()   live $LEEWAY burns from Robinhood Chain (the info module's reader: same code as burns/snapshot.mjs, ~5 min
//             cache, falls back to the last read or the published site/token/burns.json, labelled as such)
//   release() npm's latest leeway-mcp version + a short "what's new" from its GitHub release, else from CHANGELOG.md
//   guard()   Leeway Guard: the versions in the stores (site/metrics/latest.json, written by the metrics bot) and in the repo
//   round()   the current Break Leeway round from its owner-signed program (verified against the pinned key, else nothing)
//   crewLaunched()  community/crew/config.json "launched" (the soft-launch switch; inside the Crew service, its own reader)
// Files are read from the repository checkout the bot runs from (on the server: /opt/leeway/repo, auto-pulled from main),
// re-read when they change. Nothing here ever reads a private file: no findings, no reports, no member data.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RPC, readBurns } from '../burns/snapshot.mjs';
import { createInfoModule, BURNS_CACHE_MS } from '../info/bot-module.mjs';
import { GITHUB_API, REGISTRY, VERSION_RE, leadOf, parseChangelog, pickBullets } from '../announce/lib.mjs';
import {
  KIND, KIND_BOARD, KIND_PROGRAM, boardFileOf, checkProgram, loadRoundConfig, programFileOf, readSigned, roundStatus, winnersFileOf,
} from '../bounty/lib.mjs';
import { NPM_PACKAGE, REPO, UA, cached, getJson } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
const RAW = `https://raw.githubusercontent.com/${REPO}/main`;
const BLOB = `https://github.com/${REPO}/blob/main`;
export const TTL = Object.freeze({ burnsMs: BURNS_CACHE_MS, releaseMs: 15 * 60_000, failMs: 60_000 });

/** Re-reads a file only when its mtime changes. read(text) -> value; a missing or broken file -> null (logged once per change). */
function watchedFile(file, parse, log, name, { always = false } = {}) {
  let memo = null;
  return () => {
    let st;
    try { st = fs.statSync(file); } catch { memo = null; return null; }
    // always: read on every call (the launch switch: a rewrite with the same size inside one timestamp tick is never missed)
    if (!always && memo && memo.mtime === st.mtimeMs && memo.size === st.size) return memo.value;
    let value = null;
    try { value = parse(fs.readFileSync(file, 'utf8')); } catch (e) { log(`${name}: ${String(e.message).slice(0, 160)}`); }
    memo = { mtime: st.mtimeMs, size: st.size, value };
    return value;
  };
}

/** Top-level bullets of a markdown section ("## Highlights" when there is one), as short leads. */
export function releaseBullets(md, max = 3) {
  const lines = String(md || '').split(/\r?\n/);
  let from = lines.findIndex((l) => /^##\s+highlights\b/i.test(l));
  let to = lines.length;
  if (from >= 0) { const n = lines.findIndex((l, i) => i > from && /^##\s/.test(l)); if (n > 0) to = n; } else from = -1;
  const out = [];
  for (let i = from + 1; i < to && out.length < max; i++) {
    const m = /^[-*]\s+(.+)$/.exec(lines[i]);
    if (!m) continue;
    const l = leadOf(m[1], 120).text;
    if (l && !out.includes(l)) out.push(l);
  }
  return out;
}

/**
 * @param {object} o
 * @param {Function} [o.fetchImpl]  fetch for npm and GitHub (tests: fake)
 * @param {Function} [o.rpcFetch]   fetch for the chain RPC (tests: fake)
 * @param {string}   [o.rpcUrl]
 * @param {string}   [o.root]       repository checkout (default: this file's checkout)
 * @param {Function} [o.now], [o.log]
 * @param {object}   [o.files]      overrides: { changelog, burnsSnapshot, metrics, guardManifest, crewConfig, bountyConfig }
 * @param {Function} [o.readBurnsImpl]
 * @param {Function} [o.crewLaunched] the launch switch reader to use instead of reading files.crewConfig (crew/server.mjs
 *                                   passes the one its bot gate and API use, so the front door never disagrees with them)
 */
export function createSources(o = {}) {
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const fetchImpl = o.fetchImpl || globalThis.fetch;
  const root = o.root || ROOT;
  const f = {
    changelog: path.join(root, 'CHANGELOG.md'),
    burnsSnapshot: path.join(root, 'site', 'token', 'burns.json'),
    metrics: path.join(root, 'site', 'metrics', 'latest.json'),
    guardManifest: path.join(root, 'extension', 'manifest.json'),
    crewConfig: path.join(root, 'community', 'crew', 'config.json'),
    bountyConfig: path.join(root, 'community', 'bounty', 'config.json'),
    ...(o.files || {}),
  };

  /* ---- burns: the info module's cached reader (live, else last read, else the published snapshot) ---- */
  // Every RPC request has a timeout, and after a failed read the chain is not asked again for a minute (the last read or
  // the snapshot answers at once meanwhile), so a slow or down RPC never stalls the bot.
  const baseRpcFetch = o.rpcFetch || globalThis.fetch;
  const rpcFetch = (u, init) => baseRpcFetch(u, { ...init, signal: AbortSignal.timeout(o.rpcTimeoutMs ?? 10_000) });
  let burnsFailedAt = -Infinity;
  const plainRead = o.readBurnsImpl || (() => readBurns({ rpcUrl: o.rpcUrl || RPC, fetchImpl: rpcFetch }));
  const readBurnsGuarded = async () => {
    if (now() - burnsFailedAt < TTL.failMs) throw new Error('chain read skipped: it failed less than a minute ago');
    try { return await plainRead(); } catch (e) { burnsFailedAt = now(); throw e; }
  };
  const info = createInfoModule({ now, log, burnsSnapshotFile: f.burnsSnapshot, cacheMs: o.burnsCacheMs ?? TTL.burnsMs, readBurnsImpl: readBurnsGuarded });

  /*
   * ---- release: npm's latest version, then "what's new" from the first of: the GitHub release of tag v<version>; the
   * release notes docs/releases/v<version>.md (this checkout, else main on GitHub); the CHANGELOG entry (this checkout,
   * else main on GitHub). A checkout older than the release still answers with the release's own notes.
   */
  const changelog = watchedFile(f.changelog, (s) => s, log, 'CHANGELOG.md');
  const getText = async (u) => {
    const r = await fetchImpl(u, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`${new URL(u).host}: HTTP ${r.status}`);
    return r.text();
  };
  const fromChangelogMd = (md, version) => {
    const e = md && parseChangelog(md, version);
    return e ? { title: e.title || null, date: e.date || null, bullets: pickBullets(e, { max: 3 }) } : null;
  };
  const fromNotesMd = (md, version) => {
    const h = /^#\s+(.+)$/m.exec(String(md || ''));
    const esc = version.replace(/\./g, '\\.');
    const title = h ? h[1].replace(new RegExp(`^Leeway\\s+v?${esc}\\s*[·:\\-–—]?\\s*`, 'i'), '').replace(/[*`]/g, '').trim() : '';
    return { title: title || null, bullets: releaseBullets(md, 3) };
  };
  const release = cached(async () => {
    const latest = await getJson(fetchImpl, `${REGISTRY}/${NPM_PACKAGE}/latest`);
    const version = String(latest?.version || '');
    if (!VERSION_RE.test(version)) throw new Error('npm: unexpected latest version');
    const out = { version, title: null, date: null, bullets: [], notesUrl: `${BLOB}/CHANGELOG.md`, notesFrom: null };
    const fill = (src, from, notesUrl) => {
      if (!src) return;
      out.title ||= src.title || null; out.date ||= src.date || null;
      if (!out.bullets.length && src.bullets?.length) { out.bullets = src.bullets; out.notesFrom = from; if (notesUrl) out.notesUrl = notesUrl; }
    };
    const complete = () => out.bullets.length && out.title && out.date;
    try {
      const gh = await getJson(fetchImpl, `${GITHUB_API}/repos/${REPO}/releases/tags/v${version}`, { headers: { accept: 'application/vnd.github+json' } });
      const htmlUrl = typeof gh?.html_url === 'string' && gh.html_url.startsWith(`https://github.com/${REPO}/releases/`) ? gh.html_url : null;
      fill({ ...fromNotesMd(`# ${gh?.name || ''}\n${gh?.body || ''}`, version), date: typeof gh?.published_at === 'string' ? gh.published_at.slice(0, 10) : null }, 'github', htmlUrl);
    } catch (e) { log(`no GitHub release for v${version} (${String(e.message).slice(0, 80)})`); }
    if (!complete()) {
      const rel = `docs/releases/v${version}.md`;
      let md = null;
      try { md = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { try { md = await getText(`${RAW}/${rel}`); } catch (e) { log(`release notes ${rel} not found (${String(e.message).slice(0, 80)})`); } }
      if (md) fill(fromNotesMd(md, version), 'notes', `${BLOB}/${rel}`);
    }
    if (!complete()) {
      let c = fromChangelogMd(changelog(), version);
      if (!c) { try { c = fromChangelogMd(await getText(`${RAW}/CHANGELOG.md`), version); } catch (e) { log(`CHANGELOG on main not read (${String(e.message).slice(0, 80)})`); } }
      fill(c, 'changelog', `${BLOB}/CHANGELOG.md`);
    }
    return out;
  }, { ttlMs: o.releaseTtlMs ?? TTL.releaseMs, failMs: TTL.failMs, now, log, name: 'npm' });

  /* ---- Leeway Guard: store versions from the metrics snapshot, the repo version from the manifest ---- */
  const metrics = watchedFile(f.metrics, (s) => JSON.parse(s), log, 'site/metrics/latest.json');
  const manifest = watchedFile(f.guardManifest, (s) => JSON.parse(s), log, 'extension/manifest.json');
  const ver = (v) => (typeof v === 'string' && /^\d+(\.\d+){1,3}$/.test(v) ? v : null);
  function guard() {
    const m = metrics();
    const list = Array.isArray(m?.metrics) ? m.metrics : Array.isArray(m) ? m : [];
    const pick = (id) => list.find((x) => x && x.id === id) || null;
    const chrome = pick('cws.version'), firefox = pick('amo.version');
    return {
      chrome: ver(chrome?.value), firefox: ver(firefox?.value),
      checkedAt: [chrome?.fetchedAt, firefox?.fetchedAt].filter((x) => typeof x === 'string').sort()[0] || null,
      repo: ver(manifest()?.version),
    };
  }

  /* ---- Break Leeway: the newest round with a signed program; only owner-signed, verified files count ---- */
  const bountyCfg = watchedFile(f.bountyConfig, () => loadRoundConfig(f.bountyConfig), log, 'community/bounty/config.json');
  let roundMemo = null;
  function round() {
    let cfg;
    try { cfg = bountyCfg(); } catch { cfg = null; }
    if (!cfg) return { error: 'config' };
    let ids = [];
    try { ids = fs.readdirSync(cfg.roundsDir).map((n) => /^(round-[1-9]\d{0,3})-program\.json$/.exec(n)?.[1]).filter(Boolean); } catch { /* none */ }
    if (!ids.length) return { none: true };
    const id = ids.sort((a, b) => Number(b.slice(6)) - Number(a.slice(6)))[0];
    const files = [programFileOf(cfg.roundsDir, id), boardFileOf(cfg.roundsDir, id), winnersFileOf(cfg.roundsDir, id)];
    const sig = files.flatMap((p) => [p, `${p}.sig`]).map((p) => { try { const s = fs.statSync(p); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; } }).join('|') + cfg.ownerPublicKey;
    if (roundMemo && roundMemo.sig === sig) return roundMemo.value;
    let value;
    try {
      const program = readSigned(files[0], { kind: KIND_PROGRAM, id, ownerPubkey: cfg.ownerPublicKey });
      const errs = program ? checkProgram(program) : ['missing'];
      if (errs.length) throw new Error(errs.join('; '));
      let scoreboard = null, winners = null;
      try { scoreboard = readSigned(files[1], { kind: KIND_BOARD, id, ownerPubkey: cfg.ownerPublicKey }); } catch (e) { log(`${id} scoreboard not used: ${String(e.message).slice(0, 120)}`); }
      try { winners = readSigned(files[2], { kind: KIND, id, ownerPubkey: cfg.ownerPublicKey }); } catch (e) { log(`${id} winners file not used: ${String(e.message).slice(0, 120)}`); }
      value = { id, program, scoreboard: scoreboard ? { final: !!scoreboard.final, rows: Array.isArray(scoreboard.rows) ? scoreboard.rows.length : 0 } : null, winners: !!winners, verified: true };
    } catch (e) {
      log(`${id} program not verified: ${String(e.message).slice(0, 160)}`);
      value = { id, error: 'unverified' };
    }
    roundMemo = { sig, value };
    return value;
  }
  /** roundStatus() of the signed files at time t: { key: soon|upcoming|open|closed|none|winners, label }. */
  const roundStatusAt = (r, t = now()) => roundStatus({ program: r.program, winners: r.winners || null, scoreboard: r.scoreboard ? { final: r.scoreboard.final, rows: { length: r.scoreboard.rows } } : null, now: t });

  /* ---- Crew Pass soft-launch switch ---- */
  const crewCfg = watchedFile(f.crewConfig, (s) => JSON.parse(s), log, 'community/crew/config.json', { always: true });
  const crewLaunched = typeof o.crewLaunched === 'function' ? () => o.crewLaunched() === true : () => crewCfg()?.launched === true;

  return {
    burns: () => info.burns(),
    release: () => release.get(),
    guard, round, roundStatusAt, crewLaunched,
    stats: { burns: info.stats, release: release.stats },
    files: f,
  };
}
