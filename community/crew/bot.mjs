// Leeway Crew Pass bot: @LeewayProBot (docs/telegram/BOT.md). Crew Pass commands in private chats only; started by
// server.mjs when CREW_BOT_TOKEN is set (env only, never logged, never a token of another Leeway bot). With the public
// front door (community/probot) groups get the public commands, exactly as from the bot-only service (also the bare
// "ca", /chatid for admins and /buys in the buy feed's groups; the feed itself is posted by server.mjs; and the chat
// guard of PROBOT_GUARD_CHATS, probot/chatguard.mjs, carried on the front door as front.chatGuard), and while
// config.json "launched" is false the Crew Pass commands answer "coming soon" (owner and existing members excepted).
//
// Commands (the same list as the bot's menu):
//   /crew                what Crew Pass is, plus a one-time join link (10 minutes, single use, this account only)
//   /status              pass state, countdown to active, linked wallets (masked)
//   /watch 0x… [chain]   watch a wallet; the reply says what Wallet Watch covers on that chain
//   /watches             watched wallets, with ids; /unwatch <id> stops one
//   /threshold [id] usd  the large-outflow alert threshold of one watch, or of all of them
//   /wallets             linked wallets (full addresses); /unlink 0x… removes one; /keep 0x… keeps one another
//                        account asked to move to itself
//   /alerts              agent alerts (M4, lib/alerts.mjs): a signed webhook feed for the member's leeway-mcp server
//                        (/alerts new replaces it, /alerts revoke deletes it); without Crew Pass: /alerts plans, pay, verify
//   /profile             "Guarded by Leeway" agent profiles (M5, lib/profiles.mjs): /profile new <slug> <name> with a
//                        Leeway Verified statement (pasted or a .json document), /profile update <slug>, /profile delete <slug>
//   /privacy             what is stored and for how long (the same facts as site/privacy.html#crew)
//   /delete              delete the member, linked wallets, watches, the alert feed and profiles immediately (asks first)
//   /help                how Leeway Crew works (/start shows the same)
//   /myid                your numeric Telegram id (the owner puts theirs in CREW_OWNER_ID); owner: /crewstats (counts only); /queue, /approve <slug> <statement id>, /reject <slug> [reason],
//                        /takedown <slug> [reason] (profile moderation); /alerts grant <telegram id> <days>
// Wallet Watch alerts come from the same bot (lib/watch, started by server.mjs). A member whose chat answers 403
// (they blocked the bot) has their watches paused until they message the bot again.
import { escapeHtml as esc, makeTelegram } from '../contest/lib.mjs';
import { isMain } from '../rewards/lib.mjs';
import { CHAINS, CrewError, chainKeyOf, checksum, fmtTokens, isAddr, isOpen, lc, maskAddr } from './lib/config.mjs';
import { ANTI_PHISHING, LinkError, accountLabel } from './lib/link.mjs';
import { PROFILE_LIMITS, ProfileError, freeTextOf } from './lib/profiles.mjs';
import { limiter } from '../ops/lib/net.mjs';
import { eventMessage, evaluateMember, fmtDuration, graceLine, moveMessage, passView, utc } from './lib/recheck.mjs';
import { RETENTION } from './lib/store.mjs';
import { chainConfig, coverageOf } from './lib/watch/chains.mjs';
import { NOT_AN_INVESTMENT } from '../radar-bot/lib.mjs';
import { HEALTH_MAX_AGE_MS, LIMITS as FRONT_LIMITS, createProBot, looksSecret } from '../probot/bot.mjs';
import { isCaTrigger } from '../probot/commands.mjs';

const SYMBOL_LABEL = { CBBTC: 'cbBTC' };
/**
 * One line for a /watch reply: what Wallet Watch sees on a chain (cov from engine.coverage() or coverageOf()) and the
 * outflow threshold. The Base fallback: on the default public RPC only the curated tokens and Permit2 are covered.
 */
export function coverageLine(cov, usd) {
  if (!cov) return '';
  const syms = cov.symbols.map((s) => SYMBOL_LABEL[s] || s);
  const list = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0] || '');
  const out = Number.isFinite(usd) && usd > 0 ? `outgoing ${list([...syms, cov.nativeSymbol])} worth more than $${usd.toLocaleString('en-US')}` : 'no outflow alerts (turned off for this watch)';
  if (cov.scope === 'full') return `${cov.name} covers: every token and NFT approval (Permit2 too), look-alike and blocklisted transfers, and ${out}.`;
  return `${cov.name} covers: approvals (Permit2 included), look-alike and blocklisted transfers of ${list(syms)} only, and ${out}. Approvals of other tokens and NFTs are not seen on ${cov.name} yet: the ${cov.customRpc ? 'RPC in use' : `public ${cov.name} RPC`} answers log queries only for named contracts.`;
}

/**
 * Per Telegram user and minute: 8 commands, plus 20 Wallet Watch edits (/watch, /unwatch, /threshold) for setting up
 * several wallets in a row; never more than 30 in all.
 */
export const BOT_LIMITS = Object.freeze({ commands: { max: 8, windowMs: 60_000 }, watchEdits: { max: 20, windowMs: 60_000 }, all: { max: 30, windowMs: 60_000 }, freshStatus: { max: 1, windowMs: 5 * 60_000 }, deleteConfirmMs: 5 * 60_000 });
/**
 * Chain reads never hold up the bot (red team AO P1-1): /status and /unlink wait at most chainWaitMs for a fresh check
 * and otherwise answer from the last one (the result follows as a message when it changes something); the update loop
 * moves on to the next update after loopWaitMs while a slow one finishes in the background (one user's updates stay in
 * order). In-memory maps (delete confirmations, profile drafts, warnings) are pruned every pruneEveryMs. A reply lost on
 * the network is sent once more after replyRetryMs.
 */
export const BOT_TIMING = Object.freeze({ chainWaitMs: 8000, loopWaitMs: 1500, pruneEveryMs: 60_000, maxInflight: 200, replyRetryMs: 1500 });
const WATCH_EDITS = new Set(['/watch', '/unwatch', '/threshold']);
export const COMMANDS = Object.freeze(['/crew', '/status', '/watch', '/watches', '/unwatch', '/threshold', '/alerts', '/profile', '/wallets', '/unlink', '/keep', '/privacy', '/delete', '/help']);
export const OWNER_COMMANDS = Object.freeze(['/crewstats', '/queue', '/approve', '/reject', '/takedown']);
const STATE_LABEL = { none: 'No pass yet', pending: 'Pending', active: 'Active', grace: 'Grace period', paused: 'Paused' };

/**
 * /privacy, line by line. Every fact here is also on site/privacy.html#crew (server/scripts/crew-claims.mjs compares
 * the two), so the bot and the policy cannot drift apart.
 */
export const PRIVACY_LINES = Object.freeze([
  '<b>Privacy</b> (full policy: https://leeway.icu/privacy.html#crew)',
  `Stored: your Telegram user id (also your chat id with the bot); the wallets you link, when, and the wallet type; your pass status (state, the lowest and the current combined balance, when it was last checked); the public $LEEWAY Transfer logs of your linked wallets for the holding window plus one hour (a cache of chain data, dropped when you unlink a wallet); a wallet move another account asked for, until it is done or cancelled; the wallets you watch with their alert settings; alert texts, kept at most ${RETENTION.alertDays} days.`,
  'Wallet Watch also keeps each watched wallet\'s last ETH balance and up to 50 addresses it recently sent tokens to (90 days, to spot look-alike addresses), and the time Telegram reported that you blocked the bot.',
  'Join links: stored only as a hash, with your Telegram @username or first name so the join page can show which account the wallet goes to. They work once for 10 minutes and are deleted within two hours. A sign-in request (nonce) names the wallet you connected until the link succeeds or fails, and is deleted within two hours too.',
  'An internal audit log records events (such as "wallet linked") against a random id, never your Telegram id or a wallet address, for at most one year.',
  'Not stored: your phone number, email address or IP address (the API uses the network part in memory only, to limit abuse).',
  'Never published: the member list, who holds what, who watches which wallet.',
  'To read balances and watch wallets, our server queries the Robinhood Chain and Base RPCs with the wallet addresses, asks GoPlus about new approval spenders and transfer counterparties, and prices tokens with DefiLlama and CoinGecko. None of them gets your Telegram id.',
  `Agent alerts: a random feed id and salt (the webhook secret is never stored), and the alert text your own server sends, deleted as soon as it reaches you and kept at most ${RETENTION.alertDays} days; hashes of received bodies (no text) for ${RETENTION.alertDays} days, to refuse replays. Never your server address, keys or ledger. Without Crew Pass, a burn payment record (transaction, amount, payer address, your Telegram id, period) is kept as the record of the payment.`,
  'Agent profiles are public by design: the name, the display name and the statement you submit (only the fields you chose to disclose when you issued it). Your Telegram id is never on the page. Submission times are kept 24 hours against a one-way hash of your Telegram id, to limit spam. Deleted profiles go offline within minutes.',
  '/delete removes your member record, linked wallets, watches with their alerts, what Wallet Watch kept about them, your alert feed with any queued alert text, your agent profiles, your join links and the audit entries about you, immediately. The burn payment record, if any, stays as the record of the payment.',
]);

