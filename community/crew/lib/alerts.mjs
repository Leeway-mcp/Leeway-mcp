// Agent alerts (Crew Pass M4): the hosted Radar relay, moved from community/radar-bot into the Crew service on
// @LeewayProBot. A member's own leeway-mcp server posts signed approval requests, Spend radar alerts and the daily
// digest to leeway.icu/api/crew/hook/<feed id>; the service checks them exactly as the Radar bot does (same
// signature, body checks, freshness windows, replay refusal and rate limits: radar-bot/lib.mjs), queues the text and
// sends it to the member's chat, deleting it as soon as Telegram accepts it (never kept longer than 7 days).
//
// Who gets it: crew members (pass active or in grace) included; everyone else only during a burn-paid period
// (lib/alerts-billing.mjs). A paused pass stops hosted delivery: the webhook answers 402 and the member gets one
// notice a day saying why (unless a burn-paid period runs). The service holds no keys, no wallet access and no copy of
// the member's ledger; it never stores the member's server address or the webhook secret.
//
// Feed secrets: secret = base64url(HMAC-SHA256(CREW_ALERTS_FEED_KEY, "leeway-radar-feed-v1:" + feedId + ":" + salt)),
// the Radar bot's derivation (radar-bot/lib.mjs feedSecret). crew.db keeps the random feed id and salt only, so a leaked
// data directory without the key gives nothing to sign with. A new feed (or /alerts revoke) makes the old one useless.
import { createHash } from 'node:crypto';
import { CrewError } from './config.mjs';
import { limiter } from '../../ops/lib/net.mjs';
import { truncateIp } from '../../ops/lib/ip.mjs';
import { ACCEPTED_TYPES, DAY, FEED_ID_RE, MAX_BODY, RETENTION_MS, checkSignature, feedSecret, newFeedId, newSalt, parseFeedKey, renderWebhook } from '../../radar-bot/lib.mjs';

/**
 * Webhook limits. Per feed and per body as in the Radar bot (docs/RADAR_BOT.md). Before the signature, limits are
 * per network (IPv4 /24, IPv6 /64), never global: a global cap on unsigned requests would let junk block every
 * member's alerts. Bad signatures are counted separately (per network, and globally only to tighten the per-network
 * threshold during a flood), so they can never block a valid feed from another network.
 */
export const ALERT_LIMITS = Object.freeze({
  hookPerNetworkMinute: 120, // every request, per network, checked on the headers before the body is read
  badSignaturesPerNetworkMinute: 30, badSignaturesPerNetworkDuringFlood: 3, badSignaturesGlobalMinute: 1200,
  hookPerFeedMinute: 10, hookPerFeedHour: 60, // per feed, after the signature check
  outboxPerFeed: 50, // undelivered messages queued per feed
  maxBody: MAX_BODY, // 16 KB
  noticeEveryMs: DAY, // "hosted delivery is paused" notice: at most once a day per feed
});
export const HOOK_PATH = '/api/crew/hook/';
export { ACCEPTED_TYPES, RETENTION_MS };
const sha = (b) => createHash('sha256').update(b).digest('hex');

/**
 * @param {object} o
 * @param {object} o.store      crew store (alert_feeds, alert_outbox, alert_seen)
 * @param {Buffer|string} o.feedKey  CREW_ALERTS_FEED_KEY (64+ hex characters)
 * @param {Function} o.send     (chatId, html) -> Promise; throws on a Telegram error (the message says why)
 * @param {object} [o.billing]  lib/alerts-billing.mjs (burn-paid periods); null = crew only
 * @param {string} [o.publicUrl] base of the webhook URL shown to members (https://leeway.icu)
 */
