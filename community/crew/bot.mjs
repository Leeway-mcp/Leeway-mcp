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
import { LinkError, accountLabel } from './lib/link.mjs';
import { PROFILE_LIMITS, ProfileError, freeTextOf } from './lib/profiles.mjs';
import { limiter } from '../ops/lib/net.mjs';
import { eventMessage, evaluateMember, fmtDuration, graceLine, moveMessage, passView, utc } from './lib/recheck.mjs';
import { RETENTION } from './lib/store.mjs';
import { chainConfig, coverageOf } from './lib/watch/chains.mjs';
import { LANGS, errText, langOfUser, menuFor, siteLink, tr } from '../probot/i18n.mjs';
import PRIVACY_I18N from '../probot/i18n/privacy.mjs';
import { HEALTH_MAX_AGE_MS, LIMITS as FRONT_LIMITS, createProBot, looksSecret } from '../probot/bot.mjs';
import { PUBLIC_MENU_COMMANDS, isCaTrigger } from '../probot/commands.mjs';

const SYMBOL_LABEL = { CBBTC: 'cbBTC' };
/**
 * One line for a /watch reply: what Wallet Watch sees on a chain (cov from engine.coverage() or coverageOf()) and the
 * outflow threshold. The Base fallback: on the default public RPC only the curated tokens and Permit2 are covered.
 */
export function coverageLine(cov, usd, lang = 'en') {
  if (!cov) return '';
  const t = tr(lang);
  const syms = cov.symbols.map((s) => SYMBOL_LABEL[s] || s);
  const out = Number.isFinite(usd) && usd > 0 ? t('cw.cov.out', { tokens: t.list([...syms, cov.nativeSymbol]), usd: usd.toLocaleString('en-US') }) : t('cw.cov.noOut');
  if (cov.scope === 'full') return t('cw.cov.full', { chain: cov.name, out });
  return t('cw.cov.partial', { chain: cov.name, tokens: t.list(syms), out, rpc: cov.customRpc ? t('cw.cov.rpcCustom') : t('cw.cov.rpcPublic', { chain: cov.name }) });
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
/**
 * The command menus this service sets at start (setMyCommands): one list per chat scope and language. Private chats list
 * /start, the Crew Pass commands (once launched) and the public ones; groups and the default scope only the public ones
 * (Crew Pass answers in private chats only). Without the public front door: the Crew Pass commands and /help. Each list in
 * English (no language_code) and with language_code zh and ko (keys menu.<command> in probot/i18n.mjs).
 */
export function crewMenus({ front = true, launched = true } = {}) {
  const crew = launched ? COMMANDS.map((c) => c.slice(1)).filter((c) => c !== 'help') : [];
  const pub = front ? [...PUBLIC_MENU_COMMANDS] : ['help'];
  const priv = front ? ['start', ...crew, ...pub.filter((c) => c !== 'start')] : [...crew, 'help'];
  const scopes = [['default', pub], ['all_private_chats', priv], ['all_group_chats', pub]];
  return LANGS.flatMap((lang) => scopes.map(([type, cmds]) => ({
    commands: menuFor(lang, cmds).map(([command, description]) => ({ command, description })),
    scope: { type },
    ...(lang === 'en' ? {} : { language_code: lang }),
  })));
}
const STATES = new Set(['none', 'pending', 'active', 'grace', 'paused']);
/** A pass state's name in the reader's language (t: a translator of probot/i18n.mjs). */
const stateLabel = (t, s) => (STATES.has(s) ? t(`cw.state.${s}`) : s);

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
  'Your language (English, Chinese or Korean, from your Telegram app\'s language setting): on your member record, so pass notices and Wallet Watch alerts arrive in it, and with a join link while the link exists.',
  'Not stored: your phone number, email address or IP address (the API uses the network part in memory only, to limit abuse).',
  'Never published: the member list, who holds what, who watches which wallet.',
  'To read balances and watch wallets, our server queries the Robinhood Chain and Base RPCs with the wallet addresses, asks GoPlus about new approval spenders and transfer counterparties, and prices tokens with DefiLlama and CoinGecko. None of them gets your Telegram id.',
  `Agent alerts: a random feed id and salt (the webhook secret is never stored), and the alert text your own server sends, deleted as soon as it reaches you and kept at most ${RETENTION.alertDays} days; hashes of received bodies (no text) for ${RETENTION.alertDays} days, to refuse replays. Never your server address, keys or ledger. Without Crew Pass, a burn payment record (transaction, amount, payer address, your Telegram id, period) is kept as the record of the payment.`,
  'Agent profiles are public by design: the name, the display name and the statement you submit (only the fields you chose to disclose when you issued it). Your Telegram id is never on the page. Submission times are kept 24 hours against a one-way hash of your Telegram id, to limit spam. Deleted profiles go offline within minutes.',
  'x402 Market (in the Leeway app): when you watch a merchant, your Telegram id and the hosts you watch are kept in their own file (x402-radar-watches.json), only while you watch something. "Stop watching everything" in the app, or /delete, removes them.',
  'Weekly summary in the bot (in the Leeway app, off until you turn it on): while it is on, a row with your member id, when you turned it on and the last week sent. Turning it off deletes the row, and so does /delete.',
  '/delete removes your member record, linked wallets, watches with their alerts, what Wallet Watch kept about them, your alert feed with any queued alert text, your agent profiles, your join links and the audit entries about you, immediately. The burn payment record, if any, stays as the record of the payment.',
]);
/**
 * /privacy in a language: PRIVACY_LINES, or their Chinese or Korean translation (probot/i18n/privacy.mjs, line for line;
 * probot/test/i18n.test.mjs checks the count and the numbers). The English lines are the ones compared with the policy.
 */