/**
 * @param {object} o
 * @param {string} o.token        Telegram bot token (only used to build API URLs; never logged)
 * @param {object} o.store, o.cfg, o.linker, o.holding
 * @param {Function} o.exclusions makeExclusions(cfg)
 * @param {Function} [o.fetchImpl] Telegram fetch (tests: fake)
 * @param {string} [o.ownerId]    Telegram id allowed to /crewstats
 * @param {string} [o.alertChatId] chat for maintenance alarms (default ownerId)
 * @param {object} [o.watch]      the running Wallet Watch engine: coverage(chain) for /watch, forget(addresses) when
 *                                /delete or /unwatch leaves an address nobody watches, forgetMember(memberId)
 * @param {object} [o.alerts]     agent alerts (lib/alerts.mjs); null = /alerts says it is not switched on
 * @param {object} [o.billing]    burn-to-pay for non-members (lib/alerts-billing.mjs)
 * @param {object} [o.profiles]   agent profiles (lib/profiles.mjs); null = /profile says it is not switched on
 * @param {object} [o.front]      the public front door (probot/commands.mjs createPublicCommands): /start with its quick-link
 *                                keyboard, /burns /bounty /release /guard /faq and their buttons; null = /start shows /help.
 *                                With it, groups get the bot-only service's behaviour (probot/bot.mjs: commands and mentions
 *                                only, never personal data), so taking the token over from leeway-probot changes nothing there
 * @param {Function} [o.launched] -> true once Crew Pass is launched (default: front.crewLaunched(), which re-reads
 *                                community/crew/config.json "launched", else cfg.launched). While false, the Crew Pass
 *                                commands answer "coming soon" exactly like the bot-only service, except for the owner
 *                                (CREW_OWNER_ID, to test the soft launch) and accounts that are already members (a rollback
 *                                of the switch never locks anyone out of /status, /unwatch, /privacy or /delete)
 */
