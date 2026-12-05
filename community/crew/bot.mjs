// Leeway Crew Pass bot: @LeewayProBot (docs/telegram/BOT.md). Private chats only; started by server.mjs when
// CREW_BOT_TOKEN is set (env only, never logged, never a token of another Leeway bot).
//
// Commands (the same list as the bot's menu):
//   /crew                what Crew Pass is, plus a one-time join link (10 minutes, single use, this account only)
//   /status              pass state, countdown to active, linked wallets (masked)
//   /watch 0x… [chain]   watch a wallet; the reply says what Wallet Watch covers on that chain
//   /watches             watched wallets, with ids; /unwatch <id> stops one
//   /threshold [id] usd  the large-outflow alert threshold of one watch, or of all of them
//   /wallets             linked wallets (full addresses); /unlink 0x… removes one; /keep 0x… keeps one another
//                        account asked to move to itself
//   /privacy             what is stored and for how long (the same facts as site/privacy.html#crew)
//   /delete              delete the member, linked wallets and watches immediately (asks for confirmation)
//   /help                how Leeway Crew works (/start shows the same)
//   /myid                your numeric Telegram id (the owner puts theirs in CREW_OWNER_ID); owner: /crewstats
// Wallet Watch alerts come from the same bot (lib/watch, started by server.mjs). A member whose chat answers 403
// (they blocked the bot) has their watches paused until they message the bot again.
import { escapeHtml as esc, makeTelegram } from '../contest/lib.mjs';
import { isMain } from '../rewards/lib.mjs';
import { CHAINS, CrewError, chainKeyOf, checksum, fmtTokens, isAddr, isOpen, lc, maskAddr } from './lib/config.mjs';
import { ANTI_PHISHING, LinkError, accountLabel } from './lib/link.mjs';
import { limiter } from '../ops/lib/net.mjs';
import { eventMessage, evaluateMember, fmtDuration, graceLine, moveMessage, passView, utc } from './lib/recheck.mjs';
import { RETENTION } from './lib/store.mjs';
import { chainConfig, coverageOf } from './lib/watch/chains.mjs';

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
  return `${cov.name} covers: approvals, look-alike and blocklisted transfers of ${list([...syms, 'Permit2'])} only, and ${out}. Approvals of other tokens and NFTs are not seen on ${cov.name} yet: the ${cov.customRpc ? 'RPC in use' : `public ${cov.name} RPC`} answers log queries only for named contracts.`;
}

/**
 * Per Telegram user and minute: 8 commands, plus 20 Wallet Watch edits (/watch, /unwatch, /threshold) for setting up
 * several wallets in a row; never more than 30 in all.
 */
export const BOT_LIMITS = Object.freeze({ commands: { max: 8, windowMs: 60_000 }, watchEdits: { max: 20, windowMs: 60_000 }, all: { max: 30, windowMs: 60_000 }, freshStatus: { max: 1, windowMs: 5 * 60_000 }, deleteConfirmMs: 5 * 60_000 });
const WATCH_EDITS = new Set(['/watch', '/unwatch', '/threshold']);
export const COMMANDS = Object.freeze(['/crew', '/status', '/watch', '/watches', '/unwatch', '/threshold', '/wallets', '/unlink', '/keep', '/privacy', '/delete', '/help']);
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
  '/delete removes your member record, linked wallets, watches with their alerts, what Wallet Watch kept about them, your join links and the audit entries about you, immediately.',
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
 */