export function privacyLines(lang = 'en') {
  const lines = PRIVACY_I18N[lang];
  if (!lines) return PRIVACY_LINES;
  return lines.map((l) => l.replace(/\{days\}/g, String(RETENTION.alertDays)));
}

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
 * @param {Function} [o.forgetElsewhere] (telegramId) -> true when it held data: /delete also clears what other modules keep
 *                                outside crew.db (the x402 Radar watch list, lib/miniapp/radar.mjs forgetUser)
 * @param {boolean} [o.setMenu] set the command menu at start (crewMenus; default true)
 * @param {object} [o.miniAppMenu] lib/miniapp/menu.mjs createMiniAppMenu (CREW_MINIAPP_MENU=1): at start the default chat
 *                                menu button becomes "Open Leeway" (the Mini App), and /start in private chats gets that
 *                                button too. null or off: neither (the menu button stays the commands list)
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
  const appMenu = o.miniAppMenu?.enabled ? o.miniAppMenu : null;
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
  /** The translator for the person a message or button press comes from: their Telegram app's language. */
  const tOf = (msg) => tr(langOfUser(msg?.from));
  const chainNames = (t, keys = cfg.launchChains) => t.list(keys.map((k) => CHAINS[k].name));
  const freeLine = (t) => t('cw.freeLine', { wallets: t.n(cfg.freeTier.wallets, 'wallet'), chains: t.n(cfg.freeTier.chains, 'chain') });
  const crewLine = (t) => t('cw.crewLine', { wallets: t.n(cfg.crewTier.wallets, 'wallet'), chains: chainNames(t) });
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
  /** A notice to a member, in the language kept on their record: html is the text, or (lang) => the text. */
  const notifyMember = (memberId, html) => { const m = store.getMember(memberId); return m ? notify(m.chatId, typeof html === 'function' ? html(m.lang) : html) : Promise.resolve(); };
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

  function cmdHelp(msg) {
    const t = tOf(msg);
    return [
      t('cw.help.intro'),
      '',
      t('cw.help.list'),
      '',
      t('cw.help.watch', { free: esc(freeLine(t)), crew: esc(crewLine(t)) }),
      t('cw.help.perks', { n: PROFILE_LIMITS.perMember }),
      ...(front ? ['', t('cw.help.also')] : []),
      '',
      t('cw.help.anti', { anti: esc(t('cw.anti')) }),
    ].join('\n');
  }

  function cmdCrew(msg) {
    const t = tOf(msg);
    const intro = [t('cw.crew.title'), ''];
    if (!isOpen(cfg)) {
      return [...intro, t('cw.crew.notOpen', { url: siteLink('https://leeway.icu/crew.html', t.lang) }), t('cw.crew.freeWatch', { free: esc(freeLine(t)) }), '', `<b>${esc(t('cw.anti'))}</b>`].join('\n');
    }
    let link;
    // the code keeps the language, so the first notices after linking arrive in it (privacy: "Your language")
    try { link = linker.issueCode(msg.from.id, msg.chat.id, accountLabel(msg.from), t.lang); } catch (e) {
      if (e instanceof LinkError) return errText(e, t);
      throw e;
    }
    const url = siteLink(link.url, t.lang); // the join page in the reader's language (?lang=, never sent to the API)
    const m = store.getMemberByTg(msg.from.id);
    const has = m ? store.walletsOf(m.id).length : 0;
    const text = [
      ...intro,
      t('cw.crew.b1'),
      t('cw.crew.b2', { threshold: esc(T()), hours: esc(cfg.windowHours) }),
      t('cw.crew.b3', { free: esc(freeLine(t)), crew: esc(crewLine(t)), n: PROFILE_LIMITS.perMember }),
      t('cw.crew.b4'),
      '',
      `<b>${esc(t('cw.anti'))}</b>`,
      '',
      t('cw.crew.linkHead', { minutes: esc(Math.round(cfg.codeTtlMs / 60_000)), more: has ? t('cw.crew.linkMore') : '' }),
      `<code>${esc(url)}</code>`,
      t('cw.crew.phone', { copy: t('cw.crew.btnCopy') }),
      t('cw.crew.check'),
    ].join('\n');
    return { text, buttons: [[{ text: t('cw.crew.btnOpen'), url }], [{ text: t('cw.crew.btnCopy'), copy_text: { text: url } }]] };
  }

  function moveLines(m, t) {
    const L = [];
    for (const mv of store.movesFrom(m.id)) L.push(t('cw.move.waiting', { wallet: esc(maskAddr(mv.address)), when: esc(utc(mv.effectiveAt)) }));
    for (const mv of store.movesTo(m.id)) L.push(`• ${moveMessage('incoming', { address: mv.address, effectiveAt: mv.effectiveAt, lang: t.lang })}`);
    return L;
  }

  async function cmdStatus(msg) {
    const t = tOf(msg);
    let m = store.getMemberByTg(msg.from.id);
    if (!m || (!store.walletsOf(m.id).length && !store.movesTo(m.id).length && m.state === 'none')) return isOpen(cfg) ? t('cw.status.noPass') : t('cw.status.notOpen');
    let extra = '';
    if (isOpen(cfg) && store.walletsOf(m.id).length && (!m.checkedAt || now() - m.checkedAt > 10 * 60_000) && !freshLimit.hit(String(msg.from.id))) {
      const x = await raceChain(evaluate(m.id, 'recheck'));
      const chatId = m.chatId;
      if (!x.done) {
        extra = t('cw.status.slow');
        x.later.then((r) => { if (r?.ok && r.event) { const text = eventMessage(r.event, r.member, cfg, { now: now(), lang: t.lang }); if (text) notify(chatId, text); } }).catch(() => {});
      } else {
        const r = x.r;
        if (r.ok) { m = r.member; if (r.event) extra = eventMessage(r.event, m, cfg, { now: now(), lang: t.lang }) || ''; }
        else if (r.error === 'busy') extra = t('cw.status.busy');
        else if (r.error === 'chain-unavailable' || r.error === 'chain-inconsistent') extra = t('cw.status.chainDown');
      }
      if (!store.getMember(m.id)) return t('cw.status.gone');
      m = store.getMember(m.id);
    }
    const v = passView(m, cfg, now());
    const wallets = store.walletsOf(m.id);
    const al = store.allowanceOf(m);
    const watched = store.listWatches(m.id);
    const L = [t('cw.status.title')];
    if (!v.open) L.push(t('cw.status.notOpenLine'));
    else {
      // a pending pass with nothing held over the window is the free tier, not a pass on its way
      const freeTier = v.state === 'pending' && m.windowMin === 0n && v.countdownMs === null;
      let s = t('cw.status.state', { state: esc(freeTier ? t('cw.state.freeTier') : stateLabel(t, v.state)) });
      if (v.state === 'active') s += t('cw.status.active');
      if (v.state === 'grace') s += t('cw.status.grace', { line: graceLine(m, cfg, now(), t.lang) });
      if ((v.state === 'pending' || v.state === 'paused') && v.countdownMs !== null) s += t('cw.status.countdown', { left: esc(fmtDuration(v.countdownMs, t.lang)), when: esc(utc(v.activeAt)) });
      else if (v.state === 'pending' || v.state === 'paused') s += t('cw.status.below', { threshold: esc(T()), hours: esc(cfg.windowHours) });
      L.push(s);
      L.push(t('cw.status.needs', { threshold: esc(T()), hours: esc(cfg.windowHours), grace: esc(cfg.graceHours) }));
      if (v.windowMin !== null) {
        L.push(t('cw.status.lowest', { min: esc(v.windowMin), current: esc(v.current), checked: v.checkedAt ? t('cw.status.checked', { when: esc(utc(v.checkedAt)) }) : '' }));
        if (v.state === 'pending' || v.state === 'paused') L.push(t('cw.status.lowestHelp', { hours: esc(cfg.windowHours) }));
      }
    }
    L.push(wallets.length ? t('cw.status.wallets', { list: wallets.map((w) => `<code>${esc(maskAddr(w.address))}</code>`).join(', ') }) : t('cw.status.walletsNone'));
    L.push(...moveLines(m, t));
    const tier = al.tier === 'crew' ? t('cw.status.tierCrew', { crew: esc(crewLine(t)) }) : al.needsWallet ? t('cw.status.tierNeeds') : t('cw.status.tierFree', { free: esc(freeLine(t)) });
    const pausedN = watched.filter((w) => !w.active).length;
    L.push(t('cw.status.watch', { tier, n: watched.length, paused: pausedN ? t('cw.status.watchPaused', { n: pausedN }) : '' }));
    if (alerts) {
      const cov = alerts.coverage(m); const feed = alerts.feedOf(m);
      const via = cov.via === 'crew' ? t('cw.status.alertsCrew') : cov.via === 'burn' ? t('cw.status.alertsBurn', { when: esc(utc(cov.until)) }) : t('cw.status.alertsOff');
      L.push(t('cw.status.alerts', { via, feed: feed ? t('cw.status.feedOn') : t('cw.status.feedOff') }));
    }
    if (profiles) L.push(t('cw.status.profiles', { n: store.profilesOf(m.id).length, max: PROFILE_LIMITS.perMember }));
    return (extra ? `${extra}\n\n` : '') + L.join('\n');
  }

  function cmdWallets(msg) {
    const t = tOf(msg);
    const m = store.getMemberByTg(msg.from.id);
    const ws = m ? store.walletsOf(m.id) : [];
    const moves = m ? moveLines(m, t) : [];
    if (!ws.length && !moves.length) return t('cw.wallets.none');
    return [
      t('cw.wallets.title'),
      ...ws.map((w) => t('cw.wallets.item', { wallet: esc(checksum(w.address)), kind: w.kind === 'erc1271' ? t('cw.wallets.contract') : '', date: esc(utc(w.linkedAt).slice(0, 10)) })),
      ...moves,
      '',
      t('cw.wallets.foot'),
    ].join('\n');
  }

  async function cmdUnlink(msg, arg) {
    const t = tOf(msg);
    const m = store.getMemberByTg(msg.from.id);
    const found = m ? findOwnWallet(m.id, arg.split(/\s+/)[0]) : { address: null };
    if (found.bad || !String(arg).trim()) return t('cw.unlink.usage');
    if (found.ambiguous) return t('cw.unlink.ambiguous');
    if (!found.address || !store.unlinkWallet(m.id, found.address)) return t('cw.unlink.notLinked');
    const a = found.address;
    const moved = store.processDueMoves ? store.processDueMoves() : [];
    for (const d of moved) if (d.to) { await notifyMember(d.to, (lang) => moveMessage('done-to', { address: d.address, lang })); evaluateMember({ store, holding, cfg, exclusions, memberId: d.to, reason: 'link', now, log }).catch(() => {}); }
    const x = await raceChain(evaluate(m.id, 'unlink'));
    const L = [t('cw.unlink.done', { wallet: esc(maskAddr(a)) })];
    const r = x.done ? x.r : null;
    if (!x.done) {
      L.push(t('cw.unlink.slow'));
      const chatId = m.chatId;
      x.later.then((rr) => { if (rr?.ok && rr.event) { const text = eventMessage(rr.event, rr.member, cfg, { reason: 'unlink', now: now(), lang: t.lang }); if (text) notify(chatId, text); } }).catch(() => {});
    } else if (r.ok && r.event) L.push(eventMessage(r.event, r.member, cfg, { reason: 'unlink', now: now(), lang: t.lang }));
    else if (r.ok) L.push(t('cw.unlink.pass', { state: esc(stateLabel(t, r.member.state)) }));
    else L.push(t('cw.unlink.later'));
    return L.join('\n');
  }

  async function cmdKeep(msg, arg) {
    const t = tOf(msg);
    const m = store.getMemberByTg(msg.from.id);
    const pending = m ? store.movesFrom(m.id).map((mv) => mv.address) : [];
    if (!pending.length) return t('cw.keep.none');
    const found = findOwnWallet(m.id, arg.split(/\s+/)[0] || (pending.length === 1 ? pending[0] : ''), pending);
    if (found.ambiguous || !found.address) return t('cw.keep.usage', { list: pending.map((a) => `<code>${esc(maskAddr(a))}</code>`).join(', ') });
    const mv = store.cancelMove(m.id, found.address);
    if (!mv) return t('cw.keep.notWaiting');
    if (mv.refused === 'sign_to_keep') return t('cw.keep.signToKeep', { wallet: esc(maskAddr(mv.move.address)), when: esc(utc(mv.move.effectiveAt)) });
    await notifyMember(mv.toMember, (lang) => moveMessage('cancelled', { address: mv.address, lang }));
    return t('cw.keep.done', { wallet: esc(maskAddr(mv.address)) });
  }

  function cmdWatch(msg, arg) {
    const t = tOf(msg);
    const chainList = esc(cfg.launchChains.join(', '));
    const [a, chainArg, ...rest] = arg.split(/\s+/).filter(Boolean);
    if (!a || rest.length) return t('cw.watch.usage', { chains: chainList });
    if (!isAddr(a)) return t('cw.watch.badAddr');
    // the member row is made only once the checks pass (AO P3-7): a bare /watch from a stranger stores nothing
    const existing = store.getMemberByTg(msg.from.id);
    const al = store.allowanceOf(existing);
    if (al.needsWallet) return t('cw.watch.needsWallet');
    let chains;
    if (chainArg) {
      const k = chainKeyOf(chainArg);
      if (!k || !cfg.launchChains.includes(k)) return t('cw.watch.badChain', { chain: esc(chainArg.slice(0, 30)), chains: chainList });
      chains = [k];
    } else if (al.chains >= cfg.launchChains.length) chains = [...cfg.launchChains];
    else return t('cw.watch.pickChain', { count: esc(t.n(cfg.freeTier.chains, 'chain')), address: esc(a), chain: esc(cfg.launchChains[0]), chains: chainList });
    const m = store.ensureMember(msg.from.id, msg.chat.id);
    const added = []; const notes = [];
    for (const k of chains) {
      try { added.push(store.addWatch(m.id, a, k)); } catch (e) {
        if (!(e instanceof CrewError)) throw e;
        if (e.code === 'DUPLICATE') { notes.push(t('cw.watch.dup', { chain: esc(CHAINS[k].name) })); continue; }
        notes.push(errText(e, t)); break;
      }
    }
    const L = [];
    for (const w of added) {
      L.push(t('cw.watch.added', { wallet: esc(maskAddr(w.address)), chain: esc(CHAINS[w.chain].name), id: w.watchId }));
      L.push(esc(coverageLine(coverage(w.chain), w.rules.largeOutflowUsd, t.lang)));
    }
    L.push(...notes);
    if (added.length) L.push(t('cw.watch.foot'));
    return L.join('\n');
  }

  const PAUSED = new Set(['tier', 'blocked', 'wallet', 'busy']); // why a watch is paused: keys cw.paused.<why>
  function cmdWatches(msg) {
    const t = tOf(msg);
    const m = store.getMemberByTg(msg.from.id);
    const ws = m ? store.listWatches(m.id) : [];
    const al = store.allowanceOf(m);
    const tier = al.tier === 'crew' ? t('cw.watches.tierCrew', { crew: esc(crewLine(t)) }) : t('cw.watches.tierFree', { free: esc(freeLine(t)), crew: esc(crewLine(t)) });
    if (!ws.length) return t('cw.watches.none', { tier });
    const paused = (w) => (w.pausedBy ? ` · <i>${esc(t(`cw.paused.${PAUSED.has(w.pausedBy) ? w.pausedBy : 'other'}`))}</i>` : '');
    return [
      t('cw.watches.title'),
      ...ws.map((w) => t('cw.watches.item', { id: w.watchId, wallet: esc(maskAddr(w.address)), chain: esc(CHAINS[w.chain]?.name || w.chain), usd: esc(w.rules.largeOutflowUsd.toLocaleString('en-US')), paused: paused(w) })),
      '',
      tier,
      t('cw.watches.foot'),
    ].join('\n');
  }

  function cmdUnwatch(msg, arg) {
    const id = Number(String(arg).trim().replace(/^#/, ''));
    const t = tOf(msg);
    if (!Number.isSafeInteger(id) || id < 1) return t('cw.unwatch.usage');
    const m = store.getMemberByTg(msg.from.id);
    if (!m) return t('err.noWatchId');
    const w = store.listWatches(m.id).find((x) => x.watchId === id);
    try { store.removeWatch(m.id, id); } catch (e) { if (e instanceof CrewError) return errText(e, t); throw e; }
    if (w) forgetUnwatched([w.address]);
    return t('cw.unwatch.done', { id });
  }

  function cmdThreshold(msg, arg) {
    const t = tOf(msg);
    const parts = String(arg).trim().split(/\s+/).filter(Boolean);
    const usdOf = (s) => { const t = String(s).replace(/^\$/, '').replace(/,/g, ''); return /^\d+(\.\d{1,2})?$/.test(t) ? Number(t) : NaN; };
    let watchId = null; let usd;
    if (parts.length === 1) usd = usdOf(parts[0]);
    else if (parts.length === 2) { watchId = Number(parts[0].replace(/^#/, '')); usd = usdOf(parts[1]); }
    if (!parts.length || parts.length > 2 || !Number.isFinite(usd) || (watchId !== null && !(Number.isSafeInteger(watchId) && watchId > 0))) return t('cw.threshold.usage');
    if (usd < 1 || usd > 1e12) return t('cw.threshold.range');
    const m = store.getMemberByTg(msg.from.id);
    if (!m) return t('err.noWatches');
    let n;
    try { n = store.setOutflowThreshold(m.id, watchId, usd); } catch (e) { if (e instanceof CrewError) return errText(e, t); throw e; }
    return t('cw.threshold.done', { usd: esc(usd.toLocaleString('en-US')), what: watchId === null ? t.n(n, 'watch') : t('cw.threshold.one', { id: watchId }) });
  }

  const cmdPrivacy = (msg) => privacyLines(langOfUser(msg?.from)).join('\n');

  async function cmdDelete(msg, arg) {
    const t = tOf(msg);
    const key = String(msg.from.id);
    if (arg.trim().toLowerCase() === 'confirm') {
      const deadline = confirmDelete.get(key);
      confirmDelete.delete(key);
      if (!deadline || now() > deadline) return t('cw.delete.expired');
      const before = store.getMemberByTg(key);
      const addresses = before ? store.listWatches(before.id).map((w) => w.address) : [];
      if (before && profiles) profiles.removeAllOf(before.id); // published files first, then the records
      drafts.delete(key);
      if (before) try { watch?.forgetMember?.(before.id); } catch (e) { log(`watch forgetMember failed: ${String(e.message).slice(0, 120)}`); }
      const gone = store.deleteMemberByTg(key);
      forgetUnwatched(addresses);
      if (gone) {
        for (const d of gone.moved || []) { await notifyMember(d.to, (lang) => moveMessage('done-to', { address: d.address, lang })); evaluateMember({ store, holding, cfg, exclusions, memberId: d.to, reason: 'link', now, log }).catch(() => {}); }
        if (gone.scrub && gone.scrub.vacuum !== true) { log(`delete: database rewrite ${gone.scrub.vacuum}`); notifyOwner(`Leeway Crew: after a /delete the database could not be rewritten (VACUUM ${gone.scrub.vacuum}). Deleted rows are zeroed (secure_delete), but run the VACUUM by hand: docs/OPS-DEPLOY.md, "Crew alarms".`); }
      }
      let elsewhere = false;
      try { elsewhere = o.forgetElsewhere?.(key) === true; } catch (e) { log(`delete elsewhere failed: ${String(e.message).slice(0, 120)}`); }
      return gone || elsewhere ? t('cw.delete.done') : t('cw.delete.nothing');
    }
    confirmDelete.set(key, now() + BOT_LIMITS.deleteConfirmMs);
    return [
      t('cw.delete.ask'),
      // an open payment code goes with the data: a burn already made for it could then never be verified
      ...(billing?.engaged?.(key) && billing.hasOpenCode(key) ? [t('cw.delete.openCode')] : []),
      t('cw.delete.confirm'),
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
  const cmdMyId = (msg) => tOf(msg)('cw.myid', { id: esc(String(msg.from.id)) });

  /* ---------- agent alerts (M4) ---------- */

  // the help line names a price model, so it says what a burn is (red team AP-10)
  const radarHelp = (t) => t('cw.radarHelp', { nia: t('bill.notInvestment') });
  function envLines(c, t) {
    return [
      t('cw.alerts.feedTitle', { replaced: c.replaced ? t('cw.alerts.replaced') : '' }),
      c.via === 'crew' ? t('cw.alerts.viaCrew') : t('cw.alerts.viaBurn'),
      t('cw.alerts.putLines'),
      `<pre>LEEWAY_APPROVAL_WEBHOOK=${esc(c.url)}\nLEEWAY_APPROVAL_WEBHOOK_SECRET=${esc(c.secret)}</pre>`,
      t('cw.alerts.secretOnce'),
      t('cw.alerts.relay'),
      t('cw.alerts.retention', { days: RETENTION.alertDays }),
    ].join('\n');
  }
  async function cmdAlerts(msg, arg) {
    const t = tOf(msg);
    if (!alerts) return t('cw.alerts.off');
    const uid = String(msg.from.id); const chat = { tgUserId: uid, chatId: String(msg.chat.id), lang: t.lang };
    const [sub = '', ...rest] = arg.split(/\s+/).filter(Boolean);
    const s = sub.toLowerCase();
    if (s === 'plans') return billing ? billing.plansText(t.lang) : t('cw.alerts.noPlans');
    if (s === 'pay') return billing ? billing.pay(chat, rest[0]) : t('cw.alerts.noPay');
    if (s === 'verify') return billing ? billing.verify(chat, rest[0] || '') : t('cw.alerts.noVerify');
    if (s === 'grant') return owner && uid === owner && billing ? billing.grant(rest.join(' ')) : unknown(t);
    let member = store.getMemberByTg(uid);
    if (s === 'revoke') return alerts.revoke(member) ? t('cw.alerts.revoked') : t('cw.alerts.noFeed');
    if (s && s !== 'new') return t('cw.alerts.usage');
    if (!member && billing?.activeUntil(uid)) member = store.ensureMember(uid, msg.chat.id);
    const cov = alerts.coverage(member);
    const feed = alerts.feedOf(member);
    if (!cov.ok) {
      const state = member && isOpen(cfg) ? passView(member, cfg, now()).state : 'none';
      return [
        t('cw.alerts.what'),
        launched() ? t('cw.alerts.inclPass', { state: esc(stateLabel(t, state)), note: state === 'paused' ? t('cw.alerts.pausedNote') : '' }) : t('cw.alerts.inclSoon'),
        ...(feed ? [t('cw.alerts.feedKept')] : []),
        ...(billing ? billing.statusLines(uid, { lang: t.lang }) : []),
        billing?.onSale?.() ? t('cw.alerts.orBurn') : t('cw.alerts.orOwn'),
      ].join('\n');
    }
    if (feed && s !== 'new') {
      const q = alerts.queued(member);
      return [
        t('cw.alerts.feedHead'),
        t('cw.alerts.connected', { id: esc(feed.id.slice(0, 8)), when: esc(utc(feed.created)), via: cov.via === 'crew' ? t('cw.alerts.viaCrew') : t('cw.alerts.burnUntil', { when: esc(utc(cov.until)) }) }),
        ...(q ? [t('cw.alerts.queued', { n: esc(q) })] : []),
        ...(billing ? billing.statusLines(uid, { lang: t.lang, paid: false }) : []),
        t('cw.alerts.secretShown'),
      ].join('\n');
    }
    return envLines(alerts.connect(member), t);
  }

  /* ---------- agent profiles (M5) ---------- */

  function profileLine(p, t) {
    const u = profiles.urls(p.slug);
    if (p.status === 'pending') return t('cw.profile.pending', { slug: esc(p.slug), name: esc(p.name) });
    const exp = p.expiresAt <= now() ? t('cw.profile.expired', { when: esc(utc(p.expiresAt)) }) : t('cw.profile.validUntil', { when: esc(utc(p.expiresAt)) });
    return t('cw.profile.published', { slug: esc(p.slug), name: esc(p.name), exp, upd: p.pendingStatement ? t('cw.profile.updWaits') : '', page: esc(u.page) });
  }
  /** Reads a statement sent as a Telegram document (at most 64 KB). The download URL holds the token: never logged. */
  async function readDocument(doc) {
    const max = PROFILE_LIMITS.statementMaxBytes;
    const tooBig = () => new ProfileError('STATEMENT', 'The statement file is larger than 64 KB.', { key: 'err.fileBig' });
    if (!doc?.file_id || typeof doc.file_id !== 'string') throw new ProfileError('STATEMENT', 'I could not read that file.', { key: 'err.fileRead' });
    if (Number(doc.file_size) > max) throw tooBig();
    let text;
    try {
      const f = await api('getFile', { file_id: doc.file_id });
      if (!f?.file_path || !/^[A-Za-z0-9_\-./]{1,200}$/.test(f.file_path) || f.file_path.includes('..')) throw new Error('bad file path');
      if (Number(f.file_size) > max) throw tooBig();
      const r = await fetchImpl(`https://api.telegram.org/file/bot${o.token}/${f.file_path}`, { signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > max) throw tooBig();
      text = buf.toString('utf8');
    } catch (e) {
      if (e instanceof ProfileError) throw e;
      log(`profile document download failed: ${String(e.message).replace(/bot\d+:[\w-]+/g, 'bot<token>').slice(0, 120)}`);
      throw new ProfileError('STATEMENT', 'I could not download that file from Telegram. Please try again, or paste the statement as text.', { key: 'err.fileDownload' });
    }
    return text;
  }
  const crewOnly = (member, t) => (store.isCrew(member) ? null : t('cw.profile.crewOnly', { why: isOpen(cfg) ? t('cw.profile.needActive') : t('cw.profile.notOpen') }));
  function checkedLines(check, t) {
    const p = check.payload;
    return [
      t('cw.profile.checked', { when: esc(utc(check.expiresAt)) }),
      t('cw.profile.agentKey', { agent: esc(String(p.subject.agent_id).slice(0, 80)), key: esc(check.fingerprint) }),
      t('cw.profile.compare'),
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
    const t = tOf(msg);
    const member = store.getMemberByTg(msg.from.id);
    const why = crewOnly(member, t);
    if (why) return why;
    try {
      if (kind === 'new') {
        const { profile, check, review } = await profiles.submit({ member, slug, name, raw });
        await ownerReview(profile, check, 'new', review);
        return [t('cw.profile.submitted', { slug: esc(profile.slug), name: esc(profile.name) }), ...checkedLines(check, t), t('cw.profile.ownerReviews')].join('\n');
      }
      const { profile, check, mode, review } = await profiles.update({ member, slug, raw });
      if (mode === 'pending') await ownerReview(profile, check, 'update', review);
      if (mode === 'replaced-pending') await ownerReview(profile, check, 'replaced', review);
      const u = profiles.urls(profile.slug);
      return [
        mode === 'live' ? t('cw.profile.updated', { page: esc(u.page) }) : mode === 'pending' ? t('cw.profile.updWaiting') : t('cw.profile.replaced', { slug: esc(profile.slug) }),
        ...checkedLines(check, t),
      ].join('\n');
    } catch (e) {
      if (e instanceof ProfileError) return errText(e, t);
      throw e;
    }
  }
  async function cmdProfile(msg, _arg, { full = '', doc = null } = {}) {
    const t = tOf(msg);
    if (!profiles) return t('cw.profile.off');
    const uid = String(msg.from.id);
    const nl = full.indexOf('\n');
    const head = (nl < 0 ? full : full.slice(0, nl)).trim(); const body = nl < 0 ? '' : full.slice(nl + 1).trim();
    const [sub = '', slugArg = '', ...nameParts] = head.split(/\s+/).filter(Boolean);
    const s = sub.toLowerCase(); const slug = slugArg.toLowerCase(); const name = nameParts.join(' ');
    const member = store.getMemberByTg(uid);
    if (!s) {
      const list = member ? store.profilesOf(member.id) : [];
      return [
        t('cw.profile.about', { n: PROFILE_LIMITS.perMember }),
        ...(list.length ? ['', ...list.map((p) => profileLine(p, t))] : []),
        '',
        t('cw.profile.usage'),
      ].join('\n');
    }
    if (s === 'delete') {
      if (!slug) return t('cw.profile.deleteUsage');
      try { const p = profiles.remove(member || { id: '' }, slug); drafts.delete(uid); return t('cw.profile.deleted', { slug: esc(p.slug) }); } catch (e) { if (e instanceof ProfileError) return errText(e, t); throw e; }
    }
    if (s !== 'new' && s !== 'update') return t('cw.profile.usage');
    if (!slug || (s === 'new' && !name)) return t('cw.profile.usage');
    const why = crewOnly(member, t);
    if (why) return why;
    if (s === 'new') {
      const issue = profiles.nameIssue ? profiles.nameIssue(slug, name) : (() => { const text = profiles.nameProblem(slug, name); return text ? { text } : null; })();
      if (issue) return errText({ message: issue.text, i18n: issue.i18n }, t);
    }
    let raw = body || null;
    if (!raw && doc) raw = await readDocument(doc).catch((e) => { if (e instanceof ProfileError) return e; throw e; });
    if (raw instanceof ProfileError) return errText(raw, t);
    if (!raw) {
      drafts.set(uid, { kind: s, slug, name, until: now() + 15 * 60_000 });
      return t('cw.profile.sendNow', { slug: esc(slug) });
    }
    drafts.delete(uid);
    return runProfile(msg, { kind: s, slug, name, raw });
  }
  /** A message that is not a command: the statement a /profile new|update is waiting for. */
  async function completeDraft(msg, text, doc) {
    const t = tOf(msg);
    const uid = String(msg.from.id); const d = drafts.get(uid);
    drafts.delete(uid);
    if (!d || now() > d.until) return t('cw.profile.draftExpired');
    let raw;
    try { raw = doc ? await readDocument(doc) : text; } catch (e) { if (e instanceof ProfileError) return errText(e, t); throw e; }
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
        const mt = tr(m.lang); // the member's language, not the owner's
        notify(m.chatId, [
          mt(kind === 'new' ? 'cw.profile.live' : 'cw.profile.updLive', { page: esc(u.page) }),
          mt('cw.profile.badge'),
          `<pre>${esc(u.snippet)}</pre>`,
          mt('cw.profile.expiresNote'),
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
      if (m) { const mt = tr(m.lang); notify(m.chatId, mt(kind === 'new' ? 'cw.profile.rejNew' : 'cw.profile.rejUpd', { slug: esc(profile.slug), reason: reason ? mt('cw.profile.reason', { reason: esc(reason) }) : '' })); }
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
      if (m) { const mt = tr(m.lang); notify(m.chatId, mt('cw.profile.takenDown', { slug: esc(p.slug), reason: reason ? mt('cw.profile.reason', { reason: esc(reason) }) : '' })); }
      return `Taken down: ${esc(p.slug)} (record and files deleted; the page and badge go offline within minutes).`;
    } catch (e) { if (e instanceof ProfileError) return esc(e.message); throw e; }
  }

  const commands = { '/crew': cmdCrew, '/status': cmdStatus, '/watch': cmdWatch, '/watches': cmdWatches, '/unwatch': cmdUnwatch, '/threshold': cmdThreshold, '/alerts': cmdAlerts, '/wallets': cmdWallets, '/unlink': cmdUnlink, '/keep': cmdKeep, '/privacy': cmdPrivacy, '/delete': cmdDelete, '/help': cmdHelp, '/start': cmdHelp, '/myid': cmdMyId };
  const ownerCommands = { '/crewstats': cmdStats, '/queue': cmdQueue, '/approve': cmdApprove, '/reject': cmdReject, '/takedown': cmdTakedown };
  // The public front door, when given: /start (with "/start burns" deep links) and the read-only public commands.
  const FRONT_COMMANDS = ['/burns', '/bounty', '/release', '/guard', '/faq', '/ca', '/contract', '/lang'];
  if (front) {
    commands['/start'] = (msg, arg) => { const l = langOfUser(msg.from); const p = front.startPayload(arg); return p ? p(l) : front.start(l); };
    for (const c of FRONT_COMMANDS) commands[c] = (msg) => front.commands[c](langOfUser(msg.from));
  }
  const unknown = (t) => t('cw.unknown', { list: [...COMMANDS, ...(front ? FRONT_COMMANDS : [])].join(' ') });
  // Before the launch switch: what the bot-only service (leeway-probot) answers, so the hand-over is invisible.
  const crewSoon = (t) => (front ? front.crewSoon(t.lang) : t('cw.soon'));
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
    const lang = langOfUser(cq.from); const t = tr(lang);
    checkLaunch();
    if (allLimit.hit(uid) || frontLimit.hit(uid)) { await ack(t('pb.tooManyTaps')); return null; }
    let r = null;
    try {
      r = cq.data === 'pb:crew' && launched() && isOpen(cfg) ? { out: cmdCrew({ from: cq.from, chat }) } : await front.onCallback(cq.data, lang);
    } catch (e) { log(`button failed: ${String(e.message).slice(0, 160)}`); r = { toast: t('pb.failedShort') }; }
    if (!r) { await ack(); return null; }
    await ack(r.toast, !!r.alert);
    if (!r.out) return r.toast || null;
    const text = typeof r.out === 'string' ? r.out : r.out.text;
    let buttons = typeof r.out === 'string' ? null : r.out.buttons;
    // the language buttons of /lang show /start again, so it keeps its Mini App button (private chats only, as here)
    const langStart = /^pb:lang:([a-z]{2})$/.exec(cq.data);
    if (appMenu && langStart) buttons = appMenu.withStartButton(buttons, langStart[1]);
    await replyRetry(chat.id, text, buttons).catch((e) => log(`reply failed: ${String(e.message).slice(0, 120)}`));
    return text;
  }

  /** Over a limit: one clear warning per minute, nothing processed. -> true when the message is refused. */
  async function limited(uid, chatId, cmd, publicFront = false, t = tr('en')) {
    if (publicFront) {
      // the public front door: the bot-only service's limit and warning, exactly (AO P3-3)
      if (!allLimit.hit(uid) && !frontLimit.hit(uid)) return false;
      if (now() - (warned.get(uid) ?? -Infinity) >= FRONT_LIMITS.user.windowMs) { warned.set(uid, now()); await reply(chatId, t('pb.tooMany')).catch(() => {}); }
      return true;
    }
    const watchEdit = WATCH_EDITS.has(cmd);
    const lim = watchEdit ? watchLimit : cmdLimit;
    const over = allLimit.hit(uid) || lim.hit(uid);
    if (!over) return false;
    if (now() - (warned.get(uid) ?? -Infinity) >= BOT_LIMITS.commands.windowMs) {
      warned.set(uid, now());
      const wait = Math.max(1, Math.ceil(Math.max(lim.retryMs(uid), allLimit.retryMs(uid)) / 1000));
      await reply(chatId, t('cw.tooMany', { max: BOT_LIMITS.commands.max, edits: BOT_LIMITS.watchEdits.max, wait })).catch(() => {});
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
    // the reply's language: the sender's Telegram app (from.language_code on this message)
    const lang = langOfUser(msg.from); const t = tr(lang);
    if (await limited(uid, msg.chat.id, cmd, publicFront, t)) return null;
    // A message from a member whose watches were paused by a 403 means the bot is unblocked: resume them.
    const sender = store.getMemberByTg(uid);
    const resumed = !!sender?.botBlockedAt && store.setBotBlocked(sender.id, false);
    let out; let failed = false;
    const soon = preview(uid);
    try {
      if (soon && cmd === '/help' && front) { const h = front.help(lang); out = billing?.onSale() && alerts ? { ...h, text: `${h.text}\n\n${radarHelp(t)}` } : h; }
      else if (soon && cmd && cmd !== '/help' && COMMANDS.includes(cmd) && !PREVIEW_OPEN.has(cmd) && !radarOpen(uid, cmd)) out = crewSoon(t);
      else if (soon && cmd && ownerCommands[cmd]) out = t('pb.unknown');
      else if (cmd && ownerCommands[cmd]) out = owner && uid === owner ? await ownerCommands[cmd](msg, arg) : unknown(t);
      else if (cmd === '/profile') out = await cmdProfile(msg, arg, { full, doc });
      else if (cmd && commands[cmd]) out = await commands[cmd](msg, arg);
      else if (!cmd && drafts.has(uid) && (doc || text.trim().startsWith('{'))) out = await completeDraft(msg, text, doc);
      else if (!cmd && front && isCaTrigger(text)) out = front.contract(lang); // a message that is exactly "ca", as in the bot-only service
      else if (!cmd && looksSecret(text)) out = t('pb.secret');
      else if (soon && front) out = cmd ? t('pb.unknown') : t('pb.notCommand');
      else out = unknown(t);
    } catch (e) {
      log(`command ${cmd} failed: ${String(e.message).slice(0, 160)}`);
      out = t('pb.failedShort'); failed = true;
    }
    // a member's language follows their Telegram app, so notices and alerts that answer no message arrive in it
    // (members only: the record exists already, or the command just made it; privacy: "Your language")
    const member = store.getMemberByTg(uid);
    if (member) store.setMemberLang(member.id, lang);
    let answer = typeof out === 'string' ? out : out.text;
    let buttons = typeof out === 'string' ? null : out.buttons;
    // /start (not a "/start burns" deep link): the Mini App button on top, CREW_MINIAPP_MENU=1 (private chats only, as here)
    if (appMenu && cmd === '/start' && !failed && !(front && front.startPayload(arg))) buttons = appMenu.withStartButton(buttons, lang);
    if (resumed && member) answer = `${t('cw.resumed')}\n\n${answer}`;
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

  /**
   * The command menu (crewMenus) on every start: before this, the service set none and relied on a one-off manual
   * setMyCommands, so the menu stayed empty. A failed list is logged and sent to the owner; the bot runs on regardless.
   */
  async function setMenus() {
    let isLaunched = false;
    try { isLaunched = launched() === true; } catch { /* the switch reader failed: public commands only */ }
    const lists = crewMenus({ front: !!front, launched: isLaunched });
    const failures = [];
    for (const body of lists) {
      try { await api('setMyCommands', body); } catch (e) { failures.push(`${body.scope.type}/${body.language_code || 'en'}: ${String(e.message).slice(0, 120)}`); }
    }
    if (!failures.length) { log(`command menu set: ${lists.length} lists (${LANGS.join(', ')} x default, private, group chats)`); return; }
    for (const f of failures) log(`setMyCommands failed (${f})`);
    notifyOwner(`Bot command menu: ${failures.length} of ${lists.length} setMyCommands calls failed; the menu may be empty for some users. First: ${failures[0]}`);
  }

  async function run({ signal } = {}) {
    const me = await api('getMe', {});
    // a token of another bot is refused, like the bot-only service does (AO P3-8)
    const expected = String(cfg.botUsername || 'LeewayProBot').replace(/^@/, '');
    if (lc(me?.username) !== lc(expected)) throw new Error(`this token belongs to @${me?.username}, not @${expected} (CREW_BOT_USERNAME / config.json): the bot is not started`);
    botName = String(me.username).toLowerCase();
    if (o.setMenu !== false) await setMenus();
    if (appMenu) await appMenu.ensure(api, log); // the Mini App menu button (CREW_MINIAPP_MENU=1); never throws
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
