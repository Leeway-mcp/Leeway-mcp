// Mini App: the Crew Pass routes (/app-api/crew/*). Every answer is read from the crew service's own store and
// rules (lib/store.mjs, lib/recheck.mjs passView, lib/link.mjs join codes): nothing here decides a pass state, an
// allowance or a limit on its own. The signed-in account is the session's Telegram id (lib/miniapp/auth.mjs).
//
//   GET    /app-api/crew/me              pass status, threshold progress, linked wallets (masked), moves, allowance,
//                                        the Free vs Crew perk values (from config.json and the code), counts
//   POST   /app-api/crew/join            a one-time join link (the same code /crew gives) -> { url, expiresAt }
//   GET    /app-api/crew/watches         Wallet Watch list with active / paused reasons, and the allowance
//   POST   /app-api/crew/watches         { address, chain }  chain = a launch chain key, or "all" (crew allowance)
//   DELETE /app-api/crew/watches/<id>    stop a watch
//   GET    /app-api/crew/alerts          Wallet Watch alerts of the last 7 days (what the bot keeps) + agent alerts state
//   GET    /app-api/crew/profiles        the member's "Guarded by Leeway" profiles
//   POST   /app-api/crew/claim           { code }  owner claim code (lib/miniapp/grant.mjs: off until feat/crew-pass-grant)
//
// The launch switch is honoured exactly like the bot: while config.json "launched" is false, only the owner and
// accounts already in the crew get past "coming soon" (preview: true, mutations 503).
import { CrewError, CHAINS, checksum, isAddr, isOpen, chainKeyOf, maskAddr } from '../config.mjs';
import { LinkError } from '../link.mjs';
import { passView } from '../recheck.mjs';
import { PROFILE_LIMITS } from '../profiles.mjs';
import { CHAINS as NET } from '../../../../server/src/data.js';
import { createClaimCodes } from './grant.mjs';

export const CREW_ROUTE_LIMITS = Object.freeze({ watchEditsPerMinute: 20, joinPerMinute: 3, claimPerMinute: 5, alertsShown: 50 });
const WATCH_ID = /^[1-9]\d{0,9}$/;
const TX_RE = /^0x[0-9a-f]{64}$/;

/** Whole-number percent with one decimal of a / b (BigInt), capped at 100. null when b is null or 0. */
export function percentOf(a, b) {
  if (a === null || a === undefined || b === null || b === undefined || BigInt(b) <= 0n) return null;
  const p = (BigInt(a) * 1000n) / BigInt(b);
  return Number(p > 1000n ? 1000n : p < 0n ? 0n : p) / 10;
}

const chainName = (k) => CHAINS[k]?.name || k;
const explorerTx = (key, hash) => (TX_RE.test(hash) && NET[key]?.explorer ? `${NET[key].explorer}/tx/${hash}` : null);
const errBody = (status, error, message) => ({ status, body: { error, message } });

/**
 * @param {object} o
 * @param {object} o.store, o.cfg, o.linker
 * @param {Function} [o.launched]   the live launch switch (server.mjs makeLaunchSwitch); default cfg.launched
 * @param {string}   [o.ownerId]    CREW_OWNER_ID
 * @param {object}   [o.watch]      the Wallet Watch engine (forget() after a removal, as the bot does)
 * @param {boolean}  [o.alertsOn]   agent alerts are switched on (CREW_ALERTS_FEED_KEY)
 * @param {string}   [o.publicUrl]  https://leeway.icu
 * @param {object}   [o.claims]     lib/miniapp/grant.mjs instance (tests)
 */