export function createCrewBot(o) {
  const { store, cfg, linker, holding, exclusions } = o;
  const watch = o.watch || null;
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
  const owner = o.ownerId ? String(o.ownerId) : '';
  const api = makeTelegram(o.token, o.fetchImpl || globalThis.fetch);
  const cmdLimit = limiter(BOT_LIMITS.commands.max, BOT_LIMITS.commands.windowMs, now);
  const watchLimit = limiter(BOT_LIMITS.watchEdits.max, BOT_LIMITS.watchEdits.windowMs, now);
  const allLimit = limiter(BOT_LIMITS.all.max, BOT_LIMITS.all.windowMs, now);
  const freshLimit = limiter(BOT_LIMITS.freshStatus.max, BOT_LIMITS.freshStatus.windowMs, now);
  const confirmDelete = new Map(); // tg id -> deadline (ms)
  const warned = new Map(); // tg id -> when "too many messages" was last sent
  const T = () => `${fmtTokens(cfg.thresholdWei)} $LEEWAY`;
  const chainNames = (keys = cfg.launchChains) => keys.map((k) => CHAINS[k].name).join(' and ');
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const freeLine = () => `${plural(cfg.freeTier.wallets, 'wallet')} on ${plural(cfg.freeTier.chains, 'chain')}`;
  const crewLine = () => `up to ${plural(cfg.crewTier.wallets, 'wallet')} on ${chainNames()}`;
  const evaluate = (memberId, reason) => evaluateMember({ store, holding, cfg, exclusions, memberId, reason, now, log });
  const markupOf = (buttons) => (buttons?.length ? { reply_markup: { inline_keyboard: buttons } } : {});
  const reply = (chatId, html, buttons = null) => api('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true, ...markupOf(buttons) });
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
    '/privacy  what is stored · /delete  delete everything now',
  ].join('\n');

  function cmdHelp() {
    return [
      '<b>Leeway</b>: the official bot of leeway.icu. Leeway keeps AI agents\' money safe: limits in code, not in the prompt.',
      '<b>Crew Pass</b>: hold $LEEWAY, join the crew. The crew gets the full shield.',
      '',
      HELP_LIST,
      '',
      `Wallet Watch: free for everyone with a linked wallet on ${esc(freeLine())}; crew members get ${esc(crewLine())}.`,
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
      `• Crew: Wallet Watch for ${esc(crewLine())}. Free with any linked wallet: ${esc(freeLine())}.`,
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
      const r = await evaluate(m.id, 'recheck');
      if (r.ok) { m = r.member; if (r.event) extra = eventMessage(r.event, m, cfg, { now: now() }) || ''; }
      else if (r.error === 'chain-unavailable') extra = 'Robinhood Chain could not be read just now: this is the status from the last check.';
    }
    const v = passView(m, cfg, now());
    const wallets = store.walletsOf(m.id);
    const al = store.allowanceOf(m);
    const watched = store.listWatches(m.id);
    const L = ['<b>Your Crew Pass</b>'];
    if (!v.open) L.push('Crew Pass is not open yet.');
    else {
      let s = `State: <b>${esc(STATE_LABEL[v.state] || v.state)}</b>`;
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
    const r = await evaluate(m.id, 'unlink');
    const L = [`Unlinked <code>${esc(maskAddr(a))}</code>.`];
    if (r.ok && r.event) L.push(eventMessage(r.event, r.member, cfg, { reason: 'unlink', now: now() }));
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
    await notifyMember(mv.toMember, moveMessage('cancelled', { address: mv.address }));
    return `Kept <code>${esc(maskAddr(mv.address))}</code>: it stays linked to this account and keeps backing your pass. If you did not ask for the move, the wallet's keys may be compromised: move your funds to a safe wallet.`;
  }

  function cmdWatch(msg, arg) {
    const [a, chainArg, ...rest] = arg.split(/\s+/).filter(Boolean);
    if (!a || rest.length) return `Send /watch 0x… [chain]. Chains: ${esc(cfg.launchChains.join(', '))}.`;
    if (!isAddr(a)) return 'That is not a valid wallet address (0x followed by 40 hex characters).';
    const m = store.ensureMember(msg.from.id, msg.chat.id);
    const al = store.allowanceOf(m);
    if (al.needsWallet) return 'Not added. Wallet Watch needs one linked wallet first: send /crew and sign in with any wallet you own (no tokens needed for the free tier).';
    let chains;
    if (chainArg) {
      const k = chainKeyOf(chainArg);
      if (!k || !cfg.launchChains.includes(k)) return `Unsupported chain "${esc(chainArg.slice(0, 30))}". Supported now: ${esc(cfg.launchChains.join(', '))}.`;
      chains = [k];
    } else if (al.chains >= cfg.launchChains.length) chains = [...cfg.launchChains];
    else return `The free tier covers ${esc(plural(cfg.freeTier.chains, 'chain'))}: pick it, for example <code>/watch ${esc(a)} ${esc(cfg.launchChains[0])}</code>. Chains: ${esc(cfg.launchChains.join(', '))}.`;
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
      if (before) try { watch?.forgetMember?.(before.id); } catch (e) { log(`watch forgetMember failed: ${String(e.message).slice(0, 120)}`); }
      const gone = store.deleteMemberByTg(key);
      forgetUnwatched(addresses);
      if (gone) {
        for (const d of gone.moved || []) { await notifyMember(d.to, moveMessage('done-to', { address: d.address })); evaluateMember({ store, holding, cfg, exclusions, memberId: d.to, reason: 'link', now, log }).catch(() => {}); }
        if (gone.scrub && gone.scrub.vacuum !== true) { log(`delete: database rewrite ${gone.scrub.vacuum}`); notifyOwner(`Leeway Crew: after a /delete the database could not be rewritten (VACUUM ${gone.scrub.vacuum}). Deleted rows are zeroed (secure_delete), but run the VACUUM by hand: docs/OPS-DEPLOY.md, "Crew alarms".`); }
      }
      return gone ? 'Deleted: your member record, linked wallets, watches, alert history and join links are gone from Leeway Crew. Send /crew any time to start again.' : 'Nothing was stored for your account.';
    }
    confirmDelete.set(key, now() + BOT_LIMITS.deleteConfirmMs);
    return [
      '<b>Delete all your Crew data?</b>',
      'This removes, immediately and for good: your member record, every linked wallet, every watched wallet and its alert history, and your join links. Your pass ends. Your tokens and wallets are not touched.',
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
      `Holding cache: ${s.holdingLogs} Transfer logs · memory ${Math.round(process.memoryUsage().rss / 1048576)} MB`,
      isOpen(cfg) ? `Threshold ${esc(T())} · window ${cfg.windowHours} h · grace ${cfg.graceHours} h` : 'Not open (thresholdTokens is null)',
    ].join('\n');
  }
  const cmdMyId = (msg) => `Your numeric Telegram id: <code>${esc(String(msg.from.id))}</code>. The bot's owner puts theirs in CREW_OWNER_ID (docs/OPS-DEPLOY.md).`;

  const commands = { '/crew': cmdCrew, '/status': cmdStatus, '/watch': cmdWatch, '/watches': cmdWatches, '/unwatch': cmdUnwatch, '/threshold': cmdThreshold, '/wallets': cmdWallets, '/unlink': cmdUnlink, '/keep': cmdKeep, '/privacy': cmdPrivacy, '/delete': cmdDelete, '/help': cmdHelp, '/start': cmdHelp, '/myid': cmdMyId };
  const unknown = () => `I understand ${COMMANDS.join(' ')}.`;

  /** Over a limit: one clear warning per minute, nothing processed. -> true when the message is refused. */
  async function limited(uid, chatId, cmd) {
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

  /** One Telegram update. Returns the reply HTML (null when ignored). Private chats only. */
  async function handleUpdate(update) {
    const msg = update?.message;
    if (!msg || msg.chat?.type !== 'private' || !msg.from || msg.from.is_bot || typeof msg.text !== 'string') return null;
    const uid = String(msg.from.id);
    const m = msg.text.trim().match(/^(\/[a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    const cmd = m ? m[1].toLowerCase() : null; const arg = (m?.[2] || '').trim().slice(0, 300);
    if (await limited(uid, msg.chat.id, cmd)) return null;
    // A message from a member whose watches were paused by a 403 means the bot is unblocked: resume them.
    const sender = store.getMemberByTg(uid);
    const resumed = !!sender?.botBlockedAt && store.setBotBlocked(sender.id, false);
    let out;
    try {
      if (cmd === '/crewstats') out = owner && String(msg.from.id) === owner ? cmdStats() : unknown();
      else if (cmd && commands[cmd]) out = await commands[cmd](msg, arg);
      else out = unknown();
    } catch (e) {
      log(`command ${cmd} failed: ${String(e.message).slice(0, 160)}`);
      out = 'Something went wrong. Please try again in a minute.';
    }
    let text = typeof out === 'string' ? out : out.text;
    const buttons = typeof out === 'string' ? null : out.buttons;
    if (resumed && store.getMemberByTg(uid)) text = `Wallet Watch is back on: your watches were paused because Telegram reported that this chat had blocked the bot.\n\n${text}`;
    await reply(msg.chat.id, text, buttons).catch((e) => log(`reply failed: ${String(e.message).slice(0, 120)}`));
    return text;
  }

  async function pollOnce({ timeout = 30 } = {}) {
    const offset = Number(store.meta.get('tg_offset') || 0);
    const updates = await api('getUpdates', { offset: offset || undefined, timeout, allowed_updates: ['message'] });
    for (const u of updates) {
      try { await handleUpdate(u); } catch (e) { log(`update failed: ${String(e.message).slice(0, 160)}`); }
      store.meta.set('tg_offset', u.update_id + 1);
    }
    return updates.length;
  }

  async function run({ signal } = {}) {
    const me = await api('getMe', {});
    if (cfg.botUsername && lc(me.username) !== lc(cfg.botUsername)) log(`warning: this token belongs to @${me.username}, not @${cfg.botUsername} (CREW_BOT_USERNAME / config.json)`);
    log(`bot @${me.username} polling`);
    let backoff = 1000;
    while (!signal?.aborted) {
      try { await pollOnce(); backoff = 1000; } catch (e) {
        log(`poll error: ${String(e.message).slice(0, 160)}; retrying in ${backoff / 1000}s`);
        await new Promise((r) => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  return { handleUpdate, pollOnce, run, notify, notifyOwner };
}

if (isMain(import.meta.url)) {
  console.error('Run the Crew service with: node crew/server.mjs (it starts the bot when CREW_BOT_TOKEN is set).');
  process.exit(2);
}