export function createCrewBot(o) {
  const { store, cfg, linker, holding, exclusions } = o;
  const watch = o.watch || null;
  const alerts = o.alerts || null;
  const billing = o.billing || null;
  const profiles = o.profiles || null;
  const front = o.front || null;
  const launched = typeof o.launched === 'function' ? o.launched : front ? () => front.crewLaunched() === true : () => cfg.launched === true;
  const timing = { ...BOT_TIMING, ...(o.timing || {}) };
  const fetchImpl = o.fetchImpl || globalThis.fetch;
  const coverage = (key) => {
    try { return watch?.coverage?.(key) || coverageOf(chainConfig(key)); } catch { return null; }
  };
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.log(`[crew-bot] ${m}`));
  /** After /delete or /unwatch: Wallet Watch drops what it keeps in memory about addresses nobody watches now. */
  const forgetUnwatched = (addresses) => {
    if (!watch?.forget) return;
    const still = store.watchedAddresses();
    const gone = [...new Set(addresses)].filter((a) => !still.has(a));
    try { if (gone.length) watch.forget(gone); } catch (e) { log(`watch forget failed: ${String(e.message).slice(0, 120)}`); }
  };
  const owner = /^\d{1,15}$/.test(String(o.ownerId ?? '').trim()) ? String(o.ownerId).trim() : ''; // never a partial match
  const api = makeTelegram(o.token, fetchImpl);
  // Groups: the bot-only service's handler on the same token (it only answers the update it got): the public commands,
  // the bare "ca", /chatid for group admins and /buys in the buy feed's chats (front.buys). It never posts the feed itself
  // (server.mjs createCrewBuyFeed does, with its own animation sender and file_id cache), so no animation sender here.
  const frontBot = front ? (o.frontBot || createProBot({ token: o.token, front, fetchImpl, now, log: (m) => log(`front: ${m}`), username: cfg.botUsername || 'LeewayProBot', setMenu: false, animations: false })) : null;
  // Telegram polling health, as the bot-only service keeps it: the buy feed posts only while this process holds the token
  let lastPollOkAt = null; let lastPollConflictAt = -Infinity;
  const cmdLimit = limiter(BOT_LIMITS.commands.max, BOT_LIMITS.commands.windowMs, now);
  const watchLimit = limiter(BOT_LIMITS.watchEdits.max, BOT_LIMITS.watchEdits.windowMs, now);
  const allLimit = limiter(BOT_LIMITS.all.max, BOT_LIMITS.all.windowMs, now);
  const freshLimit = limiter(BOT_LIMITS.freshStatus.max, BOT_LIMITS.freshStatus.windowMs, now);
  // the public front door keeps the bot-only service's per-user limit, so the hand-over changes nothing (AO P3-3)
  const frontLimit = limiter(FRONT_LIMITS.user.max, FRONT_LIMITS.user.windowMs, now);
  let botName = String(cfg.botUsername || 'LeewayProBot').replace(/^@/, '').toLowerCase();
  const confirmDelete = new Map(); // tg id -> deadline (ms)
  const drafts = new Map(); // tg id -> { kind: 'new'|'update', slug, name, until }: /profile waiting for its statement
  const warned = new Map(); // tg id -> when "too many messages" was last sent
  let prunedAt = -Infinity;
  /** Drops expired entries of the in-memory maps (AO P3-7). */
  function pruneMaps() {
    const t = now();
    if (t - prunedAt < timing.pruneEveryMs) return;
    prunedAt = t;
    for (const [k, until] of confirmDelete) if (t > until) confirmDelete.delete(k);
    for (const [k, d] of drafts) if (t > d.until) drafts.delete(k);
    for (const [k, at] of warned) if (t - at >= BOT_LIMITS.commands.windowMs) warned.delete(k);
  }
  /** A chain read raced against chainWaitMs: -> { done: true, r } or { done: false, later } (later: the same promise). */
  const raceChain = (p) => {
    let timer;
    const late = new Promise((r) => { timer = setTimeout(() => r({ done: false, later: p }), timing.chainWaitMs); });
    return Promise.race([p.then((r) => ({ done: true, r })), late]).finally(() => clearTimeout(timer));
  };
  const T = () => `${fmtTokens(cfg.thresholdWei)} $LEEWAY`;
  const chainNames = (keys = cfg.launchChains) => keys.map((k) => CHAINS[k].name).join(' and ');
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const freeLine = () => `${plural(cfg.freeTier.wallets, 'wallet')} on ${plural(cfg.freeTier.chains, 'chain')}`;
  const crewLine = () => `up to ${plural(cfg.crewTier.wallets, 'wallet')} on ${chainNames()}`;
  const evaluate = (memberId, reason) => evaluateMember({ store, holding, cfg, exclusions, memberId, reason, now, log });
  const markupOf = (buttons) => (buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {});
  const reply = (chatId, html, buttons = null) => api('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true, ...markupOf(buttons) });
  /**
   * The answer to a command or a button (launch review K-2): a sendMessage that failed on the network (the request
   * never got an answer) is sent once more after timing.replyRetryMs. Never on an answer from Telegram (4xx, 5xx: the
   * error carries Telegram's description) and never after a time-out, when the first one may have been delivered.
   */
  const isNetworkFailure = (e) => /^telegram sendMessage: network error \((?!TimeoutError\))/.test(String(e?.message));
  const replyRetry = (chatId, html, buttons = null) => reply(chatId, html, buttons).catch(async (e) => {
    if (!isNetworkFailure(e)) throw e;
    log(`reply failed (${String(e.message).slice(0, 80)}): one retry in ${timing.replyRetryMs} ms`);
    await new Promise((r) => { setTimeout(r, timing.replyRetryMs); });
    return reply(chatId, html, buttons);
  });
  /**
   * Telegram notice (server.mjs and the re-check use it). Never throws. A 403 (the member blocked the bot) pauses
   * their watches, as a 403 on a Wallet Watch alert does.
   */
  const notify = (chatId, html, buttons = null) => reply(chatId, html, buttons).catch((e) => {
    log(`notice failed: ${String(e.message).slice(0, 120)}`);
    if (/^telegram sendMessage: Forbidden\b/.test(String(e.message)) && store.setBotBlockedByChat(chatId, true)) log('watches paused: the member blocked the bot');
  });
  const notifyMember = (memberId, html) => { const m = store.getMember(memberId); return m ? notify(m.chatId, html) : Promise.resolve(); };
  const alertChat = o.alertChatId ? String(o.alertChatId) : owner;
  /** Maintenance alarms (VACUUM, memory, re-checks) to the owner's chat (CREW_OPS_CHAT_ID, default CREW_OWNER_ID). */
  const notifyOwner = (text) => (alertChat ? notify(alertChat, esc(text)) : Promise.resolve());

  /** A wallet of the member named by its full address or by the short form the bot shows (0x1234…abcd). */
  function findOwnWallet(memberId, arg, list = store.walletsOf(memberId).map((w) => w.address)) {
    const a = String(arg || '').trim();
    if (isAddr(a)) return { address: list.find((x) => x === lc(a)) ?? null, full: true };
    const m = /^(0x[0-9a-fA-F]{2,38})(?:…|\.{2,3})([0-9a-fA-F]{2,38})$/.exec(a);
    if (!m) return { address: null, bad: true };
    const hits = list.filter((x) => x.startsWith(lc(m[1])) && x.endsWith(lc(m[2])));
    return hits.length === 1 ? { address: hits[0] } : { address: null, ambiguous: hits.length > 1 };
  }

  const HELP_LIST = [
    '/crew  what Crew Pass is, and your one-time join link',
    '/status  your pass, the countdown, linked wallets',
    '/wallets  linked wallets · /unlink 0x… removes one',
    '/watch 0x… [chain]  watch a wallet · /threshold [id] usd  outflow alert level',
    '/watches  watched wallets · /unwatch &lt;id&gt; stops one',
    '/alerts  agent alerts: your leeway-mcp server\'s approval requests and Spend radar alerts in this chat',
    '/profile  a public "Guarded by Leeway" page for your agent, from a Leeway Verified statement',
    '/privacy  what is stored · /delete  delete everything now',
  ].join('\n');

  function cmdHelp() {
    return [
      '<b>Leeway</b>: the official bot of leeway.icu. Leeway keeps AI agents\' money safe: limits in code, not in the prompt.',
      '<b>Crew Pass</b>: hold $LEEWAY, join the crew. The crew gets the full shield.',
      '',
      HELP_LIST,
      '',
      `Wallet Watch: free with any linked wallet (${esc(freeLine())}); crew members get ${esc(crewLine())}.`,
      `Crew members also get agent alerts (/alerts) and up to ${PROFILE_LIMITS.perMember} agent profiles (/profile).`,
      ...(front ? ['', 'Also: /burns · /bounty · /release · /guard · /faq · /ca'] : []),
      '',
      `<b>${esc(ANTI_PHISHING)}</b> The team never DMs first and never asks for a seed phrase or private key.`,
    ].join('\n');
  }

  function cmdCrew(msg) {
    const intro = [
      '<b>Leeway Crew Pass</b>',
      'Hold $LEEWAY, join the crew. The crew gets the full shield.',
      '',
    ];
    if (!isOpen(cfg)) {
      return [...intro, 'Crew Pass is not open yet. The page with the rules is at https://leeway.icu/crew.html', `Wallet Watch is free for everyone on ${esc(freeLine())}: /watch 0x… [chain].`, '', `<b>${esc(ANTI_PHISHING)}</b>`].join('\n');
    }
    let link;
    try { link = linker.issueCode(msg.from.id, msg.chat.id, accountLabel(msg.from)); } catch (e) {
      if (e instanceof LinkError) return esc(e.message);
      throw e;
    }
    const m = store.getMemberByTg(msg.from.id);
    const has = m ? store.walletsOf(m.id).length : 0;
    const text = [
      ...intro,
      '• Link a wallet with one free sign-in message: no transaction, no gas.',
      `• While your linked wallets together hold at least <b>${esc(T())}</b>, measured as the lowest combined balance over the last ${esc(cfg.windowHours)} hours, you are crew. New holders see a countdown.`,
      `• Wallet Watch: free with any linked wallet (${esc(freeLine())}); crew members get ${esc(crewLine())}, agent alerts (/alerts) and up to ${PROFILE_LIMITS.perMember} agent profiles (/profile).`,
      '• Nothing is locked, staked or sent anywhere: your tokens stay in your wallet. Perks may change during the beta.',
      '',
      `<b>${esc(ANTI_PHISHING)}</b>`,
      '',
      `Your one-time join link (works once, for ${esc(Math.round(cfg.codeTtlMs / 60_000))} minutes, only for this Telegram account${has ? '; linking another wallet adds its balance' : ''}):`,
      `<code>${esc(link.url)}</code>`,
      'On a phone: tap <b>Copy join link</b>, open your wallet app (MetaMask, Coinbase Wallet, Rabby…) and paste the link into its built-in browser.',
      'The join page shows the Telegram account the wallet will be linked to: check it is yours, and that the page is on leeway.icu. Do not forward this link.',
    ].join('\n');
    return { text, buttons: [[{ text: 'Open the join page', url: link.url }], [{ text: 'Copy join link', copy_text: { text: link.url } }]] };
  }

  function moveLines(m) {
    const L = [];
    for (const mv of store.movesFrom(m.id)) L.push(`• <code>${esc(maskAddr(mv.address))}</code> is waiting to move to another Telegram account on <b>${esc(utc(mv.effectiveAt))}</b> and backs your pass until then. Send <code>/keep ${esc(maskAddr(mv.address))}</code> to keep it.`);
    for (const mv of store.movesTo(m.id)) L.push(`• ${moveMessage('incoming', { address: mv.address, effectiveAt: mv.effectiveAt })}`);
    return L;
  }

  async function cmdStatus(msg) {
    let m = store.getMemberByTg(msg.from.id);
    if (!m || (!store.walletsOf(m.id).length && !store.movesTo(m.id).length && m.state === 'none')) return isOpen(cfg) ? 'No Crew Pass yet. Send /crew to link a wallet.' : 'Crew Pass is not open yet. /crew explains it.';
    let extra = '';
    if (isOpen(cfg) && store.walletsOf(m.id).length && (!m.checkedAt || now() - m.checkedAt > 10 * 60_000) && !freshLimit.hit(String(msg.from.id))) {
      const x = await raceChain(evaluate(m.id, 'recheck'));
      const chatId = m.chatId;
      if (!x.done) {
        extra = 'Robinhood Chain is slow right now: this is the status from the last check. The fresh check goes on, and I send you a message if it changes your pass.';
        x.later.then((r) => { if (r?.ok && r.event) { const t = eventMessage(r.event, r.member, cfg, { now: now() }); if (t) notify(chatId, t); } }).catch(() => {});
      } else {
        const r = x.r;
        if (r.ok) { m = r.member; if (r.event) extra = eventMessage(r.event, m, cfg, { now: now() }) || ''; }
        else if (r.error === 'busy') extra = 'Your linked wallets have more token transfers than one check can read (transfer spam?): this is the status from the last check. The check goes on where it stopped, within the hour.';
        else if (r.error === 'chain-unavailable' || r.error === 'chain-inconsistent') extra = 'Robinhood Chain could not be read just now: this is the status from the last check.';
      }
      if (!store.getMember(m.id)) return 'Nothing is stored for your account any more.';
      m = store.getMember(m.id);
    }
    const v = passView(m, cfg, now());
    const wallets = store.walletsOf(m.id);
    const al = store.allowanceOf(m);
    const watched = store.listWatches(m.id);
    const L = ['<b>Your Crew Pass</b>'];
    if (!v.open) L.push('Crew Pass is not open yet.');
    else {
      // a pending pass with nothing held over the window is the free tier, not a pass on its way
      const freeTier = v.state === 'pending' && m.windowMin === 0n && v.countdownMs === null;
      let s = `State: <b>${esc(freeTier ? 'Not crew (free tier)' : STATE_LABEL[v.state] || v.state)}</b>`;
      if (v.state === 'active') s += ': crew perks are on.';
      if (v.state === 'grace') s += `. ${graceLine(m, cfg, now())}`;
      if ((v.state === 'pending' || v.state === 'paused') && v.countdownMs !== null) s += `: active in about <b>${esc(fmtDuration(v.countdownMs))}</b> (${esc(utc(v.activeAt))}) if your linked wallets keep holding.`;
      else if (v.state === 'pending' || v.state === 'paused') s += `: your linked wallets hold less than ${esc(T())} together right now. Hold at least that and the pass is active about ${esc(cfg.windowHours)} h later.`;
      L.push(s);
      L.push(`Needs: at least ${esc(T())} together, the lowest combined balance over ${esc(cfg.windowHours)} hours · grace ${esc(cfg.graceHours)} hours`);
      if (v.windowMin !== null) {
        L.push(`Lowest over the window: ${esc(v.windowMin)} · now: ${esc(v.current)}${v.checkedAt ? ` (checked ${esc(utc(v.checkedAt))})` : ''}`);
        if (v.state === 'pending' || v.state === 'paused') L.push(`(The lowest combined balance of your linked wallets at any moment in the last ${esc(cfg.windowHours)} hours. A recent purchase counts in full once it has been held for the whole window.)`);
      }
    }
    L.push(wallets.length ? `Linked wallets: ${wallets.map((w) => `<code>${esc(maskAddr(w.address))}</code>`).join(', ')}` : 'Linked wallets: none (/crew)');
    L.push(...moveLines(m));
    const tier = al.tier === 'crew' ? `crew tier, ${esc(crewLine())}` : al.needsWallet ? 'free tier, needs a linked wallet (/crew)' : `free tier, ${esc(freeLine())}`;
    L.push(`Wallet Watch: ${tier} · ${watched.length} watched${watched.some((w) => !w.active) ? `, ${watched.filter((w) => !w.active).length} paused` : ''} (/watches)`);
    if (alerts) {
      const cov = alerts.coverage(m); const feed = alerts.feedOf(m);
      L.push(`Agent alerts: ${cov.via === 'crew' ? 'included with your pass' : cov.via === 'burn' ? `burn-paid until ${esc(utc(cov.until))}` : 'off'} · ${feed ? 'feed connected' : 'no feed'} (/alerts)`);
    }
    if (profiles) L.push(`Agent profiles: ${store.profilesOf(m.id).length} of ${PROFILE_LIMITS.perMember} (/profile)`);
    return (extra ? `${extra}\n\n` : '') + L.join('\n');
  }

  function cmdWallets(msg) {
    const m = store.getMemberByTg(msg.from.id);
    const ws = m ? store.walletsOf(m.id) : [];
    const moves = m ? moveLines(m) : [];
    if (!ws.length && !moves.length) return 'No linked wallets. Send /crew to link one with a sign-in message.';
    return [
      '<b>Linked wallets</b> (their balances add up toward the pass)',
      ...ws.map((w) => `• <code>${esc(checksum(w.address))}</code> ${w.kind === 'erc1271' ? '(contract wallet) ' : ''}since ${esc(utc(w.linkedAt).slice(0, 10))}`),
      ...moves,
      '',
      'Link another with /crew. Remove one with /unlink and its address (the full one, or the short form like <code>0x1234…abcd</code>): if the pass needs it, the pass pauses at once.',
    ].join('\n');
  }

  async function cmdUnlink(msg, arg) {
    const m = store.getMemberByTg(msg.from.id);
    const found = m ? findOwnWallet(m.id, arg.split(/\s+/)[0]) : { address: null };
    if (found.bad || !String(arg).trim()) return 'Send /unlink and the wallet address: the full one (0x + 40 hex characters) or the short form /wallets shows (0x1234…abcd).';
    if (found.ambiguous) return 'More than one of your wallets matches that short form. Send the full address (/wallets shows it).';
    if (!found.address || !store.unlinkWallet(m.id, found.address)) return 'That wallet is not linked to your account. /wallets lists your linked wallets.';
    const a = found.address;
    const moved = store.processDueMoves ? store.processDueMoves() : [];
    for (const d of moved) if (d.to) { await notifyMember(d.to, moveMessage('done-to', { address: d.address })); evaluateMember({ store, holding, cfg, exclusions, memberId: d.to, reason: 'link', now, log }).catch(() => {}); }
    const x = await raceChain(evaluate(m.id, 'unlink'));
    const L = [`Unlinked <code>${esc(maskAddr(a))}</code>.`];
    const r = x.done ? x.r : null;
    if (!x.done) {
      L.push('Robinhood Chain is slow right now: your pass is being checked again, and I send you a message when it changes.');
      const chatId = m.chatId;
      x.later.then((rr) => { if (rr?.ok && rr.event) { const t = eventMessage(rr.event, rr.member, cfg, { reason: 'unlink', now: now() }); if (t) notify(chatId, t); } }).catch(() => {});
    } else if (r.ok && r.event) L.push(eventMessage(r.event, r.member, cfg, { reason: 'unlink', now: now() }));
    else if (r.ok) L.push(`Pass: ${esc(STATE_LABEL[r.member.state] || r.member.state)}.`);
    else L.push('Your pass status will update within the hour.');
    return L.join('\n');
  }

  async function cmdKeep(msg, arg) {
    const m = store.getMemberByTg(msg.from.id);
    const pending = m ? store.movesFrom(m.id).map((mv) => mv.address) : [];
    if (!pending.length) return 'No wallet of yours is waiting to move to another account.';
    const found = findOwnWallet(m.id, arg.split(/\s+/)[0] || (pending.length === 1 ? pending[0] : ''), pending);
    if (found.ambiguous || !found.address) return `Send /keep and the wallet address (full, or the short form). Waiting to move: ${pending.map((a) => `<code>${esc(maskAddr(a))}</code>`).join(', ')}.`;
    const mv = store.cancelMove(m.id, found.address);
    if (!mv) return 'That wallet is not waiting to move.';
    if (mv.refused === 'sign_to_keep') {
      return [
        `<code>${esc(maskAddr(mv.move.address))}</code> was linked from a Telegram account without a @username, so /keep cannot hold it: only a fresh signature from the wallet itself can.`,
        `If it is your wallet, send /crew and sign in with it again before <b>${esc(utc(mv.move.effectiveAt))}</b>. Otherwise it moves to the account that signed for it then.`,
      ].join('\n');
    }
    await notifyMember(mv.toMember, moveMessage('cancelled', { address: mv.address }));
    return `Kept <code>${esc(maskAddr(mv.address))}</code>: it stays linked to this account and keeps backing your pass. If you did not ask for the move, the wallet's keys may be compromised: move your funds to a safe wallet.`;
  }

  function cmdWatch(msg, arg) {
    const [a, chainArg, ...rest] = arg.split(/\s+/).filter(Boolean);
    if (!a || rest.length) return `Send /watch 0x… [chain]. Chains: ${esc(cfg.launchChains.join(', '))}.`;
    if (!isAddr(a)) return 'That is not a valid wallet address (0x followed by 40 hex characters).';
    // the member row is made only once the checks pass (AO P3-7): a bare /watch from a stranger stores nothing
    const existing = store.getMemberByTg(msg.from.id);
    const al = store.allowanceOf(existing);
    if (al.needsWallet) return 'Not added. Wallet Watch needs one linked wallet first: send /crew and sign in with any wallet you own (no tokens needed for the free tier).';
    let chains;
    if (chainArg) {
      const k = chainKeyOf(chainArg);
      if (!k || !cfg.launchChains.includes(k)) return `Unsupported chain "${esc(chainArg.slice(0, 30))}". Supported now: ${esc(cfg.launchChains.join(', '))}.`;
      chains = [k];
    } else if (al.chains >= cfg.launchChains.length) chains = [...cfg.launchChains];
    else return `The free tier covers ${esc(plural(cfg.freeTier.chains, 'chain'))}: pick it, for example <code>/watch ${esc(a)} ${esc(cfg.launchChains[0])}</code>. Chains: ${esc(cfg.launchChains.join(', '))}.`;
    const m = store.ensureMember(msg.from.id, msg.chat.id);
    const added = []; const notes = [];
    for (const k of chains) {
      try { added.push(store.addWatch(m.id, a, k)); } catch (e) {
        if (!(e instanceof CrewError)) throw e;
        if (e.code === 'DUPLICATE') { notes.push(`Already watching on ${esc(CHAINS[k].name)}.`); continue; }
        notes.push(esc(e.message)); break;
      }
    }
    const L = [];
    for (const w of added) {
      L.push(`Watching <code>${esc(maskAddr(w.address))}</code> on ${esc(CHAINS[w.chain].name)} (id <b>${w.watchId}</b>).`);
      L.push(esc(coverageLine(coverage(w.chain), w.rules.largeOutflowUsd)));
    }
    L.push(...notes);
    if (added.length) L.push('Alerts arrive in this chat from @LeewayProBot, starting with the next blocks (no history). /threshold changes the outflow alert level. If you block the bot, your watches pause until you message it again.');
    return L.join('\n');
  }

  const PAUSED_TEXT = { tier: 'paused (beyond your current tier, kept)', blocked: 'paused (the bot was blocked)', wallet: 'paused (link a wallet with /crew)', busy: 'paused (too many events to watch: /unwatch it and /watch it again to retry)' };
  function cmdWatches(msg) {
    const m = store.getMemberByTg(msg.from.id);
    const ws = m ? store.listWatches(m.id) : [];
    const al = store.allowanceOf(m);
    const tier = al.tier === 'crew' ? `Crew tier: ${crewLine()}.` : `Free tier (with a linked wallet): ${freeLine()}. Crew Pass: ${crewLine()} (/crew).`;
    if (!ws.length) return `No watched wallets. Send /watch 0x… [chain].\n${esc(tier)}`;
    return [
      '<b>Watched wallets</b>',
      ...ws.map((w) => `• id <b>${w.watchId}</b> · <code>${esc(maskAddr(w.address))}</code> on ${esc(CHAINS[w.chain]?.name || w.chain)} · above $${esc(w.rules.largeOutflowUsd.toLocaleString('en-US'))}${w.pausedBy ? ` · <i>${esc(PAUSED_TEXT[w.pausedBy] || 'paused')}</i>` : ''}`),
      '',
      esc(tier),
      'Stop one with /unwatch &lt;id&gt;. Change the outflow alert level with /threshold &lt;usd&gt; (all) or /threshold &lt;id&gt; &lt;usd&gt;. Alerts arrive in this chat.',
    ].join('\n');
  }

  function cmdUnwatch(msg, arg) {
    const id = Number(String(arg).trim().replace(/^#/, ''));
    if (!Number.isSafeInteger(id) || id < 1) return 'Send /unwatch followed by the id from /watches.';
    const m = store.getMemberByTg(msg.from.id);
    if (!m) return 'No watch with that id. See /watches.';
    const w = store.listWatches(m.id).find((x) => x.watchId === id);
    try { store.removeWatch(m.id, id); } catch (e) { if (e instanceof CrewError) return esc(e.message); throw e; }
    if (w) forgetUnwatched([w.address]);
    return `Stopped watching id ${id}.`;
  }

  function cmdThreshold(msg, arg) {
    const parts = String(arg).trim().split(/\s+/).filter(Boolean);
    const usdOf = (s) => { const t = String(s).replace(/^\$/, '').replace(/,/g, ''); return /^\d+(\.\d{1,2})?$/.test(t) ? Number(t) : NaN; };
    let watchId = null; let usd;
    if (parts.length === 1) usd = usdOf(parts[0]);
    else if (parts.length === 2) { watchId = Number(parts[0].replace(/^#/, '')); usd = usdOf(parts[1]); }
    if (!parts.length || parts.length > 2 || !Number.isFinite(usd) || (watchId !== null && !(Number.isSafeInteger(watchId) && watchId > 0))) return 'Send /threshold &lt;usd&gt; for all your watches, or /threshold &lt;id&gt; &lt;usd&gt; for one (ids in /watches). Example: <code>/threshold 5000</code>.';
    if (usd < 1 || usd > 1e12) return 'The threshold must be between $1 and $1,000,000,000,000.';
    const m = store.getMemberByTg(msg.from.id);
    if (!m) return 'You watch no wallets yet. /watch 0x… first.';
    let n;
    try { n = store.setOutflowThreshold(m.id, watchId, usd); } catch (e) { if (e instanceof CrewError) return esc(e.message); throw e; }
    return `Large-outflow alerts now start above $${esc(usd.toLocaleString('en-US'))} for ${watchId === null ? `${plural(n, 'watch')}` : `watch id ${watchId}`}.`;
  }

  const cmdPrivacy = () => PRIVACY_LINES.join('\n');

  async function cmdDelete(msg, arg) {
    const key = String(msg.from.id);
    if (arg.trim().toLowerCase() === 'confirm') {
      const deadline = confirmDelete.get(key);
      confirmDelete.delete(key);
      if (!deadline || now() > deadline) return 'Send /delete first, then /delete confirm within 5 minutes.';
      const before = store.getMemberByTg(key);
      const addresses = before ? store.listWatches(before.id).map((w) => w.address) : [];
      if (before && profiles) profiles.removeAllOf(before.id); // published files first, then the records
      drafts.delete(key);
      if (before) try { watch?.forgetMember?.(before.id); } catch (e) { log(`watch forgetMember failed: ${String(e.message).slice(0, 120)}`); }
      const gone = store.deleteMemberByTg(key);
      forgetUnwatched(addresses);
      if (gone) {
        for (const d of gone.moved || []) { await notifyMember(d.to, moveMessage('done-to', { address: d.address })); evaluateMember({ store, holding, cfg, exclusions, memberId: d.to, reason: 'link', now, log }).catch(() => {}); }
        if (gone.scrub && gone.scrub.vacuum !== true) { log(`delete: database rewrite ${gone.scrub.vacuum}`); notifyOwner(`Leeway Crew: after a /delete the database could not be rewritten (VACUUM ${gone.scrub.vacuum}). Deleted rows are zeroed (secure_delete), but run the VACUUM by hand: docs/OPS-DEPLOY.md, "Crew alarms".`); }
      }
      return gone ? 'Deleted: your member record, linked wallets, watches, alert history, agent alert feed, agent profiles and join links are gone from Leeway Crew. Send /crew any time to start again.' : 'Nothing was stored for your account.';
    }
    confirmDelete.set(key, now() + BOT_LIMITS.deleteConfirmMs);
    return [
      '<b>Delete all your Crew data?</b>',
      'This removes, immediately and for good: your member record, every linked wallet, every watched wallet and its alert history, your agent alert feed with any queued alert text, your agent profiles (their pages and badges go offline within minutes), and your join links. Your pass ends. Your tokens and wallets are not touched.',
      // an open payment code goes with the data: a burn already made for it could then never be verified
      ...(billing?.engaged?.(key) && billing.statusLines(key).some((l) => l.startsWith('Open payment code')) ? ['⚠️ You have an open agent alerts payment code. It is deleted too: if you already burned for it, send <code>/alerts verify &lt;tx&gt;</code> first, or that burn can never be matched to you (burns cannot be refunded).'] : []),
      'To go ahead, send <code>/delete confirm</code> within 5 minutes.',
    ].join('\n');
  }

  function cmdStats() {
    const s = store.stats();
    return [
      '<b>Crew</b> (counts only)',
      `Members: ${s.members} · crew now: <b>${s.crew}</b> (active ${s.states.active}, grace ${s.states.grace})`,
      `Pending: ${s.states.pending} · paused: ${s.states.paused} · no pass: ${s.states.none}`,
      `Linked wallets: ${s.linkedWallets} · wallet moves waiting: ${s.pendingMoves} · watched wallets: ${s.watchedWallets} · watches paused (bot blocked): ${s.botBlocked}, (too busy): ${s.busyWatches}`,
      `Holding cache: ${s.holdingLogs} Transfer logs · wallets too busy to read in one check: ${holding?.busyWallets ? holding.busyWallets() : 0} · memory ${Math.round(process.memoryUsage().rss / 1048576)} MB`,
      `Agent alert feeds: ${s.alertFeeds} · alerts queued: ${s.alertsQueued} · agent profiles: ${s.profilesPublished} published, ${s.profilesPending} waiting for review (/queue)`,
      isOpen(cfg) ? `Threshold ${esc(T())} · window ${cfg.windowHours} h · grace ${cfg.graceHours} h` : 'Not open (thresholdTokens is null)',
      `Launch switch: ${launched() ? 'on' : 'off'} (read live). Every other config.json value is read at start: restart the service after changing one.`,
    ].join('\n');
  }
  const cmdMyId = (msg) => `Your numeric Telegram id: <code>${esc(String(msg.from.id))}</code>. The bot's owner puts theirs in CREW_OWNER_ID (docs/OPS-DEPLOY.md).`;

  /* ---------- agent alerts (M4) ---------- */

  // the help line names a price model, so it says what a burn is (red team AP-10)
  const RADAR_HELP = `/alerts  Leeway Radar: your own leeway-mcp server's approval requests and Spend radar alerts in this chat (paid by burning $LEEWAY: /alerts plans). ${NOT_AN_INVESTMENT}`;
  const ALERTS_USAGE = '/alerts shows your feed (or connects one) · /alerts new replaces it · /alerts revoke deletes it · without Crew Pass: /alerts plans, /alerts pay, /alerts verify &lt;tx&gt;';
  function envLines(c) {
    return [
      `<b>Your agent alert feed</b>${c.replaced ? ' (the previous one is revoked)' : ''}`,
      c.via === 'crew' ? 'Included with your Crew Pass.' : 'Burn-paid: delivery runs while your paid period lasts.',
      'Put these two lines in the environment of your leeway-mcp server (or ~/.leeway-mcp/config.env) and restart it:',
      `<pre>LEEWAY_APPROVAL_WEBHOOK=${esc(c.url)}\nLEEWAY_APPROVAL_WEBHOOK_SECRET=${esc(c.secret)}</pre>`,
      'The secret is shown <b>once</b>: this bot does not store it. Copy it, then delete this message. Lost it? /alerts new (the old feed stops working).',
      'Your server then sends its approval requests here (and Spend radar alerts and the daily digest where it has them). The bot relays only bodies signed with this secret. It holds no keys and never stores your server address or ledger; approve or deny on your own server.',
      `Alert text is deleted as soon as it reaches you and kept at most ${RETENTION.alertDays} days. /alerts revoke deletes the feed.`,
    ].join('\n');
  }
  async function cmdAlerts(msg, arg) {
    if (!alerts) return 'Agent alerts are not switched on in this service yet.';
    const uid = String(msg.from.id); const chat = { tgUserId: uid, chatId: String(msg.chat.id) };
    const [sub = '', ...rest] = arg.split(/\s+/).filter(Boolean);
    const s = sub.toLowerCase();
    if (s === 'plans') return billing ? billing.plansText() : 'Agent alerts are included with Crew Pass (/crew). There is no paid plan on this service.';
    if (s === 'pay') return billing ? billing.pay(chat, rest[0]) : 'There is no paid plan on this service: agent alerts come with Crew Pass (/crew).';
    if (s === 'verify') return billing ? billing.verify(chat, rest[0] || '') : 'There is no paid plan on this service.';
    if (s === 'grant') return owner && uid === owner && billing ? billing.grant(rest.join(' ')) : unknown();
    let member = store.getMemberByTg(uid);
    if (s === 'revoke') return alerts.revoke(member) ? 'Agent alert feed deleted, with any alert text still queued for it. Your server\'s webhook is now refused (remove the two lines from its environment).' : 'No agent alert feed is connected.';
    if (s && s !== 'new') return ALERTS_USAGE;
    if (!member && billing?.activeUntil(uid)) member = store.ensureMember(uid, msg.chat.id);
    const cov = alerts.coverage(member);
    const feed = alerts.feedOf(member);
    if (!cov.ok) {
      const state = member && isOpen(cfg) ? passView(member, cfg, now()).state : 'none';
      return [
        '<b>Agent alerts</b>: your leeway-mcp server\'s approval requests and Spend radar alerts, relayed to this chat.',
        launched() ? `Included with Crew Pass (/crew). Your pass: ${esc(STATE_LABEL[state] || state)}${state === 'paused' ? ': hosted delivery is paused until the pass is active again' : ''}.` : 'Included with Crew Pass (coming soon).',
        ...(feed ? ['Your feed is kept, but nothing is delivered while agent alerts are off. /alerts revoke deletes it.'] : []),
        ...(billing ? billing.statusLines(uid) : []),
        billing?.onSale?.() ? 'Without Crew Pass: pay by burning $LEEWAY (/alerts plans), or run your own relay for free (community/radar-bot, MIT).' : 'Or run your own relay for free (community/radar-bot, MIT).',
      ].join('\n');
    }
    if (feed && s !== 'new') {
      const q = alerts.queued(member);
      return [
        '<b>Your agent alert feed</b>',
        `Connected (id <code>${esc(feed.id.slice(0, 8))}…</code>, since ${esc(utc(feed.created))}). ${cov.via === 'crew' ? 'Included with your Crew Pass.' : `Burn-paid until ${esc(utc(cov.until))}.`}`,
        ...(q ? [`${esc(q)} alert(s) waiting to be delivered.`] : []),
        ...(billing ? billing.statusLines(uid).filter((l) => !l.startsWith('Burn-paid')) : []),
        'The secret was shown once when the feed was made. /alerts new makes a new feed (the old one stops working) · /alerts revoke deletes it.',
      ].join('\n');
    }
    return envLines(alerts.connect(member));
  }

  /* ---------- agent profiles (M5) ---------- */

  const PROFILE_USAGE = [
    'Publish: <code>/profile new &lt;name&gt; &lt;Display Name&gt;</code>, then your Leeway Verified statement on the next lines of the same message, or as a .json file (send it with that caption, or right after the command).',
    'Issue the statement on your own machine: <code>npx leeway-mcp verified issue</code>, then <code>npx leeway-mcp verified show --json</code>.',
    'Renew: <code>/profile update &lt;name&gt;</code> with a newer statement from the same owner key. Delete: <code>/profile delete &lt;name&gt;</code>.',
  ].join('\n');
  function profileLine(p) {
    const u = profiles.urls(p.slug);
    if (p.status === 'pending') return `• <b>${esc(p.slug)}</b> "${esc(p.name)}": waiting for review`;
    const exp = p.expiresAt <= now() ? `<b>expired</b> ${esc(utc(p.expiresAt))}` : `statement valid until ${esc(utc(p.expiresAt))}`;
    return `• <b>${esc(p.slug)}</b> "${esc(p.name)}": published · ${exp}${p.pendingStatement ? ' · an update waits for review' : ''}\n  ${esc(u.page)}`;
  }
  /** Reads a statement sent as a Telegram document (at most 64 KB). The download URL holds the token: never logged. */
  async function readDocument(doc) {
    const max = PROFILE_LIMITS.statementMaxBytes;
    if (!doc?.file_id || typeof doc.file_id !== 'string') throw new ProfileError('STATEMENT', 'I could not read that file.');
    if (Number(doc.file_size) > max) throw new ProfileError('STATEMENT', 'The statement file is larger than 64 KB.');
    let text;
    try {
      const f = await api('getFile', { file_id: doc.file_id });
      if (!f?.file_path || !/^[A-Za-z0-9_\-./]{1,200}$/.test(f.file_path) || f.file_path.includes('..')) throw new Error('bad file path');
      if (Number(f.file_size) > max) throw new ProfileError('STATEMENT', 'The statement file is larger than 64 KB.');
      const r = await fetchImpl(`https://api.telegram.org/file/bot${o.token}/${f.file_path}`, { signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > max) throw new ProfileError('STATEMENT', 'The statement file is larger than 64 KB.');
      text = buf.toString('utf8');
    } catch (e) {
      if (e instanceof ProfileError) throw e;
      log(`profile document download failed: ${String(e.message).replace(/bot\d+:[\w-]+/g, 'bot<token>').slice(0, 120)}`);
      throw new ProfileError('STATEMENT', 'I could not download that file from Telegram. Please try again, or paste the statement as text.');
    }
    return text;
  }
  const crewOnly = (member) => (store.isCrew(member) ? null : `Agent profiles are a Crew Pass perk: ${isOpen(cfg) ? 'your pass needs to be active (/status, /crew).' : 'Crew Pass is not open yet (/crew).'}`);
  function checkedLines(check) {
    const p = check.payload;
    return [
      `Statement checked: signature ✓, not expired ✓ (valid until ${esc(utc(check.expiresAt))}).`,
      `Agent <code>${esc(String(p.subject.agent_id).slice(0, 80))}</code> · owner key <code>${esc(check.fingerprint)}</code>`,
      'The profile shows this key. Compare it with the fingerprint you published (leeway-mcp owner-key show), so visitors can check it is yours.',
      check.summary ? `<i>${esc(check.summary.slice(0, PROFILE_LIMITS.summaryChars))}</i>` : '',
    ].filter(Boolean);
  }
  /**
   * The owner's review: the names, the key, the statement id the approval must name, and every free-text value the
   * page will show (the owner's own words), in as many messages as it takes. Sent again whenever the statement waiting
   * for review changes, so an approval always refers to text the owner has seen.
   */
  async function ownerReview(profile, check, kind, review) {
    if (!owner) return;
    const id = check.payload.id;
    const code = review || profiles.reviewCode(profile.status === 'pending' ? profile.statement : profile.pendingStatement);
    await notify(owner, [
      `<b>Agent profile for review</b> (${kind === 'new' ? 'new' : kind === 'replaced' ? 'new, statement replaced: review it again' : 'update with changed text'})`,
      `Name: <b>${esc(profile.slug)}</b> · display name "${esc(profile.name)}"`,
      `Agent <code>${esc(check.payload.subject.agent_id)}</code> · owner key <code>${esc(check.fingerprint)}</code> · valid until ${esc(utc(check.expiresAt))}`,
      `Statement <code>${esc(id)}</code> · review code <code>${esc(code)}</code> (the SHA-256 of exactly this statement: a changed statement gets another code)`,
      check.summary ? esc(check.summary.slice(0, PROFILE_LIMITS.summaryChars)) : '',
      'Check the names for impersonation (brands, projects, people) and every text below for anything misleading: the page shows all of it.',
      `/approve ${esc(profile.slug)} ${esc(id)} ${esc(code)} · /reject ${esc(profile.slug)} &lt;reason&gt;`,
    ].filter(Boolean).join('\n'));
    const lines = freeTextOf(check.payload).map((x) => { const i = x.indexOf('='); return `• ${esc(x.slice(0, i) || 'text')}: <code>${esc(x.slice(i + 1))}</code>`; });
    let chunk = [`<b>Text the page of ${esc(profile.slug)} shows</b> (statement <code>${esc(id)}</code>, review code <code>${esc(code)}</code>, the owner's own words):`];
    for (const l of lines) {
      if (chunk.join('\n').length + l.length > 3800) { await notify(owner, chunk.join('\n')); chunk = ['(continued)']; }
      chunk.push(l);
    }
    await notify(owner, chunk.join('\n'));
  }
  async function runProfile(msg, { kind, slug, name, raw }) {
    const member = store.getMemberByTg(msg.from.id);
    const why = crewOnly(member);
    if (why) return why;
    try {
      if (kind === 'new') {
        const { profile, check, review } = await profiles.submit({ member, slug, name, raw });
        await ownerReview(profile, check, 'new', review);
        return [`<b>Submitted for review:</b> ${esc(profile.slug)} "${esc(profile.name)}"`, ...checkedLines(check), 'The owner reviews every new name to keep out impersonation. You get a message here when the page is live (or why not).'].join('\n');
      }
      const { profile, check, mode, review } = await profiles.update({ member, slug, raw });
      if (mode === 'pending') await ownerReview(profile, check, 'update', review);
      if (mode === 'replaced-pending') await ownerReview(profile, check, 'replaced', review);
      const u = profiles.urls(profile.slug);
      return [
        mode === 'live' ? `<b>Profile updated:</b> ${esc(u.page)}` : mode === 'pending' ? `<b>Update waiting for review</b> (the statement's text changed). The page keeps showing the previous statement until then.` : `<b>Statement replaced</b> in your submission ${esc(profile.slug)}, still waiting for review.`,
        ...checkedLines(check),
      ].join('\n');
    } catch (e) {
      if (e instanceof ProfileError) return esc(e.message);
      throw e;
    }
  }
  async function cmdProfile(msg, _arg, { full = '', doc = null } = {}) {
    if (!profiles) return 'Agent profiles are not switched on in this service yet.';
    const uid = String(msg.from.id);
    const nl = full.indexOf('\n');
    const head = (nl < 0 ? full : full.slice(0, nl)).trim(); const body = nl < 0 ? '' : full.slice(nl + 1).trim();
    const [sub = '', slugArg = '', ...nameParts] = head.split(/\s+/).filter(Boolean);
    const s = sub.toLowerCase(); const slug = slugArg.toLowerCase(); const name = nameParts.join(' ');
    const member = store.getMemberByTg(uid);
    if (!s) {
      const list = member ? store.profilesOf(member.id) : [];
      return [
        '<b>"Guarded by Leeway" agent profiles</b>',
        `A public page at leeway.icu/agent/&lt;name&gt; that shows your agent's limits and who approves its spends, verified in the visitor's browser from your signed Leeway Verified statement. Crew members can publish up to ${PROFILE_LIMITS.perMember}.`,
        ...(list.length ? ['', ...list.map(profileLine)] : []),
        '',
        PROFILE_USAGE,
      ].join('\n');
    }
    if (s === 'delete') {
      if (!slug) return 'Send /profile delete &lt;name&gt;.';
      try { const p = profiles.remove(member || { id: '' }, slug); drafts.delete(uid); return `Deleted: ${esc(p.slug)}. Its page and badge go offline within minutes (cached copies expire).`; } catch (e) { if (e instanceof ProfileError) return esc(e.message); throw e; }
    }
    if (s !== 'new' && s !== 'update') return PROFILE_USAGE;
    if (!slug || (s === 'new' && !name)) return PROFILE_USAGE;
    const why = crewOnly(member);
    if (why) return why;
    if (s === 'new') { const nameWhy = profiles.nameProblem(slug, name); if (nameWhy) return esc(nameWhy); }
    let raw = body || null;
    if (!raw && doc) raw = await readDocument(doc).catch((e) => { if (e instanceof ProfileError) return e; throw e; });
    if (raw instanceof ProfileError) return esc(raw.message);
    if (!raw) {
      drafts.set(uid, { kind: s, slug, name, until: now() + 15 * 60_000 });
      return `Now send the statement for <b>${esc(slug)}</b>: paste the JSON, or send the .json file (within 15 minutes).`;
    }
    drafts.delete(uid);
    return runProfile(msg, { kind: s, slug, name, raw });
  }
  /** A message that is not a command: the statement a /profile new|update is waiting for. */
  async function completeDraft(msg, text, doc) {
    const uid = String(msg.from.id); const d = drafts.get(uid);
    drafts.delete(uid);
    if (!d || now() > d.until) return 'That draft expired. Send /profile new &lt;name&gt; &lt;Display Name&gt; again.';
    let raw;
    try { raw = doc ? await readDocument(doc) : text; } catch (e) { if (e instanceof ProfileError) return esc(e.message); throw e; }
    return runProfile(msg, { kind: d.kind, slug: d.slug, name: d.name, raw });
  }

  /* ---------- owner: profile moderation ---------- */

  function cmdQueue() {
    if (!profiles) return 'Agent profiles are not switched on.';
    const q = profiles.queue();
    if (!q.length) return 'No agent profile waits for review.';
    return [`<b>Waiting for review</b> (${q.length})`, ...q.slice(0, 5).map((p) => {
      const pl = p.candidate.payload;
      return [
        `• <b>${esc(p.slug)}</b> "${esc(p.name)}" · ${p.kind}${p.kind === 'update' ? ' (text changed)' : ''} · agent <code>${esc(String(pl.subject.agent_id).slice(0, 60))}</code>`,
        `  key <code>${esc(p.fingerprint)}</code> · valid until ${esc(utc(Date.parse(pl.expires_at)))} · statement <code>${esc(pl.id)}</code> · review code <code>${esc(p.review)}</code>`,
        `  /approve ${esc(p.slug)} ${esc(pl.id)} ${esc(p.review)} · /reject ${esc(p.slug)} &lt;reason&gt;`,
      ].join('\n');
    }), ...(q.length > 5 ? [`… and ${q.length - 5} more.`] : [])].join('\n');
  }
  async function cmdApprove(_msg, arg) {
    if (!profiles) return 'Agent profiles are not switched on.';
    const [slug = '', statementId = '', code = ''] = arg.split(/\s+/);
    if (!slug) return 'Usage: /approve &lt;name&gt; &lt;statement id&gt; &lt;review code&gt; (all three are in the review notice and /queue)';
    try {
      const { profile, status, kind } = await profiles.approve(slug, statementId, code);
      const u = profiles.urls(profile.slug);
      const m = store.getMember(profile.memberId);
      if (m) {
        notify(m.chatId, [
          kind === 'new' ? `<b>Your agent profile is live:</b> ${esc(u.page)}` : `<b>Your profile update is live:</b> ${esc(u.page)}`,
          'Badge for your README (Markdown):',
          `<pre>${esc(u.snippet)}</pre>`,
          'The page and the badge show "expired" once the statement expires: renew it with /profile update before that.',
        ].join('\n'));
      }
      return `Published ${esc(profile.slug)} (${kind}, badge: ${esc(status)}): ${esc(u.page)}`;
    } catch (e) { if (e instanceof ProfileError) return esc(e.message); throw e; }
  }
  function cmdReject(_msg, arg) {
    if (!profiles) return 'Agent profiles are not switched on.';
    const [slug = '', ...why] = arg.split(/\s+/);
    if (!slug) return 'Usage: /reject &lt;name&gt; [reason]';
    const reason = why.join(' ').slice(0, 300);
    try {
      const { profile, kind } = profiles.reject(slug);
      const m = store.getMember(profile.memberId);
      if (m) notify(m.chatId, `${kind === 'new' ? `Your agent profile <b>${esc(profile.slug)}</b> was not published.` : `The update of your agent profile <b>${esc(profile.slug)}</b> was not published; the page keeps the previous statement.`}${reason ? ` Reason: ${esc(reason)}` : ''}\n${kind === 'new' ? 'Names that could pass for a brand, a project or a person are refused. /profile shows how to submit again.' : `Issue a corrected statement and send /profile update ${esc(profile.slug)} again.`}`);
      return `Rejected ${esc(profile.slug)} (${kind}).`;
    } catch (e) { if (e instanceof ProfileError) return esc(e.message); throw e; }
  }
  function cmdTakedown(_msg, arg) {
    if (!profiles) return 'Agent profiles are not switched on.';
    const [slug = '', ...why] = arg.split(/\s+/);
    if (!slug) return 'Usage: /takedown &lt;name&gt; [reason]';
    const reason = why.join(' ').slice(0, 300);
    try {
      const p = profiles.takedown(slug);
      const m = store.getMember(p.memberId);
      if (m) notify(m.chatId, `Your agent profile <b>${esc(p.slug)}</b> was taken down by the Leeway team.${reason ? ` Reason: ${esc(reason)}` : ''}`);
      return `Taken down: ${esc(p.slug)} (record and files deleted; the page and badge go offline within minutes).`;
    } catch (e) { if (e instanceof ProfileError) return esc(e.message); throw e; }
  }

  const commands = { '/crew': cmdCrew, '/status': cmdStatus, '/watch': cmdWatch, '/watches': cmdWatches, '/unwatch': cmdUnwatch, '/threshold': cmdThreshold, '/alerts': cmdAlerts, '/wallets': cmdWallets, '/unlink': cmdUnlink, '/keep': cmdKeep, '/privacy': cmdPrivacy, '/delete': cmdDelete, '/help': cmdHelp, '/start': cmdHelp, '/myid': cmdMyId };
  const ownerCommands = { '/crewstats': cmdStats, '/queue': cmdQueue, '/approve': cmdApprove, '/reject': cmdReject, '/takedown': cmdTakedown };
  // The public front door, when given: /start (with "/start burns" deep links) and the read-only public commands.
  const FRONT_COMMANDS = ['/burns', '/bounty', '/release', '/guard', '/faq', '/ca', '/contract'];
  if (front) {
    commands['/start'] = (msg, arg) => { const p = front.startPayload(arg); return p ? p() : front.start(); };
    for (const c of FRONT_COMMANDS) commands[c] = () => front.commands[c]();
  }
  const unknown = () => `I understand ${[...COMMANDS, ...(front ? FRONT_COMMANDS : [])].join(' ')}.`;
  // Before the launch switch: what the bot-only service (leeway-probot) answers, so the hand-over is invisible.
  const SOON = '⛵ <b>Crew Pass</b> is coming soon.\n\nFollow https://t.me/leewaymcp for the launch. Until then: /help';
  const NOT_A_COMMAND = "I don't know that command. Here is what I can do: /help";
  const crewSoon = () => (front ? front.crewSoon() : SOON);
  /**
   * Crew Pass is not launched and this account is neither the owner nor already in the crew: show "coming soon".
   * "Already in the crew" means a member who linked a wallet (or holds a pass state): a member row made only for a
   * burn-paid agent alerts period (/alerts while the Radar switch is on) does not open Crew Pass before its launch.
   */
  const inCrew = (m) => !!m && (store.walletsOf(m.id).length > 0 || store.movesTo(m.id).length > 0 || m.state !== 'none');
  const preview = (uid) => !launched() && !(owner && uid === owner) && !inCrew(store.getMemberByTg(uid));
  /**
   * The launch switch went (back) to false (or the service starts while it is false): unused join codes of accounts
   * that are not in the crew are frozen (red team AO P3-1; the API refuses them too). Called on every update and by
   * the server's minute sweep. -> codes frozen
   */
  let lastLaunched = null;
  function checkLaunch() {
    const l = launched() === true;
    let n = 0;
    if (!l && lastLaunched !== false) { try { n = store.revokeOpenCodes({ exceptTg: owner }); } catch (e) { log(`code revocation failed: ${String(e.message).slice(0, 120)}`); } if (n) log(`launch switch off: ${n} unused join link(s) of non-members revoked`); }
    lastLaunched = l;
    return n;
  }
  const PREVIEW_OPEN = new Set(['/myid']); // harmless for anyone: the sender's own id (CREW_OWNER_ID setup)
  /**
   * Paid agent alerts (the Radar relay) have their own switch, radar-bot/plans.json "launched": while it sells here,
   * or for anyone with a paid period, an open payment code or a member row, /alerts and the data commands (/privacy,
   * /delete) answer before the Crew Pass launch too. Nothing else of Crew Pass opens.
   */
  const RADAR_OPEN = new Set(['/alerts', '/privacy', '/delete']);
  const radarOpen = (uid, cmd) => RADAR_OPEN.has(cmd) && !!alerts && !!billing && (billing.onSale() || billing.engaged(uid) || !!store.getMemberByTg(uid));

  /** A button of the front door's keyboards (private chats only). The Crew Pass button gives the join link once launched. */
  async function handleCallback(cq) {
    const ack = (text, alert = false) => api('answerCallbackQuery', { callback_query_id: cq.id, ...(text && { text, show_alert: alert }) })
      .catch((e) => log(`answerCallbackQuery failed: ${String(e.message).slice(0, 120)}`));
    const chat = cq?.message?.chat;
    if (frontBot && (chat?.type === 'group' || chat?.type === 'supergroup')) return frontBot.handleUpdate({ callback_query: cq });
    if (!front || !cq?.from || cq.from.is_bot || chat?.type !== 'private' || typeof cq.data !== 'string') { if (cq?.id) await ack(); return null; }
    const uid = String(cq.from.id);
    checkLaunch();
    if (allLimit.hit(uid) || frontLimit.hit(uid)) { await ack('Too many taps. Please wait a minute.'); return null; }
    let r = null;
    try {
      r = cq.data === 'pb:crew' && launched() && isOpen(cfg) ? { out: cmdCrew({ from: cq.from, chat }) } : await front.onCallback(cq.data);
    } catch (e) { log(`button failed: ${String(e.message).slice(0, 160)}`); r = { toast: 'Something went wrong. Please try again in a minute.' }; }
    if (!r) { await ack(); return null; }
    await ack(r.toast, !!r.alert);
    if (!r.out) return r.toast || null;
    const text = typeof r.out === 'string' ? r.out : r.out.text;
    await replyRetry(chat.id, text, typeof r.out === 'string' ? null : r.out.buttons).catch((e) => log(`reply failed: ${String(e.message).slice(0, 120)}`));
    return text;
  }

  /** Over a limit: one clear warning per minute, nothing processed. -> true when the message is refused. */
  async function limited(uid, chatId, cmd, publicFront = false) {
    if (publicFront) {
      // the public front door: the bot-only service's limit and warning, exactly (AO P3-3)
      if (!allLimit.hit(uid) && !frontLimit.hit(uid)) return false;
      if (now() - (warned.get(uid) ?? -Infinity) >= FRONT_LIMITS.user.windowMs) { warned.set(uid, now()); await reply(chatId, 'Too many messages. Please wait a minute and try again.').catch(() => {}); }
      return true;
    }
    const watchEdit = WATCH_EDITS.has(cmd);
    const lim = watchEdit ? watchLimit : cmdLimit;
    const over = allLimit.hit(uid) || lim.hit(uid);
    if (!over) return false;
    if (now() - (warned.get(uid) ?? -Infinity) >= BOT_LIMITS.commands.windowMs) {
      warned.set(uid, now());
      const wait = Math.max(1, Math.ceil(Math.max(lim.retryMs(uid), allLimit.retryMs(uid)) / 1000));
      await reply(chatId, `Too many commands: at most ${BOT_LIMITS.commands.max} a minute, plus ${BOT_LIMITS.watchEdits.max} for /watch, /unwatch and /threshold. Wait about ${wait} s and send it again; the messages in between were not processed.`).catch(() => {});
    }
    return true;
  }

  /**
   * One Telegram update. Returns the reply HTML (null when ignored). Private chats only. Text messages, plus .json
   * documents for /profile (the caption is the command, or the document follows /profile new|update).
   */
  async function handleUpdate(update) {
    if (update?.callback_query) return handleCallback(update.callback_query);
    const msg = update?.message;
    // groups: the public commands and mentions only, through the bot-only handler (never a member's data); with the chat
    // guard on (front.chatGuard), also edited group messages and chat_member updates (joins), which only the guard reads
    if (frontBot && msg && (msg.chat?.type === 'group' || msg.chat?.type === 'supergroup')) return frontBot.handleUpdate(update);
    const gm = update?.edited_message || update?.chat_member;
    if (frontBot && gm && (gm.chat?.type === 'group' || gm.chat?.type === 'supergroup')) return frontBot.handleUpdate(update);
    if (!msg || msg.chat?.type !== 'private' || !msg.from || msg.from.is_bot) return null;
    pruneMaps();
    checkLaunch();
    const doc = msg.document && typeof msg.document === 'object' ? msg.document : null;
    const uid = String(msg.from.id);
    // as the bot-only service: text messages only; a caption counts only on a document (a /profile statement file), and
    // a document without a caption only when a /profile draft waits for it (AO P3-3)
    const text = typeof msg.text === 'string' ? msg.text : doc && typeof msg.caption === 'string' ? msg.caption : doc && drafts.has(uid) ? '' : null;
    if (text === null) return null;
    const m = text.trim().match(/^(\/[a-z_]+)(?:@(\w+))?(?:\s+([\s\S]*))?$/i);
    if (m?.[2] && m[2].toLowerCase() !== botName) return null; // a command for another bot (the bot-only service ignores it too)
    const cmd = m ? m[1].toLowerCase() : null; const full = m?.[3] || ''; const arg = full.trim().slice(0, 300);
    const publicFront = !!front && (!cmd || cmd === '/start' || cmd === '/help' || FRONT_COMMANDS.includes(cmd) || (!COMMANDS.includes(cmd) && !ownerCommands[cmd] && cmd !== '/myid'))
      && !(cmd === null && drafts.has(uid));
    if (await limited(uid, msg.chat.id, cmd, publicFront)) return null;
    // A message from a member whose watches were paused by a 403 means the bot is unblocked: resume them.
    const sender = store.getMemberByTg(uid);
    const resumed = !!sender?.botBlockedAt && store.setBotBlocked(sender.id, false);
    let out;
    const soon = preview(uid);
    try {
      if (soon && cmd === '/help' && front) out = billing?.onSale() && alerts ? `${front.help()}\n\n${RADAR_HELP}` : front.help();
      else if (soon && cmd && cmd !== '/help' && COMMANDS.includes(cmd) && !PREVIEW_OPEN.has(cmd) && !radarOpen(uid, cmd)) out = crewSoon();
      else if (soon && cmd && ownerCommands[cmd]) out = NOT_A_COMMAND;
      else if (cmd && ownerCommands[cmd]) out = owner && uid === owner ? await ownerCommands[cmd](msg, arg) : unknown();
      else if (cmd === '/profile') out = await cmdProfile(msg, arg, { full, doc });
      else if (cmd && commands[cmd]) out = await commands[cmd](msg, arg);
      else if (!cmd && drafts.has(uid) && (doc || text.trim().startsWith('{'))) out = await completeDraft(msg, text, doc);
      else if (!cmd && front && isCaTrigger(text)) out = front.contract(); // a message that is exactly "ca", as in the bot-only service
      else if (!cmd && looksSecret(text)) out = '⚠️ <b>That looks like a seed phrase or a private key.</b> Never send it to anyone, including this bot and anyone claiming to be Leeway. Delete the message now, and if it is a real one, move your funds to a new wallet. I did not store or log it.';
      else if (soon && front) out = cmd ? NOT_A_COMMAND : "I'm a bot and I answer commands. Try /start or /help.";
      else out = unknown();
    } catch (e) {
      log(`command ${cmd} failed: ${String(e.message).slice(0, 160)}`);
      out = 'Something went wrong. Please try again in a minute.';
    }
    let answer = typeof out === 'string' ? out : out.text;
    const buttons = typeof out === 'string' ? null : out.buttons;
    if (resumed && store.getMemberByTg(uid)) answer = `Wallet Watch is back on: your watches were paused because Telegram reported that this chat had blocked the bot.\n\n${answer}`;
    await replyRetry(msg.chat.id, answer, buttons).catch((e) => log(`reply failed: ${String(e.message).slice(0, 120)}`));
    return answer;
  }

  /**
   * Updates are handled one user at a time, in order, but the loop never waits more than loopWaitMs for one update: a
   * slow one (a chain read, a download) finishes in the background, and other users are answered meanwhile (AO P1-1).
   */
  const inflight = new Map(); // user key -> the tail of that user's queue
  const keyOf = (u) => String(u?.message?.from?.id ?? u?.callback_query?.from?.id ?? u?.edited_message?.from?.id ?? u?.chat_member?.from?.id ?? 'other');
  function dispatch(u) {
    const k = keyOf(u);
    const task = (inflight.get(k) || Promise.resolve()).then(() => handleUpdate(u)).catch((e) => log(`update failed: ${String(e.message).slice(0, 160)}`));
    inflight.set(k, task);
    task.then(() => { if (inflight.get(k) === task) inflight.delete(k); });
    return task;
  }
  async function pollOnce({ timeout = 30 } = {}) {
    // the hand-over from the bot-only service: start after the last update it handled, so nothing is answered twice
    if (!store.meta.get('tg_offset') && Number.isSafeInteger(o.initialOffset) && o.initialOffset > 0) { store.meta.set('tg_offset', o.initialOffset); log(`polling offset taken over from the bot-only service: ${o.initialOffset}`); }
    const offset = Number(store.meta.get('tg_offset') || 0);
    let updates;
    try { updates = await api('getUpdates', { offset: offset || undefined, timeout, allowed_updates: frontBot ? frontBot.allowedUpdates() : ['message'] }); } catch (e) {
      if (/Conflict/i.test(String(e.message))) lastPollConflictAt = now(); // another process polls this token
      throw e;
    }
    lastPollOkAt = now();
    for (const u of updates) {
      const task = dispatch(u);
      let timer;
      await Promise.race([task, new Promise((r) => { timer = setTimeout(r, timing.loopWaitMs); })]);
      clearTimeout(timer);
      store.meta.set('tg_offset', u.update_id + 1);
    }
    // never more than maxInflight slow updates at once: then wait for them before polling again
    if (inflight.size > timing.maxInflight) await Promise.all([...inflight.values()]);
    return updates.length;
  }
  /** Waits for every update still being handled (tests, shutdown). */
  const idle = () => Promise.all([...inflight.values()]);
  /**
   * False while another process polls this token (409 in the last 2 minutes) or polling has not worked yet: the buy
   * feed's canPost (server.mjs), exactly as probot/bot.mjs pollHealthy, so two services never both post the feed.
   */
  const pollHealthy = () => lastPollOkAt !== null && now() - lastPollConflictAt > 2 * 60_000 && now() - lastPollOkAt < HEALTH_MAX_AGE_MS;

  async function run({ signal } = {}) {
    const me = await api('getMe', {});
    // a token of another bot is refused, like the bot-only service does (AO P3-8)
    const expected = String(cfg.botUsername || 'LeewayProBot').replace(/^@/, '');
    if (lc(me?.username) !== lc(expected)) throw new Error(`this token belongs to @${me?.username}, not @${expected} (CREW_BOT_USERNAME / config.json): the bot is not started`);
    botName = String(me.username).toLowerCase();
    log(`bot @${me.username} polling`);
    frontBot?.startGuard?.({ signal }); // the chat guard's clock (off unless PROBOT_GUARD_CHATS is set)
    let backoff = 1000;
    while (!signal?.aborted) {
      try { await pollOnce(); backoff = 1000; } catch (e) {
        log(`poll error: ${String(e.message).slice(0, 160)}; retrying in ${backoff / 1000}s`);
        await new Promise((r) => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  return { handleUpdate, pollOnce, run, notify, notifyOwner, send: reply, checkLaunch, idle, pollHealthy };
}

if (isMain(import.meta.url)) {
  console.error('Run the Crew service with: node crew/server.mjs (it starts the bot when CREW_BOT_TOKEN is set).');
  process.exit(2);
}
