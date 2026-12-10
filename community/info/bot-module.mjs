// Info module for the community bot (contest/bot.mjs loads it). Read-only commands:
//   /burns     total $LEEWAY sent to 0x…dEaD, % of supply, number of burns (same reader as burns/snapshot.mjs,
//              cached ~5 minutes; falls back to the last published site/token/burns.json, labelled as such)
//   /roadmap   short Now / Next / Then from docs/ROADMAP.md, with the link
//   /verify    how to check the contract and the burns yourself
// Every dynamic value is HTML-escaped. Rate limiting is the bot's (same as every other command).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml as esc } from '../contest/lib.mjs';
import { DEAD, RPC, TOKEN, readBurns } from '../burns/snapshot.mjs';

const IHERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROADMAP = path.join(IHERE, '..', '..', 'docs', 'ROADMAP.md');
export const DEFAULT_BURNS_SNAPSHOT = path.join(IHERE, '..', '..', 'site', 'token', 'burns.json');
export const BURNS_CACHE_MS = 5 * 60_000;
export const EXPLORER = 'https://robinhoodchain.blockscout.com';
export const LINKS = Object.freeze({
  burns: 'https://leeway.icu/#burns',
  roadmap: 'https://leeway.icu/#roadmap',
  roadmapSource: 'https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/ROADMAP.md',
  token: `${EXPLORER}/token/${TOKEN}`,
  dead: `${EXPLORER}/address/${DEAD}`,
  code: 'https://github.com/Leeway-mcp/Leeway-mcp/tree/main/community',
});

const group = (d) => d.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
/** Whole tokens from a wei string, grouped: "29227136025218276370200110" -> "29,227,136". */
export const wholeTokens = (wei) => group((BigInt(wei) / 10n ** 18n).toString());
const isWei = (v) => typeof v === 'string' && /^\d{1,78}$/.test(v);

/* ---------- roadmap parsing ---------- */