export function createCrewRoutes(o) {
  const { store, cfg, linker } = o;
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const launched = typeof o.launched === 'function' ? o.launched : () => cfg.launched === true;
  const owner = /^\d{1,15}$/.test(String(o.ownerId ?? '').trim()) ? String(o.ownerId).trim() : '';
  const publicUrl = String(o.publicUrl || 'https://leeway.icu').replace(/\/+$/, '');
  const claims = o.claims || createClaimCodes({ store, cfg });

  const memberOf = (sub) => store.getMemberByTg(sub);
  const granted = (m) => (m ? claims.grantOf(m.id, now()) : null);
  // same rule as bot.mjs inCrew/preview: a wallet, a move in, a pass state (or a running grant) is "in the crew"
  const inCrew = (m) => !!m && (store.walletsOf(m.id).length > 0 || store.movesTo(m.id).length > 0 || m.state !== 'none' || !!granted(m));
  const isLaunched = () => { try { return launched() === true; } catch { return false; } }; // a failing reader = not launched
  const preview = (sub, m) => !isLaunched() && !(owner && sub === owner) && !inCrew(m);

  function perks() {
    return {
      free: { wallets: cfg.freeTier.wallets, chains: cfg.freeTier.chains },
      crew: { wallets: cfg.crewTier.wallets, chains: cfg.launchChains.length },
      chains: cfg.launchChains.map((k) => ({ key: k, name: chainName(k) })),
      profiles: PROFILE_LIMITS.perMember,
    };
  }

  async function me(sub) {
    const m = memberOf(sub);
    const t = now();
    const v = passView(m, cfg, t);
    const g = granted(m);
    const T = cfg.thresholdWei;
    const pass = {
      state: v.state, crew: !!m && store.isCrew(m), granted: g, open: v.open,
      countdownMs: v.countdownMs, activeAt: v.activeAt, graceEnds: v.graceEnds, backAt: v.backAt,
      threshold: v.threshold, windowHours: v.windowHours, graceHours: v.graceHours,
      current: v.current, windowMin: v.windowMin, checkedAt: v.checkedAt,
      progress: { current: percentOf(m?.current ?? null, T), windowMin: percentOf(m?.windowMin ?? null, T) },
      heldSince: m?.heldSince ?? null,
    };
    const wallets = m ? store.walletsOf(m.id).map((w) => ({ wallet: maskAddr(w.address), kind: w.kind, linkedAt: w.linkedAt })) : [];
    const moves = m ? {
      out: store.movesFrom(m.id).map((mv) => ({ wallet: maskAddr(mv.address), effectiveAt: mv.effectiveAt })),
      in: store.movesTo(m.id).map((mv) => ({ wallet: maskAddr(mv.address), effectiveAt: mv.effectiveAt })),
    } : { out: [], in: [] };
    const watches = m ? store.listWatches(m.id) : [];
    return {
      status: 200,
      body: {
        ok: true, now: t, open: isOpen(cfg), launched: isLaunched(), preview: preview(sub, m),
        bot: cfg.botUsername || null, pass, wallets, moves, allowance: store.allowanceOf(m), perks: perks(),
        counts: { watches: watches.length, watchesActive: watches.filter((w) => w.active).length, profiles: m ? store.profilesOf(m.id).length : 0 },
        agentAlerts: { on: !!o.alertsOn, connected: !!(m && store.feedOfMember(m.id)) },
        claimCodes: await claims.available(),
      },
    };
  }

  function join(sub, session) {
    const m = memberOf(sub);
    if (!isOpen(cfg)) return errBody(503, 'not_open', 'Crew Pass is not open yet.');
    if (preview(sub, m)) return errBody(503, 'not_launched', 'Crew Pass is launching soon.');
    try {
      const link = linker.issueCode(sub, sub, session.lbl ?? null, m?.lang ?? null);
      return { status: 200, body: { ok: true, url: link.url, expiresAt: link.expiresAt } };
    } catch (e) {
      if (e instanceof LinkError) return errBody(e.status, e.code, e.message);
      throw e;
    }
  }

  function watchView(w) {
    return { id: w.watchId, address: checksum(w.address), wallet: maskAddr(w.address), chain: w.chain, chainName: chainName(w.chain), active: !!w.active, pausedBy: w.pausedBy ?? null, largeOutflowUsd: w.rules?.largeOutflowUsd ?? null, created: w.created };
  }
  function watches(sub) {
    const m = memberOf(sub);
    return { status: 200, body: { ok: true, allowance: store.allowanceOf(m), perks: perks(), items: m ? store.listWatches(m.id).map(watchView) : [] } };
  }
  function addWatch(sub, body) {
    const m0 = memberOf(sub);
    if (preview(sub, m0)) return errBody(503, 'not_launched', 'Crew Pass is launching soon.');
    const { address, chain } = body;
    if (typeof address !== 'string' || !isAddr(address.trim())) return errBody(400, 'ADDRESS', 'That is not a valid wallet address (0x followed by 40 hex characters).');
    const al = store.allowanceOf(m0);
    if (al.needsWallet) return errBody(400, 'WALLET', 'Wallet Watch needs one linked wallet first. Link any wallet you own (no tokens needed for the free tier).');
    let chains;
    if (chain === 'all') {
      if (al.chains < cfg.launchChains.length) return errBody(400, 'CHAIN', 'Pick one chain: the free tier covers one.');
      chains = [...cfg.launchChains];
    } else {
      const k = chainKeyOf(chain);
      if (!k || !cfg.launchChains.includes(k)) return errBody(400, 'CHAIN', `Pick a supported chain: ${cfg.launchChains.map(chainName).join(', ')}.`);
      chains = [k];
    }
    // the member row is made only once the checks pass (as in the bot, AO P3-7)
    const m = store.ensureMember(sub, sub);
    const added = []; const skipped = []; let error = null;
    for (const k of chains) {
      try { added.push(store.addWatch(m.id, address.trim(), k)); } catch (e) {
        if (!(e instanceof CrewError)) throw e;
        if (e.code === 'DUPLICATE') { skipped.push({ chain: k, reason: 'duplicate' }); continue; }
        error = { error: e.code, message: e.message }; break;
      }
    }
    if (!added.length) return { status: error ? (error.error === 'LIMIT' ? 409 : 400) : 409, body: error || { error: 'DUPLICATE', message: 'You already watch this wallet on that chain.' } };
    const all = store.listWatches(m.id);
    return { status: 200, body: { ok: true, added: added.map((a) => watchView(all.find((w) => w.watchId === a.watchId) || { ...a, active: true })), skipped, ...(error && { note: error }) } };
  }
  function removeWatch(sub, id) {
    if (!WATCH_ID.test(id)) return errBody(404, 'NOT_FOUND', 'No watch with that id.');
    const m = memberOf(sub);
    if (!m) return errBody(404, 'NOT_FOUND', 'No watch with that id.');
    const w = store.listWatches(m.id).find((x) => x.watchId === Number(id));
    try { store.removeWatch(m.id, Number(id)); } catch (e) { if (e instanceof CrewError) return errBody(404, 'NOT_FOUND', 'No watch with that id.'); throw e; }
    if (w && o.watch?.forget) {
      const still = store.watchedAddresses();
      if (!still.has(w.address)) { try { o.watch.forget([w.address]); } catch (e) { log(`watch forget failed: ${String(e.message).slice(0, 120)}`); } }
    }
    return { status: 200, body: { ok: true, removed: Number(id) } };
  }

  let alertsStmt = null; // prepared once per store (every home screen reads it)
  const alertsQuery = () => alertsStmt || (alertsStmt = store.db.prepare(`SELECT a.id, a.watch_id, a.kind, a.chain, a.tx_hash, a.summary, a.created, w.address FROM alerts a JOIN watches w ON w.id = a.watch_id
      WHERE w.member_id = ? ORDER BY a.created DESC, a.id DESC LIMIT ?`));
  function alerts(sub) {
    const m = memberOf(sub);
    const items = !m ? [] : alertsQuery().all(m.id, CREW_ROUTE_LIMITS.alertsShown).map((r) => ({
      id: Number(r.id), watchId: Number(r.watch_id), kind: r.kind, chain: r.chain, chainName: chainName(r.chain), wallet: maskAddr(r.address),
      summary: String(r.summary ?? ''), created: Number(r.created), tx: explorerTx(r.chain, r.tx_hash),
    }));
    return { status: 200, body: { ok: true, keepDays: 7, items, agentAlerts: { on: !!o.alertsOn, connected: !!(m && store.feedOfMember(m.id)) } } };
  }

  function profiles(sub) {
    const m = memberOf(sub);
    const t = now();
    const items = m ? store.profilesOf(m.id).map((p) => ({
      slug: p.slug, name: p.name, status: p.status, expiresAt: p.expiresAt, expired: !!p.expiresAt && Number(p.expiresAt) <= t,
      publishedAt: p.publishedAt, reviewedAt: p.reviewedAt, updatePending: !!p.pendingStatement,
      url: p.status === 'published' ? `${publicUrl}/agent/${p.slug}` : null, fingerprint: String(p.fingerprint ?? '').slice(0, 24),
    })) : [];
    return { status: 200, body: { ok: true, limit: PROFILE_LIMITS.perMember, crew: !!m && store.isCrew(m), items } };
  }

  async function claim(sub, body) {
    if (preview(sub, memberOf(sub)) && !(await claims.available())) return errBody(503, 'not_launched', 'Crew Pass is launching soon.');
    return claims.claim(sub, body.code);
  }

  /**
   * One route. -> { status, body }. sub: the Telegram id from the session (never from the request body).
   * rate(kind) -> null or a 429 { status, body } (index.mjs, per account).
   */
  async function route({ method, path, session, body, rate }) {
    const sub = session.sub;
    if (path === 'me' && method === 'GET') return me(sub);
    if (path === 'join' && method === 'POST') return rate('join') || join(sub, session);
    if (path === 'watches' && method === 'GET') return watches(sub);
    if (path === 'watches' && method === 'POST') return rate('watch') || addWatch(sub, body || {});
    const del = /^watches\/([^/]{1,20})$/.exec(path);
    if (del && method === 'DELETE') return rate('watch') || removeWatch(sub, del[1]);
    if (path === 'alerts' && method === 'GET') return alerts(sub);
    if (path === 'profiles' && method === 'GET') return profiles(sub);
    if (path === 'claim' && method === 'POST') return rate('claim') || claim(sub, body || {});
    if (['me', 'join', 'watches', 'alerts', 'profiles', 'claim'].includes(path) || del) return errBody(405, 'method', 'Method not allowed.');
    return errBody(404, 'not_found', 'Not found.');
  }
  /** Fields each POST accepts (index.mjs refuses others). */
  const fields = { join: [], watches: ['address', 'chain'], claim: ['code'] };
  return { route, fields, perks };
}