export function createAlerts(o) {
  const { store } = o;
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const masterKey = Buffer.isBuffer(o.feedKey) ? o.feedKey : parseFeedKey(o.feedKey);
  const billing = o.billing || null;
  const publicUrl = String(o.publicUrl || 'https://leeway.icu').replace(/\/+$/, '');
  const netOf = (ip) => truncateIp(ip, 64) ?? 'unknown';
  const netAll = limiter(ALERT_LIMITS.hookPerNetworkMinute, 60_000, now);
  const failNet = limiter(ALERT_LIMITS.badSignaturesPerNetworkMinute, 60_000, now);
  const failNetStrict = limiter(ALERT_LIMITS.badSignaturesPerNetworkDuringFlood, 60_000, now);
  const failGlobal = limiter(ALERT_LIMITS.badSignaturesGlobalMinute, 60_000, now);
  let floodLogged = 0;
  const feedMin = limiter(ALERT_LIMITS.hookPerFeedMinute, 60_000, now);
  const feedHour = limiter(ALERT_LIMITS.hookPerFeedHour, 3600_000, now);
  const hookUrl = (id) => `${publicUrl}${HOOK_PATH}${id}`;

  /** Is hosted delivery on for this member? crew (active or grace) first, then a burn-paid period. */
  function coverage(member) {
    if (!member) return { ok: false, via: null };
    if (store.isCrew(member)) return { ok: true, via: 'crew' };
    const until = billing ? billing.activeUntil(member.tgUserId) : 0;
    if (until) return { ok: true, via: 'burn', until };
    return { ok: false, via: null };
  }

  /**
   * New feed for a covered member (replaces the old one, which stops working at once). The secret is returned here
   * and never stored. -> { id, url, secret, replaced, via }
   */
  function connect(member) {
    const cov = coverage(member);
    if (!cov.ok) throw new CrewError('PASS', 'not covered');
    const id = newFeedId(); const salt = newSalt();
    const { replaced } = store.setFeed(member.id, id, salt);
    return { id, url: hookUrl(id), secret: feedSecret(masterKey, id, salt), replaced, via: cov.via };
  }
  const revoke = (member) => (member ? store.deleteFeed(member.id) : false);
  const feedOf = (member) => (member ? store.feedOfMember(member.id) : null);

  const PAUSED_NOTICE = [
    '<b>Agent alerts are paused.</b>',
    'Your leeway-mcp server sent an alert, but hosted delivery is off because your Crew Pass is not active. The alert text was not kept.',
    // the burn-paid relay is named only once it has prices (alerts-billing onSale); until then only the free option
    `Delivery resumes by itself when your pass is active again (/status shows the countdown). ${billing?.onSale?.() ? 'Without Crew Pass, the relay can be paid by burning $LEEWAY (/alerts plans), or you can run your own relay (MIT).' : 'Or run your own relay for free (community/radar-bot, MIT).'}`,
    'Your feed is kept. /alerts revoke deletes it.',
  ].join('\n');
  /** At most one "paused" notice a day per feed. Never throws. */
  async function noticePaused(feed, member) {
    const t = now();
    if (feed.noticeAt && t - feed.noticeAt < ALERT_LIMITS.noticeEveryMs) return false;
    store.setFeedNotice(feed.id, t);
    try { await o.send(member.chatId, PAUSED_NOTICE); return true; } catch (e) { log(`alerts: paused notice failed: ${String(e.message).slice(0, 120)}`); return false; }
  }

  const res = (status, b, extra = {}) => ({ status, body: b, ...extra });
  const UNAUTH = { ok: false, error: 'unknown feed or bad signature' };
  /** A failed signature (or an unknown feed) counts against its network and the global junk bucket, never a valid feed. */
  function failed(net) {
    failNet.hit(net); failNetStrict.hit(net);
    if (failGlobal.hit('all') && now() - floodLogged > 60_000) { floodLogged = now(); log('alerts: many webhook requests with bad signatures; networks that send them are refused sooner'); }
    return res(401, UNAUTH);
  }
  /** Is this network refused for sending bad signatures? Under a global junk flood the threshold drops to a few. */
  const netBlocked = (net) => failNet.retryMs(net) > 0 || (failGlobal.retryMs('all') > 0 && failNetStrict.retryMs(net) > 0);

  /**
   * The checks that need only the request line and headers, run before the body is read (server.mjs): path, method,
   * the per-network limiters (a network that sent bad signatures is refused first), the feed lookup (401 for an
   * unknown feed, the same answer as a bad signature, so feed ids cannot be probed).
   * @returns {{ok:true, feedId:string, feed:object, net:string} | {ok:false, status:number, body:object}}
   */
  function preCheck({ method, url, ip = '' }) {
    const m = /^\/api\/crew\/hook\/([^/?#]+)$/.exec(String(url || '').split('?')[0]);
    if (!m) return { ...res(404, { ok: false, error: 'not found' }), ok: false };
    if (method !== 'POST') return { ...res(405, { ok: false, error: 'POST only' }), ok: false };
    const net = netOf(ip);
    if (netBlocked(net) || netAll.hit(net)) return { ...res(429, { ok: false, error: 'rate limited' }), ok: false };
    const feedId = m[1];
    const feed = FEED_ID_RE.test(feedId) ? store.getFeed(feedId) : null;
    if (!feed) return { ...failed(net), ok: false };
    return { ok: true, feedId, feed, net };
  }

  /**
   * One webhook request (the raw body already read, at most a little over 16 KB). Never throws. Order: the header
   * checks (preCheck, unless the caller ran them: prechecked), size, the HMAC (a failure counts only against the
   * sender's network and the junk buckets, so junk can never block a valid feed), per-feed limits, coverage (402, with
   * a notice), body checks (radar-bot/lib.mjs), replay refusal, queue.
   * @returns {{status:number, body:object, queued?:boolean, notice?:Promise}}
   */
  function handleWebhook({ method, url, headers = {}, body, ip = '', prechecked = null }) {
    const pre = prechecked || preCheck({ method, url, ip });
    if (!pre.ok) return res(pre.status, pre.body);
    const { feedId, net } = pre;
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
    if (raw.length > ALERT_LIMITS.maxBody) return res(413, { ok: false, error: 'body too large' });
    const f = store.getFeed(feedId);
    if (!f || !checkSignature(feedSecret(masterKey, feedId, f.salt), raw, headers['x-leeway-signature'])) return failed(net);
    if (feedMin.hit(feedId) || feedHour.hit(feedId)) return res(429, { ok: false, error: 'rate limited' });
    const member = store.getMember(f.memberId);
    if (!member) return res(401, { ok: false, error: 'unknown feed or bad signature' });
    if (!coverage(member).ok) return res(402, { ok: false, error: 'agent alerts are not active for this feed (Crew Pass paused and no burn-paid period)' }, { notice: noticePaused(f, member) });
    if (member.botBlockedAt) return res(410, { ok: false, error: 'the member blocked the bot: nothing can be delivered' });
    let parsed;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { return res(400, { ok: false, error: 'body is not JSON' }); }
    const r = renderWebhook(parsed, now());
    if (!r.ok) return res(r.status, { ok: false, error: r.error });
    store.pruneAlerts(now(), { textMs: RETENTION_MS, seenMs: RETENTION_MS });
    const h = sha(Buffer.concat([Buffer.from(feedId + '\n'), raw]));
    const q = store.queueAlert({ feedId, html: r.html, h, cap: ALERT_LIMITS.outboxPerFeed });
    if (q === 'duplicate') return res(409, { ok: false, error: 'duplicate (already received)' });
    if (q === 'full') return res(429, { ok: false, error: 'too many undelivered alerts' });
    return res(202, { ok: true, queued: true }, { queued: true });
  }

  let flushing = null;
  /**
   * Sends queued alerts. Delivered text is deleted at once. A member no longer covered: the text is dropped (with the
   * daily notice). A chat that blocked the bot: dropped, and the member's watches pause as for Wallet Watch. Other
   * errors retry later (the text still never outlives 7 days). -> number sent
   */
  function flush() {
    if (flushing) return flushing;
    flushing = (async () => {
      store.pruneAlerts(now(), { textMs: RETENTION_MS, seenMs: RETENTION_MS });
      let sent = 0;
      for (const item of store.outboxItems()) {
        const member = store.getMember(item.memberId);
        const feed = store.getFeed(item.feedId);
        if (!member || !feed) { store.dropOutbox(item.id); continue; }
        if (!coverage(member).ok) { store.dropOutbox(item.id); await noticePaused(feed, member); continue; }
        try {
          await o.send(member.chatId, item.html);
          store.dropOutbox(item.id); sent++;
        } catch (e) {
          const msg = String(e.message);
          if (/Forbidden|blocked|chat not found|deactivated|kicked/i.test(msg)) {
            store.dropOutboxOfFeed(item.feedId);
            if (/Forbidden|blocked/i.test(msg)) store.setBotBlocked(member.id, true);
          } else store.bumpOutbox(item.id);
          log(`alerts: delivery failed: ${msg.slice(0, 120)}`);
          if (/Too Many Requests/i.test(msg)) break;
        }
      }
      return sent;
    })().finally(() => { flushing = null; });
    return flushing;
  }

  return { coverage, connect, revoke, feedOf, preCheck, handleWebhook, flush, hookUrl, queued: (member) => (member ? store.queuedFor(member.id) : 0), feedSecretFor: (id) => { const f = store.getFeed(id); return f ? feedSecret(masterKey, id, f.salt) : null; } };
}