const clean = (s) => String(s)
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links -> text
  .replace(/[`*_]/g, '')
  .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2705}]/gu, '')
  .replace(/\s+/g, ' ')
  .trim();
/**
 * { updated, now: [..], next: [..], then: [..] } from the roadmap markdown. Items are the ### headings of a section,
 * or the first column of its table rows when it has no ### headings.
 */
export function parseRoadmap(md) {
  const out = { updated: null, now: [], next: [], then: [] };
  const lines = String(md).split(/\r?\n/);
  const upd = /Last updated (\d{4}-\d{2}-\d{2})/.exec(md); if (upd) out.updated = upd[1];
  let cur = null; const rows = { now: [], next: [], then: [] };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const h2 = /^##\s+(.+)$/.exec(l);
    if (h2) { const t = clean(h2[1]).toLowerCase(); cur = /^now\b/.test(t) ? 'now' : /^next\b/.test(t) ? 'next' : /^(after|then|later)\b/.test(t) ? 'then' : null; continue; }
    if (!cur) continue;
    const h3 = /^###\s+(.+)$/.exec(l);
    if (h3) { out[cur].push(clean(h3[1])); continue; }
    if (/^\|/.test(l) && !/^\|\s*:?-/.test(l) && !/^\|\s*:?-/.test(lines[i + 1] || '')) {
      const cell = clean(l.split('|')[1] || '');
      if (cell) rows[cur].push(cell);
    }
  }
  for (const k of ['now', 'next', 'then']) if (!out[k].length) out[k] = rows[k];
  return out;
}

/**
 * @param {object} ctx from bot.mjs ({ now, log }) plus optional
 *   { rpcUrl, rpcFetch, roadmapFile, burnsSnapshotFile, cacheMs, readBurnsImpl }
 */
export function createInfoModule(ctx = {}) {
  const { now = Date.now, log = () => {} } = ctx;
  const rpcUrl = ctx.rpcUrl || RPC;
  const roadmapFile = ctx.roadmapFile || DEFAULT_ROADMAP;
  const snapFile = ctx.burnsSnapshotFile === undefined ? DEFAULT_BURNS_SNAPSHOT : ctx.burnsSnapshotFile;
  const cacheMs = ctx.cacheMs ?? BURNS_CACHE_MS;
  const read = ctx.readBurnsImpl || (() => readBurns({ rpcUrl, ...(ctx.rpcFetch && { fetchImpl: ctx.rpcFetch }) }));
  const mod = { name: 'info', stats: { burnReads: 0 } };
  let cache = null; let inflight = null;

  const valid = (d) => d && isWei(d.burned) && isWei(d.totalSupply) && BigInt(d.totalSupply) > 0n && Number.isInteger(d.count) && d.count >= 0;
  /** Live data (cached), else stale cache, else the published snapshot. Returns { data, source } or null. */
  async function burns() {
    const t = now();
    if (cache && t - cache.at < cacheMs) return { data: cache.data, source: 'live', at: cache.at };
    if (!inflight) {
      inflight = (async () => { mod.stats.burnReads++; const d = await read(); if (!valid(d)) throw new Error('unexpected burns data'); cache = { at: now(), data: d }; return cache; })()
        .finally(() => { inflight = null; });
    }
    try { const c = await inflight; return { data: c.data, source: 'live', at: c.at }; } catch (e) {
      log(`burns read failed: ${String(e.message).slice(0, 120)}`);
      if (cache) return { data: cache.data, source: 'stale', at: cache.at };
      try { const d = snapFile && JSON.parse(fs.readFileSync(snapFile, 'utf8')); if (valid(d)) return { data: d, source: 'snapshot', at: Date.parse(d.updatedAt) || null }; } catch { /* no snapshot */ }
      return null;
    }
  }

  async function cmdBurns() {
    const r = await burns();
    if (!r) return `I could not read the burns from Robinhood Chain right now. The live ledger: ${esc(LINKS.burns)}`;
    const d = r.data;
    const bps = (BigInt(d.burned) * 10000n) / BigInt(d.totalSupply);
    const pct = `${bps / 100n}.${String(bps % 100n).padStart(2, '0')}%`;
    const last = Array.isArray(d.burns) && d.burns.length ? d.burns[d.burns.length - 1] : null;
    const lastDate = last && typeof last.time === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(last.time) ? last.time.slice(0, 10) : null;
    const when = r.at ? new Date(r.at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'unknown time';
    const src = r.source === 'live' ? `Read from Robinhood Chain${Number.isInteger(d.headBlock) ? ` at block ${d.headBlock}` : ''} (${esc(when)}).`
      : r.source === 'stale' ? `Chain read failed just now; showing the last read (${esc(when)}).`
        : `Chain read failed; showing the last published snapshot (${esc(when)}).`;
    return [
      '<b>$LEEWAY burns</b>',
      `Burned: <b>${esc(wholeTokens(d.burned))}</b> $LEEWAY (<b>${esc(pct)}</b> of total supply)`,
      `Burns: <b>${esc(d.count)}</b> transfers to <code>0x…dEaD</code>${lastDate ? `, last on ${esc(lastDate)}` : ''}`,
      src,
      '',
      `Ledger: ${esc(LINKS.burns)}`,
      'Check it yourself: /verify',
    ].join('\n');
  }

  let roadmapCache = null;
  function roadmap() {
    try {
      const st = fs.statSync(roadmapFile);
      if (!roadmapCache || roadmapCache.mtime !== st.mtimeMs) roadmapCache = { mtime: st.mtimeMs, data: parseRoadmap(fs.readFileSync(roadmapFile, 'utf8')) };
      return roadmapCache.data;
    } catch { return null; }
  }
  function cmdRoadmap() {
    const r = roadmap();
    if (!r || (!r.now.length && !r.next.length && !r.then.length)) return `The roadmap: ${esc(LINKS.roadmap)}`;
    const block = (name, items, max = 4) => (items.length ? [`<b>${name}</b>`, ...items.slice(0, max).map((x) => `• ${esc(x)}`), ...(items.length > max ? [`• … ${items.length - max} more`] : [])] : []);
    return [
      `<b>Leeway roadmap</b> (order, not dates${r.updated ? `; updated ${esc(r.updated)}` : ''})`,
      ...block('Now', r.now), ...block('Next', r.next), ...block('Then', r.then),
      '',
      `Full roadmap: ${esc(LINKS.roadmap)}`,
      `Source: ${esc(LINKS.roadmapSource)}`,
    ].join('\n');
  }

  function cmdVerify() {
    return [
      '<b>Check $LEEWAY yourself</b>',
      'Contract on Robinhood Chain (chain ID 4663):',
      `<code>${esc(TOKEN)}</code>`,
      '',
      `• Token page (holders, transfers, contract): ${esc(LINKS.token)}`,
      `• Burn address <code>0x…dEaD</code> (no one has its key): ${esc(LINKS.dead)}`,
      '• A burn is a Transfer event of the token to 0x…dEaD. Re-read every one with <code>node community/burns/snapshot.mjs</code> from the open-source repo, or with eth_getLogs on the public RPC.',
      `• Contest draws, season results and bounty payouts come with SHA-256 manifests you can recompute: ${esc(LINKS.code)}`,
      '',
      'Only trust this address, links on leeway.icu and @leewaymcp. The team never DMs first and never asks for a seed phrase, a key or a payment. Nothing here is a promise of returns or of any token price.',
    ].join('\n');
  }

  return Object.assign(mod, {
    help: ['/burns', '/roadmap', '/verify'],
    commands: { '/burns': cmdBurns, '/roadmap': cmdRoadmap, '/verify': cmdVerify },
    ownerCommands: {},
    burns,
  });
}
